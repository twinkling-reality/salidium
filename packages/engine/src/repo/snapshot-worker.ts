/**
 * Bounded worker thread for parallel `buildSnapshot` redaction, SHA-256 hashing, line counting,
 * and private (`0600` `wx`) snapshot file materialization or packed blob encoding.
 *
 * Strictly preserves bit-for-bit manifest parity with serial `buildSnapshot`:
 * - Identical binary / UTF-8 / lone-CR filtering.
 * - Identical `redactFile(text, { data: isDataFile(path) })` output and redaction records.
 * - Identical `sha256`, `size`, and `lines`.
 * - In `'files'` mode: disjoint `wx` (`0600`) writes into pre-created `0700` parent directories,
 *   reporting any unexpected APFS `EEXIST` collision back to the main thread.
 * - In `'packed'` mode: returns redacted UTF-8 slices in a single contiguous transferred buffer
 *   so the main thread writes one `0600` `blobs.pack` + `blobs.idx` without APFS inode lock storms.
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { isDataFile, lineCount, type Redaction, redactFile } from '@salidium/views';

export interface SnapshotWorkerInputItem {
  readonly index: number;
  readonly path: string;
  readonly oid: string;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface SnapshotWorkerBatch {
  readonly batchId: number;
  readonly mode: 'files' | 'packed';
  readonly filesDir: string;
  readonly payload: Uint8Array;
  readonly items: readonly SnapshotWorkerInputItem[];
}

export type SnapshotWorkerItemResult =
  | {
      readonly kind: 'kept';
      readonly index: number;
      readonly path: string;
      readonly blob: string;
      readonly size: number;
      readonly sha256: string;
      readonly lines: number;
      readonly redactions: Redaction[];
      readonly outOffset?: number;
      readonly outLength?: number;
    }
  | {
      readonly kind: 'dropped';
      readonly index: number;
      readonly path: string;
      readonly reason: 'binary' | 'not-text' | 'lone-carriage-return';
    }
  | {
      readonly kind: 'apfs-collision';
      readonly index: number;
      readonly path: string;
    };

export interface SnapshotWorkerResponse {
  readonly batchId: number;
  readonly results?: SnapshotWorkerItemResult[];
  readonly packedOutput?: Uint8Array;
  readonly error?: string;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function countBytesLines(bytes: Uint8Array): number {
  const len = bytes.byteLength;
  if (len === 0) return 0;
  let breaks = 0;
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 10) breaks++;
  }
  return bytes[len - 1] === 10 ? breaks : breaks + 1;
}

function hasZeroInHead(bytes: Uint8Array): boolean {
  const limit = Math.min(8000, bytes.byteLength);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function hasByte(bytes: Uint8Array, val: number): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === val) return true;
  }
  return false;
}

function writeNewBytes(fullPath: string, data: Buffer | Uint8Array): void {
  const fd = openSync(fullPath, 'wx', 0o600);
  try {
    let offset = 0;
    while (offset < data.byteLength) {
      const written = writeSync(fd, data, offset, data.byteLength - offset);
      if (written <= 0) break;
      offset += written;
    }
  } finally {
    closeSync(fd);
  }
}

function processBatch(batch: SnapshotWorkerBatch): {
  results: SnapshotWorkerItemResult[];
  packedOutput?: Uint8Array;
} {
  const out: SnapshotWorkerItemResult[] = new Array(batch.items.length);
  const filesDir = batch.filesDir;
  const payload = batch.payload;
  const isPacked = batch.mode === 'packed';
  const packedSlices: Uint8Array[] | null = isPacked ? [] : null;
  let totalPackedLen = 0;

  for (let i = 0; i < batch.items.length; i++) {
    const item = batch.items[i]!;
    const bytes = payload.subarray(item.byteOffset, item.byteOffset + item.byteLength);
    const path = item.path;

    if (hasZeroInHead(bytes)) {
      out[i] = { kind: 'dropped', index: item.index, path, reason: 'binary' };
      continue;
    }
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      out[i] = { kind: 'dropped', index: item.index, path, reason: 'not-text' };
      continue;
    }
    if (hasByte(bytes, 13) && /\r(?!\n)/.test(text)) {
      out[i] = { kind: 'dropped', index: item.index, path, reason: 'lone-carriage-return' };
      continue;
    }

    const { text: clean, redactions } = redactFile(text, { data: isDataFile(path) });
    const unchanged = redactions.length === 0 && clean === text;
    const writePayload = unchanged ? bytes : Buffer.from(clean, 'utf8');

    if (isPacked) {
      const outOffset = totalPackedLen;
      const outLength = writePayload.byteLength;
      packedSlices!.push(writePayload);
      totalPackedLen += outLength;
      out[i] = {
        kind: 'kept',
        index: item.index,
        path,
        blob: item.oid,
        size: outLength,
        sha256: createHash('sha256').update(writePayload).digest('hex'),
        lines: unchanged ? countBytesLines(bytes) : lineCount(clean),
        redactions,
        outOffset,
        outLength,
      };
      continue;
    }

    const full = join(filesDir, ...path.split('/'));
    try {
      writeNewBytes(full, writePayload);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        out[i] = { kind: 'apfs-collision', index: item.index, path };
        continue;
      }
      throw error;
    }

    out[i] = {
      kind: 'kept',
      index: item.index,
      path,
      blob: item.oid,
      size: writePayload.byteLength,
      sha256: createHash('sha256').update(writePayload).digest('hex'),
      lines: unchanged ? countBytesLines(bytes) : lineCount(clean),
      redactions,
    };
  }

  if (!isPacked) return { results: out };

  const packedOutput = new Uint8Array(totalPackedLen);
  let cursor = 0;
  for (let i = 0; i < packedSlices!.length; i++) {
    const slice = packedSlices![i]!;
    if (slice.byteLength > 0) {
      packedOutput.set(slice, cursor);
      cursor += slice.byteLength;
    }
  }
  return { results: out, packedOutput };
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (msg: SnapshotWorkerBatch | { op: 'close' }) => {
    if ('op' in msg && msg.op === 'close') {
      port.close();
      return;
    }
    const batch = msg as SnapshotWorkerBatch;
    try {
      const { results, packedOutput } = processBatch(batch);
      const resp: SnapshotWorkerResponse = {
        batchId: batch.batchId,
        results,
        ...(packedOutput !== undefined ? { packedOutput } : {}),
      };
      if (packedOutput && packedOutput.buffer instanceof ArrayBuffer) {
        port.postMessage(resp, [packedOutput.buffer]);
      } else {
        port.postMessage(resp);
      }
    } catch (error) {
      const resp: SnapshotWorkerResponse = {
        batchId: batch.batchId,
        error: error instanceof Error ? error.message : 'worker failed',
      };
      port.postMessage(resp);
    }
  });
}
