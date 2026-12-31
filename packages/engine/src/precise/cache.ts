/**
 * The precise facts of one snapshot, cached as `<snapshot>/precise.json` (0600). The build child
 * writes the facts straight to a new file; it is checked and renamed into place, never serialised a
 * second time. Every load (a cached file or a fresh build) is parsed, checked against the manifest
 * and packed in a worker thread (`load-worker.ts`) with a heap limit and a deadline, so the service
 * thread only receives the packed columns (auditor-2, F2). A file whose schema, analyzer, commit or
 * file hashes do not match is removed and rebuilt.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { isPrivateFile } from '../util/private-fs.ts';
import { keepWorkerHeapLimits } from '../worker-heap.ts';
import { PRECISE_CHECKPOINT_FILE } from './checkpoint.ts';
import { sourceGaps } from './coverage.ts';
import type { IncrementalBuildStats } from './extract-incremental.ts';
import type { PartialPreciseMeta } from './extract-parallel.ts';
import { ANALYZER, PRECISE_SCHEMA } from './extract-types.ts';
import {
  type CheckpointBuildTelemetry,
  getSharedPrecisePool,
  type PoolSlotRole,
  type PreciseIncrementalPool,
} from './incremental-pool.ts';
import { PreciseIndex } from './index.ts';
import { resolveSiblingModulePath } from './module-path.ts';
import { decodePackedBinary, type Packed, packFacts, validFacts } from './pack.ts';
import {
  buildPrecise,
  COMPILER_IN_THIS_VERSION,
  DEFAULT_PRECISE_LIMITS,
  type PreciseFailure,
  type PreciseLimits,
} from './run.ts';
import { saveSlcpFastIndex, tryFastLoadFromSlcp } from './slcp-fast.ts';
import { overlaidSnapshotReader, sanitizeVfsOverlay, type VfsOverlay } from './vfs.ts';

export const PRECISE_CACHE = 'precise.json';

const WORKER_PATH = resolveSiblingModulePath(import.meta.url, 'load-worker');

export interface LoadedPrecise {
  index: PreciseIndex | null;
  failure: PreciseFailure | null;
  reused: boolean;
  ms: number;
  incrementalStats?: IncrementalBuildStats;
  checkpoint?: CheckpointBuildTelemetry;
}

export interface LoadOrBuildOptions {
  /** Stable repository key enabling resident incremental TS7 program reuse across commits. */
  repoKey?: string;
  /** Optional pool override (defaults to the shared incremental pool when `repoKey` is set). */
  pool?: PreciseIncrementalPool;
  /** Pool slot lane (`'reference'` runs in the dedicated reference slot and never evicts Tier-1 primary repos). */
  role?: PoolSlotRole;
  /** Optional verified disk checkpoint path (defaults to `<dirname(snapshot.dir)>/precise-checkpoint.zst`; `null` disables). */
  checkpointPath?: string | null;
  /**
   * Optional active/hinted repository-relative paths for demand-driven priority-ordered cold
   * multi-project extraction (e.g. look hits, room carry, or active working-tree edits).
   */
  hintPaths?: readonly string[];
  /**
   * Optional callback invoked with an in-memory partial `PreciseIndex` as soon as the priority
   * tsconfig project(s) finish during a cold multi-project build. Partial indexes ALWAYS have
   * `buildComplete === false` and are NEVER persisted to `<snapshot.dir>/precise.json`.
   */
  onPartialIndex?: (partialIndex: PreciseIndex, meta: PartialPreciseMeta) => void;
}

export interface LoadLimits {
  maxBytes: number;
  /** The worker is stopped after this long. */
  timeoutMs: number;
  /** Heap the worker may use, in MB. */
  heapMb: number;
}

type LoadResult = { ok: true; packed: Packed } | { ok: false; why: string };

type LoadManifestSource = {
  commit: string;
  manifest: { files: { path: string; sha256?: string }[] };
};

const INLINE_PACK_MAX_BYTES = 512 * 1024;

