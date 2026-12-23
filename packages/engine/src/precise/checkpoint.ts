/**
 * Privacy-hardened, integrity-verified compact zstd disk checkpoint persistence for
 * `IncrementalPreciseSession`.
 *
 * Persists cached per-project and per-file compiler-precise extraction records across full service
 * restarts in a compact native-zstd binary container (`SLCP` v2) so checkpoints are >= 8x smaller
 * and hydrate faster than uncompressed JSON.
 *
 * Binary container layout (48-byte header + zstd payload):
 * - bytes 0..3:   ASCII magic `SLCP`
 * - bytes 4..5:   uint16 BE format version (`CHECKPOINT_VERSION = 2`)
 * - byte  6:      uint8 codec (`1` = zstd)
 * - byte  7:      uint8 flags (`0`)
 * - bytes 8..11:  uint32 BE exact uncompressed UTF-8 byte length
 * - bytes 12..15: uint32 BE exact compressed payload byte length
 * - bytes 16..47: 32-byte SHA-256 digest of the uncompressed UTF-8 envelope bytes
 * - bytes 48..:   zstd-compressed canonical JSON envelope
 *
 * Security & fail-closed invariants:
 * - Written atomically via `O_CREAT | O_EXCL | O_NOFOLLOW` with `0600` permissions, `fsyncSync`,
 *   symlink verification, and atomic `renameSync`.
 * - Read via `lstatSync` + POSIX permission check (`(mode & 0o077) === 0`) + `O_NOFOLLOW` fd +
 *   `fstatSync` compressed size cap BEFORE reading bytes into memory.
 * - Zip-bomb immune: enforces strict header `uncompressedBytes <= maxDecompressedBytes`, caps
 *   `zstdDecompressSync` with `maxOutputLength` and `ZSTD_d_windowLogMax`, and verifies the exact
 *   decompressed length and 32-byte SHA-256 (`timingSafeEqual`) BEFORE `JSON.parse`.
 * - Any corrupted, truncated, tampered, stale (including legacy v1 JSON), zip-bomb, symlinked,
 *   insecure-mode, or oversized checkpoint is deleted fail-closed without throwing or leaking paths.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { safeRelPath } from '@salidium/views';
import type {
  FileEntrySoundness,
  FileOpaqueSites,
  FileSoundnessFacts,
  OpaqueSite,
  PerFileFacts,
  PerFileHeaderMeta,
  PerProjectMeta,
  RepoFlagsSnapshot,
  SerializedSessionCheckpoint,
} from './extract-incremental.ts';
import { ANALYZER, PRECISE_SCHEMA } from './extract-types.ts';

export const CHECKPOINT_VERSION = 2;
export const CHECKPOINT_MAGIC = Buffer.from('SLCP', 'ascii');
export const CHECKPOINT_HEADER_BYTES = 48;
export const CHECKPOINT_CODEC_ZSTD = 1;
export const PRECISE_CHECKPOINT_FILE = 'precise-checkpoint.zst';
/** Bounded compressed checkpoint size cap (96 MiB) preventing unbounded reads on tampered files. */
export const DEFAULT_MAX_CHECKPOINT_BYTES = 96 * 1024 * 1024;
/** Strict decompressed size cap (128 MiB) defending against zstd decompression bombs. */
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
/** Maximum zstd decompression window log (25 = 32 MiB) rejecting crafted giant-window frames. */
const MAX_ZSTD_WINDOW_LOG = 25;
const ZSTD_COMPRESSION_LEVEL = 3;
const MAX_HASH_ENTRIES = 50_000;
const MAX_PROJECTS = 512;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ALLOWED_ENVELOPE_KEYS = new Set([
  'version',
  'schema',
  'analyzer',
  'commit',
  'planKey',
  'payload',
]);
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PreciseCheckpointEnvelope {
  version: number;
  schema: number;
  analyzer: string;
  commit: string;
  planKey: string;
  payload: SerializedSessionCheckpoint;
}

