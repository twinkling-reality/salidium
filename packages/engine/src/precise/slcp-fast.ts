/**
 * Sub-25ms zero-TypeScript indexed SLCP v2 warm-load fast path.
 *
 * Eliminates cold TS7 child-process spawn and JSON re-deserialization overhead when loading a
 * verified on-disk `SLCP` v2 checkpoint whose file hashes match the target snapshot:
 * - Tier 1 (Indexed SQLite fast-path, `<cpPath>.idx.sqlite`, `0600`, single-file immutable DB):
 *   Cryptographically verifies the sibling `.zst` container via SHA-256 (`O_NOFOLLOW`, `0600`),
 *   verifies `planKey` + per-file manifest hashes against `slcp_file_hashes`, and inflates
 *   pre-packed `Int32Array` columns directly in ~1-5 ms with zero `typescript` imports.
 * - Tier 2 (Direct in-process zero-TS SLCP v2 hydration):
 *   When `.idx.sqlite` is absent (for example after `salidium checkpoint import`), validates and
 *   assembles `PreciseFacts` + `Packed` columns directly from `SLCP` v2 in-process without
 *   spawning TS7, then atomically writes `<cpPath>.idx.sqlite` for subsequent loads.
 * - Dirty-file escalation:
 *   Whenever >= 1 file hash differs or any limit/soundness invariant requires re-extraction,
 *   immediately returns `{ status: 'dirty' }` or `{ status: 'escalate' }` so the resident
 *   incremental TS7 pool re-extracts only dirty + dependent files.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import {
  CHECKPOINT_CODEC_ZSTD,
  CHECKPOINT_HEADER_BYTES,
  CHECKPOINT_MAGIC,
  CHECKPOINT_VERSION,
  DEFAULT_MAX_CHECKPOINT_BYTES,
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  loadPreciseCheckpoint,
} from './checkpoint.ts';
import type {
  FileEntrySoundness,
  FileOpaqueSites,
  OpaqueSite,
  PerFileFacts,
  SerializedSessionCheckpoint,
} from './extract-incremental.ts';
import {
  ANALYZER,
  PRECISE_SCHEMA,
  type PreciseCall,
  type PreciseDecl,
  type PreciseFacts,
  type PreciseHow,
  type PreciseNameUse,
  type PreciseTypeOpen,
  type PreciseValueRef,
} from './extract-types.ts';
import { type Packed, type PackedColumns, type PackedMeta, packFacts } from './pack.ts';
import { type Plan, planProjects, scriptBearingFiles } from './projects.ts';
import { DEFAULT_PRECISE_LIMITS, type PreciseLimits } from './run.ts';

export const SLCP_FAST_INDEX_VERSION = 1;
const MAX_ZSTD_WINDOW_LOG = 25;
const ZSTD_LEVEL = 3;
const CONFIG_FILE_RE = /(?:^|\/)(?:[jt]sconfig(?:\.[^/]+)?\.json|package\.json)$/i;
const SCRIPT_BEARING_RE = /\.(?:vue|svelte|astro|marko|mdx|html?|xhtml)$/i;

const PACKED_COL_KEYS: readonly (keyof PackedColumns)[] = [
  'dPath',
  'dName',
  'dKind',
  'dLine',
  'dEnd',
  'dContainer',
  'dFlags',
  'cPath',
  'cLine',
  'cName',
  'cCaller',
  'cHow',
  'cFlags',
  'cImported',
  'cTargetStart',
  'cTargets',
  'vPath',
  'vLine',
  'vTarget',
  'vUse',
  'callersStart',
  'callersList',
  'overridesStart',
  'overridesList',
  'implStart',
  'implList',
  'aliasDecl',
  'aliasName',
  'rendersStart',
  'rendersList',
  'nameStart',
  'nameList',
  'pathStart',
  'pathList',
  'useCounts',
  'unresolvedByName',
  'memberOutsideKeys',
  'memberOutsideCounts',
  'escapeKeys',
  'escapeCounts',
  'typeOpenKeys',
  'typeOpenCounts',
  'decoratedKeys',
  'decoratedCounts',
  'external',
];

export interface SlcpFastIndexMetrics {
  totalDecls: number;
  totalSites: number;
  totalTypeBudgetUsed: number;
  totalContextBudgetUsed: number;
  totalProjects: number;
  totalFiles: number;
}

export type SlcpFastLoadOutcome =
  | {
      status: 'hit';
      source: 'sqlite-index' | 'slcp-direct';
      packed: Packed;
      loadMs: number;
      totalProjects: number;
      totalFiles: number;
      reusedFiles: number;
    }
  | { status: 'dirty'; dirtyCount: number; loadMs: number }
  | { status: 'miss'; reason: string; loadMs: number }
  | { status: 'corrupt'; reason: string; loadMs: number }
  | { status: 'escalate'; reason: string; loadMs: number };

export function slcpFastIndexPath(checkpointPath: string): string {
  return `${checkpointPath}.idx.sqlite`;
}

export function unlinkSlcpFastIndex(checkpointPath: string): void {
  const idxPath = slcpFastIndexPath(checkpointPath);
  for (const p of [idxPath, `${idxPath}-wal`, `${idxPath}-shm`, `${idxPath}-journal`]) {
    try {
      const st = lstatSync(p);
      if (st.isDirectory() && !st.isSymbolicLink()) continue;
      rmSync(p, { force: true });
    } catch {
      // Missing or already unlinked.
    }
  }
}

export function computePlanKey(plan: Plan): string {
  return JSON.stringify(
    plan.projects.map((p) => {
      let compilerOptions: unknown = null;
      try {
        const parsed = JSON.parse(p.text) as { compilerOptions?: unknown };
        compilerOptions = parsed.compilerOptions ?? null;
      } catch {
        compilerOptions = p.text;
      }
      return {
        dir: p.dir,
        config: p.config,
        from: p.from,
        compilerOptions,
      };
    }),
  );
}

interface VerifiedContainerHeader {
  ok: true;
  containerSha256: string;
  uncompressedSha256Hex: string;
  compressedBytes: number;
  uncompressedBytes: number;
}

function readVerifiedContainerHeader(
  filePath: string,
  maxBytes: number,
  maxDecompressedBytes: number,
): VerifiedContainerHeader | { ok: false; reason: string; missing?: boolean } {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return { ok: false, reason: 'invalid-path' };
  }
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(filePath);
  } catch {
    return { ok: false, reason: 'missing', missing: true };
  }
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!lst.isFile()) return { ok: false, reason: 'not-file' };
  if ((lst.mode & 0o077) !== 0) return { ok: false, reason: 'insecure-permissions' };
  if (lst.size === 0) return { ok: false, reason: 'empty' };
  if (lst.size > maxBytes) return { ok: false, reason: 'too-large' };

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let fd = -1;
  let buf: Buffer;
  try {
    fd = openSync(filePath, openFlags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || (fst.mode & 0o077) !== 0) {
      return { ok: false, reason: 'insecure-permissions' };
    }
    if (fst.size < CHECKPOINT_HEADER_BYTES || fst.size > maxBytes) {
      return { ok: false, reason: fst.size > maxBytes ? 'too-large' : 'corrupt-header' };
    }
    buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== fst.size) return { ok: false, reason: 'truncated' };
  } catch {
    return { ok: false, reason: 'read-failed' };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (!buf.subarray(0, 4).equals(CHECKPOINT_MAGIC)) {
    return { ok: false, reason: buf[0] === 0x7b ? 'corrupt-json' : 'corrupt-magic' };
  }
  if (buf.readUInt16BE(4) !== CHECKPOINT_VERSION) return { ok: false, reason: 'stale-version' };
  if (buf.readUInt8(6) !== CHECKPOINT_CODEC_ZSTD || buf.readUInt8(7) !== 0) {
    return { ok: false, reason: 'unsupported-codec' };
  }
  const declaredUncompressed = buf.readUInt32BE(8);
  const declaredCompressed = buf.readUInt32BE(12);
  const actualCompressed = buf.byteLength - CHECKPOINT_HEADER_BYTES;
  if (declaredCompressed <= 0 || declaredCompressed !== actualCompressed) {
    return { ok: false, reason: 'truncated' };
  }
  if (declaredUncompressed < 2 || declaredUncompressed > maxDecompressedBytes) {
    return { ok: false, reason: 'decompressed-too-large' };
  }

  return {
    ok: true,
    containerSha256: createHash('sha256').update(buf).digest('hex'),
    uncompressedSha256Hex: buf.subarray(16, 48).toString('hex'),
    compressedBytes: buf.byteLength,
    uncompressedBytes: declaredUncompressed,
  };
}

function collectRelevantSnapshotHashes(snapshot: OpenSnapshot, plan: Plan): Map<string, string> {
  const manifestSha = new Map<string, string>();
  for (const f of snapshot.manifest.files) manifestSha.set(f.path, f.sha256 ?? '');

  const out = new Map<string, string>();
  for (const proj of plan.projects) {
    for (const p of proj.files) {
      out.set(p, manifestSha.get(p) ?? '');
    }
  }
  for (const f of snapshot.manifest.files) {
    if (CONFIG_FILE_RE.test(f.path) || SCRIPT_BEARING_RE.test(f.path) || f.path.endsWith('.d.ts')) {
      out.set(f.path, f.sha256 ?? '');
    }
  }
  return out;
}

function countHashDiffs(
  prevHashes: ReadonlyMap<string, string>,
  nextHashes: ReadonlyMap<string, string>,
): number {
  let diffs = 0;
  for (const [p, h] of nextHashes) {
    if (prevHashes.get(p) !== h) diffs++;
  }
  for (const p of prevHashes.keys()) {
    if (!nextHashes.has(p)) diffs++;
  }
  return diffs;
}

function encodePackedBlobs(packed: Packed): {
  metaJson: string;
  stringsZst: Buffer;
  colsManifestJson: string;
  colsZst: Buffer;
} {
  const lengths: number[] = [];
  let totalInts = 0;
  for (const key of PACKED_COL_KEYS) {
    const arr = packed.cols[key];
    lengths.push(arr.length);
    totalInts += arr.length;
  }
  const rawCols = Buffer.allocUnsafe(totalInts * 4);
  let byteOffset = 0;
  for (const key of PACKED_COL_KEYS) {
    const arr = packed.cols[key];
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    rawCols.set(bytes, byteOffset);
    byteOffset += arr.byteLength;
  }
  const zstdOpts = {
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
      [zlibConstants.ZSTD_c_checksumFlag]: 1,
      [zlibConstants.ZSTD_c_contentSizeFlag]: 1,
    },
  };
  return {
    metaJson: JSON.stringify(packed.meta),
    stringsZst: zstdCompressSync(Buffer.from(JSON.stringify(packed.strings), 'utf8'), zstdOpts),
    colsManifestJson: JSON.stringify(lengths),
    colsZst: zstdCompressSync(rawCols, zstdOpts),
  };
}

function decodePackedBlobs(
  metaJson: string,
  stringsZst: Uint8Array,
  colsManifestJson: string,
  colsZst: Uint8Array,
  maxDecompressedBytes: number,
): Packed | null {
  let meta: PackedMeta;
  let lengths: number[];
  try {
    meta = JSON.parse(metaJson) as PackedMeta;
    lengths = JSON.parse(colsManifestJson) as number[];
  } catch {
    return null;
  }
  if (
    !meta ||
    typeof meta !== 'object' ||
    !Array.isArray(lengths) ||
    lengths.length !== PACKED_COL_KEYS.length
  ) {
    return null;
  }
  let totalInts = 0;
  for (const len of lengths) {
    if (!Number.isInteger(len) || len < 0 || len > 50_000_000) return null;
    totalInts += len;
  }
  const expectedColBytes = totalInts * 4;
  if (expectedColBytes > maxDecompressedBytes) return null;

  let stringsBuf: Buffer;
  let colsBuf: Buffer;
  try {
    stringsBuf = zstdDecompressSync(stringsZst, {
      maxOutputLength: maxDecompressedBytes,
      params: { [zlibConstants.ZSTD_d_windowLogMax]: MAX_ZSTD_WINDOW_LOG },
    });
    colsBuf = zstdDecompressSync(colsZst, {
      maxOutputLength: Math.max(4, expectedColBytes),
      params: { [zlibConstants.ZSTD_d_windowLogMax]: MAX_ZSTD_WINDOW_LOG },
    });
  } catch {
    return null;
  }
  if (colsBuf.byteLength !== expectedColBytes) return null;

  let strings: unknown;
  try {
    strings = JSON.parse(stringsBuf.toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(strings) || !strings.every((s) => typeof s === 'string')) return null;

  const colsRecord: Partial<PackedColumns> = {};
  let byteOffset = 0;
  for (let i = 0; i < PACKED_COL_KEYS.length; i++) {
    const key = PACKED_COL_KEYS[i]!;
    const len = lengths[i]!;
    const byteLen = len * 4;
    const copy = new Uint8Array(byteLen);
    if (byteLen > 0) copy.set(colsBuf.subarray(byteOffset, byteOffset + byteLen));
    colsRecord[key] = new Int32Array(copy.buffer);
    byteOffset += byteLen;
  }

  return {
    meta,
    strings: strings as string[],
    cols: colsRecord as PackedColumns,
  };
}

/**
 * Atomically writes a `0600` single-file SQLite indexed fast-path cache beside `checkpointPath`.
 * Never throws; fails closed quietly on unsafe targets or I/O errors.
 */
