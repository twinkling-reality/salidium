/**
 * Portable `SLCP` v2 checkpoint inspection, export, and verified CI/local store import.
 *
 * Strictly zero runtime `typescript` imports so `salidium checkpoint inspect|export|import`
 * runs without pulling the compiler into memory.
 *
 * Security invariants:
 * - Read-only inspection NEVER deletes or modifies the inspected file.
 * - Import enforces strict `SLCP` magic, version === 2, codec === zstd, compressed & decompressed
 *   size caps (zip-bomb protection), zstd windowLog cap, exact SHA-256 verification via
 *   `timingSafeEqual`, schema/analyzer validation, zero prototype-pollution keys, and
 *   `safeRelPath` confinement across every stored file and project entry before writing.
 * - Export and import refuse symlinks and write atomically via `O_CREAT | O_EXCL | O_NOFOLLOW`
 *   with `0600` permissions inside `0700` directories.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { safeRelPath } from '@salidium/views';
import {
  CHECKPOINT_VERSION,
  type CheckpointOptions,
  DEFAULT_MAX_CHECKPOINT_BYTES,
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  loadPreciseCheckpoint,
  PRECISE_CHECKPOINT_FILE,
  savePreciseCheckpoint,
} from './checkpoint.ts';

export interface CheckpointInspection {
  readonly ok: true;
  readonly version: number;
  readonly schema: number;
  readonly analyzer: string;
  readonly analyzerMatchesLocal: boolean;
  readonly commit: string;
  readonly planKey: string;
  readonly sha256Hex: string;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly compressionRatio: number;
  readonly fileCount: number;
  readonly projectCount: number;
  readonly completeProjects: number;
  readonly loadMs: number;
}

export type CheckpointInspectResult =
  | CheckpointInspection
  | { readonly ok: false; readonly reason: string; readonly loadMs: number };

export interface CheckpointTransferResult {
  readonly ok: true;
  readonly commit: string;
  readonly sha256Hex: string;
  readonly bytes: number;
  readonly uncompressedBytes: number;
  readonly fileCount: number;
  readonly projectCount: number;
  readonly analyzerMatchesLocal: boolean;
}

export type CheckpointTransferOutcome =
  | CheckpointTransferResult
  | { readonly ok: false; readonly reason: string; readonly commit?: string };

const COMMIT_RE = /^[0-9a-f]{7,64}$/;
const REPO_ID_RE = /^[0-9a-f]{16}$/;

/** Canonical checkpoint file path inside a shared snapshots root (`<snapshotsRoot>/<repoId>/precise-checkpoint.zst`). */
export function repoCheckpointPath(snapshotsRoot: string, repoId: string): string {
  if (!REPO_ID_RE.test(repoId)) {
    throw new Error('Invalid repoId: expected 16 lowercase hex characters.');
  }
  const root = resolve(snapshotsRoot);
  const target = resolve(root, repoId, PRECISE_CHECKPOINT_FILE);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Checkpoint destination escaped snapshots root.');
  }
  return target;
}

function assertSafeTargetPath(filePath: string, confineRoot?: string): string | null {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return 'invalid-path';
  }
  const abs = resolve(filePath);
  if (confineRoot) {
    const root = resolve(confineRoot);
    const rel = relative(root, abs);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      return 'path-escape';
    }
  }
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || st.isDirectory()) return 'target-unsafe';
  } catch {
    // Target does not exist yet.
  }
  return null;
}