export interface CheckpointOptions {
  /** Override maximum compressed byte size (defaults to `DEFAULT_MAX_CHECKPOINT_BYTES`). */
  maxBytes?: number;
  /** Override maximum decompressed byte size (defaults to `maxBytes` if set, else `DEFAULT_MAX_DECOMPRESSED_BYTES`). */
  maxDecompressedBytes?: number;
  /** Delete corrupt/invalid checkpoint files on failure (default `true`; set `false` for read-only inspect/import). */
  unlinkOnFailure?: boolean;
  /** Allow reading external artifacts that carry group/world read bits (default `false`; local cache requires `0600`). */
  allowNonPrivateSource?: boolean;
  /** Require exact local `ANALYZER` match (default `true`; set `false` only for read-only inspection or cross-surface checks). */
  requireExactAnalyzer?: boolean;
}

export type CheckpointSaveResult =
  | { ok: true; bytes: number; uncompressedBytes: number; ms: number }
  | { ok: false; reason: string; ms: number };

export type CheckpointLoadResult =
  | {
      ok: true;
      commit: string;
      analyzer: string;
      analyzerMatchesLocal: boolean;
      schema: number;
      version: number;
      planKey: string;
      sha256Hex: string;
      data: SerializedSessionCheckpoint;
      loadMs: number;
      compressedBytes: number;
      uncompressedBytes: number;
    }
  | { ok: false; reason: string; loadMs: number };

/** Encodes a raw UTF-8 envelope buffer into the verified compact zstd v2 binary container. */
export function encodePreciseCheckpointContainer(uncompressedBuf: Buffer): Buffer {
  const digest = createHash('sha256').update(uncompressedBuf).digest();
  const compressed = zstdCompressSync(uncompressedBuf, {
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_COMPRESSION_LEVEL,
      [zlibConstants.ZSTD_c_checksumFlag]: 1,
      [zlibConstants.ZSTD_c_contentSizeFlag]: 1,
    },
  });
  const out = Buffer.allocUnsafe(CHECKPOINT_HEADER_BYTES + compressed.byteLength);
  CHECKPOINT_MAGIC.copy(out, 0);
  out.writeUInt16BE(CHECKPOINT_VERSION, 4);
  out.writeUInt8(CHECKPOINT_CODEC_ZSTD, 6);
  out.writeUInt8(0, 7);
  out.writeUInt32BE(uncompressedBuf.byteLength, 8);
  out.writeUInt32BE(compressed.byteLength, 12);
  digest.copy(out, 16);
  compressed.copy(out, CHECKPOINT_HEADER_BYTES);
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeys(root: unknown): boolean {
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    if (++visited > 2_000_000) return true;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) {
        const el = cur[i];
        if (el !== null && typeof el === 'object') stack.push(el);
      }
      continue;
    }
    if (cur !== null && typeof cur === 'object') {
      const keys = Object.keys(cur as Record<string, unknown>);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (FORBIDDEN_PROTO_KEYS.has(k)) return true;
        const val = (cur as Record<string, unknown>)[k];
        if (val !== null && typeof val === 'object') stack.push(val);
      }
    }
  }
  return false;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isOpaqueSite(v: unknown): v is OpaqueSite {
  return isPlainObject(v) && typeof v.path === 'string' && v.path.length > 0 && isNonNegInt(v.line);
}

function isNullableOpaqueSite(v: unknown): v is OpaqueSite | null {
  return v === null || isOpaqueSite(v);
}

function isFileOpaqueSites(v: unknown): v is FileOpaqueSites {
  return (
    isPlainObject(v) &&
    isNullableOpaqueSite(v.covariantMutable) &&
    isNullableOpaqueSite(v.slotCallableOrBridge) &&
    isNullableOpaqueSite(v.droppedWidthCap) &&
    isNullableOpaqueSite(v.reexposedWidthCap)
  );
}

function isFileEntrySoundness(v: unknown): v is FileEntrySoundness {
  return (
    isPlainObject(v) &&
    typeof v.buildPartialAlready === 'boolean' &&
    typeof v.hasStringCode === 'boolean' &&
    typeof v.hasGlobalHazard === 'boolean' &&
    isNonNegInt(v.opaqueMask) &&
    v.opaqueMask <= 15
  );
}

