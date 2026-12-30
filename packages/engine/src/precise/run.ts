/**
 * Builds the precise facts for one snapshot in a child process, with hard limits:
 * - a deadline, after which the child's whole process group (the Node child and the native
 *   compiler it started) is killed;
 * - a memory ceiling, checked every 100 ms over the process group's resident memory, and a soft
 *   limit given to the compiler (`GOMEMLIMIT`) and to Node (`--max-old-space-size`);
 * - at most two compiler threads (`GOMAXPROCS`), as this Mac is shared;
 * - a minimal environment (no key, no token, no user variables) and a fresh empty working folder.
 *
 * Off by default: the caller decides when to build (see `semantics-research.md`).
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { endsWithUs } from './ends-with-us.ts';
import type { PartialPreciseMeta } from './extract-parallel.ts';
import type { PreciseFacts } from './extract-types.ts';
import { nodeExecArgsForScript, resolveSiblingModulePath } from './module-path.ts';

export interface PreciseLimits {
  timeoutMs: number;
  maxRssBytes: number;
  maxFiles: number;
  maxDecls: number;
  maxSites: number;
  maxReadBytes: number;
  /** Distinct types whose properties are read for computed keys and values handed outside. */
  maxTypes: number;
  /** The facts file is not parsed above this size. */
  maxFactsBytes: number;
  threads: number;
}

export interface PreciseHooks {
  /** Called with the child's pid, which is also its process group id. */
  onSpawn?: (pid: number) => void;
  /**
   * Where the child writes the facts (a new file, 0600). The caller owns it afterwards: it is not
   * removed here, so a cache can rename it into place instead of writing it again.
   */
  outFile?: string;
  /**
   * Parse the facts here (default true, for tests and scripts). The service passes false and loads
   * them through `loadOrBuildPrecise`, which parses in a worker thread: a parse here blocks the
   * service's event loop for about 5 ms per MB.
   */
  parse?: boolean;
  /**
   * Enable bounded parallel cold multi-project extraction when the snapshot has >= 2 planned
   * tsconfig projects and `maxRssBytes` fits >= 2 workers (default true).
   */
  parallel?: boolean;
  /** Optional upper bound on concurrent parallel workers. */
  maxWorkers?: number;
  /**
   * Active/hinted repository-relative paths (from look hits, room carry, or working-tree edits)
   * used for demand-driven priority-ordered multi-project extraction.
   */
  hintPaths?: readonly string[];
  /**
   * Optional streaming callback invoked as soon as priority-ordered project(s) complete during
   * cold multi-project extraction, before remaining projects finish. Emitted partial facts ALWAYS
   * satisfy `stats.partial === true` and `stats.leftOut > 0`.
   */
  onPartialFacts?: (partial: PreciseFacts, meta: PartialPreciseMeta) => void;
}

export const DEFAULT_PRECISE_LIMITS: PreciseLimits = {
  timeoutMs: 60_000,
  maxRssBytes: 1_500_000_000,
  maxFiles: 20_000,
  maxDecls: 2_000_000,
  maxSites: 4_000_000,
  maxReadBytes: 256_000_000,
  maxTypes: 20_000,
  // Parsing is synchronous in the service: about 23 ms per MB (auditor-2, F2), so at most about 0.75 s.
  maxFactsBytes: 32_000_000,
  threads: 2,
};

/** `not-in-this-version`: the files that run the compiler were not shipped, as in the npm package. */
export type PreciseFailure =
  | 'timeout'
  | 'memory'
  | 'failed'
  | 'unreadable'
  | 'too-large'
  | 'not-in-this-version';

export interface PreciseBuild {
  facts: PreciseFacts | null;
  /** With `parse: false`: the facts file the child wrote, not yet read. */
  file?: string;
  failure: PreciseFailure | null;
  ms: number;
  peakRssBytes: number;
}

export interface SnapshotDirs {
  commit: string;
  /** The snapshot folder holding `manifest.json`; a work folder is made inside it. */
  dir: string;
}