export function saveSlcpFastIndex(
  checkpointPath: string,
  snapshot: OpenSnapshot,
  packed: Packed,
  limits: Partial<PreciseLimits> = {},
  metrics?: Partial<SlcpFastIndexMetrics>,
): boolean {
  const lim: PreciseLimits = { ...DEFAULT_PRECISE_LIMITS, ...limits };
  const header = readVerifiedContainerHeader(
    checkpointPath,
    DEFAULT_MAX_CHECKPOINT_BYTES,
    DEFAULT_MAX_DECOMPRESSED_BYTES,
  );
  if (!header.ok) return false;

  const idxPath = slcpFastIndexPath(checkpointPath);
  const dir = dirname(idxPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;
    try {
      const targetSt = lstatSync(idxPath);
      if (targetSt.isSymbolicLink() || targetSt.isDirectory()) return false;
    } catch {
      // Does not exist yet.
    }
  } catch {
    return false;
  }

  const plan = planProjects(snapshot, { maxFiles: lim.maxFiles });
  if (plan.leftOut > 0) return false;
  const planKey = computePlanKey(plan);
  const hashes = collectRelevantSnapshotHashes(snapshot, plan);
  const blobs = encodePackedBlobs(packed);

  const tmpPath = join(dir, `.slcp-idx-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(tmpPath);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE slcp_index_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL,
        schema_ver INTEGER NOT NULL,
        analyzer TEXT NOT NULL,
        container_sha256 TEXT NOT NULL,
        uncompressed_sha256 TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        plan_key TEXT NOT NULL,
        total_decls INTEGER NOT NULL,
        total_sites INTEGER NOT NULL,
        total_type_budget INTEGER NOT NULL,
        total_context_budget INTEGER NOT NULL,
        total_projects INTEGER NOT NULL,
        total_files INTEGER NOT NULL,
        meta_json TEXT NOT NULL,
        strings_zst BLOB NOT NULL,
        cols_manifest_json TEXT NOT NULL,
        cols_zst BLOB NOT NULL
      );
      CREATE TABLE slcp_file_hashes (
        path TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    db.exec('BEGIN');
    db.prepare(`
      INSERT INTO slcp_index_meta (
        singleton, version, schema_ver, analyzer, container_sha256, uncompressed_sha256,
        commit_sha, plan_key, total_decls, total_sites, total_type_budget, total_context_budget,
        total_projects, total_files, meta_json, strings_zst, cols_manifest_json, cols_zst
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      SLCP_FAST_INDEX_VERSION,
      PRECISE_SCHEMA,
      ANALYZER,
      header.containerSha256,
      header.uncompressedSha256Hex,
      snapshot.commit,
      planKey,
      metrics?.totalDecls ?? packed.cols.dName.length,
      metrics?.totalSites ?? packed.cols.cLine.length,
      metrics?.totalTypeBudgetUsed ?? 0,
      metrics?.totalContextBudgetUsed ?? 0,
      metrics?.totalProjects ?? plan.projects.length,
      metrics?.totalFiles ?? packed.meta.files.length,
      blobs.metaJson,
      blobs.stringsZst,
      blobs.colsManifestJson,
      blobs.colsZst,
    );
    const insHash = db.prepare('INSERT INTO slcp_file_hashes (path, sha256) VALUES (?, ?)');
    for (const [path, sha] of hashes) {
      insHash.run(path, sha);
    }
    db.exec('COMMIT');
    db.close();
    db = null;

    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, idxPath);
    chmodSync(idxPath, 0o600);
    return true;
  } catch {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    return false;
  }
}