function isFileSoundnessFacts(v: unknown): v is FileSoundnessFacts {
  return (
    isPlainObject(v) &&
    isNonNegInt(v.stringCodeDelta) &&
    isNonNegInt(v.computedAnyDelta) &&
    isNonNegInt(v.contextsDelta) &&
    isNonNegInt(v.typeErrorsDelta) &&
    isNonNegInt(v.typeBudgetDelta) &&
    isNonNegInt(v.contextBudgetDelta) &&
    isNonNegInt(v.siteCountDelta) &&
    Array.isArray(v.globalStringCode) &&
    v.globalStringCode.every(isOpaqueSite) &&
    typeof v.triggeredPartial === 'boolean' &&
    isFileOpaqueSites(v.opaqueSites) &&
    isFileEntrySoundness(v.entry) &&
    isStringArray(v.hazardReasons)
  );
}

function isRepoFlags(v: unknown): v is RepoFlagsSnapshot {
  return (
    isPlainObject(v) &&
    typeof v.repoHasStarOrNsImport === 'boolean' &&
    typeof v.hasComputedExplicitThisAccessor === 'boolean' &&
    typeof v.repoHasExplicitThisCallable === 'boolean' &&
    typeof v.repoDeclaresCustomCallApplyBind === 'boolean' &&
    typeof v.repoHasConstrainedTypeParams === 'boolean' &&
    typeof v.repoHasSetAccessor === 'boolean' &&
    typeof v.repoHasGenericSetAccessor === 'boolean' &&
    typeof v.snapshotHasConstrainedDefaultDts === 'boolean'
  );
}

function isStringPairArray(v: unknown): v is [string, string][] {
  return (
    Array.isArray(v) &&
    v.every(
      (x) =>
        Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && typeof x[1] === 'string',
    )
  );
}

function isHeaderMeta(v: unknown): v is PerFileHeaderMeta {
  return (
    isPlainObject(v) &&
    isStringArray(v.nonPredSigKeys) &&
    isStringArray(v.tsBodySigDeclKeys) &&
    isStringArray(v.enclosingGenericContainerKeys) &&
    isStringArray(v.primOnlySigKeys) &&
    isStringArray(v.primOnlyParamsSigKeys) &&
    isStringArray(v.nonCallContainerKeys) &&
    isStringArray(v.nonCtorContainerKeys) &&
    isStringArray(v.nonStdlibNsContainerKeys) &&
    isStringArray(v.definitePredDeclKeys) &&
    isStringArray(v.predFreeDeclKeys) &&
    isStringArray(v.readonlyPropDeclKeys) &&
    isStringArray(v.unaliasedConstDeclKeys) &&
    isStringArray(v.constUnannotatedVarDeclKeys) &&
    isStringArray(v.freshLiteralConstVarDeclKeys) &&
    isStringArray(v.potentiallyGenericDeclKeys) &&
    isStringPairArray(v.externalNpmImportSpecs) &&
    isStringArray(v.importedExportNames) &&
    isStringArray(v.namespaceExports) &&
    isStringArray(v.explicitThisAccessorNames) &&
    isStringArray(v.callableNames) &&
    isStringArray(v.moduleNames) &&
    isStringPairArray(v.importSpecs) &&
    isStringArray(v.expandoFnCandidateNames) &&
    isStringArray(v.interfaceDeclNames)
  );
}

function isStoredDecl(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    typeof v.key === 'string' &&
    typeof v.path === 'string' &&
    typeof v.name === 'string' &&
    typeof v.kind === 'string' &&
    isNonNegInt(v.line) &&
    isNonNegInt(v.endLine) &&
    (v.containerKey === null || typeof v.containerKey === 'string') &&
    (v.overload === undefined || v.overload === true)
  );
}

function isStoredCall(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    typeof v.path === 'string' &&
    isNonNegInt(v.line) &&
    (v.callerKey === null || typeof v.callerKey === 'string') &&
    typeof v.name === 'string' &&
    (v.member === undefined || v.member === true) &&
    (v.super === undefined || v.super === true) &&
    (v.imported === undefined || typeof v.imported === 'string') &&
    isStringArray(v.targetKeys) &&
    typeof v.how === 'string'
  );
}

function isStoredValueRef(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    typeof v.path === 'string' &&
    isNonNegInt(v.line) &&
    typeof v.targetKey === 'string' &&
    typeof v.use === 'string'
  );
}

function isNameUse(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    typeof v.path === 'string' &&
    isNonNegInt(v.line) &&
    typeof v.name === 'string'
  );
}

function isStoredAliasName(v: unknown): boolean {
  return isPlainObject(v) && typeof v.targetKey === 'string' && typeof v.name === 'string';
}