function atomicWritePrivateBytes(destPath: string, bytes: Buffer): string | null {
  const dir = dirname(destPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return 'invalid-dir';
    chmodSync(dir, 0o700);
  } catch {
    return 'dir-failed';
  }

  const tmpPath = join(dir, `.slcp-xfer-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let fd = -1;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const n = writeSync(fd, bytes, offset, bytes.byteLength - offset);
      if (n <= 0) throw new Error('short write');
      offset += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;

    try {
      const targetSt = lstatSync(destPath);
      if (targetSt.isSymbolicLink() || targetSt.isDirectory()) {
        rmSync(tmpPath, { force: true });
        return 'target-unsafe';
      }
    } catch {
      // Destination does not exist yet.
    }

    renameSync(tmpPath, destPath);
    try {
      chmodSync(destPath, 0o600);
    } catch {
      // Best effort.
    }
    return null;
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
    return 'write-failed';
  }
}

/**
 * Cryptographically verifies and inspects an `SLCP` v2 checkpoint file strictly read-only
 * (never deletes or modifies the target file).
 */
export function inspectPreciseCheckpoint(
  filePath: string,
  options: {
    expectedPlanKey?: string;
    requireExactAnalyzer?: boolean;
    maxBytes?: number;
    maxDecompressedBytes?: number;
  } = {},
): CheckpointInspectResult {
  const loaded = loadPreciseCheckpoint(filePath, options.expectedPlanKey, {
    unlinkOnFailure: false,
    allowNonPrivateSource: true,
    requireExactAnalyzer: options.requireExactAnalyzer ?? false,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES,
    maxDecompressedBytes: options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES,
  });
  if (!loaded.ok) {
    return { ok: false, reason: loaded.reason, loadMs: loaded.loadMs };
  }
  const completeProjects = loaded.data.projects.filter((p) => p.complete).length;
  const ratio =
    loaded.compressedBytes > 0
      ? Math.round((loaded.uncompressedBytes / loaded.compressedBytes) * 100) / 100
      : 0;
  return {
    ok: true,
    version: loaded.version,
    schema: loaded.schema,
    analyzer: loaded.analyzer,
    analyzerMatchesLocal: loaded.analyzerMatchesLocal,
    commit: loaded.commit,
    planKey: loaded.planKey,
    sha256Hex: loaded.sha256Hex,
    compressedBytes: loaded.compressedBytes,
    uncompressedBytes: loaded.uncompressedBytes,
    compressionRatio: ratio,
    fileCount: loaded.data.orderedFiles.length,
    projectCount: loaded.data.projects.length,
    completeProjects,
    loadMs: loaded.loadMs,
  };
}

/**
 * Verifies an existing local `SLCP` v2 checkpoint and exports a bit-for-bit verified copy
 * to `destPath` (refusing symlinks and directories).
 */
export function exportPreciseCheckpoint(
  sourcePath: string,
  destPath: string,
  options: {
    confineDestRoot?: string;
    expectedCommit?: string;
    maxBytes?: number;
    maxDecompressedBytes?: number;
  } = {},
): CheckpointTransferOutcome {
  const targetErr = assertSafeTargetPath(destPath, options.confineDestRoot);
  if (targetErr) return { ok: false, reason: targetErr };

  const inspected = inspectPreciseCheckpoint(sourcePath, {
    requireExactAnalyzer: false,
    maxBytes: options.maxBytes,
    maxDecompressedBytes: options.maxDecompressedBytes,
  });
  if (!inspected.ok) return { ok: false, reason: inspected.reason };
  if (
    options.expectedCommit &&
    inspected.commit !== options.expectedCommit &&
    !inspected.commit.startsWith(options.expectedCommit)
  ) {
    return { ok: false, reason: 'commit-mismatch' };
  }

  let raw: Buffer;
  try {
    const st = lstatSync(sourcePath);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'symlink' };
    raw = readFileSync(sourcePath);
  } catch {
    return { ok: false, reason: 'read-failed' };
  }

  const writeErr = atomicWritePrivateBytes(resolve(destPath), raw);
  if (writeErr) return { ok: false, reason: writeErr };

  return {
    ok: true,
    commit: inspected.commit,
    sha256Hex: inspected.sha256Hex,
    bytes: raw.byteLength,
    uncompressedBytes: inspected.uncompressedBytes,
    fileCount: inspected.fileCount,
    projectCount: inspected.projectCount,
    analyzerMatchesLocal: inspected.analyzerMatchesLocal,
  };
}

/**
 * Strictly validates an untrusted external `SLCP` v2 checkpoint artifact (magic, version, codec,
 * compressed & decompressed size caps, zip-bomb immunity, exact SHA-256 checksum, schema,
 * analyzer, path confinement of every stored file/project path, optional expectedCommit) and
 * installs it atomically with `0600` permissions inside `0700` local store directories.
 */
export function importPreciseCheckpoint(
  sourcePath: string,
  destPath: string,
  options: {
    confineDestRoot?: string;
    expectedCommit?: string;
    /** Whether the repository it is for has a commit. A checkpoint of another one is refused. */
    hasCommit?: (commit: string) => boolean;
    expectedPlanKey?: string;
    requireExactAnalyzer?: boolean;
    maxBytes?: number;
    maxDecompressedBytes?: number;
  } = {},
): CheckpointTransferOutcome {
  const targetErr = assertSafeTargetPath(destPath, options.confineDestRoot);
  if (targetErr) return { ok: false, reason: targetErr };

  if (options.expectedCommit !== undefined && !COMMIT_RE.test(options.expectedCommit)) {
    return { ok: false, reason: 'invalid-expected-commit' };
  }

  const loadOpts: CheckpointOptions = {
    unlinkOnFailure: false,
    allowNonPrivateSource: true,
    requireExactAnalyzer: options.requireExactAnalyzer ?? true,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES,
    maxDecompressedBytes: options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES,
  };
  const loaded = loadPreciseCheckpoint(sourcePath, options.expectedPlanKey, loadOpts);
  if (!loaded.ok) return { ok: false, reason: loaded.reason };

  if (loaded.version !== CHECKPOINT_VERSION) return { ok: false, reason: 'stale-version' };
  if (
    options.expectedCommit &&
    loaded.commit !== options.expectedCommit &&
    !loaded.commit.startsWith(options.expectedCommit)
  ) {
    return { ok: false, reason: 'commit-mismatch' };
  }
  if (options.hasCommit && !options.hasCommit(loaded.commit)) {
    return { ok: false, reason: 'commit-not-in-repository', commit: loaded.commit };
  }

  // Re-verify path confinement of every stored file and project entry.
  for (const rel of loaded.data.orderedFiles) {
    if (safeRelPath(rel) !== rel) return { ok: false, reason: 'unsafe-file-path' };
  }
  for (const proj of loaded.data.projects) {
    if (
      proj.config.includes('\0') ||
      proj.config.includes('\\') ||
      proj.config.split('/').includes('..')
    ) {
      return { ok: false, reason: 'unsafe-project-path' };
    }
    for (const f of proj.files) {
      if (safeRelPath(f) !== f) return { ok: false, reason: 'unsafe-file-path' };
    }
  }

  // Re-encode through savePreciseCheckpoint when local analyzer matches, or preserve verified raw bytes
  // when cross-surface import was explicitly allowed.
  const absDest = resolve(destPath);
  if (loaded.analyzerMatchesLocal) {
    const saved = savePreciseCheckpoint(absDest, loaded.commit, loaded.data, {
      maxBytes: options.maxBytes,
      maxDecompressedBytes: options.maxDecompressedBytes,
    });
    if (!saved.ok) return { ok: false, reason: saved.reason };
    return {
      ok: true,
      commit: loaded.commit,
      sha256Hex: loaded.sha256Hex,
      bytes: saved.bytes,
      uncompressedBytes: saved.uncompressedBytes,
      fileCount: loaded.data.orderedFiles.length,
      projectCount: loaded.data.projects.length,
      analyzerMatchesLocal: true,
    };
  }

  let raw: Buffer;
  try {
    const st = lstatSync(sourcePath);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'symlink' };
    raw = readFileSync(sourcePath);
  } catch {
    return { ok: false, reason: 'read-failed' };
  }
  const writeErr = atomicWritePrivateBytes(absDest, raw);
  if (writeErr) return { ok: false, reason: writeErr };

  return {
    ok: true,
    commit: loaded.commit,
    sha256Hex: loaded.sha256Hex,
    bytes: raw.byteLength,
    uncompressedBytes: loaded.uncompressedBytes,
    fileCount: loaded.data.orderedFiles.length,
    projectCount: loaded.data.projects.length,
    analyzerMatchesLocal: false,
  };
}