const CHILD_PATH = resolveSiblingModulePath(import.meta.url, 'child');
const PARALLEL_MODULE_PATH = resolveSiblingModulePath(import.meta.url, 'extract-parallel');
/** False in a build that has no files to start the compiler with. */
export const COMPILER_IN_THIS_VERSION =
  CHILD_PATH !== null && resolveSiblingModulePath(import.meta.url, 'incremental-child') !== null;
const MIN_PARALLEL_RSS_BYTES = 450_000_000;

export function preciseChildEnv(workDir: string, limits: PreciseLimits): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: workDir,
    TMPDIR: workDir,
    LANG: 'C',
    LC_ALL: 'C',
    GOMAXPROCS: String(limits.threads),
    GOGC: '30',
    GODEBUG: 'madvdontneed=1',
    GOMEMLIMIT: `${Math.floor((limits.maxRssBytes * 0.38) / 1_048_576)}MiB`,
  };
}

/** Resident bytes of every process in the group, or 0 when `ps` cannot say. */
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

/** Waits until no process is left in the group, at most `ms`; true when it is empty. */
async function groupGone(pgid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    const alive = await new Promise<boolean>((resolve) => {
      execFile(
        '/bin/ps',
        ['-A', '-o', 'pgid='],
        { timeout: 2_000, env: { PATH: '/usr/bin:/bin', LANG: 'C' } },
        (error, stdout) => {
          if (error) return resolve(true);
          resolve(stdout.split('\n').some((l) => Number(l.trim()) === pgid));
        },
      );
    });
    if (!alive) return true;
    if (Date.now() > until) return false;
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // Gone between the listing and the kill.
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function buildPrecise(
  snapshot: SnapshotDirs,
  limits: Partial<PreciseLimits> = {},
  hooks: PreciseHooks = {},
): Promise<PreciseBuild> {
  const lim: PreciseLimits = { ...DEFAULT_PRECISE_LIMITS, ...limits };
  const hasDemandHints = Boolean(
    hooks.hintPaths && hooks.hintPaths.length > 0 && hooks.onPartialFacts,
  );
  const canParallel =
    PARALLEL_MODULE_PATH !== null &&
    hooks.parallel !== false &&
    (hasDemandHints ||
      (lim.maxRssBytes >= MIN_PARALLEL_RSS_BYTES * 2 &&
        (hooks.maxWorkers === undefined || hooks.maxWorkers >= 2)));
  if (canParallel) {
    const parallelMod = (await import(pathToFileURL(PARALLEL_MODULE_PATH).href)) as {
      computeParallelWorkerCount: (
        projectCount: number,
        maxRssBytes: number,
        maxWorkers?: number,
      ) => number;
      extractPreciseParallel: (
        s: SnapshotDirs,
        l: Partial<PreciseLimits>,
        h: PreciseHooks & {
          serialFallback: (
            s: SnapshotDirs,
            l: Partial<PreciseLimits>,
            h: PreciseHooks,
          ) => Promise<PreciseBuild>;
        },
      ) => Promise<PreciseBuild>;
    };
    if (
      hasDemandHints ||
      parallelMod.computeParallelWorkerCount(2, lim.maxRssBytes, hooks.maxWorkers) >= 2
    ) {
      const par = await parallelMod.extractPreciseParallel(snapshot, lim, {
        ...hooks,
        serialFallback: (s, l, h) => buildPreciseSerial(s, l, h),
      });
      return {
        facts: par.facts,
        ...(par.file ? { file: par.file } : {}),
        failure: par.failure,
        ms: par.ms,
        peakRssBytes: par.peakRssBytes,
      };
    }
  }
  return buildPreciseSerial(snapshot, lim, hooks);
}

async function buildPreciseSerial(
  snapshot: SnapshotDirs,
  limits: Partial<PreciseLimits> = {},
  hooks: PreciseHooks = {},
): Promise<PreciseBuild> {
  if (!CHILD_PATH) {
    return { facts: null, failure: 'not-in-this-version', ms: 0, peakRssBytes: 0 };
  }
  const lim: PreciseLimits = { ...DEFAULT_PRECISE_LIMITS, ...limits };
  const started = performance.now();
  const workDir = join(snapshot.dir, `precise-${randomBytes(6).toString('hex')}`);
  mkdirSync(workDir, { mode: 0o700 });
  const outFile = hooks.outFile ?? join(workDir, 'facts.json');
  let peak = 0;
  const groups: number[] = [];
  const over = endsWithUs(workDir, groups);
  try {
    const failure = await new Promise<PreciseFailure | null>((resolveOnce) => {
      let settled = false;
      const resolve = (v: PreciseFailure | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolveOnce(v);
      };
      // Whatever happens below, the build settles within the deadline plus ten seconds.
      const guard = setTimeout(() => {
        killGroup('timeout');
        resolve('timeout');
      }, lim.timeoutMs + 10_000);
      const heapMb = Math.max(192, Math.floor((lim.maxRssBytes * 0.24) / 1_048_576));
      const childLimits = JSON.stringify({
        maxFiles: lim.maxFiles,
        maxDecls: lim.maxDecls,
        maxSites: lim.maxSites,
        maxReadBytes: lim.maxReadBytes,
        maxTypes: lim.maxTypes,
      });
      const child = spawn(
        process.execPath,
        nodeExecArgsForScript(CHILD_PATH, [
          '--expose-gc',
          `--max-old-space-size=${heapMb}`,
          CHILD_PATH,
          snapshot.dir,
          outFile,
          snapshot.commit,
          childLimits,
        ]),
        {
          cwd: workDir,
          env: preciseChildEnv(workDir, lim),
          stdio: ['ignore', 'ignore', 'ignore'],
          detached: true,
        },
      );
      let verdict: PreciseFailure | null = null;
      const killGroup = (why: PreciseFailure) => {
        if (verdict === null) verdict = why;
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // No group yet (the child has not made itself a group leader) or already gone.
        }
        // The child itself, whether or not its group exists yet.
        child.kill('SIGKILL');
      };
      if (child.pid) {
        groups.push(child.pid);
        hooks.onSpawn?.(child.pid);
      }
      const timer = setTimeout(() => killGroup('timeout'), lim.timeoutMs);
      let watching = true;
      const watch = async () => {
        while (watching && child.pid) {
          const rss = await groupRss(child.pid);
          if (rss > peak) peak = rss;
          if (rss > lim.maxRssBytes) killGroup('memory');
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      void watch();
      const finish = (code: number | null) => {
        watching = false;
        clearTimeout(timer);
        // The compiler is in the same group; make sure nothing of it outlives the child.
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
        const pid = child.pid;
        const result: PreciseFailure | null = verdict ?? (code === 0 ? null : 'failed');
        // Return only once nothing of the build is left running.
        if (pid)
          void groupGone(pid, 5_000).then((gone) => resolve(gone ? result : (result ?? 'failed')));
        else resolve(result);
      };
      child.on('error', () => finish(1));
      child.on('close', (code) => finish(code));
    });
    if (failure)
      return {
        facts: null,
        failure,
        ms: Math.round(performance.now() - started),
        peakRssBytes: peak,
      };
    let facts: PreciseFacts | null = null;
    try {
      if (statSync(outFile).size > lim.maxFactsBytes)
        return {
          facts: null,
          failure: 'too-large',
          ms: Math.round(performance.now() - started),
          peakRssBytes: peak,
        };
      if (hooks.parse === false)
        return {
          facts: null,
          failure: null,
          ms: Math.round(performance.now() - started),
          peakRssBytes: peak,
          file: outFile,
        };
      facts = JSON.parse(readFileSync(outFile, 'utf8')) as PreciseFacts;
    } catch {
      return {
        facts: null,
        failure: 'unreadable',
        ms: Math.round(performance.now() - started),
        peakRssBytes: peak,
      };
    }
    if (facts.commit !== snapshot.commit)
      return {
        facts: null,
        failure: 'unreadable',
        ms: Math.round(performance.now() - started),
        peakRssBytes: peak,
      };
    return {
      facts,
      failure: null,
      ms: Math.round(performance.now() - started),
      peakRssBytes: peak,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    over();
  }
}