function emptyOpaqueSites(): FileOpaqueSites {
  return {
    covariantMutable: null,
    slotCallableOrBridge: null,
    droppedWidthCap: null,
    reexposedWidthCap: null,
  };
}

function opaqueSitesMask(s: FileOpaqueSites): number {
  let m = 0;
  if (s.covariantMutable !== null) m |= 1;
  if (s.slotCallableOrBridge !== null) m |= 2;
  if (s.droppedWidthCap !== null) m |= 4;
  if (s.reexposedWidthCap !== null) m |= 8;
  return m;
}

function mergeOpaqueSitesInto(dst: FileOpaqueSites, src: FileOpaqueSites): void {
  if (!dst.covariantMutable && src.covariantMutable) dst.covariantMutable = src.covariantMutable;
  if (!dst.slotCallableOrBridge && src.slotCallableOrBridge)
    dst.slotCallableOrBridge = src.slotCallableOrBridge;
  if (!dst.droppedWidthCap && src.droppedWidthCap) dst.droppedWidthCap = src.droppedWidthCap;
  if (!dst.reexposedWidthCap && src.reexposedWidthCap)
    dst.reexposedWidthCap = src.reexposedWidthCap;
}

function sameEntrySoundness(a: FileEntrySoundness, b: FileEntrySoundness): boolean {
  return (
    a.buildPartialAlready === b.buildPartialAlready &&
    a.hasStringCode === b.hasStringCode &&
    a.hasGlobalHazard === b.hasGlobalHazard &&
    a.opaqueMask === b.opaqueMask
  );
}

