import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  type LoadIndexCacheResult,
  loadIndexCache,
  loadOrBuildIndexCache,
  openSnapshot,
  repoLinkBlobCachePath,
  saveIndexCache,
  snapshotIndexCachePath,
} from '@salidium/engine';

/** What a worker needs to make the index of one stored copy. */
export interface IndexJob {
  readonly snapshotDir: string;
  readonly snapshotsRoot: string;
  readonly repoId: string;
}

/** An index that is not whole goes to a file of its own, so that nobody takes it for the index. */
const partOf = (job: IndexJob) => `${snapshotIndexCachePath(job.snapshotDir)}.part`;

/** The work itself. Runs on the worker. */
export function makeStoredIndex(job: IndexJob): void {
  const snapshot = openSnapshot(job.snapshotDir);
  const linkBlobCachePath = repoLinkBlobCachePath(job.snapshotsRoot, job.repoId);
  const made = loadOrBuildIndexCache({
    sourceId: job.repoId,
    snapshot,
    ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
  });
  if (made.symbols.stats.outOfTime)
    saveIndexCache(partOf(job), {
      sourceId: job.repoId,
      snapshot,
      symbols: made.symbols,
      sourceLinks: made.sourceLinks,
    });
}

/**
 * The index of a stored copy, made on another thread when it is not there yet. Reading the names of a
 * large repository takes seconds, and on the thread of the service no hook and no page would get an
 * answer for that long. Null when there is no such thread or it failed; the caller makes it then.
 */
export async function indexMadeAside(
  job: IndexJob,
  running: Set<Worker>,
): Promise<Extract<LoadIndexCacheResult, { hit: true }> | null> {
  const load = (path: string) => {
    const read = loadIndexCache(path, {
      sourceId: job.repoId,
      snapshot: openSnapshot(job.snapshotDir),
    });
    return read.hit ? read : null;
  };
  const whole = snapshotIndexCachePath(job.snapshotDir);
  const stored = load(whole);
  if (stored) return stored;
  let worker: Worker | null = null;
  try {
    worker = startWorker(job);
  } catch {
    // No thread is allowed here, or the machine has none left.
  }
  if (!worker) return null;
  running.add(worker);
  worker.unref();
  await new Promise<void>((done) => {
    // An error is followed by the exit.
    worker.once('error', () => {});
    worker.once('exit', () => done());
  });
  running.delete(worker);
  const part = partOf(job);
  const made = load(whole) ?? (existsSync(part) ? load(part) : null);
  rmSync(part, { force: true });
  return made;
}

/** The file beside this one, or in the npm package, which is one file, its private command. */
function startWorker(job: IndexJob): Worker | null {
  for (const name of ['./indexWorker.ts', './indexWorker.js']) {
    const beside = new URL(name, import.meta.url);
    if (existsSync(fileURLToPath(beside)))
      return new Worker(beside, {
        workerData: job,
        ...(name.endsWith('.ts') ? { execArgv: ['--conditions=development'] } : {}),
      });
  }
  const runtime = process.argv[1];
  return runtime
    ? new Worker(resolve(runtime), {
        argv: ['__explorer-index', job.snapshotDir, job.snapshotsRoot, job.repoId],
      })
    : null;
}
