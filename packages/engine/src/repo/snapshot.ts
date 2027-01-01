/**
 * Filtered snapshots of one commit of a registered repository. The model and the checker only
 * ever read a snapshot, never the repository.
 *
 * How: `git rev-parse` pins the commit, `git ls-tree -r -z -l` lists it with sizes, and
 * `git cat-file --batch` reads the blobs. Unlike `git archive` or a checkout, this runs no smudge
 * or process filter, applies no `export-subst` or line-ending conversion, and touches no index or
 * working tree, so no fsmonitor or hook runs. Git runs with system and global config off, no
 * transport allowed (`protocol.allow=never`, so a partial clone cannot fetch) and a minimal
 * environment. Partial clones are refused outright.
 *
 * What is kept: regular files that pass `excludeReason`, are at most `maxBlobBytes`, are UTF-8 text
 * with no NUL and no lone CR, and do not collide with another kept path on this case-insensitive,
 * normalization-insensitive filesystem (every member of a collision is dropped). Kept files are
 * redacted line by line (`redact.ts`) with line numbers unchanged.
 *
 * Layout: `<snapshotsRoot>/<repoId>/<commit>/manifest.json` and `.../files/<path>`, folders 0700 and
 * files 0600, built in a fresh temporary folder (every file opened with `wx`, every folder created
 * by this code) and renamed into place. `files/` is the model's working folder; the manifest stays
 * outside it.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  type Dirent,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  collisionKey,
  excludeReason,
  isDataFile,
  lineCount,
  type Redaction,
  redactFile,
  SNAPSHOT_RULES_VERSION,
} from '@salidium/views';
import { ensurePrivateDir } from '../util/private-fs.ts';
import { keepWorkerHeapLimits } from '../worker-heap.ts';
import { checkRepoRootAsync, gitArgs, gitEnv, gitVersion } from './git.ts';
import { gitProgram } from './gitProgram.ts';
import { removeTree } from './removeTree.ts';
import type {
  SnapshotWorkerBatch,
  SnapshotWorkerInputItem,
  SnapshotWorkerItemResult,
  SnapshotWorkerResponse,
} from './snapshot-worker.ts';

/**
 * Identifies the rules a snapshot was built under: the snapshot format and the version of the rules
 * for what is left out and hidden. A snapshot built under other rules is rebuilt, never reused.
 */
const SNAPSHOT_FORMAT = 3;
export const RULES_VERSION = `${SNAPSHOT_FORMAT}/${SNAPSHOT_RULES_VERSION}`;

export interface SnapshotLimits {
  maxBlobBytes: number;
  maxEntries: number;
  maxTotalBytes: number;
  timeoutMs: number;
}

export const DEFAULT_LIMITS: SnapshotLimits = {
  maxBlobBytes: 1_000_000,
  maxEntries: 50_000,
  maxTotalBytes: 200_000_000,
  timeoutMs: 120_000,
};

/** Unit 53: wider snapshot ceiling for giant repositories served by the persistent SQLite store. */
export const STORE_SNAPSHOT_LIMITS: SnapshotLimits = {
  maxBlobBytes: 1_000_000,
  maxEntries: 100_000,
  maxTotalBytes: 600_000_000,
  timeoutMs: 180_000,
};

export interface ManifestFile {
  path: string;
  blob: string;
  size: number;
  sha256: string;
  lines: number;
  redactions: Redaction[];
}

/**
 * A file of the commit that the copy leaves out. `blob` is git's id of its content, so that two
 * copies can tell that it changed although neither has read it.
 */
export interface DroppedFile {
  path: string;
  reason: string;
  blob?: string;
}

export interface Manifest {
  schema: 1;
  rulesVersion: string;
  git: string;
  repoId: string;
  commit: string;
  files: ManifestFile[];
  dropped: DroppedFile[];
  limits: SnapshotLimits;
}

export interface BuiltSnapshot {
  commit: string;
  dir: string;
  filesDir: string;
  manifest: Manifest;
  reused: boolean;
}

export type SnapshotErrorCode =
  | 'invalid-repo-id'
  | 'invalid-commit'
  | 'not-a-repository'
  | 'no-commit'
  | 'no-commit-yet'
  | 'partial-clone'
  | 'too-many-files'
  | 'too-large'
  | 'git-failed'
  | 'copy-gone';

const MESSAGES: Record<SnapshotErrorCode, string> = {
  'invalid-repo-id': 'The id of the repository is not valid.',
  'invalid-commit': 'A commit is named by 7 to 40 lowercase hex characters.',
  'not-a-repository':
    'This is not the top folder of a git repository, or its .git points elsewhere.',
  'no-commit': 'The repository has no such commit.',
  'no-commit-yet':
    'The repository has no commit on its current branch yet. Make a first commit, then try again.',
  'partial-clone':
    'This is a partial clone. Git would have to load the missing parts over the network.',
  'too-many-files': 'This project has too many files to be read.',
  'too-large': 'This project is too large to be read.',
  'git-failed': 'Git could not read the repository.',
  'copy-gone':
    'The stored copy of this repository was deleted, or lost a file, while it was read. Try again to make a new one.',
};

/** A refusal whose message is safe to show: no path, no git output. */
export class SnapshotError extends Error {
  readonly code: SnapshotErrorCode;
  constructor(code: SnapshotErrorCode) {
    super(MESSAGES[code]);
    this.code = code;
  }
}

export interface BuildOptions {
  repoRoot: string;
  snapshotsRoot: string;
  repoId: string;
  /** A commit id prefix; HEAD when absent. */
  commit?: string;
  limits?: Partial<SnapshotLimits>;
  git?: string;
  /** Enable bounded worker-thread parallel redaction/hashing on large snapshots (default true). */
  parallel?: boolean;
  /**
   * Snapshot blob storage layout:
   * - `'auto'` (default): uses `'packed'` (`blobs.pack` + `blobs.idx`, `0600`) for large repos
   *   (`>= 2,000` kept files) to avoid APFS per-inode metadata bottlenecks, and `'files'` below.
   * - `'files'`: materializes individual `0600` files under `files/<path>`.
   * - `'packed'`: always stores redacted blobs in `blobs.pack` + `blobs.idx`.
   */
  storage?: 'auto' | 'files' | 'packed';
}

const REPO_ID = /^[0-9a-f]{16}$/;
const COMMIT_ARG = /^[0-9a-f]{7,40}$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;
const OID = /^[0-9a-f]{40}$/;

interface GitResult {
  code: number;
  stdout: Buffer;
}

function runGit(
  git: string,
  repoRoot: string,
  args: string[],
  timeoutMs: number,
  maxBuffer = 16 * 1024 * 1024,
): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      git,
      gitArgs(repoRoot, args),
      {
        env: gitEnv(repoRoot),
        encoding: 'buffer',
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
      },
      (error, stdout) => {
        const code = error
          ? typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : -1
          : 0;
        resolve({ code, stdout: stdout as Buffer });
      },
    );
  });
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  size: number;
  path: string | null;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function parseRecord(record: Buffer): TreeEntry | null {
  const tab = record.indexOf(9);
  if (tab < 0) return null;
  const [mode = '', type = '', oid = '', size = '-'] = record
    .subarray(0, tab)
    .toString('latin1')
    .trim()
    .split(/\s+/);
  let path: string | null;
  try {
    path = decoder.decode(record.subarray(tab + 1));
  } catch {
    path = null;
  }
  return { mode, type, oid, size: size === '-' ? 0 : Number(size), path };
}

/**
 * Streams `ls-tree -r -z -l` and stops (killing git) as soon as the listing passes
 * `maxListed` entries, so a huge tree never has to fit in memory first.
 */
function listTree(
  git: string,
  repoRoot: string,
  commit: string,
  maxListed: number,
  timeoutMs: number,
): Promise<TreeEntry[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      git,
      gitArgs(repoRoot, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit]),
      {
        env: gitEnv(repoRoot),
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const entries: TreeEntry[] = [];
    let rest = Buffer.alloc(0);
    let failed = false;
    const fail = (code: SnapshotErrorCode): void => {
      if (failed) return;
      failed = true;
      child.kill('SIGKILL');
      reject(new SnapshotError(code));
    };
    const timer = setTimeout(() => fail('git-failed'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (failed) return;
      let buffer = Buffer.concat([rest, chunk]);
      let cut = buffer.indexOf(0);
      while (cut >= 0) {
        const entry = parseRecord(buffer.subarray(0, cut));
        if (entry) entries.push(entry);
        if (entries.length > maxListed) return fail('too-many-files');
        buffer = buffer.subarray(cut + 1);
        cut = buffer.indexOf(0);
      }
      if (buffer.length > 64 * 1024) return fail('git-failed');
      rest = Buffer.from(buffer);
    });
    child.on('error', () => fail('git-failed'));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failed) return;
      if (code !== 0) return fail('git-failed');
      resolve(entries);
    });
  });
}

const EMPTY_BUF = Buffer.alloc(0);

/**
 * Streams blobs in one `cat-file --batch` without buffering the whole repository in memory,
 * invoking `onBlob` as each blob finishes and refusing any whose header size mismatches.
 */
function streamBlobs<T extends { oid: string; size: number }>(
  git: string,
  repoRoot: string,
  wanted: readonly T[],
  limits: SnapshotLimits,
  onBlob: (item: T, bytes: Buffer) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(git, gitArgs(repoRoot, ['cat-file', '--batch']), {
      env: gitEnv(repoRoot),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let total = 0;
    const budget = limits.maxTotalBytes + wanted.length * 128 + 1024;
    let failed = false;
    let idx = 0;
    let carry = EMPTY_BUF;
    let wantBytes = -1;
    let blobBuf = EMPTY_BUF;
    let blobPos = 0;
    const failError = (err: unknown): void => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(err);
    };
    const fail = (code: SnapshotErrorCode): void => failError(new SnapshotError(code));
    const timer = setTimeout(() => fail('git-failed'), limits.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (failed) return;
      total += chunk.length;
      if (total > budget) {
        fail('too-large');
        return;
      }
      let buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      carry = EMPTY_BUF;
      while (buf.length > 0 && !failed) {
        if (wantBytes < 0) {
          const nl = buf.indexOf(10);
          if (nl < 0) {
            if (buf.length > 256) {
              fail('git-failed');
              return;
            }
            carry = Buffer.from(buf);
            return;
          }
          if (idx >= wanted.length) {
            fail('git-failed');
            return;
          }
          const [oid, type, size] = buf.subarray(0, nl).toString('latin1').split(' ');
          const length = Number(size);
          const item = wanted[idx]!;
          if (
            oid !== item.oid ||
            type !== 'blob' ||
            length !== item.size ||
            length > limits.maxBlobBytes
          ) {
            fail('git-failed');
            return;
          }
          wantBytes = length;
          blobBuf = length === 0 ? EMPTY_BUF : Buffer.allocUnsafe(length);
          blobPos = 0;
          buf = buf.subarray(nl + 1);
        }
        if (blobPos < wantBytes) {
          const take = Math.min(wantBytes - blobPos, buf.length);
          buf.copy(blobBuf, blobPos, 0, take);
          blobPos += take;
          buf = buf.subarray(take);
          if (blobPos < wantBytes) return;
        }
        if (buf.length === 0) return;
        if (buf[0] !== 10) {
          fail('git-failed');
          return;
        }
        buf = buf.subarray(1);
        const item = wanted[idx]!;
        const finished = blobBuf;
        blobBuf = EMPTY_BUF;
        wantBytes = -1;
        blobPos = 0;
        idx++;
        try {
          onBlob(item, finished);
        } catch (err) {
          failError(err);
          return;
        }
      }
    });
    child.on('error', () => fail('git-failed'));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failed) return;
      if (code !== 0 || idx !== wanted.length || wantBytes >= 0 || carry.length !== 0) {
        fail('git-failed');
        return;
      }
      resolve();
    });
    child.stdin.on('error', () => fail('git-failed'));
    let writeIdx = 0;
    const pumpStdin = (): void => {
      while (writeIdx < wanted.length && !failed) {
        const end = Math.min(wanted.length, writeIdx + 1_024);
        let batch = '';
        for (let i = writeIdx; i < end; i++) batch += `${wanted[i]!.oid}\n`;
        writeIdx = end;
        if (!child.stdin.write(batch)) {
          child.stdin.once('drain', pumpStdin);
          return;
        }
      }
      if (!failed) child.stdin.end();
    };
    pumpStdin();
  });
}