/**
 * Pure zero-TypeScript in-process assembly of `PreciseFacts` from a verified `SLCP` v2 checkpoint
 * when 0 files have changed. Mirrors `IncrementalPreciseSession.assembleAndFinalize` +
 * `finalizePreciseFacts` bit-for-bit without loading the `typescript` runtime.
 */
function assembleFactsFromCheckpoint(
  snapshot: OpenSnapshot,
  plan: Plan,
  data: SerializedSessionCheckpoint,
  limits: PreciseLimits,
): { facts: PreciseFacts; metrics: SlcpFastIndexMetrics } | null {
  if (!data.safeForIncremental || data.records.length === 0 || plan.leftOut > 0) return null;

  const scriptFiles = scriptBearingFiles(snapshot);
  if (scriptFiles.analysed.length > 0) return null;

  const recordByPath = new Map<string, PerFileFacts>();
  for (const rec of data.records) recordByPath.set(rec.path, rec);

  const allPlanFiles: string[] = [];
  const fileToProject = new Map<string, Plan['projects'][number]>();
  const seenPlan = new Set<string>();
  for (const proj of plan.projects) {
    for (const p of proj.files) {
      if (seenPlan.has(p)) continue;
      seenPlan.add(p);
      allPlanFiles.push(p);
      fileToProject.set(p, proj);
    }
  }
  if (allPlanFiles.length !== data.orderedFiles.length) return null;
  for (let i = 0; i < allPlanFiles.length; i++) {
    if (allPlanFiles[i] !== data.orderedFiles[i]) return null;
  }

  let totalStringCode = 0;
  let totalComputedAny = 0;
  let totalContexts = 0;
  let totalTypeErrors = 0;
  let totalTypeBudgetUsed = 0;
  let totalContextBudgetUsed = 0;
  let totalSiteCount = 0;
  let curProjCfg = '';
  let curProjStartStringCode = 0;
  const canonGlobalStringCode: OpaqueSite[] = [];
  const canonOpaque = emptyOpaqueSites();

  for (const path of allPlanFiles) {
    const pCfg = fileToProject.get(path)!.config;
    if (pCfg !== curProjCfg) {
      curProjCfg = pCfg;
      curProjStartStringCode = totalStringCode;
    }
    const rec = recordByPath.get(path);
    if (!rec || rec.soundness.triggeredPartial) return null;
    const expectedEntry: FileEntrySoundness = {
      buildPartialAlready: scriptFiles.unanalysed + curProjStartStringCode > 0 || plan.leftOut > 0,
      hasStringCode: totalStringCode > 0,
      hasGlobalHazard: totalComputedAny > 0 && canonGlobalStringCode.length > 0,
      opaqueMask: opaqueSitesMask(canonOpaque),
    };
    if (!sameEntrySoundness(expectedEntry, rec.soundness.entry)) return null;

    totalStringCode += rec.soundness.stringCodeDelta;
    totalComputedAny += rec.soundness.computedAnyDelta;
    totalContexts += rec.soundness.contextsDelta;
    totalTypeErrors += rec.soundness.typeErrorsDelta;
    totalTypeBudgetUsed += rec.soundness.typeBudgetDelta;
    totalContextBudgetUsed += rec.soundness.contextBudgetDelta;
    totalSiteCount += rec.soundness.siteCountDelta;
    for (const g of rec.soundness.globalStringCode) canonGlobalStringCode.push(g);
    mergeOpaqueSitesInto(canonOpaque, rec.soundness.opaqueSites);
  }

  if (
    totalTypeBudgetUsed >= limits.maxTypes ||
    totalContextBudgetUsed >= limits.maxTypes * 10 ||
    totalSiteCount >= limits.maxSites
  ) {
    return null;
  }

  // Build dense declaration table and verify container resolution.
  const decls: PreciseDecl[] = [];
  const declByKey = new Map<string, number>();
  for (const path of allPlanFiles) {
    const rec = recordByPath.get(path)!;
    const fileKeyToId = new Map<string, number>();
    for (const sd of rec.decls) {
      const id = decls.length;
      fileKeyToId.set(sd.key, id);
      declByKey.set(sd.key, id);
      decls.push({
        id,
        path: sd.path,
        name: sd.name,
        kind: sd.kind,
        line: sd.line,
        endLine: sd.endLine,
        container: null,
        ...(sd.overload ? { overload: true as const } : {}),
      });
    }
    for (const sd of rec.decls) {
      if (sd.containerKey !== null) {
        const id = fileKeyToId.get(sd.key);
        const cid = fileKeyToId.get(sd.containerKey);
        if (id === undefined || cid === undefined) return null;
        decls[id]!.container = cid;
      }
    }
  }
  if (decls.length >= limits.maxDecls) return null;

  const manifestSha = new Map<string, string>();
  for (const f of snapshot.manifest.files) manifestSha.set(f.path, f.sha256 ?? '');

  const analysed: { path: string; sha256: string }[] = [];
  const unresolvedImports: { path: string; line: number; spec: string }[] = [];
  const seenUnresolved = new Set<string>();
  const pushUnresolvedImport = (path: string, line: number, spec: string): void => {
    const k = `${path}:${line}:${spec}`;
    if (seenUnresolved.has(k)) return;
    seenUnresolved.add(k);
    unresolvedImports.push({ path, line, spec });
  };

  const calls: PreciseCall[] = [];
  const valueRefs: PreciseValueRef[] = [];
  const nameUses: PreciseNameUse[] = [];
  const memberReads: PreciseNameUse[] = [];
  const aliasNames: { target: number; name: string }[] = [];
  const seenAliases = new Set<string>();
  const pushAliasName = (target: number, name: string): void => {
    const k = `${target}\0${name}`;
    if (seenAliases.has(k)) return;
    seenAliases.add(k);
    aliasNames.push({ target, name });
  };
  const escapes: { path: string; line: number; file: string }[] = [];
  const reexports = new Map<string, Set<string>>();
  const typeOpens: PreciseTypeOpen[] = [];
  const decorated = new Set<number>();
  const bases = new Map<number, Set<number>>();
  const externalBases = new Set<number>();

  for (const path of allPlanFiles) {
    const rec = recordByPath.get(path)!;
    analysed.push({ path, sha256: manifestSha.get(path) ?? rec.sha256 });
    for (const ui of rec.unresolvedImports) pushUnresolvedImport(ui.path, ui.line, ui.spec);

    for (const sc of rec.calls) {
      let caller: number | null = null;
      if (sc.callerKey !== null) {
        const cid = declByKey.get(sc.callerKey);
        if (cid === undefined) return null;
        caller = cid;
      }
      const targets: number[] = [];
      for (const tk of sc.targetKeys) {
        const tid = declByKey.get(tk);
        if (tid === undefined) return null;
        targets.push(tid);
      }
      calls.push({
        path: sc.path,
        line: sc.line,
        caller,
        name: sc.name,
        ...(sc.member ? { member: true as const } : {}),
        ...(sc.super ? { super: true as const } : {}),
        ...(sc.imported !== undefined ? { imported: sc.imported } : {}),
        targets,
        how: sc.how,
      });
    }
    for (const sv of rec.valueRefs) {
      const tid = declByKey.get(sv.targetKey);
      if (tid === undefined) return null;
      valueRefs.push({ path: sv.path, line: sv.line, target: tid, use: sv.use });
    }
    for (const nu of rec.nameUses) nameUses.push({ ...nu });
    for (const mr of rec.memberReads) memberReads.push({ ...mr });
    for (const al of rec.aliasNames) {
      const tid = declByKey.get(al.targetKey);
      if (tid === undefined) return null;
      pushAliasName(tid, al.name);
    }
    for (const esc of rec.escapes) escapes.push({ ...esc });
    if (rec.reexports.length > 0) reexports.set(path, new Set(rec.reexports));
    for (const to of rec.typeOpens) {
      const tid = declByKey.get(to.targetKey);
      if (tid === undefined) return null;
      typeOpens.push({ path: to.path, line: to.line, target: tid, why: to.why });
    }
    for (const dk of rec.decoratedKeys) {
      const did = declByKey.get(dk);
      if (did === undefined) return null;
      decorated.add(did);
    }
    for (const be of rec.bases) {
      const oid = declByKey.get(be.ownerKey);
      if (oid === undefined) return null;
      const bset = bases.get(oid) ?? new Set<number>();
      for (const bk of be.baseKeys) {
        const bid = declByKey.get(bk);
        if (bid === undefined) return null;
        bset.add(bid);
      }
      bases.set(oid, bset);
    }
    for (const ebk of rec.externalBaseKeys) {
      const eid = declByKey.get(ebk);
      if (eid === undefined) return null;
      externalBases.add(eid);
    }
  }

  // Mirror finalizePreciseFacts stage 4 cleanly with zero TS dependencies.
  let computedAny = totalComputedAny;
  let partial = false;
  if (canonOpaque.covariantMutable && canonOpaque.slotCallableOrBridge) {
    canonGlobalStringCode.push(canonOpaque.slotCallableOrBridge);
    computedAny++;
  }
  if (canonOpaque.droppedWidthCap && canonOpaque.reexposedWidthCap) {
    canonGlobalStringCode.push(canonOpaque.reexposedWidthCap);
    computedAny++;
  }

  const closure = new Map<string, string[]>();
  const moduleEscapes: { path: string; line: number; file: string }[] = [];
  for (const e of escapes) {
    let files = closure.get(e.file);
    if (!files) {
      const seenFiles = new Set<string>([e.file]);
      const queue = [e.file];
      while (queue.length > 0 && seenFiles.size < 2_000) {
        for (const next of reexports.get(queue.shift() as string) ?? []) {
          if (!seenFiles.has(next)) {
            seenFiles.add(next);
            queue.push(next);
          }
        }
      }
      files = [...seenFiles];
      closure.set(e.file, files);
    }
    for (const file of files) {
      if (moduleEscapes.length >= 100_000) partial = true;
      else moduleEscapes.push({ path: e.path, line: e.line, file });
    }
  }

  const membersOf = new Map<number, Map<string, number>>();
  const ctorIn = new Map<number, number[]>();
  for (const d of decls) {
    if (d.container === null) continue;
    if (d.kind === 'constructor') {
      ctorIn.set(d.container, [...(ctorIn.get(d.container) ?? []), d.id]);
    }
    if (
      d.kind !== 'method' &&
      d.kind !== 'member' &&
      d.kind !== 'property' &&
      d.kind !== 'accessor'
    ) {
      continue;
    }
    const m = membersOf.get(d.container) ?? new Map<string, number>();
    if (!m.has(d.name)) m.set(d.name, d.id);
    membersOf.set(d.container, m);
  }
  const links: { member: number; impl: number }[] = [];
  for (const [owner, members] of membersOf) {
    if (!bases.has(owner)) continue;
    for (const [name, impl] of members) {
      const seen = new Set<number>([owner]);
      const queue = [...(bases.get(owner) ?? [])];
      let steps = 0;
      while (queue.length > 0 && steps++ < 64) {
        const base = queue.shift() as number;
        if (seen.has(base)) continue;
        seen.add(base);
        const member = membersOf.get(base)?.get(name);
        if (member !== undefined) links.push({ member, impl });
        else for (const b of bases.get(base) ?? []) queue.push(b);
      }
    }
  }

  for (let changed = true, rounds = 0; changed && rounds < 64; rounds++) {
    changed = false;
    for (const [owner, set] of bases) {
      if (externalBases.has(owner)) continue;
      for (const b of set) {
        if (externalBases.has(b)) {
          externalBases.add(owner);
          changed = true;
          break;
        }
      }
    }
  }

  const ctorOf = (cls: number): number[] => {
    let c: number | undefined = cls;
    for (let steps = 0; c !== undefined && steps < 64; steps++) {
      const own = ctorIn.get(c);
      if (own !== undefined) return own;
      c = [...(bases.get(c) ?? [])].find((b) => (decls[b] as PreciseDecl).kind === 'class');
    }
    return [];
  };

  for (const c of calls) {
    for (const t of [...c.targets]) {
      if ((decls[t] as PreciseDecl).kind !== 'class') continue;
      for (const ctor of ctorOf(t)) if (!c.targets.includes(ctor)) c.targets.push(ctor);
    }
  }
  for (const v of [...valueRefs]) {
    if ((decls[v.target] as PreciseDecl).kind !== 'class') continue;
    for (const ctor of ctorOf(v.target)) valueRefs.push({ ...v, target: ctor });
  }
  const classAliases = new Map<number, Set<string>>();
  for (const a of aliasNames) {
    if ((decls[a.target] as PreciseDecl)?.kind !== 'class') continue;
    const set = classAliases.get(a.target) ?? new Set<string>();
    set.add(a.name);
    classAliases.set(a.target, set);
  }
  for (const d of decls) {
    if (d.kind !== 'class') continue;
    const ctors = ctorOf(d.id);
    if (ctors.length === 0) continue;
    for (const ctor of ctors) {
      pushAliasName(ctor, d.name);
      for (const alias of classAliases.get(d.id) ?? []) pushAliasName(ctor, alias);
    }
  }

  const baseOpenCount = typeOpens.length;
  for (let oi = 0; oi < baseOpenCount; oi++) {
    const o = typeOpens[oi]!;
    if (decls[o.target]?.kind === 'class') {
      for (const ctor of ctorOf(o.target)) {
        typeOpens.push({ path: o.path, line: o.line, target: ctor, why: o.why });
      }
    }
  }

  if (canonGlobalStringCode.length > 0) {
    const seenGlobalSites = new Set<string>();
    const seenGlobalFiles = new Set<string>();
    for (const g of canonGlobalStringCode) {
      const gKey = `${g.path}:${g.line}`;
      if (seenGlobalSites.has(gKey)) continue;
      seenGlobalSites.add(gKey);
      nameUses.push({ path: g.path, line: g.line, name: 'default' });
      if (!seenGlobalFiles.has(g.path)) {
        seenGlobalFiles.add(g.path);
        pushUnresolvedImport(g.path, g.line, 'Function(...)');
      }
      computedAny++;
    }
    const first = canonGlobalStringCode[0]!;
    for (const d of decls) {
      if (d.kind === 'class' || d.kind === 'constructor') {
        typeOpens.push({ path: first.path, line: first.line, target: d.id, why: 'outside' });
      }
    }
  }

  const byHow: Record<PreciseHow, number> = { resolved: 0, external: 0, local: 0, unresolved: 0 };
  for (const c of calls) byHow[c.how]++;

  const ignoredConfig: string[] = [];
  for (const p of plan.projects) {
    for (const ig of p.ignored) ignoredConfig.push(ig);
  }

  const facts: PreciseFacts = {
    schema: PRECISE_SCHEMA,
    commit: snapshot.commit,
    analyzer: ANALYZER,
    decls,
    calls,
    valueRefs,
    links,
    externalBases: [...externalBases].sort((a, b) => a - b),
    unresolvedImports,
    files: analysed,
    nameUses,
    memberReads,
    aliasNames,
    moduleEscapes,
    typeOpens,
    decorated: [...decorated].sort((a, b) => a - b),
    stats: {
      projects: plan.projects.length,
      files: analysed.length,
      leftOut: plan.leftOut,
      parseFailures: 0,
      partial,
      calls: byHow,
      vfs: {
        reads: 0,
        readBytes: 0,
        libReads: 0,
        refused: 0,
        refusedSample: [],
        overBudget: false,
      },
      timingsMs: {},
      ignoredConfig,
      computedAny,
      contexts: totalContexts,
      typeErrors: totalTypeErrors,
      scriptFiles: scriptFiles.unanalysed + totalStringCode,
    },
  };

  return {
    facts,
    metrics: {
      totalDecls: decls.length,
      totalSites: totalSiteCount,
      totalTypeBudgetUsed,
      totalContextBudgetUsed,
      totalProjects: plan.projects.length,
      totalFiles: analysed.length,
    },
  };
}

