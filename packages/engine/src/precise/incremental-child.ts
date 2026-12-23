/**
 * Resident incremental child process for the compiler-precise TypeScript backend.
 *
 * Keeps one `IncrementalPreciseSession` (one native TS7 `tsgo` process + per-file fact cache)
 * alive across commit advances for a repository. Receives one JSON line per build request on
 * stdin, writes the facts JSON atomically (`wx`, 0600) to `outFile`, and responds with one JSON
 * status line on stdout.
 */
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { type OpenSnapshot, openSnapshot } from '../repo/snapshot.ts';
import { loadPreciseCheckpoint, savePreciseCheckpoint } from './checkpoint.ts';
import { type IncrementalBuildStats, IncrementalPreciseSession } from './extract-incremental.ts';
import { encodePackedBinary, packFacts } from './pack.ts';
import {
  MAX_OVERLAY_TOTAL_BYTES,
  overlaidSnapshotReader,
  sanitizeVfsOverlay,
  type VfsOverlay,
} from './vfs.ts';

function bundledLibDir(): string | null {
  try {
    const pkg = realpathSync(fileURLToPath(import.meta.resolve('typescript/package.json')));
    const dir = join(
      dirname(dirname(pkg)),
      '@typescript',
      `typescript-${process.platform}-${process.arch}`,
      'lib',
    );
    return existsSync(join(dir, 'lib.d.ts')) ? realpathSync(dir) : null;
  } catch {
    return null;
  }
}

interface BuildMsg {
  op: 'build';
  id: number;
  snapshotDir: string;
  outFile: string;
  commit: string;
  /** Optional path to a private JSON file holding a bounded `VfsOverlay` for uncommitted edits. */
  overlayFile?: string;
  /** Optional on-disk checkpoint path (hydrated on cold start; saved only for committed builds). */
  checkpointPath?: string;
  /** Output serialization format: `'json'` (default) or binary `'packed'` (`SLPF` v1). */
  outputFormat?: 'json' | 'packed';
}

interface CloseMsg {
  op: 'close';
  id: number;
}

type RequestMsg = BuildMsg | CloseMsg;

interface CheckpointTelemetry {
  hit: boolean;
  loadMs: number;
  saved: boolean;
  missReason?: string;
}

interface ResponseMsg {
  id: number;
  ok: boolean;
  stats?: IncrementalBuildStats;
  checkpoint?: CheckpointTelemetry;
  error?: string;
}

const FORBIDDEN_OVERLAY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function readPrivateOverlayJson(
  filePath: string,
  maxBytes: number,
): { ok: true; value: VfsOverlay } | { ok: false; error: string } {
  if (filePath.includes('\0')) return { ok: false, error: 'invalid overlay path' };
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(filePath);
  } catch {
    return { ok: false, error: 'overlay unreadable' };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, error: 'overlay unsafe target' };
  if ((lst.mode & 0o077) !== 0) return { ok: false, error: 'overlay insecure permissions' };
  if (lst.size > maxBytes) return { ok: false, error: 'overlay too large' };

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let fd = -1;
  let text: string;
  try {
    fd = openSync(filePath, openFlags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || (fst.mode & 0o077) !== 0)
      return { ok: false, error: 'overlay unsafe target' };
    if (fst.size > maxBytes) return { ok: false, error: 'overlay too large' };
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== fst.size) return { ok: false, error: 'overlay truncated' };
    text = buf.toString('utf8');
  } catch {
    return { ok: false, error: 'overlay read failed' };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'overlay invalid json' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'overlay invalid shape' };
  }
  const obj = parsed as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_OVERLAY_KEYS.has(k)) return { ok: false, error: 'overlay forbidden key' };
  }
  if (obj.files !== undefined) {
    if (typeof obj.files !== 'object' || obj.files === null || Array.isArray(obj.files)) {
      return { ok: false, error: 'overlay invalid files' };
    }
    for (const k of Object.keys(obj.files as Record<string, unknown>)) {
      if (FORBIDDEN_OVERLAY_KEYS.has(k)) return { ok: false, error: 'overlay forbidden key' };
    }
  }
  return { ok: true, value: parsed as VfsOverlay };
}

const limitsJson = process.argv[2];
let limits: {
  maxFiles?: number;
  maxDecls?: number;
  maxSites?: number;
  maxReadBytes?: number;
  maxTypes?: number;
} = {};
try {
  limits = limitsJson ? (JSON.parse(limitsJson) as typeof limits) : {};
} catch {
  process.exit(2);
}