function isStoredEscape(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    typeof v.path === 'string' &&
    isNonNegInt(v.line) &&
    typeof v.file === 'string'
  );
}

function isStoredTypeOpen(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    typeof v.path === 'string' &&
    isNonNegInt(v.line) &&
    typeof v.targetKey === 'string' &&
    typeof v.why === 'string'
  );
}

function isStoredBaseEntry(v: unknown): boolean {
  return isPlainObject(v) && typeof v.ownerKey === 'string' && isStringArray(v.baseKeys);
}

function isUnresolvedImport(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    typeof v.path === 'string' &&
    isNonNegInt(v.line) &&
    typeof v.spec === 'string'
  );
}

function isPerFileFacts(v: unknown, hashMap: ReadonlyMap<string, string>): v is PerFileFacts {
  if (!isPlainObject(v)) return false;
  if (typeof v.path !== 'string' || safeRelPath(v.path) !== v.path) return false;
  if (typeof v.sha256 !== 'string' || (v.sha256 !== '' && !SHA256_HEX_RE.test(v.sha256)))
    return false;
  // Cross-check per-file SHA-256 against the checkpoint's manifest hash map.
  if (hashMap.get(v.path) !== v.sha256) return false;
  if (typeof v.canonPath !== 'string' || v.canonPath.length === 0 || v.canonPath.includes('\0'))
    return false;
  if (
    typeof v.hasModuleSyntax !== 'boolean' ||
    typeof v.hasAmbientDecl !== 'boolean' ||
    !isRepoFlags(v.fileFlags) ||
    typeof v.hasRiskDescriptors !== 'boolean' ||
    typeof v.riskDescriptorFingerprint !== 'string' ||
    typeof v.hasRiskConsumers !== 'boolean' ||
    !isHeaderMeta(v.headerMeta) ||
    !isStringArray(v.declaredNames) ||
    !isStringArray(v.referencedNames) ||
    !isStringArray(v.depsOut) ||
    !Array.isArray(v.decls) ||
    !v.decls.every(isStoredDecl) ||
    !Array.isArray(v.calls) ||
    !v.calls.every(isStoredCall) ||
    !Array.isArray(v.valueRefs) ||
    !v.valueRefs.every(isStoredValueRef) ||
    !Array.isArray(v.nameUses) ||
    !v.nameUses.every(isNameUse) ||
    !Array.isArray(v.memberReads) ||
    !v.memberReads.every(isNameUse) ||
    !Array.isArray(v.aliasNames) ||
    !v.aliasNames.every(isStoredAliasName) ||
    !Array.isArray(v.escapes) ||
    !v.escapes.every(isStoredEscape) ||
    !isStringArray(v.reexports) ||
    !Array.isArray(v.typeOpens) ||
    !v.typeOpens.every(isStoredTypeOpen) ||
    !isStringArray(v.decoratedKeys) ||
    !Array.isArray(v.bases) ||
    !v.bases.every(isStoredBaseEntry) ||
    !isStringArray(v.externalBaseKeys) ||
    !Array.isArray(v.unresolvedImports) ||
    !v.unresolvedImports.every(isUnresolvedImport) ||
    !isFileSoundnessFacts(v.soundness) ||
    typeof v.hasFileHazard !== 'boolean'
  ) {
    return false;
  }
  return true;
}

function isPerProjectMeta(v: unknown, recordPaths: ReadonlySet<string>): v is PerProjectMeta {
  return (
    isPlainObject(v) &&
    typeof v.config === 'string' &&
    typeof v.dir === 'string' &&
    (v.from === null || typeof v.from === 'string') &&
    isStringArray(v.files) &&
    v.files.every((fp) => safeRelPath(fp) === fp && recordPaths.has(fp)) &&
    typeof v.complete === 'boolean' &&
    typeof v.hasScriptFile === 'boolean' &&
    typeof v.hasAmbientDecl === 'boolean' &&
    isStringArray(v.hazardReasons) &&
    isNonNegInt(v.stringCode) &&
    isNonNegInt(v.computedAny) &&
    isNonNegInt(v.globalStringCodeCount) &&
    isFileOpaqueSites(v.opaqueSites)
  );
}