/** Parses, checks and packs a facts file (fast inline path for <= 512 KiB, worker thread above). */
export function loadPacked(
  file: string,
  snapshot: LoadManifestSource,
  limits: LoadLimits,
): Promise<LoadResult> {
  let fileSize = -1;
  try {
    fileSize = statSync(file).size;
  } catch {
    return Promise.resolve({ ok: false, why: 'unreadable' });
  }
  if (fileSize > limits.maxBytes) return Promise.resolve({ ok: false, why: 'too-large' });
  if (!WORKER_PATH || fileSize <= INLINE_PACK_MAX_BYTES) {
    // Fast path for small/medium repos and single-file bundles under identical size and manifest caps.
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      const manifestMap = new Map(snapshot.manifest.files.map((f) => [f.path, f.sha256 ?? '']));
      if (!validFacts(parsed, snapshot.commit, ANALYZER, PRECISE_SCHEMA, manifestMap)) {
        return Promise.resolve({ ok: false, why: 'stale' });
      }
      return Promise.resolve({ ok: true, packed: packFacts(parsed) });
    } catch {
      return Promise.resolve({ ok: false, why: 'unreadable' });
    }
  }
  return new Promise((resolve) => {
    let done = false;
    keepWorkerHeapLimits();
    const worker = new Worker(pathToFileURL(WORKER_PATH), {
      ...(WORKER_PATH.endsWith('.ts') ? { execArgv: ['--conditions=development'] } : {}),
      workerData: {
        file,
        commit: snapshot.commit,
        analyzer: ANALYZER,
        schema: PRECISE_SCHEMA,
        maxBytes: limits.maxBytes,
        manifest: snapshot.manifest.files.map((f) => [f.path, f.sha256 ?? '']),
      },
      resourceLimits: { maxOldGenerationSizeMb: limits.heapMb },
      env: {},
      stdout: true,
      stderr: true,
    });
    const finish = (r: LoadResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, why: 'timeout' }), limits.timeoutMs);
    worker.once('message', (m: LoadResult) => finish(m));
    worker.once('error', () => finish({ ok: false, why: 'failed' }));
    worker.once('exit', () => finish({ ok: false, why: 'failed' }));
  });
}

const absent = (ms: number): LoadedPrecise => ({
  index: null,
  failure: 'not-in-this-version',
  reused: false,
  ms,
});