/** What a copy leaves out, by path, each with git's id of its content. */
function droppedList(
  reasons: Iterable<[path: string, reason: string]>,
  ids: ReadonlyMap<string | null, string>,
): DroppedFile[] {
  return Array.from(reasons, ([path, reason]) => {
    const blob = ids.get(path);
    return blob === undefined ? { path, reason } : { path, reason, blob };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The ids of what `before` left out, as they are after `diffs`. */
function idsAfter(
  before: Manifest,
  diffs: readonly { path: string; newOid: string }[],
): Map<string, string> {
  const ids = new Map<string, string>();
  for (const { path, blob } of before.dropped) if (blob !== undefined) ids.set(path, blob);
  for (const { path, newOid } of diffs) ids.set(path, newOid);
  return ids;
}

/** Paths that would land on the same file or folder here; every member is dropped. */
function isAsciiPath(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return false;
  return true;
}

function collisions(paths: string[]): Set<string> {
  const byKey = new Map<string, string[]>();
  const dirSpellings = new Map<string, Set<string>>();
  const ancestors = new Map<string, string[]>();
  for (const path of paths) {
    const ascii = isAsciiPath(path);
    const key = ascii ? path.toLowerCase() : collisionKey(path);
    const prev = byKey.get(key);
    if (prev) prev.push(path);
    else byKey.set(key, [path]);
    const keys: string[] = [];
    let slash = path.indexOf('/');
    while (slash > 0) {
      const dir = path.slice(0, slash);
      const dirKey = ascii ? key.slice(0, slash) : collisionKey(dir);
      keys.push(dirKey);
      let set = dirSpellings.get(dirKey);
      if (!set) {
        set = new Set<string>();
        dirSpellings.set(dirKey, set);
      }
      set.add(dir);
      slash = path.indexOf('/', slash + 1);
    }
    ancestors.set(path, keys);
  }
  const out = new Set<string>();
  const badDirs = new Set<string>();
  for (const [dirKey, spellings] of dirSpellings) if (spellings.size > 1) badDirs.add(dirKey);
  for (const [key, members] of byKey) {
    if (members.length > 1) for (const m of members) out.add(m);
    if (dirSpellings.has(key)) {
      for (const m of members) out.add(m);
      badDirs.add(key);
    }
  }
  if (badDirs.size > 0) {
    for (const path of paths)
      if ((ancestors.get(path) ?? []).some((k) => badDirs.has(k))) out.add(path);
  }
  return out;
}

const SNAPSHOT_WORKER_PATH: string | null = (() => {
  try {
    const selfPath = fileURLToPath(import.meta.url);
    const ext = selfPath.endsWith('.ts') ? '.ts' : '.js';
    const candidate = join(dirname(selfPath), `snapshot-worker${ext}`);
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
})();

const PARALLEL_SNAPSHOT_MIN_FILES = 256;
const PARALLEL_SNAPSHOT_MAX_WORKERS = 4;
const PARALLEL_SNAPSHOT_WORKER_HEAP_MB = 192;
const PARALLEL_BATCH_MAX_ITEMS = 128;
const PARALLEL_BATCH_MAX_BYTES = 1024 * 1024;

function writeNewBytes(path: string, data: Buffer | Uint8Array): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    let offset = 0;
    while (offset < data.byteLength) {
      const n = writeSync(fd, data, offset, data.byteLength - offset);
      if (n <= 0) break;
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
}

function makeDirCached(dirPath: string, createdDirs: Set<string>): void {
  if (createdDirs.has(dirPath)) return;
  makeDir(dirPath);
  createdDirs.add(dirPath);
}

function precreateSnapshotDirs(
  filesDir: string,
  kept: readonly TreeEntry[],
  createdDirs: Set<string>,
): void {
  for (let i = 0; i < kept.length; i++) {
    const p = kept[i]!.path as string;
    let slash = p.indexOf('/');
    while (slash > 0) {
      const relDir = p.slice(0, slash);
      const absDir = join(filesDir, ...relDir.split('/'));
      makeDirCached(absDir, createdDirs);
      slash = p.indexOf('/', slash + 1);
    }
  }
}

const PACKED_SNAPSHOT_MIN_FILES = 2_000;
const SLPK_MAGIC = Buffer.from('SLPK', 'ascii');
const SLPK_VERSION = 1;
const SLPK_HEADER_BYTES = 44; // 4 magic + 1 ver + 3 reserved + 4 count + 32 sha256
const SLPK_ENTRY_BYTES = 12; // 8 uint64 offset + 4 uint32 length
const PACKED_MEM_CACHE_MAX_BYTES = 64 * 1024 * 1024;

function writePackedSnapshotStore(tempDir: string, slices: readonly Uint8Array[]): void {
  const count = slices.length;
  const idxBuf = Buffer.allocUnsafe(SLPK_HEADER_BYTES + count * SLPK_ENTRY_BYTES);
  SLPK_MAGIC.copy(idxBuf, 0);
  idxBuf[4] = SLPK_VERSION;
  idxBuf[5] = 0;
  idxBuf[6] = 0;
  idxBuf[7] = 0;
  idxBuf.writeUInt32LE(count, 8);

  const packHash = createHash('sha256');
  const packPath = join(tempDir, 'blobs.pack');
  const packFd = openSync(packPath, 'wx', 0o600);
  try {
    // Coalesce into ~256 KB write chunks to minimize syscalls while keeping memory flat.
    const CHUNK_CAP = 256 * 1024;
    let chunkBuf = Buffer.allocUnsafe(CHUNK_CAP);
    let chunkPos = 0;
    const flushChunk = (): void => {
      if (chunkPos === 0) return;
      const view = chunkBuf.subarray(0, chunkPos);
      packHash.update(view);
      let off = 0;
      while (off < view.byteLength) {
        const n = writeSync(packFd, view, off, view.byteLength - off);
        if (n <= 0) break;
        off += n;
      }
      chunkPos = 0;
    };

    let fileOffset = 0n;
    for (let i = 0; i < count; i++) {
      const slice = slices[i]!;
      const len = slice.byteLength;
      const pos = SLPK_HEADER_BYTES + i * SLPK_ENTRY_BYTES;
      idxBuf.writeBigUInt64LE(fileOffset, pos);
      idxBuf.writeUInt32LE(len, pos + 8);
      fileOffset += BigInt(len);
      if (len === 0) continue;
      if (len >= CHUNK_CAP) {
        flushChunk();
        packHash.update(slice);
        let off = 0;
        while (off < len) {
          const n = writeSync(packFd, slice, off, len - off);
          if (n <= 0) break;
          off += n;
        }
      } else {
        if (chunkPos + len > CHUNK_CAP) flushChunk();
        chunkBuf.set(slice, chunkPos);
        chunkPos += len;
      }
    }
    flushChunk();
    chunkBuf = EMPTY_BUF;
  } finally {
    closeSync(packFd);
  }

  const digest = packHash.digest();
  digest.copy(idxBuf, 12);
  writeNewBytes(join(tempDir, 'blobs.idx'), idxBuf);
}

interface ParsedPackedIndex {
  readonly packPath: string;
  readonly packSha256: Buffer;
  readonly offsets: Map<string, { offset: number; length: number }>;
}

function tryOpenPackedIndex(dir: string, manifest: Manifest): ParsedPackedIndex | null {
  const idxPath = join(dir, 'blobs.idx');
  const packPath = join(dir, 'blobs.pack');
  if (!existsSync(idxPath) && !existsSync(packPath)) return null;
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let idxFd = -1;
  try {
    idxFd = openSync(idxPath, openFlags);
    const st = fstatSync(idxFd);
    if (!st.isFile() || (st.mode & 0o077) !== 0) return null;
    const expectedSize = SLPK_HEADER_BYTES + manifest.files.length * SLPK_ENTRY_BYTES;
    if (st.size !== expectedSize) return null;
    const buf = readFileSync(idxFd);
    if (
      buf.byteLength !== expectedSize ||
      buf[0] !== SLPK_MAGIC[0] ||
      buf[1] !== SLPK_MAGIC[1] ||
      buf[2] !== SLPK_MAGIC[2] ||
      buf[3] !== SLPK_MAGIC[3] ||
      buf[4] !== SLPK_VERSION
    ) {
      return null;
    }
    const count = buf.readUInt32LE(8);
    if (count !== manifest.files.length) return null;
    const packSha256 = Buffer.from(buf.subarray(12, 44));
    const packSt = lstatSync(packPath);
    if (!packSt.isFile() || packSt.isSymbolicLink() || (packSt.mode & 0o077) !== 0) return null;
    const offsets = new Map<string, { offset: number; length: number }>();
    for (let i = 0; i < count; i++) {
      const pos = SLPK_HEADER_BYTES + i * SLPK_ENTRY_BYTES;
      const offsetBig = buf.readBigUInt64LE(pos);
      const length = buf.readUInt32LE(pos + 8);
      const offset = Number(offsetBig);
      const entry = manifest.files[i]!;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        length !== entry.size ||
        offset + length > packSt.size
      ) {
        return null;
      }
      offsets.set(entry.path, { offset, length });
    }
    return { packPath, packSha256, offsets };
  } catch {
    return null;
  } finally {
    if (idxFd >= 0) {
      try {
        closeSync(idxFd);
      } catch {
        // ignore
      }
    }
  }
}

async function materializeParallelSnapshot(
  git: string,
  root: string,
  kept: readonly TreeEntry[],
  filesDir: string,
  limits: SnapshotLimits,
  workerPath: string,
  mode: 'files' | 'packed',
): Promise<{
  files: ManifestFile[];
  extraDropped: { path: string; reason: string }[];
  packedSlices?: Uint8Array[];
}> {
  const workerCount = Math.min(
    PARALLEL_SNAPSHOT_MAX_WORKERS,
    Math.max(2, availableParallelism() - 1),
  );
  const maxInFlight = workerCount * 2;
  if (mode === 'files') {
    const createdDirs = new Set<string>([filesDir]);
    precreateSnapshotDirs(filesDir, kept, createdDirs);
  }

  const workers: Worker[] = [];
  const idle: Worker[] = [];
  const pendingBatches: SnapshotWorkerBatch[] = [];
  const resultsByIndex: Array<SnapshotWorkerItemResult | undefined> = new Array(kept.length);
  const batchOutputById = mode === 'packed' ? new Map<number, Uint8Array>() : null;
  const itemBatchId = mode === 'packed' ? new Int32Array(kept.length) : null;
  let nextBatchId = 1;
  let inFlight = 0;
  let streamEnded = false;
  let aborted = false;
  let streamRef: { pause: () => void; resume: () => void } | null = null;
  let resolveDone!: () => void;
  let rejectDone!: (err: unknown) => void;
  const allDone = new Promise<void>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  const cleanupWorkers = async (): Promise<void> => {
    await Promise.allSettled(
      workers.map((w) => {
        try {
          w.postMessage({ op: 'close' });
        } catch {
          // ignore
        }
        return w.terminate();
      }),
    );
  };

  const failAll = (err: unknown): void => {
    if (aborted) return;
    aborted = true;
    rejectDone(err);
  };

  const maybeFinish = (): void => {
    if (!aborted && streamEnded && inFlight === 0 && pendingBatches.length === 0) {
      resolveDone();
    }
  };

  const dispatch = (): void => {
    while (!aborted && idle.length > 0 && pendingBatches.length > 0) {
      const w = idle.pop()!;
      const batch = pendingBatches.shift()!;
      inFlight++;
      if (batch.payload.buffer instanceof ArrayBuffer) {
        w.postMessage(batch, [batch.payload.buffer]);
      } else {
        w.postMessage(batch);
      }
    }
    if (!aborted && streamRef && inFlight + pendingBatches.length < maxInFlight) {
      streamRef.resume();
    }
    maybeFinish();
  };

  keepWorkerHeapLimits();
  for (let wi = 0; wi < workerCount; wi++) {
    const w = new Worker(pathToFileURL(workerPath), {
      execArgv: workerPath.endsWith('.ts') ? ['--conditions=development'] : [],
      resourceLimits: { maxOldGenerationSizeMb: PARALLEL_SNAPSHOT_WORKER_HEAP_MB },
      env: {},
    });
    w.on('message', (resp: SnapshotWorkerResponse) => {
      if (aborted) return;
      inFlight--;
      if (resp.error || !resp.results) {
        failAll(new SnapshotError('git-failed'));
        return;
      }
      if (batchOutputById && resp.packedOutput) {
        batchOutputById.set(resp.batchId, resp.packedOutput);
      }
      for (const r of resp.results) {
        resultsByIndex[r.index] = r;
        if (itemBatchId) itemBatchId[r.index] = resp.batchId;
      }
      idle.push(w);
      dispatch();
    });
    w.on('error', (err) => failAll(err));
    w.on('exit', (code) => {
      if (!aborted && !streamEnded && code !== 0) {
        failAll(new SnapshotError('git-failed'));
      }
    });
    workers.push(w);
    idle.push(w);
  }

  let curItems: SnapshotWorkerInputItem[] = [];
  let curChunks: Uint8Array[] = [];
  let curBytes = 0;
  const flushBatch = (): void => {
    if (curItems.length === 0 || aborted) return;
    const payload = new Uint8Array(curBytes);
    let cursor = 0;
    for (let i = 0; i < curChunks.length; i++) {
      const c = curChunks[i]!;
      if (c.byteLength > 0) {
        payload.set(c, cursor);
        cursor += c.byteLength;
      }
    }
    pendingBatches.push({
      batchId: nextBatchId++,
      mode,
      filesDir,
      payload,
      items: curItems,
    });
    curItems = [];
    curChunks = [];
    curBytes = 0;
    dispatch();
    if (streamRef && inFlight + pendingBatches.length >= maxInFlight) {
      streamRef.pause();
    }
  };

  let itemIdx = 0;
  try {
    await new Promise<void>((resolveStream, rejectStream) => {
      const child = spawn(git, gitArgs(root, ['cat-file', '--batch', '--buffer']), {
        env: gitEnv(root),
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      streamRef = child.stdout;
      let total = 0;
      const budget = limits.maxTotalBytes + kept.length * 128 + 1024;
      let failed = false;
      let idx = 0;
      let carry = EMPTY_BUF;
      let wantBytes = -1;
      let blobBuf = EMPTY_BUF;
      let blobPos = 0;
      const failError = (err: unknown): void => {
        if (failed) return;
        failed = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        rejectStream(err);
      };
      const fail = (code: SnapshotErrorCode): void => failError(new SnapshotError(code));
      const timer = setTimeout(() => fail('git-failed'), limits.timeoutMs);
      // A worker that fails ends the reading too. Without somebody who waits for it, and that is so when
      // git failed first and the workers are ended, its error would end the whole process.
      allDone.catch(failError);

      const pushBlob = (item: TreeEntry, slice: Uint8Array): void => {
        curItems.push({
          index: itemIdx++,
          path: item.path as string,
          oid: item.oid,
          byteOffset: curBytes,
          byteLength: slice.byteLength,
        });
        curChunks.push(slice);
        curBytes += slice.byteLength;
        if (curItems.length >= PARALLEL_BATCH_MAX_ITEMS || curBytes >= PARALLEL_BATCH_MAX_BYTES) {
          flushBatch();
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        if (failed || aborted) return;
        total += chunk.length;
        if (total > budget) {
          fail('too-large');
          return;
        }
        let buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        carry = EMPTY_BUF;
        while (buf.length > 0 && !failed && !aborted) {
          if (wantBytes < 0) {
            const nl = buf.indexOf(10);
            if (nl < 0) {
              if (buf.length > 256) return fail('git-failed');
              carry = Buffer.from(buf);
              return;
            }
            if (idx >= kept.length) return fail('git-failed');
            const [oid, type, size] = buf.subarray(0, nl).toString('latin1').split(' ');
            const length = Number(size);
            const item = kept[idx]!;
            if (
              oid !== item.oid ||
              type !== 'blob' ||
              length !== item.size ||
              length > limits.maxBlobBytes
            ) {
              return fail('git-failed');
            }
            wantBytes = length;
            buf = buf.subarray(nl + 1);
            if (buf.length >= wantBytes + 1 && buf[wantBytes] === 10) {
              const slice = buf.subarray(0, wantBytes);
              buf = buf.subarray(wantBytes + 1);
              wantBytes = -1;
              idx++;
              pushBlob(item, slice);
              continue;
            }
            blobBuf = length === 0 ? EMPTY_BUF : Buffer.allocUnsafe(length);
            blobPos = 0;
          }
          if (blobPos < wantBytes) {
            const take = Math.min(wantBytes - blobPos, buf.length);
            buf.copy(blobBuf, blobPos, 0, take);
            blobPos += take;
            buf = buf.subarray(take);
            if (blobPos < wantBytes) return;
          }
          if (buf.length === 0) return;
          if (buf[0] !== 10) return fail('git-failed');
          buf = buf.subarray(1);
          const item = kept[idx]!;
          const slice = blobBuf;
          blobBuf = EMPTY_BUF;
          wantBytes = -1;
          blobPos = 0;
          idx++;
          pushBlob(item, slice);
        }
      });
      child.on('error', () => fail('git-failed'));
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failed) return;
        if (code !== 0 || idx !== kept.length || wantBytes >= 0 || carry.length !== 0) {
          return fail('git-failed');
        }
        resolveStream();
      });
      child.stdin.on('error', () => fail('git-failed'));
      let writeIdx = 0;
      const pumpStdin = (): void => {
        while (writeIdx < kept.length && !failed) {
          const end = Math.min(kept.length, writeIdx + 1_024);
          let batch = '';
          for (let i = writeIdx; i < end; i++) batch += `${kept[i]!.oid}\n`;
          writeIdx = end;
          if (!child.stdin.write(batch)) {
            child.stdin.once('drain', pumpStdin);
            return;
          }
        }
        if (!failed) child.stdin.end();
      };
      pumpStdin();
    });
    flushBatch();
    streamEnded = true;
    maybeFinish();
    await allDone;
  } finally {
    await cleanupWorkers();
  }

  const files: ManifestFile[] = [];
  const extraDropped: { path: string; reason: string }[] = [];
  const packedSlices: Uint8Array[] | undefined = mode === 'packed' ? [] : undefined;
  for (let i = 0; i < kept.length; i++) {
    const r = resultsByIndex[i];
    if (!r) throw new SnapshotError('git-failed');
    if (r.kind === 'kept') {
      files.push({
        path: r.path,
        blob: r.blob,
        size: r.size,
        sha256: r.sha256,
        lines: r.lines,
        redactions: r.redactions,
      });
      if (packedSlices && batchOutputById && itemBatchId) {
        const bId = itemBatchId[i]!;
        const outBuf = batchOutputById.get(bId);
        if (!outBuf || r.outOffset === undefined || r.outLength === undefined) {
          throw new SnapshotError('git-failed');
        }
        packedSlices.push(outBuf.subarray(r.outOffset, r.outOffset + r.outLength));
      }
    } else if (r.kind === 'dropped') {
      extraDropped.push({ path: r.path, reason: r.reason });
    } else if (r.kind === 'apfs-collision') {
      extraDropped.push({ path: r.path, reason: 'collision' });
      const full = join(filesDir, ...r.path.split('/'));
      let earlier: string | null = null;
      try {
        earlier = relative(filesDir, realpathSync.native(full)).split('\\').join('/');
      } catch {
        earlier = null;
      }
      const index = earlier === null ? -1 : files.findIndex((f) => f.path === earlier);
      if (index >= 0) {
        const [removed] = files.splice(index, 1);
        unlinkSync(join(filesDir, ...(removed as ManifestFile).path.split('/')));
        extraDropped.push({ path: (removed as ManifestFile).path, reason: 'collision' });
      }
    }
  }
  return { files, extraDropped, ...(packedSlices ? { packedSlices } : {}) };
}

function makeDir(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SnapshotError('git-failed');
  }
}

function writeNew(path: string, data: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, data, null, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Whether every listed file is there with its size. A pack is checked by its reader. */
function filesInPlace(dir: string, manifest: Manifest): boolean {
  if (existsSync(join(dir, 'blobs.idx')) || existsSync(join(dir, 'blobs.pack'))) {
    return tryOpenPackedIndex(dir, manifest) !== null;
  }
  try {
    return manifest.files.every((f) => {
      const st = lstatSync(join(dir, 'files', ...f.path.split('/')));
      return st.isFile() && st.size === f.size;
    });
  } catch {
    return false;
  }
}

/** Copies kept for one repository, and how long one that was used is never deleted. */
const KEPT_COPIES = 3;
const IN_USE_MS = 30 * 60_000;

/**
 * Every commit that was asked about leaves a full copy. The last ones stay, because the next build starts
 * from them. An older one goes, with what was deleted from the code since, and is built again when needed.
 */
export function dropOldCopies(repoDir: string, used: string): void {
  const now = Date.now();
  try {
    // The time of the folder says when it was last used, also to another process.
    utimesSync(used, now / 1000, now / 1000);
    const others: { dir: string; at: number }[] = [];
    for (const name of readdirSync(repoDir)) {
      const dir = join(repoDir, name);
      // What a build left that was cut off.
      const cutOff = /^\.tmp-[0-9a-f]{16}$/.test(name);
      if (dir === used || (!cutOff && !FULL_COMMIT.test(name))) continue;
      const at = lstatSync(dir).mtimeMs;
      if (!cutOff) others.push({ dir, at });
      else if (now - at > IN_USE_MS) rmSync(dir, { recursive: true, force: true });
    }
    others.sort((a, b) => b.at - a.at);
    for (const { dir, at } of others.slice(KEPT_COPIES - 1)) {
      if (now - at > IN_USE_MS) rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // It is only space on the disk, and the next build tries again.
  }
}

function loadManifest(dir: string): Manifest | null {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;
    return manifest.schema === 1 && Array.isArray(manifest.files) ? manifest : null;
  } catch {
    return null;
  }
}

const MAX_INCREMENTAL_DIFF = 250;

interface DiffEntry {
  status: 'A' | 'M' | 'D' | 'T';
  newMode: string;
  newOid: string;
  path: string;
}

/** Git `base_name_compare` order: component-wise UTF-8 comparison with implicit `/` after folder names. */
export function gitTreeCompare(a: string, b: string): number {
  const pa = a.split('/');
  const pb = b.split('/');
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const sa = pa[i]!;
    const sb = pb[i]!;
    const dirA = i + 1 < pa.length;
    const dirB = i + 1 < pb.length;
    if (sa === sb && dirA === dirB) continue;
    const ba = Buffer.from(sa, 'utf8');
    const bb = Buffer.from(sb, 'utf8');
    const m = Math.min(ba.length, bb.length);
    for (let j = 0; j < m; j++) {
      const diff = ba[j]! - bb[j]!;
      if (diff !== 0) return diff;
    }
    const tailA = ba.length === m ? (dirA ? 0x2f : -1) : ba[m]!;
    const tailB = bb.length === m ? (dirB ? 0x2f : -1) : bb[m]!;
    if (tailA !== tailB) return tailA - tailB;
  }
  return pa.length - pb.length;
}

function findBaseSnapshots(
  repoDir: string,
  repoId: string,
  targetCommit: string,
  limits: SnapshotLimits,
): { commit: string; dir: string; filesDir: string; manifest: Manifest }[] {
  const candidates: {
    commit: string;
    dir: string;
    filesDir: string;
    manifest: Manifest;
    mtimeMs: number;
  }[] = [];
  let names: string[];
  try {
    names = readdirSync(repoDir);
  } catch {
    return [];
  }
  for (const name of names) {
    if (name === targetCommit || !FULL_COMMIT.test(name)) continue;
    const dir = join(repoDir, name);
    const filesDir = join(dir, 'files');
    try {
      const st = lstatSync(dir);
      const fst = lstatSync(filesDir);
      if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o700) continue;
      if (!fst.isDirectory() || fst.isSymbolicLink() || (fst.mode & 0o777) !== 0o700) continue;
      const manifest = loadManifest(dir);
      if (!manifest) continue;
      if (manifest.schema !== 1 || manifest.rulesVersion !== RULES_VERSION) continue;
      if (manifest.commit !== name || manifest.repoId !== repoId) continue;
      if (
        manifest.limits.maxBlobBytes !== limits.maxBlobBytes ||
        manifest.limits.maxEntries !== limits.maxEntries ||
        manifest.limits.maxTotalBytes !== limits.maxTotalBytes
      ) {
        continue;
      }
      if (manifest.dropped.some((d) => d.reason === 'collision' || d.reason === 'invalid-path'))
        continue;
      candidates.push({ commit: name, dir, filesDir, manifest, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore unreadable or half-written directories.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates
    .slice(0, 2)
    .map(({ commit, dir, filesDir, manifest }) => ({ commit, dir, filesDir, manifest }));
}

/** What differs from `baseCommit` in a commit, or in what an index file has staged. */
function parseDiffTree(
  git: string,
  repoRoot: string,
  baseCommit: string,
  after: string | { indexFile: string },
  maxDiffs: number,
  timeoutMs: number,
): Promise<DiffEntry[] | null> {
  const env = gitEnv(repoRoot);
  if (typeof after !== 'string') env.GIT_INDEX_FILE = after.indexFile;
  return new Promise((resolve) => {
    const child = spawn(
      git,
      gitArgs(repoRoot, [
        '-c',
        'diff.renames=false',
        ...(typeof after === 'string'
          ? ['diff-tree']
          : ['diff-index', '--cached', '--ita-invisible-in-index']),
        '-r',
        '-z',
        '--no-renames',
        '--full-index',
        '--abbrev=40',
        baseCommit,
        ...(typeof after === 'string' ? [after] : []),
      ]),
      { env, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const out: DiffEntry[] = [];
    let rest = Buffer.alloc(0);
    let pendingMeta: { newMode: string; newOid: string; status: 'A' | 'M' | 'D' | 'T' } | null =
      null;
    let done = false;
    const finish = (res: DiffEntry[] | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (res === null) child.kill('SIGKILL');
      resolve(res);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (done) return;
      let buf = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
      let cut = buf.indexOf(0);
      while (cut >= 0) {
        const field = buf.subarray(0, cut);
        buf = buf.subarray(cut + 1);
        if (pendingMeta === null) {
          const line = field.toString('latin1');
          if (!line.startsWith(':')) return finish(null);
          const parts = line.slice(1).split(/\s+/);
          const newMode = parts[1] ?? '';
          const newOid = parts[3] ?? '';
          const status = parts[4] ?? '';
          if (status !== 'A' && status !== 'M' && status !== 'D' && status !== 'T')
            return finish(null);
          pendingMeta = { newMode, newOid, status };
        } else {
          let path: string;
          try {
            path = decoder.decode(field);
          } catch {
            return finish(null);
          }
          out.push({ ...pendingMeta, path });
          pendingMeta = null;
          if (out.length > maxDiffs) return finish(null);
        }
        cut = buf.indexOf(0);
      }
      if (buf.length > 64 * 1024) return finish(null);
      rest = Buffer.from(buf);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (done) return;
      if (code !== 0 || pendingMeta !== null || rest.length !== 0) return finish(null);
      finish(out);
    });
  });
}

/** Queries git blob sizes in one `cat-file --batch-check` pass; optionally verifies each returned OID matches `specs[i]`. */
function batchCheckSizes(
  git: string,
  repoRoot: string,
  specs: readonly string[],
  timeoutMs: number,
  matchOid = false,
): Promise<number[] | null> {
  if (specs.length === 0) return Promise.resolve([]);
  if (specs.some((s) => s.length === 0 || s.includes('\n') || s.includes('\r')))
    return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(git, gitArgs(repoRoot, ['cat-file', '--batch-check']), {
      env: gitEnv(repoRoot),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const out: number[] = [];
    let rest = Buffer.alloc(0);
    let idx = 0;
    let done = false;
    const finish = (res: number[] | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (res === null) child.kill('SIGKILL');
      resolve(res);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (done) return;
      let buf = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
      let nl = buf.indexOf(10);
      while (nl >= 0) {
        const line = buf.subarray(0, nl).toString('latin1');
        buf = buf.subarray(nl + 1);
        const wantSpec = specs[idx];
        const [oid, type, sizeStr] = line.split(' ');
        const size = Number(sizeStr);
        const oidOk =
          wantSpec !== undefined && (matchOid ? oid === wantSpec : Boolean(oid && OID.test(oid)));
        if (!oidOk || type !== 'blob' || !Number.isFinite(size) || size < 0) {
          return finish(null);
        }
        out.push(size);
        idx++;
        nl = buf.indexOf(10);
      }
      if (buf.length > 4096) return finish(null);
      rest = Buffer.from(buf);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (done) return;
      if (code !== 0 || idx !== specs.length || rest.length !== 0) return finish(null);
      finish(out);
    });
    child.stdin.on('error', () => finish(null));
    child.stdin.end(specs.map((s) => `${s}\n`).join(''));
  });
}

async function batchCheckBlobs(
  git: string,
  repoRoot: string,
  oids: readonly string[],
  timeoutMs: number,
): Promise<Map<string, number> | null> {
  const sizes = await batchCheckSizes(git, repoRoot, oids, timeoutMs, true);
  if (!sizes) return null;
  const out = new Map<string, number>();
  for (let i = 0; i < oids.length; i++) out.set(oids[i]!, sizes[i]!);
  return out;
}

function cloneTreeCOW(srcDir: string, dstDir: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      '/bin/cp',
      ['-R', '-c', '-p', '-P', srcDir, dstDir],
      { timeout: timeoutMs, windowsHide: true },
      (error) => {
        resolve(!error);
      },
    );
  });
}

function verifyClonedTree(root: string, expectedFiles: number): boolean {
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      const st = statSync(dir);
      if ((st.mode & 0o777) !== 0o700) return false;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) return false;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        count++;
        if (count > expectedFiles) return false;
      } else {
        return false;
      }
    }
  }
  return count === expectedFiles;
}