const session = new IncrementalPreciseSession({ libDir: bundledLibDir(), ...limits });
let checkpointAttempted = false;
let cachedSnapshot: {
  dir: string;
  commit: string;
  snapshot: OpenSnapshot;
  basePaths: Set<string>;
} | null = null;

const send = (msg: ResponseMsg): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: RequestMsg;
  try {
    req = JSON.parse(trimmed) as RequestMsg;
  } catch {
    send({ id: -1, ok: false, error: 'invalid request json' });
    return;
  }
  if (req.op === 'close') {
    session.close();
    send({ id: req.id, ok: true });
    process.exit(0);
  }
  if (req.op !== 'build') {
    send({ id: (req as { id?: number }).id ?? -1, ok: false, error: 'unknown op' });
    return;
  }
  try {
    let snapshot: OpenSnapshot;
    let basePaths: Set<string>;
    if (
      cachedSnapshot &&
      cachedSnapshot.dir === req.snapshotDir &&
      cachedSnapshot.commit === req.commit
    ) {
      snapshot = cachedSnapshot.snapshot;
      basePaths = cachedSnapshot.basePaths;
    } else {
      snapshot = openSnapshot(req.snapshotDir);
      if (snapshot.commit !== req.commit) {
        send({ id: req.id, ok: false, error: 'commit mismatch' });
        return;
      }
      basePaths = new Set(snapshot.manifest.files.map((f) => f.path));
      cachedSnapshot = { dir: req.snapshotDir, commit: req.commit, snapshot, basePaths };
    }
    let targetReader: Parameters<IncrementalPreciseSession['build']>[0] = snapshot;
    const isOverlayBuild = typeof req.overlayFile === 'string' && req.overlayFile.length > 0;
    if (isOverlayBuild) {
      const ovRes = readPrivateOverlayJson(
        req.overlayFile!,
        MAX_OVERLAY_TOTAL_BYTES + 4 * 1024 * 1024,
      );
      if (!ovRes.ok) {
        send({ id: req.id, ok: false, error: ovRes.error });
        return;
      }
      const sanitized = sanitizeVfsOverlay(ovRes.value, basePaths);
      if (sanitized.dirty) {
        targetReader = overlaidSnapshotReader(snapshot, sanitized);
      }
    }

    // Hydrate from verified disk checkpoint once on cold worker startup (even for first dirty edit).
    let checkpointTelemetry: CheckpointTelemetry | undefined;
    const cpPath =
      typeof req.checkpointPath === 'string' && req.checkpointPath.length > 0
        ? req.checkpointPath
        : null;
    if (cpPath && !checkpointAttempted) {
      checkpointAttempted = true;
      const loaded = loadPreciseCheckpoint(cpPath);
      if (loaded.ok) {
        const hydrated = session.hydrateCheckpointData(loaded.data);
        checkpointTelemetry = {
          hit: hydrated,
          loadMs: loaded.loadMs,
          saved: false,
          ...(hydrated ? {} : { missReason: 'hydrate-rejected' }),
        };
      } else {
        checkpointTelemetry = {
          hit: false,
          loadMs: loaded.loadMs,
          saved: false,
          missReason: loaded.reason,
        };
      }
    }

    const { facts, stats } = session.build(targetReader, req.commit);
    const fd = openSync(req.outFile, 'wx', 0o600);
    try {
      if (req.outputFormat === 'packed') {
        const bin = encodePackedBinary(packFacts(facts));
        let off = 0;
        while (off < bin.byteLength) {
          const n = writeSync(fd, bin, off, bin.byteLength - off);
          if (n <= 0) break;
          off += n;
        }
      } else {
        writeSync(fd, JSON.stringify(facts));
      }
    } finally {
      closeSync(fd);
    }

    // Persist verified disk checkpoint for committed builds only (never dirty working-tree overlays).
    if (cpPath && !isOverlayBuild) {
      const exported = session.exportCheckpointData();
      if (exported) {
        const saved = savePreciseCheckpoint(cpPath, req.commit, exported);
        if (checkpointTelemetry) {
          checkpointTelemetry.saved = saved.ok;
        } else {
          checkpointTelemetry = { hit: false, loadMs: 0, saved: saved.ok };
        }
      }
    }

    send({
      id: req.id,
      ok: true,
      stats,
      ...(checkpointTelemetry ? { checkpoint: checkpointTelemetry } : {}),
    });
  } catch (error) {
    send({
      id: req.id,
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 200) : 'build failed',
    });
  }
});

rl.on('close', () => {
  session.close();
  process.exit(0);
});