/**
 * Attempts a sub-25ms zero-TS warm load from `checkpointPath` (Tier 1 SQLite packed index,
 * then Tier 2 in-process SLCP v2 direct hydration).
 */
export function tryFastLoadFromSlcp(
  snapshot: OpenSnapshot,
  checkpointPath: string,
  limits: Partial<PreciseLimits> = {},
): SlcpFastLoadOutcome {
  const started = performance.now();
  const loadMs = () => Math.round((performance.now() - started) * 100) / 100;
  const lim: PreciseLimits = { ...DEFAULT_PRECISE_LIMITS, ...limits };

  const header = readVerifiedContainerHeader(
    checkpointPath,
    DEFAULT_MAX_CHECKPOINT_BYTES,
    DEFAULT_MAX_DECOMPRESSED_BYTES,
  );
  if (!header.ok) {
    if (header.missing) {
      unlinkSlcpFastIndex(checkpointPath);
      return { status: 'miss', reason: 'missing', loadMs: loadMs() };
    }
    unlinkSlcpFastIndex(checkpointPath);
    return { status: 'corrupt', reason: header.reason, loadMs: loadMs() };
  }

  const plan = planProjects(snapshot, { maxFiles: lim.maxFiles });
  if (plan.leftOut > 0) {
    return { status: 'escalate', reason: 'plan-left-out', loadMs: loadMs() };
  }
  const planKey = computePlanKey(plan);
  const nextHashes = collectRelevantSnapshotHashes(snapshot, plan);

  // Tier 1: Cryptographically matched SQLite indexed packed cache (<cpPath>.idx.sqlite).
  const idxPath = slcpFastIndexPath(checkpointPath);
  let idxHealthy = false;
  try {
    const st = lstatSync(idxPath);
    idxHealthy = !st.isSymbolicLink() && st.isFile() && (st.mode & 0o077) === 0;
  } catch {
    idxHealthy = false;
  }
  if (idxHealthy) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(idxPath, { readOnly: true });
      const row = db.prepare('SELECT * FROM slcp_index_meta WHERE singleton = 1').get() as
        | Record<string, unknown>
        | undefined;
      if (
        row &&
        row.version === SLCP_FAST_INDEX_VERSION &&
        row.schema_ver === PRECISE_SCHEMA &&
        row.analyzer === ANALYZER &&
        row.container_sha256 === header.containerSha256 &&
        row.uncompressed_sha256 === header.uncompressedSha256Hex &&
        row.plan_key === planKey
      ) {
        const totalDecls = Number(row.total_decls);
        const totalSites = Number(row.total_sites);
        const totalTypeBudget = Number(row.total_type_budget);
        const totalContextBudget = Number(row.total_context_budget);
        const totalProjects = Number(row.total_projects);
        const totalFiles = Number(row.total_files);

        const withinCaps =
          totalDecls < lim.maxDecls &&
          totalSites < lim.maxSites &&
          totalTypeBudget < lim.maxTypes &&
          totalContextBudget < lim.maxTypes * 10;

        const hashRows = db.prepare('SELECT path, sha256 FROM slcp_file_hashes').all() as Array<{
          path: string;
          sha256: string;
        }>;
        const prevHashes = new Map<string, string>();
        for (const hr of hashRows) prevHashes.set(hr.path, hr.sha256);

        const dirtyCount = countHashDiffs(prevHashes, nextHashes);
        if (dirtyCount > 0) {
          db.close();
          db = null;
          return { status: 'dirty', dirtyCount, loadMs: loadMs() };
        }
        if (!withinCaps) {
          db.close();
          db = null;
          return { status: 'escalate', reason: 'limits-exceeded', loadMs: loadMs() };
        }

        const packed = decodePackedBlobs(
          String(row.meta_json),
          row.strings_zst as Uint8Array,
          String(row.cols_manifest_json),
          row.cols_zst as Uint8Array,
          DEFAULT_MAX_DECOMPRESSED_BYTES,
        );
        db.close();
        db = null;
        if (packed) {
          if (packed.meta.commit !== snapshot.commit) {
            packed.meta = { ...packed.meta, commit: snapshot.commit };
          }
          return {
            status: 'hit',
            source: 'sqlite-index',
            packed,
            loadMs: loadMs(),
            totalProjects,
            totalFiles,
            reusedFiles: totalFiles,
          };
        }
      }
      if (db) {
        db.close();
        db = null;
      }
    } catch {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close errors.
        }
      }
      unlinkSlcpFastIndex(checkpointPath);
    }
  }

  // Tier 2: Pure zero-TS in-process SLCP v2 deserialization & assembly (handles freshly imported .zst).
  const loaded = loadPreciseCheckpoint(checkpointPath, undefined, {
    unlinkOnFailure: false,
    maxBytes: DEFAULT_MAX_CHECKPOINT_BYTES,
    maxDecompressedBytes: DEFAULT_MAX_DECOMPRESSED_BYTES,
  });
  if (!loaded.ok) {
    unlinkSlcpFastIndex(checkpointPath);
    return { status: 'corrupt', reason: loaded.reason, loadMs: loadMs() };
  }
  if (loaded.planKey !== planKey) {
    return { status: 'escalate', reason: 'plan-key-mismatch', loadMs: loadMs() };
  }

  const prevHashes = new Map<string, string>(loaded.data.hashes);
  const dirtyCount = countHashDiffs(prevHashes, nextHashes);
  if (dirtyCount > 0) {
    return { status: 'dirty', dirtyCount, loadMs: loadMs() };
  }

  const assembled = assembleFactsFromCheckpoint(snapshot, plan, loaded.data, lim);
  if (!assembled) {
    return { status: 'escalate', reason: 'assemble-escalate', loadMs: loadMs() };
  }

  const packed = packFacts(assembled.facts);
  saveSlcpFastIndex(checkpointPath, snapshot, packed, lim, assembled.metrics);

  return {
    status: 'hit',
    source: 'slcp-direct',
    packed,
    loadMs: loadMs(),
    totalProjects: assembled.metrics.totalProjects,
    totalFiles: assembled.metrics.totalFiles,
    reusedFiles: assembled.metrics.totalFiles,
  };
}