function validateCheckpointPayload(
  raw: unknown,
  expectedPlanKey: string,
): raw is SerializedSessionCheckpoint {
  if (!isPlainObject(raw)) return false;
  if (
    typeof raw.planKey !== 'string' ||
    raw.planKey !== expectedPlanKey ||
    raw.planKey.length === 0
  ) {
    return false;
  }
  if (raw.safeForIncremental !== true) return false;
  if (!isRepoFlags(raw.flags)) return false;
  if (!Array.isArray(raw.hashes) || raw.hashes.length > MAX_HASH_ENTRIES) return false;
  const hashMap = new Map<string, string>();
  for (const entry of raw.hashes) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [p, h] = entry;
    if (typeof p !== 'string' || safeRelPath(p) !== p) return false;
    if (typeof h !== 'string' || (h !== '' && !SHA256_HEX_RE.test(h))) return false;
    if (hashMap.has(p)) return false;
    hashMap.set(p, h);
  }
  if (
    !isStringArray(raw.orderedFiles) ||
    raw.orderedFiles.length === 0 ||
    raw.orderedFiles.length > MAX_HASH_ENTRIES
  ) {
    return false;
  }
  if (!Array.isArray(raw.records) || raw.records.length !== raw.orderedFiles.length) return false;
  const recordPaths = new Set<string>();
  for (let i = 0; i < raw.records.length; i++) {
    const rec = raw.records[i];
    if (!isPerFileFacts(rec, hashMap)) return false;
    if (rec.path !== raw.orderedFiles[i]) return false;
    if (recordPaths.has(rec.path)) return false;
    recordPaths.add(rec.path);
  }
  if (
    !Array.isArray(raw.projects) ||
    raw.projects.length === 0 ||
    raw.projects.length > MAX_PROJECTS
  ) {
    return false;
  }
  for (const pm of raw.projects) {
    if (!isPerProjectMeta(pm, recordPaths)) return false;
  }
  return true;
}

function safeUnlinkCheckpoint(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (st.isDirectory() && !st.isSymbolicLink()) return;
    rmSync(filePath, { force: true });
  } catch {
    // Ignore missing or already unlinked file.
  }
}

/**
 * Atomically writes a verified, `0600`-protected checkpoint to `filePath`.
 * Refuses to follow symlinks and fails closed without throwing or leaking paths.
 */