function pruneEmptyAncestors(filesDir: string, relPath: string): void {
  let cur = dirname(join(filesDir, ...relPath.split('/')));
  while (cur !== filesDir && cur.startsWith(`${filesDir}/`)) {
    try {
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

async function tryBuildIncremental(opts: {
  git: string;
  root: string;
  repoDir: string;
  finalDir: string;
  repoId: string;
  commit: string;
  limits: SnapshotLimits;
}): Promise<BuiltSnapshot | null> {
  const { git, root, repoDir, finalDir, repoId, commit, limits } = opts;
  const bases = findBaseSnapshots(repoDir, repoId, commit, limits);
  if (bases.length === 0) return null;

  for (const base of bases) {
    const diffs = await parseDiffTree(
      git,
      root,
      base.commit,
      commit,
      MAX_INCREMENTAL_DIFF,
      limits.timeoutMs,
    );
    if (!diffs) continue;

    const refPaths = new Set(base.manifest.files.map((f) => f.path));
    const keptMap = new Map<string, ManifestFile>(base.manifest.files.map((f) => [f.path, f]));
    const droppedMap = new Map<string, string>(
      base.manifest.dropped.map((d) => [d.path, d.reason]),
    );
    const ids = idsAfter(base.manifest, diffs);
    const unlinkSet = new Set<string>();
    const rawCandidates: { path: string; oid: string }[] = [];

    for (const d of diffs) {
      droppedMap.delete(d.path);
      if (keptMap.has(d.path)) {
        unlinkSet.add(d.path);
        keptMap.delete(d.path);
      }
      if (d.status === 'D') continue;
      if (d.newMode === '120000') {
        droppedMap.set(d.path, 'symlink');
      } else if (d.newMode === '160000') {
        droppedMap.set(d.path, 'submodule');
      } else if ((d.newMode !== '100644' && d.newMode !== '100755') || !OID.test(d.newOid)) {
        droppedMap.set(d.path, 'unsupported-entry');
      } else {
        const reason = excludeReason(d.path);
        if (reason) droppedMap.set(d.path, reason);
        else rawCandidates.push({ path: d.path, oid: d.newOid });
      }
    }

    const redactedKeptOids: string[] = [];
    for (const f of keptMap.values()) if (f.redactions.length > 0) redactedKeptOids.push(f.blob);
    const uniqOids = [...new Set([...rawCandidates.map((c) => c.oid), ...redactedKeptOids])];
    const sizes = await batchCheckBlobs(git, root, uniqOids, limits.timeoutMs);
    if (!sizes) continue;

    const toStream: { path: string; oid: string; size: number }[] = [];
    for (const c of rawCandidates) {
      const size = sizes.get(c.oid);
      if (size === undefined) {
        toStream.length = -1;
        break;
      }
      if (size > limits.maxBlobBytes) {
        droppedMap.set(c.path, 'too-large');
      } else {
        toStream.push({ path: c.path, oid: c.oid, size });
      }
    }
    if (toStream.length < 0) continue;

    const survivingStreamDropped = Array.from(droppedMap.entries())
      .filter(([, r]) => r === 'binary' || r === 'not-text' || r === 'lone-carriage-return')
      .map(([p]) => p);
    const totalCandidates = keptMap.size + survivingStreamDropped.length + toStream.length;
    if (totalCandidates > Math.floor(limits.maxEntries * 0.9)) return null;
    const hasNewPaths = toStream.some((t) => !refPaths.has(t.path));
    if (hasNewPaths) {
      const allCandidatePaths = [
        ...keptMap.keys(),
        ...survivingStreamDropped,
        ...toStream.map((t) => t.path),
      ];
      if (collisions(allCandidatePaths).size > 0) return null;
    }

    if (survivingStreamDropped.length > 2_000) continue;
    const droppedSizes = await batchCheckSizes(
      git,
      root,
      survivingStreamDropped.map((p) => `${commit}:${p}`),
      limits.timeoutMs,
    );
    if (!droppedSizes) continue;

    // Conservative byte check: fall back to cold listTree if near maxTotalBytes (count raw sizes before drops/redaction).
    let estBytes = droppedSizes.reduce((sum, n) => sum + n, 0);
    for (const f of keptMap.values())
      estBytes += f.redactions.length > 0 ? (sizes.get(f.blob) ?? f.size) : f.size;
    for (const t of toStream) estBytes += t.size;
    if (estBytes > Math.floor(limits.maxTotalBytes * 0.9)) return null;

    const tempDir = join(repoDir, `.tmp-${randomBytes(8).toString('hex')}`);
    makeDir(tempDir);
    try {
      const filesDir = join(tempDir, 'files');
      const cloned = await cloneTreeCOW(base.filesDir, filesDir, limits.timeoutMs);
      if (!cloned || !verifyClonedTree(filesDir, base.manifest.files.length)) {
        rmSync(tempDir, { recursive: true, force: true });
        return null;
      }
      for (const path of unlinkSet) {
        const full = join(filesDir, ...path.split('/'));
        unlinkSync(full);
        pruneEmptyAncestors(filesDir, path);
      }
      let apfsCollision = false;
      if (toStream.length > 0) {
        await streamBlobs(git, root, toStream, limits, (entry, bytes) => {
          const path = entry.path;
          if (bytes.subarray(0, 8000).includes(0)) {
            droppedMap.set(path, 'binary');
            return;
          }
          let text: string;
          try {
            text = decoder.decode(bytes);
          } catch {
            droppedMap.set(path, 'not-text');
            return;
          }
          if (/\r(?!\n)/.test(text)) {
            droppedMap.set(path, 'lone-carriage-return');
            return;
          }
          const { text: clean, redactions } = redactFile(text, { data: isDataFile(path) });
          const parts = path.split('/');
          const full = join(filesDir, ...parts);
          try {
            for (let i = 1; i < parts.length; i++) makeDir(join(filesDir, ...parts.slice(0, i)));
            writeNew(full, clean);
          } catch (error) {
            if (
              !(error instanceof SnapshotError) &&
              (error as NodeJS.ErrnoException).code !== 'EEXIST'
            )
              throw error;
            apfsCollision = true;
            return;
          }
          keptMap.set(path, {
            path,
            blob: entry.oid,
            size: Buffer.byteLength(clean),
            sha256: createHash('sha256').update(clean, 'utf8').digest('hex'),
            lines: lineCount(clean),
            redactions,
          });
        });
      }
      if (apfsCollision) {
        rmSync(tempDir, { recursive: true, force: true });
        return null;
      }
      const files = [...keptMap.values()].sort((a, b) => gitTreeCompare(a.path, b.path));
      const dropped = droppedList(droppedMap, ids);
      const manifest: Manifest = {
        schema: 1,
        rulesVersion: RULES_VERSION,
        git: gitVersion(),
        repoId,
        commit,
        files,
        dropped,
        limits,
      };
      writeNew(join(tempDir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
      const existing = loadManifest(finalDir);
      if (existing) rmSync(finalDir, { recursive: true, force: true });
      try {
        renameSync(tempDir, finalDir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const raced = loadManifest(finalDir);
        if ((code === 'ENOTEMPTY' || code === 'EEXIST') && raced) {
          rmSync(tempDir, { recursive: true, force: true });
          return {
            commit,
            dir: finalDir,
            filesDir: join(finalDir, 'files'),
            manifest: raced,
            reused: true,
          };
        }
        throw error;
      }
      return { commit, dir: finalDir, filesDir: join(finalDir, 'files'), manifest, reused: false };
    } catch {
      rmSync(tempDir, { recursive: true, force: true });
      return null;
    }
  }
  return null;
}

export async function buildSnapshot(options: BuildOptions): Promise<BuiltSnapshot> {
  const built = await buildOrReuse(options);
  dropOldCopies(dirname(built.dir), built.dir);
  return built;
}

async function buildOrReuse(options: BuildOptions): Promise<BuiltSnapshot> {
  const limits: SnapshotLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const { repoRoot, snapshotsRoot, repoId } = options;
  if (!REPO_ID.test(repoId)) throw new SnapshotError('invalid-repo-id');
  if (options.commit !== undefined && !COMMIT_ARG.test(options.commit))
    throw new SnapshotError('invalid-commit');
  const git = options.git ?? gitProgram(repoRoot);
  // The folder must still be the top of its own repository (checked again here, not only at
  // registration): an empty or broken `.git` would hand discovery to a parent repository, and a
  // forged `.git` file would point at an unrelated one.
  let root: string;
  try {
    root = realpathSync.native(repoRoot);
  } catch {
    throw new SnapshotError('not-a-repository');
  }
  const rev = `${options.commit ?? 'HEAD'}^{commit}`;
  const [repoCheck, promisor, parsed] = await Promise.all([
    checkRepoRootAsync(root),
    runGit(
      git,
      root,
      ['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$'],
      limits.timeoutMs,
    ),
    runGit(
      git,
      root,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', rev],
      limits.timeoutMs,
    ),
  ]);
  if (repoCheck !== 'ok') throw new SnapshotError('not-a-repository');
  if (promisor.code === 0 && promisor.stdout.length > 0) throw new SnapshotError('partial-clone');
  const commit = parsed.stdout.toString('latin1').trim();
  if (parsed.code !== 0 || !FULL_COMMIT.test(commit))
    throw new SnapshotError(options.commit ? 'no-commit' : 'no-commit-yet');

  ensurePrivateDir(snapshotsRoot);
  const repoDir = join(snapshotsRoot, repoId);
  ensurePrivateDir(repoDir);
  const finalDir = join(repoDir, commit);
  const existing = loadManifest(finalDir);
  if (
    existing &&
    existing.commit === commit &&
    existing.rulesVersion === RULES_VERSION &&
    filesInPlace(finalDir, existing)
  ) {
    return {
      commit,
      dir: finalDir,
      filesDir: join(finalDir, 'files'),
      manifest: existing,
      reused: true,
    };
  }

  const incremental = await tryBuildIncremental({
    git,
    root,
    repoDir,
    finalDir,
    repoId,
    commit,
    limits,
  });
  if (incremental) return incremental;

  // Dropped entries count too, up to a multiple of the cap, so the listing itself stays bounded.
  const listing = await listTree(git, root, commit, limits.maxEntries * 4, limits.timeoutMs);

  const dropped: { path: string; reason: string }[] = [];
  const candidates: TreeEntry[] = [];
  for (const entry of listing) {
    const shown = entry.path ?? `(name is not UTF-8, object ${entry.oid})`;
    if (entry.path === null) dropped.push({ path: shown, reason: 'invalid-path' });
    else if (entry.mode === '120000') dropped.push({ path: shown, reason: 'symlink' });
    else if (entry.mode === '160000') dropped.push({ path: shown, reason: 'submodule' });
    else if (
      (entry.mode !== '100644' && entry.mode !== '100755') ||
      entry.type !== 'blob' ||
      !OID.test(entry.oid)
    ) {
      dropped.push({ path: shown, reason: 'unsupported-entry' });
    } else {
      const reason = excludeReason(entry.path);
      if (reason) dropped.push({ path: shown, reason });
      else if (entry.size > limits.maxBlobBytes) dropped.push({ path: shown, reason: 'too-large' });
      else candidates.push(entry);
    }
  }
  if (candidates.length > limits.maxEntries) throw new SnapshotError('too-many-files');
  if (candidates.reduce((sum, e) => sum + e.size, 0) > limits.maxTotalBytes)
    throw new SnapshotError('too-large');

  const collided = collisions(candidates.map((e) => e.path as string));
  const kept = candidates.filter((e) => {
    if (!collided.has(e.path as string)) return true;
    dropped.push({ path: e.path as string, reason: 'collision' });
    return false;
  });

  const tempDir = join(repoDir, `.tmp-${randomBytes(8).toString('hex')}`);
  makeDir(tempDir);
  try {
    const storageMode: 'files' | 'packed' =
      options.storage === 'packed'
        ? 'packed'
        : options.storage === 'files'
          ? 'files'
          : kept.length >= PACKED_SNAPSHOT_MIN_FILES
            ? 'packed'
            : 'files';
    const filesDir = join(tempDir, 'files');
    if (storageMode === 'files') makeDir(filesDir);
    let files: ManifestFile[] = [];
    let packedSlices: Uint8Array[] | undefined = storageMode === 'packed' ? [] : undefined;
    const useParallel =
      options.parallel !== false &&
      kept.length >= PARALLEL_SNAPSHOT_MIN_FILES &&
      SNAPSHOT_WORKER_PATH !== null;
    if (useParallel && SNAPSHOT_WORKER_PATH) {
      const parallelRes = await materializeParallelSnapshot(
        git,
        root,
        kept,
        filesDir,
        limits,
        SNAPSHOT_WORKER_PATH,
        storageMode,
      );
      files = parallelRes.files;
      packedSlices = parallelRes.packedSlices;
      for (const d of parallelRes.extraDropped) dropped.push(d);
    } else {
      const createdDirs = new Set<string>([filesDir]);
      await streamBlobs(git, root, kept, limits, (entry, bytes) => {
        const path = entry.path as string;
        if (bytes.subarray(0, 8000).includes(0)) {
          dropped.push({ path, reason: 'binary' });
          return;
        }
        let text: string;
        try {
          text = decoder.decode(bytes);
        } catch {
          dropped.push({ path, reason: 'not-text' });
          return;
        }
        if (bytes.includes(13) && /\r(?!\n)/.test(text)) {
          dropped.push({ path, reason: 'lone-carriage-return' });
          return;
        }
        const { text: clean, redactions } = redactFile(text, { data: isDataFile(path) });
        const unchanged = redactions.length === 0 && clean === text;
        const writePayload = unchanged ? bytes : Buffer.from(clean, 'utf8');
        if (storageMode === 'packed') {
          packedSlices!.push(Buffer.from(writePayload));
        } else {
          const parts = path.split('/');
          const full = join(filesDir, ...parts);
          try {
            for (let i = 1; i < parts.length; i++) {
              makeDirCached(join(filesDir, ...parts.slice(0, i)), createdDirs);
            }
            writeNewBytes(full, writePayload);
          } catch (error) {
            // Names that APFS folds together beyond what collisionKey caught: drop both, never abort.
            if (
              !(error instanceof SnapshotError) &&
              (error as NodeJS.ErrnoException).code !== 'EEXIST'
            )
              throw error;
            dropped.push({ path, reason: 'collision' });
            let earlier: string | null = null;
            try {
              earlier = relative(filesDir, realpathSync.native(full)).split('\\').join('/');
            } catch {
              earlier = null;
            }
            const index = earlier === null ? -1 : files.findIndex((f) => f.path === earlier);
            if (index >= 0) {
              const [removed] = files.splice(index, 1);
              unlinkSync(join(filesDir, ...(removed as ManifestFile).path.split('/')));
              dropped.push({ path: (removed as ManifestFile).path, reason: 'collision' });
            }
            return;
          }
        }
        files.push({
          path,
          blob: entry.oid,
          size: writePayload.byteLength,
          sha256: createHash('sha256').update(writePayload).digest('hex'),
          lines: unchanged ? countBufferLines(bytes) : lineCount(clean),
          redactions,
        });
      });
    }
    if (storageMode === 'packed') {
      writePackedSnapshotStore(tempDir, packedSlices ?? []);
    }
    const ids = new Map(listing.map((e) => [e.path, e.oid]));
    const manifest: Manifest = {
      schema: 1,
      rulesVersion: RULES_VERSION,
      git: gitVersion(),
      repoId,
      commit,
      files,
      dropped: droppedList(
        dropped.map((d) => [d.path, d.reason]),
        ids,
      ),
      limits,
    };
    writeNew(join(tempDir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
    // A snapshot of this commit built under older rules, or one that lost files, is replaced.
    if (existing || !loadManifest(finalDir)) rmSync(finalDir, { recursive: true, force: true });
    try {
      renameSync(tempDir, finalDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const raced = loadManifest(finalDir);
      if ((code === 'ENOTEMPTY' || code === 'EEXIST') && raced) {
        rmSync(tempDir, { recursive: true, force: true });
        return {
          commit,
          dir: finalDir,
          filesDir: join(finalDir, 'files'),
          manifest: raced,
          reused: true,
        };
      }
      throw error;
    }
    return { commit, dir: finalDir, filesDir: join(finalDir, 'files'), manifest, reused: false };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export interface SnapshotFile {
  text: string;
  sha256: string;
  lines: number;
}

export interface OpenSnapshot {
  commit: string;
  dir: string;
  filesDir: string;
  manifest: Manifest;
  /**
   * The file at exactly this manifest path, or null. Never joins an unlisted path. Throws when a listed
   * file is not there any more: no answer may be made from it as if the file were empty.
   */
  read(path: string): SnapshotFile | null;
}

/**
 * Reads a built snapshot. `read` looks the path up in the manifest first and only then opens it,
 * so a cited `../x`, an absolute path or a dropped file is never opened; a file whose bytes no
 * longer match the manifest is refused.
 */
export function openSnapshot(dir: string): OpenSnapshot {
  const manifest = loadManifest(dir);
  if (!manifest) throw new SnapshotError('git-failed');
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  const filesDir = join(dir, 'files');
  const hasPackFiles = existsSync(join(dir, 'blobs.idx')) || existsSync(join(dir, 'blobs.pack'));
  const packed = hasPackFiles ? tryOpenPackedIndex(dir, manifest) : null;
  if (hasPackFiles && !packed) {
    // Packed store exists on disk but failed integrity / symlink / mode checks: fail closed.
    return {
      commit: manifest.commit,
      dir,
      filesDir,
      manifest,
      read(): SnapshotFile | null {
        return null;
      },
    };
  }
  if (packed) {
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let cachedPack: {
      buf: Buffer;
      size: number;
      mtimeMs: number;
      ino: number;
      verified: Map<string, SnapshotFile>;
      verifiedBytes: number;
    } | null = null;
    const MAX_VERIFIED_PACK_CACHE_BYTES = 24 * 1024 * 1024;
    const readPackedSlice = (
      offset: number,
      length: number,
    ): { bytes: Buffer; pack: typeof cachedPack } | null => {
      try {
        const st = lstatSync(packed.packPath);
        if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) return null;
        if (offset + length > st.size) return null;
        if (st.size <= PACKED_MEM_CACHE_MAX_BYTES) {
          if (
            !cachedPack ||
            cachedPack.size !== st.size ||
            cachedPack.mtimeMs !== st.mtimeMs ||
            cachedPack.ino !== st.ino
          ) {
            const fd = openSync(packed.packPath, openFlags);
            try {
              const fst = fstatSync(fd);
              if (!fst.isFile() || (fst.mode & 0o077) !== 0) return null;
              const buf = readFileSync(fd);
              const digest = createHash('sha256').update(buf).digest();
              if (!timingSafeEqual(digest, packed.packSha256)) {
                cachedPack = null;
                return null;
              }
              cachedPack = {
                buf,
                size: fst.size,
                mtimeMs: fst.mtimeMs,
                ino: fst.ino,
                verified: new Map(),
                verifiedBytes: 0,
              };
            } finally {
              closeSync(fd);
            }
          }
          return { bytes: cachedPack.buf.subarray(offset, offset + length), pack: cachedPack };
        }
        const fd = openSync(packed.packPath, openFlags);
        try {
          const fst = fstatSync(fd);
          if (!fst.isFile() || (fst.mode & 0o077) !== 0 || offset + length > fst.size) return null;
          const out = Buffer.allocUnsafe(length);
          let pos = 0;
          while (pos < length) {
            const n = readSync(fd, out, pos, length - pos, offset + pos);
            if (n <= 0) return null;
            pos += n;
          }
          return { bytes: out, pack: null };
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new SnapshotError('copy-gone');
        return null;
      }
    };
    return {
      commit: manifest.commit,
      dir,
      filesDir,
      manifest,
      read(path: string): SnapshotFile | null {
        const entry = typeof path === 'string' ? byPath.get(path) : undefined;
        if (!entry) return null;
        const loc = packed.offsets.get(entry.path);
        if (!loc) return null;
        const slice = readPackedSlice(loc.offset, loc.length);
        if (!slice) return null;
        if (slice.pack) {
          const hit = slice.pack.verified.get(entry.path);
          if (hit) return hit;
        }
        const sha256 = createHash('sha256').update(slice.bytes).digest('hex');
        if (sha256 !== entry.sha256) return null;
        const file: SnapshotFile = {
          text: slice.bytes.toString('utf8'),
          sha256,
          lines: entry.lines,
        };
        if (
          slice.pack &&
          slice.pack.verifiedBytes + slice.bytes.length <= MAX_VERIFIED_PACK_CACHE_BYTES
        ) {
          slice.pack.verified.set(entry.path, file);
          slice.pack.verifiedBytes += slice.bytes.length;
        }
        return file;
      },
    };
  }
  const verifiedFiles = new Map<
    string,
    { file: SnapshotFile; mtimeMs: number; size: number; ino: number }
  >();
  let verifiedFilesBytes = 0;
  const MAX_VERIFIED_FILES_BYTES = 24 * 1024 * 1024;
  return {
    commit: manifest.commit,
    dir,
    filesDir,
    manifest,
    read(path: string): SnapshotFile | null {
      const entry = typeof path === 'string' ? byPath.get(path) : undefined;
      if (!entry || excludeReason(entry.path) === 'invalid-path') return null;
      const full = join(filesDir, ...entry.path.split('/'));
      try {
        const stat = lstatSync(full);
        if (!stat.isFile()) return null;
        const cached = verifiedFiles.get(entry.path);
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size &&
          cached.ino === stat.ino
        ) {
          return cached.file;
        }
        const bytes = readFileSync(full);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        if (sha256 !== entry.sha256) return null;
        const file: SnapshotFile = { text: bytes.toString('utf8'), sha256, lines: entry.lines };
        if (verifiedFilesBytes + bytes.length <= MAX_VERIFIED_FILES_BYTES) {
          verifiedFiles.set(entry.path, {
            file,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            ino: stat.ino,
          });
          verifiedFilesBytes += bytes.length;
        }
        return file;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new SnapshotError('copy-gone');
        return null;
      }
    },
  };
}

/** What the files of a repository call and offer, kept from one commit to the next beside its snapshots. */
export const LINK_BLOB_CACHE_FILENAME = 'links-blobs.slix';

/** Deletes every snapshot of one repository, and what earlier versions stored about it beside others. */
export function removeSnapshots(snapshotsRoot: string, repoId: string): void {
  if (!REPO_ID.test(repoId)) throw new SnapshotError('invalid-repo-id');
  if (!existsSync(snapshotsRoot)) return;
  removeTree(
    join(snapshotsRoot, repoId),
    // Up to 0.10.1 this file held names and addresses of every repository the program had read. It
    // only saves time, and is made again.
    ...readdirSync(snapshotsRoot)
      .filter((other) => REPO_ID.test(other) && other !== repoId)
      .map((other) => join(snapshotsRoot, other, LINK_BLOB_CACHE_FILENAME)),
  );
}

const MAX_DELTA_SNAPSHOT_DIFF = 2_000;

export interface DeltaSnapshotOptions {
  repoRoot: string;
  referenceSnapshot: OpenSnapshot;
  /** Target commit SHA prefix (7 to 40 lowercase hex chars). */
  commit: string;
  /**
   * Optional snapshot store root (`snapshotsRoot/<repoId>/<commit>`). When a verified snapshot
   * for the target commit already exists on disk with matching `rulesVersion`, it is opened
   * fail-closed via `openSnapshot` instead of re-streaming and re-redacting blobs from git.
   */
  snapshotsRoot?: string;
  limits?: Partial<SnapshotLimits>;
  git?: string;
}

/**
 * Builds a pure in-memory redacted delta `OpenSnapshot` for `commit` on top of an existing verified
 * `referenceSnapshot` by fetching and redacting ONLY the blobs changed in `git diff-tree`.
 *
 * Security & parity invariants:
 * - Enforces `checkRepoRoot`, partial-clone refusal, `excludeReason`, `collisionKey`, binary/UTF-8/CR
 *   filtering, `redact`, and snapshot byte/entry limits identically to `buildSnapshot`.
 * - Never mutates `referenceSnapshot` and writes zero files to disk.
 * - Returns `null` when the diff exceeds incremental caps or hits a collision/limit boundary so
 *   callers can fall back seamlessly to full `buildSnapshot`.
 */
/**
 * Single-pass `git cat-file --batch --buffer` blob streamer for `buildDeltaSnapshot`.
 * Eliminates the extra `info` round-trip while strictly enforcing `maxBlobBytes` (skipping blobs
 * up to 16 MB as `too-large` without allocating, and aborting immediately on larger bombs) and
 * `maxTotalBytes`.
 */
const MAX_SKIPPABLE_OVERSIZED_BLOB = 16 * 1024 * 1024;

function streamDeltaBlobs(
  git: string,
  repoRoot: string,
  candidates: readonly { path: string; oid: string }[],
  limits: SnapshotLimits,
  onOversized: (item: { path: string; oid: string }) => void,
  onBlob: (item: { path: string; oid: string; size: number }, bytes: Buffer) => void,
): Promise<'ok' | 'reject' | 'unsupported'> {
  if (candidates.length === 0) return Promise.resolve('ok');
  return new Promise((resolve) => {
    const child = spawn(git, gitArgs(repoRoot, ['cat-file', '--batch']), {
      env: gitEnv(repoRoot),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let idx = 0;
    let total = 0;
    const budget = limits.maxTotalBytes + candidates.length * 128 + 1024;
    let carry = EMPTY_BUF;
    let wantBytes = -1;
    let skipping = false;
    let skipLeft = 0;
    let blobBuf = EMPTY_BUF;
    let blobPos = 0;
    let done = false;
    let closed = false;
    let closeCode: number | null = null;
    let draining = false;
    const pending: Array<{ item: { path: string; oid: string; size: number }; bytes: Buffer }> = [];
    let pendingHead = 0;

    const finish = (outcome: 'ok' | 'reject' | 'unsupported'): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pending.length = 0;
      if (outcome !== 'ok') child.kill('SIGKILL');
      resolve(outcome);
    };
    const timer = setTimeout(() => finish('unsupported'), limits.timeoutMs);

    // Yield every ~2 ms while git is still writing so pipe reads stay non-blocking and
    // git blob inflation overlaps with JS redaction/hashing across cores.
    const drainPending = (): void => {
      draining = false;
      if (done) return;
      const sliceStart = performance.now();
      while (pendingHead < pending.length) {
        const entry = pending[pendingHead++]!;
        try {
          onBlob(entry.item, entry.bytes);
        } catch {
          finish('reject');
          return;
        }
        if (!closed && performance.now() - sliceStart >= 2) {
          if (pendingHead > 64) {
            pending.splice(0, pendingHead);
            pendingHead = 0;
          }
          draining = true;
          setImmediate(drainPending);
          return;
        }
      }
      pending.length = 0;
      pendingHead = 0;
      if (closed) {
        if (
          closeCode !== 0 ||
          idx !== candidates.length ||
          wantBytes >= 0 ||
          skipping ||
          carry.length !== 0
        ) {
          finish('unsupported');
          return;
        }
        finish('ok');
      }
    };

    const scheduleDrain = (): void => {
      if (!draining && pendingHead < pending.length && !done) {
        draining = true;
        setImmediate(drainPending);
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > budget) return finish('reject');
      let buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      carry = EMPTY_BUF;
      while (buf.length > 0 && !done) {
        if (wantBytes < 0 && !skipping) {
          const nl = buf.indexOf(10);
          if (nl < 0) {
            if (buf.length > 256) return finish('unsupported');
            carry = Buffer.from(buf);
            return;
          }
          if (idx >= candidates.length) return finish('unsupported');
          const [oid, type, sizeStr] = buf.subarray(0, nl).toString('latin1').split(' ');
          const length = Number(sizeStr);
          const item = candidates[idx]!;
          if (oid !== item.oid || type !== 'blob' || !Number.isFinite(length) || length < 0) {
            finish('unsupported');
            return;
          }
          buf = buf.subarray(nl + 1);
          if (length > limits.maxBlobBytes) {
            if (length > MAX_SKIPPABLE_OVERSIZED_BLOB) return finish('reject');
            skipping = true;
            skipLeft = length;
          } else if (buf.length >= length + 1 && buf[length] === 10) {
            const finished = length === 0 ? EMPTY_BUF : Buffer.from(buf.subarray(0, length));
            buf = buf.subarray(length + 1);
            idx++;
            pending.push({
              item: { path: item.path, oid: item.oid, size: length },
              bytes: finished,
            });
            continue;
          } else {
            wantBytes = length;
            blobBuf = length === 0 ? EMPTY_BUF : Buffer.allocUnsafe(length);
            blobPos = 0;
          }
        }
        if (skipping) {
          if (skipLeft > 0) {
            const drop = Math.min(skipLeft, buf.length);
            skipLeft -= drop;
            buf = buf.subarray(drop);
            if (skipLeft > 0) return;
          }
          if (buf.length === 0) return;
          if (buf[0] !== 10) return finish('unsupported');
          buf = buf.subarray(1);
          const item = candidates[idx]!;
          skipping = false;
          idx++;
          onOversized(item);
          continue;
        }
        if (blobPos < wantBytes) {
          const take = Math.min(wantBytes - blobPos, buf.length);
          buf.copy(blobBuf, blobPos, 0, take);
          blobPos += take;
          buf = buf.subarray(take);
          if (blobPos < wantBytes) return;
        }
        if (buf.length === 0) return;
        if (buf[0] !== 10) return finish('unsupported');
        buf = buf.subarray(1);
        const item = candidates[idx]!;
        const finished = blobBuf;
        const size = wantBytes;
        blobBuf = EMPTY_BUF;
        wantBytes = -1;
        blobPos = 0;
        idx++;
        pending.push({ item: { path: item.path, oid: item.oid, size }, bytes: finished });
      }
      scheduleDrain();
    });
    child.on('error', () => finish('unsupported'));
    child.on('close', (code) => {
      if (done) return;
      closed = true;
      closeCode = code;
      if (!draining) drainPending();
    });
    child.stdin.on('error', () => finish('unsupported'));
    let cmd = '';
    for (let i = 0; i < candidates.length; i++) cmd += `${candidates[i]!.oid}\n`;
    child.stdin.end(cmd);
  });
}

/**
 * Fast collision check for an already-collision-free base set plus a small set of new paths.
 * Falls back to full `collisions()` if any path is non-ASCII or if an ASCII lowercase key collides.
 */
function hasCollisionWithNewPaths(
  existingPaths: Iterable<string>,
  newPaths: readonly string[],
): boolean {
  const isAscii = (s: string): boolean => {
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return false;
    return true;
  };
  for (const p of newPaths) {
    if (!isAscii(p)) return true;
  }
  const lowerFiles = new Set<string>();
  const lowerDirs = new Map<string, string>();
  const addPath = (p: string): boolean => {
    if (!isAscii(p)) return true;
    const lp = p.toLowerCase();
    if (lowerFiles.has(lp) || lowerDirs.has(lp)) return true;
    lowerFiles.add(lp);
    let slash = p.indexOf('/');
    while (slash > 0) {
      const dir = p.slice(0, slash);
      const ldir = lp.slice(0, slash);
      if (lowerFiles.has(ldir)) return true;
      const prev = lowerDirs.get(ldir);
      if (prev !== undefined && prev !== dir) return true;
      if (prev === undefined) lowerDirs.set(ldir, dir);
      slash = p.indexOf('/', slash + 1);
    }
    return false;
  };
  for (const p of existingPaths) {
    if (addPath(p)) return true;
  }
  for (const p of newPaths) {
    if (addPath(p)) return true;
  }
  return false;
}

function countBufferLines(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  let breaks = 0;
  let pos = 0;
  while (pos < bytes.length) {
    const nl = bytes.indexOf(10, pos);
    if (nl < 0) break;
    breaks++;
    pos = nl + 1;
  }
  return bytes[bytes.length - 1] === 10 ? breaks : breaks + 1;
}

/**
 * Fast fail-closed partial-clone config check for regular `.git` directories.
 * Reads `<root>/.git/config` via `O_NOFOLLOW` when `.git` is a regular directory and no
 * `[include]`/`[includeIf]` directive is present; falls back to `git config` in all other cases.
 */
async function isPartialCloneRepo(git: string, root: string, timeoutMs: number): Promise<boolean> {
  try {
    const dotGit = lstatSync(join(root, '.git'));
    if (!dotGit.isSymbolicLink() && dotGit.isDirectory()) {
      const cfgPath = join(root, '.git', 'config');
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      const fd = openSync(cfgPath, openFlags);
      try {
        const st = fstatSync(fd);
        if (st.isFile() && st.size <= 256 * 1024) {
          const text = readFileSync(fd, 'utf8');
          if (!/^\s*\[include(?:if)?\b/im.test(text)) {
            if (/^\s*(?:partialclone|promisor)\s*=/im.test(text)) return true;
            return false;
          }
        }
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    // Fall back to `git config` for worktrees, missing/unreadable config, or symlinks.
  }
  const promisor = await runGit(
    git,
    root,
    ['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$'],
    timeoutMs,
  );
  return promisor.code === 0 && promisor.stdout.length > 0;
}

export async function buildDeltaSnapshot(
  options: DeltaSnapshotOptions,
): Promise<OpenSnapshot | null> {
  return deltaSnapshot(options);
}

/**
 * The same for what is staged in `indexFile`, on top of the snapshot of HEAD: what `git commit` is
 * about to record. It reads the index and the objects, never the files of the folder, and writes
 * nothing. `commit` is then a made-up id, which no object of the repository has.
 */
export async function buildStagedSnapshot(
  options: Omit<DeltaSnapshotOptions, 'commit' | 'snapshotsRoot'> & { indexFile: string },
): Promise<OpenSnapshot | null> {
  const { indexFile, ...rest } = options;
  return deltaSnapshot({ ...rest, commit: options.referenceSnapshot.commit }, indexFile);
}

async function deltaSnapshot(
  options: DeltaSnapshotOptions,
  indexFile?: string,
): Promise<OpenSnapshot | null> {
  const limits: SnapshotLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const { repoRoot, referenceSnapshot } = options;
  if (!COMMIT_ARG.test(options.commit)) throw new SnapshotError('invalid-commit');
  const git = options.git ?? gitProgram(repoRoot);

  let root: string;
  try {
    root = realpathSync.native(repoRoot);
  } catch {
    throw new SnapshotError('not-a-repository');
  }
  if (referenceSnapshot.manifest.rulesVersion !== RULES_VERSION) return null;

  const rev = `${options.commit}^{commit}`;
  let fastDotGitOk = false;
  try {
    const dg = lstatSync(join(root, '.git'));
    if (!dg.isSymbolicLink() && dg.isDirectory()) {
      const headSt = lstatSync(join(root, '.git', 'HEAD'));
      const objSt = lstatSync(join(root, '.git', 'objects'));
      if (
        !headSt.isSymbolicLink() &&
        headSt.isFile() &&
        !objSt.isSymbolicLink() &&
        objSt.isDirectory()
      ) {
        fastDotGitOk = true;
      }
    }
  } catch {
    fastDotGitOk = false;
  }
  const needRevParse = !FULL_COMMIT.test(options.commit);
  // Fast fail-closed reuse of an already-materialized verified snapshot when `snapshotsRoot` is supplied.
  if (!needRevParse && options.snapshotsRoot && REPO_ID.test(referenceSnapshot.manifest.repoId)) {
    const existingDir = join(
      options.snapshotsRoot,
      referenceSnapshot.manifest.repoId,
      options.commit,
    );
    if (existsSync(join(existingDir, 'manifest.json'))) {
      const [repoOk, partial] = await Promise.all([
        fastDotGitOk ? Promise.resolve('ok' as const) : checkRepoRootAsync(root),
        isPartialCloneRepo(git, root, limits.timeoutMs),
      ]);
      if (repoOk !== 'ok') throw new SnapshotError('not-a-repository');
      if (partial) throw new SnapshotError('partial-clone');
      try {
        const opened = openSnapshot(existingDir);
        if (
          opened.commit === options.commit &&
          opened.manifest.rulesVersion === RULES_VERSION &&
          opened.manifest.repoId === referenceSnapshot.manifest.repoId
        ) {
          return opened;
        }
      } catch {
        // Fail closed on any tamper/permission/schema mismatch and rebuild via git diff-tree below.
      }
    }
  }
  const [repoCheck, partialClone, parsed, diffs] = await Promise.all([
    fastDotGitOk ? Promise.resolve('ok' as const) : checkRepoRootAsync(root),
    isPartialCloneRepo(git, root, limits.timeoutMs),
    needRevParse
      ? runGit(
          git,
          root,
          ['rev-parse', '--verify', '--quiet', '--end-of-options', rev],
          limits.timeoutMs,
        )
      : Promise.resolve(null),
    parseDiffTree(
      git,
      root,
      referenceSnapshot.commit,
      indexFile === undefined ? rev : { indexFile },
      MAX_DELTA_SNAPSHOT_DIFF,
      limits.timeoutMs,
    ),
  ]);
  if (repoCheck !== 'ok') throw new SnapshotError('not-a-repository');
  if (partialClone) throw new SnapshotError('partial-clone');
  let commit: string;
  if (indexFile !== undefined) {
    if (!diffs) return null;
    if (diffs.length === 0) return referenceSnapshot;
    commit = createHash('sha1')
      .update(JSON.stringify([referenceSnapshot.commit, diffs]))
      .digest('hex');
  } else if (parsed) {
    commit = parsed.stdout.toString('latin1').trim();
    if (parsed.code !== 0 || !FULL_COMMIT.test(commit))
      throw new SnapshotError(options.commit ? 'no-commit' : 'no-commit-yet');
  } else if (diffs !== null) {
    commit = options.commit;
  } else {
    const verify = await runGit(
      git,
      root,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', rev],
      limits.timeoutMs,
    );
    commit = verify.stdout.toString('latin1').trim();
    if (verify.code !== 0 || !FULL_COMMIT.test(commit)) throw new SnapshotError('no-commit');
  }

  if (commit === referenceSnapshot.commit) return referenceSnapshot;
  if (!diffs) return null;

  const refPaths = new Set(referenceSnapshot.manifest.files.map((f) => f.path));
  const keptMap = new Map<string, ManifestFile>(
    referenceSnapshot.manifest.files.map((f) => [f.path, f]),
  );
  const droppedMap = new Map<string, string>(
    referenceSnapshot.manifest.dropped.map((d) => [d.path, d.reason]),
  );
  const removedPaths = new Set<string>();
  const rawCandidates: { path: string; oid: string }[] = [];

  for (const d of diffs) {
    droppedMap.delete(d.path);
    if (keptMap.has(d.path)) {
      removedPaths.add(d.path);
      keptMap.delete(d.path);
    }
    if (d.status === 'D') continue;
    if (d.newMode === '120000') {
      droppedMap.set(d.path, 'symlink');
    } else if (d.newMode === '160000') {
      droppedMap.set(d.path, 'submodule');
    } else if ((d.newMode !== '100644' && d.newMode !== '100755') || !OID.test(d.newOid)) {
      droppedMap.set(d.path, 'unsupported-entry');
    } else {
      const reason = excludeReason(d.path);
      if (reason) droppedMap.set(d.path, reason);
      else rawCandidates.push({ path: d.path, oid: d.newOid });
    }
  }

  const survivingStreamDropped = Array.from(droppedMap.entries())
    .filter(([, r]) => r === 'binary' || r === 'not-text' || r === 'lone-carriage-return')
    .map(([p]) => p);
  const totalCandidates = keptMap.size + survivingStreamDropped.length + rawCandidates.length;
  if (totalCandidates > Math.floor(limits.maxEntries * 0.9)) return null;
  const newCandidatePaths = rawCandidates.filter((c) => !refPaths.has(c.path)).map((c) => c.path);
  if (newCandidatePaths.length > 0) {
    const existing = [
      ...keptMap.keys(),
      ...survivingStreamDropped,
      ...rawCandidates.filter((c) => refPaths.has(c.path)).map((c) => c.path),
    ];
    if (
      hasCollisionWithNewPaths(existing, newCandidatePaths) &&
      collisions([...existing, ...newCandidatePaths]).size > 0
    ) {
      return null;
    }
  }

  let estBytes = 0;
  for (const f of keptMap.values()) estBytes += f.size;
  if (estBytes > Math.floor(limits.maxTotalBytes * 0.9)) return null;

  const overrides = new Map<string, SnapshotFile>();
  const handleBlob = (entry: { path: string; oid: string; size: number }, bytes: Buffer): void => {
    estBytes += entry.size;
    const path = entry.path;
    if (bytes.subarray(0, 8000).includes(0)) {
      droppedMap.set(path, 'binary');
      return;
    }
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      droppedMap.set(path, 'not-text');
      return;
    }
    if (bytes.includes(13) && /\r(?!\n)/.test(text)) {
      droppedMap.set(path, 'lone-carriage-return');
      return;
    }
    const { text: clean, redactions } = redactFile(text, { data: isDataFile(path) });
    const unchanged = redactions.length === 0 && clean === text;
    const sha256 = unchanged
      ? createHash('sha256').update(bytes).digest('hex')
      : createHash('sha256').update(clean, 'utf8').digest('hex');
    const lines = unchanged ? countBufferLines(bytes) : lineCount(clean);
    overrides.set(path, { text: clean, sha256, lines });
    keptMap.set(path, {
      path,
      blob: entry.oid,
      size: unchanged ? bytes.length : Buffer.byteLength(clean),
      sha256,
      lines,
      redactions,
    });
  };

  const streamRes = await streamDeltaBlobs(
    git,
    root,
    rawCandidates,
    limits,
    (item) => {
      droppedMap.set(item.path, 'too-large');
    },
    handleBlob,
  );
  if (streamRes === 'reject') return null;
  if (streamRes === 'unsupported') {
    const uniqOids = [...new Set(rawCandidates.map((c) => c.oid))];
    const sizes =
      uniqOids.length > 0
        ? await batchCheckBlobs(git, root, uniqOids, limits.timeoutMs)
        : new Map<string, number>();
    if (!sizes) return null;
    const toStream: { path: string; oid: string; size: number }[] = [];
    for (const c of rawCandidates) {
      const size = sizes.get(c.oid);
      if (size === undefined) return null;
      if (size > limits.maxBlobBytes) droppedMap.set(c.path, 'too-large');
      else toStream.push({ path: c.path, oid: c.oid, size });
    }
    if (toStream.length > 0) {
      await streamBlobs(git, root, toStream, limits, handleBlob);
    }
  }
  if (estBytes > Math.floor(limits.maxTotalBytes * 0.9)) return null;

  const files = [...keptMap.values()].sort((a, b) => gitTreeCompare(a.path, b.path));
  const dropped = droppedList(droppedMap, idsAfter(referenceSnapshot.manifest, diffs));
  const manifest: Manifest = {
    schema: 1,
    rulesVersion: RULES_VERSION,
    git: referenceSnapshot.manifest.git || gitVersion(),
    repoId: referenceSnapshot.manifest.repoId,
    commit,
    files,
    dropped,
    limits,
  };
  const byPath = new Map(files.map((f) => [f.path, f]));

  return {
    commit,
    dir: `${referenceSnapshot.dir}#delta:${commit}`,
    filesDir: '',
    manifest,
    read(path: string): SnapshotFile | null {
      if (typeof path !== 'string') return null;
      const ov = overrides.get(path);
      if (ov) return ov;
      if (removedPaths.has(path) || !byPath.has(path)) return null;
      return referenceSnapshot.read(path);
    },
  };
}
