/**
 * Bounded pool of resident incremental compiler-precise child processes (`incremental-child.ts`).
 *
 * Keeps at most `maxResidentRepos` TS7 builder processes alive across commit advances so commit
 * advances update the existing TypeScript 7 program and re-extract only changed + transitively
 * dependent files instead of cold-rebuilding from scratch. Enforces the same minimal environment,
 * process-group RSS ceiling, and per-build deadline as `run.ts`, while safely serializing pool
 * slots so concurrent multi-repo churn never kills an in-flight worker.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { endsWithUs } from './ends-with-us.ts';
import type { IncrementalBuildStats } from './extract-incremental.ts';
import { nodeExecArgsForScript, resolveSiblingModulePath } from './module-path.ts';
import {
  DEFAULT_PRECISE_LIMITS,
  type PreciseBuild,
  type PreciseFailure,
  type PreciseLimits,
  preciseChildEnv,
  type SnapshotDirs,
} from './run.ts';
import type { VfsOverlay } from './vfs.ts';

const INCREMENTAL_CHILD_PATH = resolveSiblingModulePath(import.meta.url, 'incremental-child');
export const DEFAULT_MAX_RESIDENT_REPOS = 2;
export const DEFAULT_MAX_REFERENCE_REPOS = 1;
export const DEFAULT_IDLE_TTL_MS = 180_000;
const HARD_MAX_RESIDENT_REPOS = 16;
const HARD_MAX_REFERENCE_REPOS = 4;
const MIN_IDLE_TTL_MS = 20;
const MAX_IDLE_TTL_MS = 3_600_000;

export type PoolSlotRole = 'primary' | 'reference';

export interface PreciseIncrementalPoolOptions {
  /** Maximum number of resident Tier-1 primary TS7 child processes kept alive concurrently (1..16, default 2). */
  maxResidentRepos?: number;
  /** Maximum number of dedicated Tier-2 reference TS7 child processes (1..4, default 1; never evicts Tier-1). */
  maxReferenceRepos?: number;
  /** Idle TTL in milliseconds after which an unused resident worker is reaped (default 180,000 ms). */
  idleTtlMs?: number;
}

export interface PrecisePoolStats {
  residentRepos: number;
  busyRepos: number;
  maxResidentRepos: number;
  referenceResidentRepos: number;
  referenceBusyRepos: number;
  maxReferenceRepos: number;
  referenceEvictions: number;
  idleTtlMs: number;
  totalBuilds: number;
  incrementalBuilds: number;
  coldBuilds: number;
  evictions: number;
  idleEvictions: number;
  failures: number;
  checkpointHits: number;
  checkpointMisses: number;
  checkpointLoadMs: number;
}

export interface CheckpointBuildTelemetry {
  hit: boolean;
  loadMs: number;
  saved: boolean;
  missReason?: string;
  fastPath?: 'sqlite-index' | 'slcp-direct';
}

export interface IncrementalPoolBuild extends PreciseBuild {
  incrementalStats?: IncrementalBuildStats;
  checkpoint?: CheckpointBuildTelemetry;
}

export interface PreciseBuildOptions {
  /** Optional bounded working-tree file overlay applied on top of the committed HEAD snapshot. */
  overlay?: VfsOverlay;
  /** Optional verified disk checkpoint path for committed builds (ignored when `overlay` is set). */
  checkpointPath?: string;
  /** Optional abort signal for cancellable background pre-warms (never kills a healthy warm worker). */
  signal?: AbortSignal;
  /** Pool slot lane: `'reference'` runs in the dedicated reference slot and NEVER evicts Tier-1 `'primary'` repos. */
  role?: PoolSlotRole;
  /** Output serialization format written by the resident worker (`'json'` default, or binary `'packed'`). */
  outputFormat?: 'json' | 'packed';
}

interface ResidentWorker {
  repoKey: string;
  role: PoolSlotRole;
  limitsKey: string;
  child: ChildProcess;
  workDir: string;
  /** It is stopped, so it does not have to be when this process ends. */
  over: () => void;
  nextReqId: number;
  busy: boolean;
  alive: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  pending: Map<
    number,
    {
      resolve: (res: {
        ok: boolean;
        stats?: IncrementalBuildStats;
        checkpoint?: CheckpointBuildTelemetry;
        error?: string;
      }) => void;
      reject: (err: Error) => void;
    }
  >;
}