export async function loadOrBuildPrecise(
  snapshot: OpenSnapshot,
  limits: Partial<PreciseLimits> = {},
  options: LoadOrBuildOptions = {},
): Promise<LoadedPrecise> {
  const gaps = sourceGaps(snapshot);
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const maxBytes = limits.maxFactsBytes ?? DEFAULT_PRECISE_LIMITS.maxFactsBytes;
  // Parsing and packing hold the parsed facts and the columns at once: a heap of 16 times the file.
  const load: LoadLimits = {
    maxBytes,
    timeoutMs: 30_000,
    heapMb: Math.max(256, Math.ceil((maxBytes * 16) / 1_048_576)),
  };
  const cached = join(snapshot.dir, PRECISE_CACHE);
  const there = lstatSync(cached, { throwIfNoEntry: false });
  if (there) {
    const r = isPrivateFile(there) ? await loadPacked(cached, snapshot, load) : null;
    if (r?.ok)
      return { index: new PreciseIndex(r.packed, { gaps }), failure: null, reused: true, ms: ms() };
    rmSync(cached, { force: true });
  }
  // The child writes the facts straight to a new file here; it is renamed into place once checked.
  const temp = join(snapshot.dir, `.precise-${randomBytes(6).toString('hex')}.json`);
  try {
    let incrementalStats: IncrementalBuildStats | undefined;
    let checkpoint: CheckpointBuildTelemetry | undefined;
    let failure: PreciseFailure | null = null;
    const pool = options.repoKey ? (options.pool ?? getSharedPrecisePool()) : null;
    const checkpointPath = options.repoKey
      ? options.checkpointPath === null
        ? undefined
        : (options.checkpointPath ?? join(dirname(snapshot.dir), PRECISE_CHECKPOINT_FILE))
      : undefined;
    const slotRole: PoolSlotRole = options.role === 'reference' ? 'reference' : 'primary';
    const hasResident =
      pool && options.repoKey
        ? slotRole === 'reference'
          ? pool.hasReferenceResident(options.repoKey)
          : pool.hasResident(options.repoKey)
        : false;
    const wantDemandCold =
      Boolean(options.hintPaths && options.hintPaths.length > 0 && options.onPartialIndex) &&
      !hasResident &&
      (!checkpointPath || !existsSync(checkpointPath));

    if (options.repoKey && !wantDemandCold) {
      // Sub-25ms zero-TS fast path for clean warm SLCP v2 checkpoint loads (indexed SQLite + direct SLCP).
      if (checkpointPath) {
        const fast = tryFastLoadFromSlcp(snapshot, checkpointPath, limits);
        if (fast.status === 'hit') {
          pool!.recordFastCheckpointHit(fast.loadMs);
          return {
            index: new PreciseIndex(fast.packed, { gaps }),
            failure: null,
            reused: true,
            ms: ms(),
            incrementalStats: {
              incremental: true,
              programReused: false,
              checkpointHydrated: true,
              totalProjects: fast.totalProjects,
              touchedProjects: 0,
              reusedProjects: fast.totalProjects,
              totalFiles: fast.totalFiles,
              changedFiles: 0,
              invalidatedFiles: 0,
              reusedFiles: fast.reusedFiles,
              fallbackReason: null,
              ms: Math.round(fast.loadMs),
            },
            checkpoint: {
              hit: true,
              loadMs: fast.loadMs,
              saved: false,
              fastPath: fast.source,
            },
          };
        }
      }

      if (!COMPILER_IN_THIS_VERSION) return absent(ms());
      const incBuilt = await pool!.build(
        options.repoKey,
        { commit: snapshot.commit, dir: snapshot.dir },
        temp,
        limits,
        {
          ...(checkpointPath ? { checkpointPath } : {}),
          role: slotRole,
        },
      );
      failure = incBuilt.failure;
      incrementalStats = incBuilt.incrementalStats;
      checkpoint = incBuilt.checkpoint;
    } else {
      const built = await buildPrecise({ commit: snapshot.commit, dir: snapshot.dir }, limits, {
        outFile: temp,
        parse: false,
        ...(options.hintPaths && options.hintPaths.length > 0
          ? { hintPaths: options.hintPaths }
          : {}),
        ...(options.onPartialIndex
          ? {
              onPartialFacts: (partialFacts, meta) => {
                // Enforce hard soundness invariant before surfacing any partial index:
                // partial facts must NEVER be written to precise.json and must ALWAYS keep buildComplete=false.
                if (!partialFacts.stats.partial || partialFacts.stats.leftOut <= 0) return;
                const partialIndex = new PreciseIndex(packFacts(partialFacts), { gaps });
                if (partialIndex.buildComplete) return;
                options.onPartialIndex?.(partialIndex, meta);
              },
            }
          : {}),
      });
      failure = built.failure;
    }
    if (failure) return { index: null, failure, reused: false, ms: ms() };
    const r = await loadPacked(temp, snapshot, load);
    if (!r.ok)
      return {
        index: null,
        failure:
          r.why === 'too-large' ? 'too-large' : r.why === 'timeout' ? 'timeout' : 'unreadable',
        reused: false,
        ms: ms(),
      };
    chmodSync(temp, 0o600);
    renameSync(temp, cached);
    if (checkpointPath && checkpoint?.saved) {
      saveSlcpFastIndex(checkpointPath, snapshot, r.packed, limits);
    }
    return {
      index: new PreciseIndex(r.packed, { gaps }),
      failure: null,
      reused: false,
      ms: ms(),
      ...(incrementalStats ? { incrementalStats } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    };
  } finally {
    rmSync(temp, { force: true });
  }
}

export interface BuildWorkingTreePreciseOptions extends LoadOrBuildOptions {
  /** Monotonic overlay revision tagged on the returned `PreciseIndex`. */
  workingTreeRevision?: number;
  /** Optional cancellation signal for background pre-warms. */
  signal?: AbortSignal;
}

/**
 * Builds a live compiler-precise TypeScript index over an uncommitted working-tree overlay on top
 * of `snapshot`. Never reads, writes, or modifies `<snapshot.dir>/precise.json` so committed
 * commit snapshots and pinned rooms stay strictly immutable and isolated.
 */
export async function buildWorkingTreePrecise(
  snapshot: OpenSnapshot,
  overlay: VfsOverlay,
  limits: Partial<PreciseLimits> = {},
  options: BuildWorkingTreePreciseOptions = {},
): Promise<LoadedPrecise> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  if (options.signal?.aborted) {
    return { index: null, failure: 'failed', reused: false, ms: 0 };
  }
  const basePaths = new Set(snapshot.manifest.files.map((f) => f.path));
  const sanitized = sanitizeVfsOverlay(overlay, basePaths);
  if (!sanitized.dirty) {
    // Empty/reverted working tree matches committed HEAD: reuse immutable committed index directly.
    return loadOrBuildPrecise(snapshot, limits, options);
  }

  const maxBytes = limits.maxFactsBytes ?? DEFAULT_PRECISE_LIMITS.maxFactsBytes;
  const plainOverlay: VfsOverlay = {
    overrides: Object.fromEntries([...sanitized.overrides.entries()].map(([p, f]) => [p, f.text])),
    deleted: [...sanitized.deleted].sort(),
  };
  const overlaid = overlaidSnapshotReader(snapshot, sanitized);

  // Write the working-tree packed columns to an isolated 0700 temp folder outside `snapshot.dir`
  // so the committed snapshot folder is never mutated and zero Worker thread / JSON parse occurs.
  const isoDir = join(
    tmpdir(),
    `salidium-precise-wt-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  mkdirSync(isoDir, { mode: 0o700, recursive: true });
  const temp = join(isoDir, 'facts.slpf');
  try {
    if (!COMPILER_IN_THIS_VERSION) return absent(ms());
    const pool = options.pool ?? getSharedPrecisePool();
    const repoKey = options.repoKey ?? dirname(snapshot.dir);
    const checkpointPath =
      options.checkpointPath === null
        ? undefined
        : (options.checkpointPath ?? join(dirname(snapshot.dir), PRECISE_CHECKPOINT_FILE));
    const incBuilt = await pool.buildWorkingTree(
      repoKey,
      { commit: snapshot.commit, dir: snapshot.dir },
      plainOverlay,
      temp,
      limits,
      {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(checkpointPath ? { checkpointPath } : {}),
        outputFormat: 'packed',
      },
    );
    if (options.signal?.aborted) {
      return { index: null, failure: 'failed', reused: false, ms: ms() };
    }
    if (incBuilt.failure) {
      return { index: null, failure: incBuilt.failure, reused: false, ms: ms() };
    }
    let packed: Packed | null = null;
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let fd = -1;
    try {
      fd = openSync(temp, openFlags);
      const st = fstatSync(fd);
      if (st.isFile() && (st.mode & 0o077) === 0 && st.size <= maxBytes) {
        const buf = readFileSync(fd);
        packed = decodePackedBinary(buf, snapshot.commit, ANALYZER, PRECISE_SCHEMA);
      }
    } catch {
      packed = null;
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
    if (packed) {
      const expectedFiles = new Map(overlaid.manifest.files.map((f) => [f.path, f.sha256 ?? '']));
      for (const f of packed.meta.files) {
        const exp = expectedFiles.get(f.path);
        if (exp === undefined || (exp !== '' && f.sha256 !== exp)) {
          packed = null;
          break;
        }
      }
    }
    if (options.signal?.aborted) {
      return { index: null, failure: 'failed', reused: false, ms: ms() };
    }
    if (!packed) {
      return {
        index: null,
        failure: 'unreadable',
        reused: false,
        ms: ms(),
      };
    }
    return {
      index: new PreciseIndex(packed, {
        workingTreeRevision: options.workingTreeRevision ?? 0,
        gaps: sourceGaps(overlaid),
      }).withEditsNotRead(sanitized.rejectedPaths.map((path) => ({ path, reason: 'not read' }))),
      failure: null,
      reused: false,
      ms: ms(),
      ...(incBuilt.incrementalStats ? { incrementalStats: incBuilt.incrementalStats } : {}),
    };
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
}