export function savePreciseCheckpoint(
  filePath: string,
  commit: string,
  data: SerializedSessionCheckpoint,
  options: CheckpointOptions = {},
): CheckpointSaveResult {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES;
  const maxDecompressedBytes =
    options.maxDecompressedBytes ??
    (options.maxBytes !== undefined
      ? Math.max(options.maxBytes, DEFAULT_MAX_DECOMPRESSED_BYTES)
      : DEFAULT_MAX_DECOMPRESSED_BYTES);

  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return { ok: false, reason: 'invalid-path', ms: ms() };
  }
  if (typeof commit !== 'string' || commit.length === 0 || commit.length > 128) {
    return { ok: false, reason: 'invalid-commit', ms: ms() };
  }
  if (!data.safeForIncremental || data.records.length === 0) {
    return { ok: false, reason: 'not-incremental-safe', ms: ms() };
  }

  const dir = dirname(filePath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { ok: false, reason: 'invalid-dir', ms: ms() };
    }
  } catch {
    return { ok: false, reason: 'dir-failed', ms: ms() };
  }

  let uncompressedBuf: Buffer;
  let containerBuf: Buffer;
  try {
    const envelope: PreciseCheckpointEnvelope = {
      version: CHECKPOINT_VERSION,
      schema: PRECISE_SCHEMA,
      analyzer: ANALYZER,
      commit,
      planKey: data.planKey,
      payload: data,
    };
    uncompressedBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
    if (uncompressedBuf.byteLength > maxDecompressedBytes) {
      return { ok: false, reason: 'too-large', ms: ms() };
    }
    containerBuf = encodePreciseCheckpointContainer(uncompressedBuf);
  } catch {
    return { ok: false, reason: 'serialize-failed', ms: ms() };
  }

  if (containerBuf.byteLength > maxBytes) {
    return { ok: false, reason: 'too-large', ms: ms() };
  }

  const tmpPath = join(dir, `.precise-cp-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let fd = -1;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    let offset = 0;
    while (offset < containerBuf.byteLength) {
      const n = writeSync(fd, containerBuf, offset, containerBuf.byteLength - offset);
      if (n <= 0) throw new Error('short write');
      offset += n;
    }
    fsyncSync(fd);
    fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = -1;

    // Never replace or follow a symlink at the target checkpoint path.
    try {
      const targetSt = lstatSync(filePath);
      if (targetSt.isSymbolicLink() || targetSt.isDirectory()) {
        rmSync(tmpPath, { force: true });
        return { ok: false, reason: 'target-unsafe', ms: ms() };
      }
    } catch {
      // Target does not exist yet.
    }

    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort defensive mode hardening.
    }
    return {
      ok: true,
      bytes: containerBuf.byteLength,
      uncompressedBytes: uncompressedBuf.byteLength,
      ms: ms(),
    };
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
    return { ok: false, reason: 'write-failed', ms: ms() };
  }
}

/**
 * Loads, zip-bomb-checks, decompresses, and cryptographically verifies an on-disk checkpoint.
 * Fails closed cleanly on any missing, symlinked, insecure-mode, oversized, zip-bomb, truncated,
 * corrupted, tampered, legacy v1, wrong-analyzer, wrong-schema, or mismatched-planKey checkpoint
 * (deleting invalid files without throwing or leaking filesystem paths).
 */
export function loadPreciseCheckpoint(
  filePath: string,
  expectedPlanKey?: string,
  options: CheckpointOptions = {},
): CheckpointLoadResult {
  const started = performance.now();
  const loadMs = () => Math.round(performance.now() - started);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES;
  const maxDecompressedBytes =
    options.maxDecompressedBytes ??
    (options.maxBytes !== undefined ? options.maxBytes : DEFAULT_MAX_DECOMPRESSED_BYTES);
  const unlinkOnFailure = options.unlinkOnFailure ?? true;
  const allowNonPrivateSource = options.allowNonPrivateSource === true;
  const requireExactAnalyzer = options.requireExactAnalyzer ?? true;

  const reject = (reason: string, unlink: boolean): CheckpointLoadResult => {
    if (unlink && unlinkOnFailure) safeUnlinkCheckpoint(filePath);
    return { ok: false, reason, loadMs: loadMs() };
  };

  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return reject('invalid-path', false);
  }

  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(filePath);
  } catch {
    return reject('missing', false);
  }

  if (lst.isSymbolicLink()) return reject('symlink', true);
  if (!lst.isFile()) return reject('not-file', false);
  if (!allowNonPrivateSource && (lst.mode & 0o077) !== 0)
    return reject('insecure-permissions', true);
  if (lst.size === 0) return reject('empty', true);
  if (lst.size > maxBytes) return reject('too-large', true);

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let fd = -1;
  let fileBuf: Buffer;
  try {
    fd = openSync(filePath, openFlags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      closeSync(fd);
      fd = -1;
      return reject('not-file', false);
    }
    if (!allowNonPrivateSource && (fst.mode & 0o077) !== 0) {
      closeSync(fd);
      fd = -1;
      return reject('insecure-permissions', true);
    }
    if (fst.size <= 0 || fst.size > maxBytes) {
      closeSync(fd);
      fd = -1;
      return reject(fst.size <= 0 ? 'empty' : 'too-large', true);
    }
    fileBuf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, fileBuf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    closeSync(fd);
    fd = -1;
    if (offset !== fst.size) return reject('truncated', true);
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    return reject('read-failed', true);
  }

  // Backward-safe rejection of legacy v1 plain JSON or truncated/corrupt files.
  if (fileBuf.byteLength < CHECKPOINT_HEADER_BYTES) {
    return reject(fileBuf[0] === 0x7b ? 'corrupt-json' : 'corrupt-header', true);
  }
  if (!fileBuf.subarray(0, 4).equals(CHECKPOINT_MAGIC)) {
    if (fileBuf[0] === 0x7b) {
      // Distinguish legacy v1 plain-JSON checkpoint from garbage JSON in O(1) without parsing the whole file.
      const head = fileBuf.subarray(0, Math.min(fileBuf.byteLength, 256)).toString('utf8');
      if (/^\s*\{\s*"version"\s*:\s*1\b/.test(head)) return reject('stale-version', true);
      return reject('corrupt-json', true);
    }
    return reject('corrupt-magic', true);
  }

  const version = fileBuf.readUInt16BE(4);
  if (version !== CHECKPOINT_VERSION) return reject('stale-version', true);
  const codec = fileBuf.readUInt8(6);
  const flags = fileBuf.readUInt8(7);
  if (codec !== CHECKPOINT_CODEC_ZSTD || flags !== 0) return reject('unsupported-codec', true);

  const declaredUncompressed = fileBuf.readUInt32BE(8);
  const declaredCompressed = fileBuf.readUInt32BE(12);
  const actualCompressed = fileBuf.byteLength - CHECKPOINT_HEADER_BYTES;
  if (declaredCompressed <= 0 || declaredCompressed !== actualCompressed) {
    return reject('truncated', true);
  }
  if (declaredUncompressed < 2) return reject('corrupt-header', true);
  if (declaredUncompressed > maxDecompressedBytes) return reject('decompressed-too-large', true);

  const expectedDigest = fileBuf.subarray(16, 48);
  const compressedSlice = fileBuf.subarray(CHECKPOINT_HEADER_BYTES);

  // Decompress under strict output-length and window-log bounds (zip-bomb immune).
  const hardOutputCap = Math.min(maxDecompressedBytes, declaredUncompressed);
  let decompressed: Buffer;
  try {
    decompressed = zstdDecompressSync(compressedSlice, {
      maxOutputLength: hardOutputCap,
      params: {
        [zlibConstants.ZSTD_d_windowLogMax]: MAX_ZSTD_WINDOW_LOG,
      },
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') return reject('decompressed-bomb', true);
    return reject('corrupt-zstd', true);
  }

  if (decompressed.byteLength !== declaredUncompressed) {
    return reject('decompressed-size-mismatch', true);
  }

  // Cryptographically verify exact uncompressed bytes BEFORE handing anything to JSON.parse.
  const actualDigest = createHash('sha256').update(decompressed).digest();
  if (
    actualDigest.length !== expectedDigest.length ||
    !timingSafeEqual(actualDigest, expectedDigest)
  ) {
    return reject('integrity-mismatch', true);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decompressed.toString('utf8'));
  } catch {
    return reject('corrupt-json', true);
  }

  if (!isPlainObject(parsed)) return reject('invalid-envelope', true);
  for (const k of Object.keys(parsed)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(k)) return reject('unknown-envelope-key', true);
  }
  if (hasForbiddenKeys(parsed)) return reject('forbidden-keys', true);

  if (parsed.version !== CHECKPOINT_VERSION) return reject('stale-version', true);
  if (parsed.schema !== PRECISE_SCHEMA) return reject('stale-schema', true);
  if (
    typeof parsed.analyzer !== 'string' ||
    parsed.analyzer.length === 0 ||
    parsed.analyzer.length > 256
  ) {
    return reject('stale-analyzer', true);
  }
  const analyzerMatchesLocal = parsed.analyzer === ANALYZER;
  if (requireExactAnalyzer && !analyzerMatchesLocal) return reject('stale-analyzer', true);
  if (
    !requireExactAnalyzer &&
    !/^typescript@7 \(tsgo\) checker over the snapshot only; analyzer [0-9a-f]{16}$/.test(
      parsed.analyzer,
    )
  ) {
    return reject('stale-analyzer', true);
  }
  if (
    typeof parsed.commit !== 'string' ||
    parsed.commit.length === 0 ||
    parsed.commit.length > 128
  ) {
    return reject('invalid-commit', true);
  }
  if (typeof parsed.planKey !== 'string' || parsed.planKey.length === 0) {
    return reject('invalid-plan-key', true);
  }
  if (expectedPlanKey !== undefined && parsed.planKey !== expectedPlanKey) {
    return reject('plan-key-mismatch', true);
  }

  if (!validateCheckpointPayload(parsed.payload, parsed.planKey)) {
    return reject('invalid-schema', true);
  }

  return {
    ok: true,
    commit: parsed.commit,
    analyzer: parsed.analyzer,
    analyzerMatchesLocal,
    schema: parsed.schema,
    version: parsed.version,
    planKey: parsed.planKey,
    sha256Hex: actualDigest.toString('hex'),
    data: parsed.payload,
    loadMs: loadMs(),
    compressedBytes: fileBuf.byteLength,
    uncompressedBytes: decompressed.byteLength,
  };
}