function groupRss(pgid: number): Promise<number> {
  return new Promise((resolve) => {
    execFile(
      '/bin/ps',
      ['-A', '-o', 'pgid=,rss='],
      { timeout: 2_000, env: { PATH: '/usr/bin:/bin', LANG: 'C' } },
      (error, stdout) => {
        if (error) return resolve(0);
        let kb = 0;
        for (const line of stdout.split('\n')) {
          const [g, r] = line.trim().split(/\s+/);
          if (Number(g) === pgid) kb += Number(r) || 0;
        }
        resolve(kb * 1024);
      },
    );
  });
}

function killWorkerGroup(w: ResidentWorker): void {
  w.alive = false;
  if (w.idleTimer) {
    clearTimeout(w.idleTimer);
    w.idleTimer = null;
  }
  const pid = w.child.pid;
  if (pid) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
  try {
    w.child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
  for (const [, p] of w.pending) {
    p.reject(new Error('incremental worker stopped'));
  }
  w.pending.clear();
  try {
    rmSync(w.workDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
  w.over();
}

export class PreciseIncrementalPool {
  private readonly maxResidentRepos: number;
  private readonly maxReferenceRepos: number;
  private readonly idleTtlMs: number;
  private readonly workers = new Map<string, ResidentWorker>();
  private readonly referenceWorkers = new Map<string, ResidentWorker>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly slotWaiters = new Set<() => void>();
  private readonly referenceSlotWaiters = new Set<() => void>();
  private closed = false;
  private counters = {
    totalBuilds: 0,
    incrementalBuilds: 0,
    coldBuilds: 0,
    evictions: 0,
    referenceEvictions: 0,
    idleEvictions: 0,
    failures: 0,
    checkpointHits: 0,
    checkpointMisses: 0,
    checkpointLoadMs: 0,
  };

  constructor(options: PreciseIncrementalPoolOptions = {}) {
    this.maxResidentRepos =
      typeof options.maxResidentRepos === 'number' &&
      Number.isInteger(options.maxResidentRepos) &&
      options.maxResidentRepos >= 1
        ? Math.min(HARD_MAX_RESIDENT_REPOS, options.maxResidentRepos)
        : DEFAULT_MAX_RESIDENT_REPOS;
    this.maxReferenceRepos =
      typeof options.maxReferenceRepos === 'number' &&
      Number.isInteger(options.maxReferenceRepos) &&
      options.maxReferenceRepos >= 1
        ? Math.min(HARD_MAX_REFERENCE_REPOS, options.maxReferenceRepos)
        : DEFAULT_MAX_REFERENCE_REPOS;
    this.idleTtlMs =
      typeof options.idleTtlMs === 'number' &&
      Number.isFinite(options.idleTtlMs) &&
      options.idleTtlMs >= MIN_IDLE_TTL_MS
        ? Math.min(MAX_IDLE_TTL_MS, Math.floor(options.idleTtlMs))
        : DEFAULT_IDLE_TTL_MS;
  }

  private laneMap(role: PoolSlotRole): Map<string, ResidentWorker> {
    return role === 'reference' ? this.referenceWorkers : this.workers;
  }

  private laneCap(role: PoolSlotRole): number {
    return role === 'reference' ? this.maxReferenceRepos : this.maxResidentRepos;
  }

  private laneWaiters(role: PoolSlotRole): Set<() => void> {
    return role === 'reference' ? this.referenceSlotWaiters : this.slotWaiters;
  }

  private notifySlotWaiters(role: PoolSlotRole): void {
    const waiters = this.laneWaiters(role);
    if (waiters.size === 0) return;
    const list = [...waiters];
    waiters.clear();
    for (const wake of list) wake();
  }

  private waitForSlot(role: PoolSlotRole, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    const waiters = this.laneWaiters(role);
    return new Promise((resolve) => {
      const done = (): void => {
        waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  private hasIdleVictim(role: PoolSlotRole): boolean {
    for (const existing of this.laneMap(role).values()) {
      if (!existing.busy) return true;
    }
    return false;
  }

  private evictOneIdleLru(role: PoolSlotRole): boolean {
    const map = this.laneMap(role);
    for (const [k, existing] of map) {
      if (!existing.busy) {
        map.delete(k);
        if (role === 'reference') this.counters.referenceEvictions++;
        else this.counters.evictions++;
        killWorkerGroup(existing);
        return true;
      }
    }
    return false;
  }

  private spawnWorker(
    repoKey: string,
    role: PoolSlotRole,
    lim: PreciseLimits,
    limitsKey: string,
  ): ResidentWorker {
    const map = this.laneMap(role);
    const cap = this.laneCap(role);
    // Evict least-recently-used idle workers ONLY within the same lane (reference never evicts primary).
    while (map.size >= cap) {
      if (!this.evictOneIdleLru(role)) break;
    }

    const workDir = join(
      tmpdir(),
      `salidium-precise-inc-${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    mkdirSync(workDir, { mode: 0o700, recursive: true });
    const heapMb = Math.max(192, Math.floor((lim.maxRssBytes * 0.24) / 1_048_576));
    const childLimits = JSON.stringify({
      maxFiles: lim.maxFiles,
      maxDecls: lim.maxDecls,
      maxSites: lim.maxSites,
      maxReadBytes: lim.maxReadBytes,
      maxTypes: lim.maxTypes,
    });
    if (!INCREMENTAL_CHILD_PATH) {
      throw new Error('Precise incremental worker module is unavailable in standalone bundle.');
    }
    const child = spawn(
      process.execPath,
      nodeExecArgsForScript(INCREMENTAL_CHILD_PATH, [
        '--expose-gc',
        `--max-old-space-size=${heapMb}`,
        INCREMENTAL_CHILD_PATH,
        childLimits,
      ]),
      {
        cwd: workDir,
        env: preciseChildEnv(workDir, lim),
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: true,
      },
    );

    const w: ResidentWorker = {
      repoKey,
      role,
      limitsKey,
      child,
      workDir,
      over: endsWithUs(workDir, child.pid ? [child.pid] : []),
      nextReqId: 1,
      busy: false,
      alive: true,
      idleTimer: null,
      pending: new Map(),
    };

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          id: number;
          ok: boolean;
          stats?: IncrementalBuildStats;
          checkpoint?: CheckpointBuildTelemetry;
          error?: string;
        };
        const handler = w.pending.get(msg.id);
        if (handler) {
          w.pending.delete(msg.id);
          handler.resolve(msg);
        }
      } catch {
        // Malformed IPC line kills the worker safely.
        this.disposeWorker(w);
      }
    });

    const onEnd = (): void => {
      this.disposeWorker(w);
    };
    child.once('error', onEnd);
    child.once('exit', onEnd);

    map.set(repoKey, w);
    return w;
  }

  private disposeWorker(w: ResidentWorker): void {
    const map = this.laneMap(w.role);
    const wasTracked = map.get(w.repoKey) === w;
    if (wasTracked) {
      map.delete(w.repoKey);
    }
    w.busy = false;
    killWorkerGroup(w);
    if (wasTracked) this.notifySlotWaiters(w.role);
  }

  private scheduleIdle(w: ResidentWorker): void {
    if (w.idleTimer) clearTimeout(w.idleTimer);
    w.child.unref();
    (w.child.stdout as { unref?: () => void } | null)?.unref?.();
    (w.child.stdin as { unref?: () => void } | null)?.unref?.();
    w.idleTimer = setTimeout(() => {
      if (!w.busy && w.alive && this.laneMap(w.role).get(w.repoKey) === w) {
        this.counters.idleEvictions++;
        this.disposeWorker(w);
      }
    }, this.idleTtlMs);
    w.idleTimer.unref();
  }

  /** Returns true when a healthy resident Tier-1 primary incremental worker is currently alive for `repoKey`. */
  hasResident(repoKey: string): boolean {
    const w = this.workers.get(repoKey);
    return Boolean(w && w.alive);
  }

  /** Returns true when a healthy resident Tier-2 reference worker is currently alive for `repoKey`. */
  hasReferenceResident(repoKey: string): boolean {
    const w = this.referenceWorkers.get(repoKey);
    return Boolean(w && w.alive);
  }

  /** Records a verified zero-TS fast-path SLCP checkpoint hit in pool telemetry without spawning a worker. */
  recordFastCheckpointHit(loadMs: number): void {
    this.counters.totalBuilds++;
    this.counters.incrementalBuilds++;
    this.counters.checkpointHits++;
    this.counters.checkpointLoadMs += Math.max(0, Math.round(loadMs));
  }

  /** Returns live telemetry counters and occupancy for both primary and dedicated reference lanes. */
  stats(): PrecisePoolStats {
    let residentRepos = 0;
    let busyRepos = 0;
    for (const w of this.workers.values()) {
      if (!w.alive) continue;
      residentRepos++;
      if (w.busy) busyRepos++;
    }
    let referenceResidentRepos = 0;
    let referenceBusyRepos = 0;
    for (const w of this.referenceWorkers.values()) {
      if (!w.alive) continue;
      referenceResidentRepos++;
      if (w.busy) referenceBusyRepos++;
    }
    return {
      residentRepos,
      busyRepos,
      maxResidentRepos: this.maxResidentRepos,
      referenceResidentRepos,
      referenceBusyRepos,
      maxReferenceRepos: this.maxReferenceRepos,
      idleTtlMs: this.idleTtlMs,
      ...this.counters,
    };
  }

  /**
   * Builds or incrementally advances the compiler-precise facts for `repoKey` at `snapshot.commit`,
   * writing the JSON facts to `outFile`.
   */
  async build(
    repoKey: string,
    snapshot: SnapshotDirs,
    outFile: string,
    limits: Partial<PreciseLimits> = {},
    options: PreciseBuildOptions = {},
  ): Promise<IncrementalPoolBuild> {
    if (this.closed || options.signal?.aborted) {
      return { facts: null, failure: 'failed', ms: 0, peakRssBytes: 0 };
    }
    const role: PoolSlotRole = options.role === 'reference' ? 'reference' : 'primary';
    const queueKey = `${role}:${repoKey}`;
    const prev = this.queues.get(queueKey) ?? Promise.resolve();
    const run = prev.then(() =>
      this.runSerialized(repoKey, role, snapshot, outFile, limits, options),
    );
    const tail = run.then(
      () => {},
      () => {},
    );
    this.queues.set(queueKey, tail);
    void tail.finally(() => {
      if (this.queues.get(queueKey) === tail) this.queues.delete(queueKey);
    });
    return run;
  }

  /**
   * Builds or incrementally updates compiler-precise facts for a dirty working-tree overlay on top
   * of `snapshot` without mutating the committed snapshot or its cached `precise.json`.
   */
  buildWorkingTree(
    repoKey: string,
    snapshot: SnapshotDirs,
    overlay: VfsOverlay,
    outFile: string,
    limits: Partial<PreciseLimits> = {},
    options: {
      signal?: AbortSignal;
      checkpointPath?: string;
      outputFormat?: 'json' | 'packed';
    } = {},
  ): Promise<IncrementalPoolBuild> {
    return this.build(repoKey, snapshot, outFile, limits, {
      overlay,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.checkpointPath ? { checkpointPath: options.checkpointPath } : {}),
      ...(options.outputFormat ? { outputFormat: options.outputFormat } : {}),
    });
  }

  private async runSerialized(
    repoKey: string,
    role: PoolSlotRole,
    snapshot: SnapshotDirs,
    outFile: string,
    limits: Partial<PreciseLimits>,
    options: PreciseBuildOptions,
  ): Promise<IncrementalPoolBuild> {
    if (options.signal?.aborted) {
      return { facts: null, failure: 'failed', ms: 0, peakRssBytes: 0 };
    }
    if (this.closed || !INCREMENTAL_CHILD_PATH) {
      this.counters.failures++;
      return { facts: null, failure: 'failed', ms: 0, peakRssBytes: 0 };
    }
    const lim: PreciseLimits = { ...DEFAULT_PRECISE_LIMITS, ...limits };
    const started = performance.now();
    const limitsKey = JSON.stringify([
      lim.maxFiles,
      lim.maxDecls,
      lim.maxSites,
      lim.maxReadBytes,
      lim.maxTypes,
      lim.maxRssBytes,
    ]);
    const map = this.laneMap(role);
    const cap = this.laneCap(role);

    let w = map.get(repoKey);
    if (w && (!w.alive || w.limitsKey !== limitsKey)) {
      this.disposeWorker(w);
      w = undefined;
    }

    // If this lane is at capacity and every resident worker in this lane is actively mid-build,
    // wait for a slot inside this lane (reference builds never wait on or evict primary slots).
    while (
      !w &&
      !this.closed &&
      !options.signal?.aborted &&
      map.size >= cap &&
      !this.hasIdleVictim(role)
    ) {
      await this.waitForSlot(role, options.signal);
      w = map.get(repoKey);
      if (w && (!w.alive || w.limitsKey !== limitsKey)) {
        this.disposeWorker(w);
        w = undefined;
      }
    }
    if (options.signal?.aborted) {
      return {
        facts: null,
        failure: 'failed',
        ms: Math.round(performance.now() - started),
        peakRssBytes: 0,
      };
    }
    if (this.closed) {
      this.counters.failures++;
      return {
        facts: null,
        failure: 'failed',
        ms: Math.round(performance.now() - started),
        peakRssBytes: 0,
      };
    }
    this.counters.totalBuilds++;

    if (!w) {
      w = this.spawnWorker(repoKey, role, lim, limitsKey);
    } else {
      // Touch LRU position within its own lane.
      map.delete(repoKey);
      map.set(repoKey, w);
    }

    if (w.idleTimer) {
      clearTimeout(w.idleTimer);
      w.idleTimer = null;
    }
    w.child.ref();
    (w.child.stdout as { ref?: () => void } | null)?.ref?.();
    (w.child.stdin as { ref?: () => void } | null)?.ref?.();
    w.busy = true;

    let peak = 0;
    let verdict: PreciseFailure | null = null;
    let watching = true;
    const pid = w.child.pid;
    const watch = async () => {
      while (watching && pid && w!.alive) {
        const rss = await groupRss(pid);
        if (rss > peak) peak = rss;
        if (rss > lim.maxRssBytes) {
          verdict = 'memory';
          this.disposeWorker(w!);
          break;
        }
        await new Promise<void>((r) => {
          const t = setTimeout(r, 100);
          t.unref();
        });
      }
    };
    void watch();

    const reqId = w.nextReqId++;
    let overlayFile: string | undefined;
    if (options.overlay) {
      overlayFile = join(w.workDir, `overlay-${reqId}-${randomBytes(4).toString('hex')}.json`);
      const fd = openSync(overlayFile, 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify(options.overlay));
      } finally {
        closeSync(fd);
      }
    }
    const checkpointPath =
      typeof options.checkpointPath === 'string' && options.checkpointPath.length > 0
        ? options.checkpointPath
        : undefined;
    const outputFormat = options.outputFormat === 'packed' ? 'packed' : undefined;
    let response: {
      ok: boolean;
      stats?: IncrementalBuildStats;
      checkpoint?: CheckpointBuildTelemetry;
      error?: string;
    } | null = null;
    try {
      response = await new Promise<{
        ok: boolean;
        stats?: IncrementalBuildStats;
        checkpoint?: CheckpointBuildTelemetry;
        error?: string;
      }>((resolve, reject) => {
        const timer = setTimeout(() => {
          verdict = 'timeout';
          this.disposeWorker(w!);
          reject(new Error('timeout'));
        }, lim.timeoutMs);
        timer.unref();
        w!.pending.set(reqId, {
          resolve: (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        try {
          w!.child.stdin!.write(
            `${JSON.stringify({
              op: 'build',
              id: reqId,
              snapshotDir: snapshot.dir,
              outFile,
              commit: snapshot.commit,
              ...(overlayFile ? { overlayFile } : {}),
              ...(checkpointPath ? { checkpointPath } : {}),
              ...(outputFormat ? { outputFormat } : {}),
            })}\n`,
          );
        } catch (err) {
          clearTimeout(timer);
          w!.pending.delete(reqId);
          reject(err instanceof Error ? err : new Error('write failed'));
        }
      });
    } catch {
      watching = false;
      w.busy = false;
      this.disposeWorker(w);
      this.counters.failures++;
      return {
        facts: null,
        failure: verdict ?? 'failed',
        ms: Math.round(performance.now() - started),
        peakRssBytes: peak,
      };
    } finally {
      if (overlayFile) {
        try {
          rmSync(overlayFile, { force: true });
        } catch {
          // Ignore cleanup errors.
        }
      }
    }

    watching = false;
    w.busy = false;
    if (w.alive) this.scheduleIdle(w);
    this.notifySlotWaiters(role);

    if (!response || !response.ok) {
      this.counters.failures++;
      return {
        facts: null,
        failure: verdict ?? 'failed',
        ms: Math.round(performance.now() - started),
        peakRssBytes: peak,
      };
    }

    try {
      if (statSync(outFile).size > lim.maxFactsBytes) {
        this.counters.failures++;
        return {
          facts: null,
          failure: 'too-large',
          ms: Math.round(performance.now() - started),
          peakRssBytes: peak,
        };
      }
    } catch {
      this.counters.failures++;
      return {
        facts: null,
        failure: 'unreadable',
        ms: Math.round(performance.now() - started),
        peakRssBytes: peak,
      };
    }

    if (response.stats?.incremental) this.counters.incrementalBuilds++;
    else this.counters.coldBuilds++;

    if (response.checkpoint) {
      if (response.checkpoint.hit) {
        this.counters.checkpointHits++;
        this.counters.checkpointLoadMs += Math.max(0, Math.round(response.checkpoint.loadMs));
      } else if (response.checkpoint.missReason) {
        this.counters.checkpointMisses++;
        this.counters.checkpointLoadMs += Math.max(0, Math.round(response.checkpoint.loadMs));
      }
    }

    return {
      facts: null,
      file: outFile,
      failure: null,
      ms: Math.round(performance.now() - started),
      peakRssBytes: peak,
      ...(response.stats ? { incrementalStats: response.stats } : {}),
      ...(response.checkpoint ? { checkpoint: response.checkpoint } : {}),
    };
  }

  /** Stops the resident incremental builder for `repoKey` in either lane if present. */
  forget(repoKey: string, role?: PoolSlotRole): void {
    if (!role || role === 'primary') {
      const w = this.workers.get(repoKey);
      if (w) this.disposeWorker(w);
    }
    if (!role || role === 'reference') {
      const r = this.referenceWorkers.get(repoKey);
      if (r) this.disposeWorker(r);
    }
  }

  /** Stops all resident incremental builders across primary and reference lanes and kills their process groups. */
  close(): void {
    this.closed = true;
    for (const w of [...this.workers.values(), ...this.referenceWorkers.values()]) {
      this.disposeWorker(w);
    }
    this.workers.clear();
    this.referenceWorkers.clear();
    this.notifySlotWaiters('primary');
    this.notifySlotWaiters('reference');
  }
}

let sharedPool: PreciseIncrementalPool | null = null;
let exitHookRegistered = false;

export function getSharedPrecisePool(): PreciseIncrementalPool {
  if (!sharedPool) {
    sharedPool = new PreciseIncrementalPool();
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once('exit', () => {
        sharedPool?.close();
      });
    }
  }
  return sharedPool;
}

export function getSharedPrecisePoolStats(): PrecisePoolStats {
  if (!sharedPool) {
    return {
      residentRepos: 0,
      busyRepos: 0,
      maxResidentRepos: DEFAULT_MAX_RESIDENT_REPOS,
      referenceResidentRepos: 0,
      referenceBusyRepos: 0,
      maxReferenceRepos: DEFAULT_MAX_REFERENCE_REPOS,
      referenceEvictions: 0,
      idleTtlMs: DEFAULT_IDLE_TTL_MS,
      totalBuilds: 0,
      incrementalBuilds: 0,
      coldBuilds: 0,
      evictions: 0,
      idleEvictions: 0,
      failures: 0,
      checkpointHits: 0,
      checkpointMisses: 0,
      checkpointLoadMs: 0,
    };
  }
  return sharedPool.stats();
}

export function forgetSharedPreciseRepo(repoKey: string): void {
  sharedPool?.forget(repoKey);
}

export function closeSharedPrecisePool(): void {
  if (!sharedPool) return;
  sharedPool.close();
  sharedPool = null;
}
