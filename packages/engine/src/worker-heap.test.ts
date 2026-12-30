import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const HELPER = join(import.meta.dirname, 'worker-heap.ts');

/** A worker that may use 32 MB and takes 80 MB, in a process with a large heap set for all threads. */
const run = (before: string): string =>
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { Worker } from 'node:worker_threads';
       import { getHeapStatistics } from 'node:v8';
       const own = getHeapStatistics().heap_size_limit;
       ${before}
       const worker = new Worker(
         'const kept = []; for (let i = 0; i < 10; i++) kept.push(Array.from({ length: 1e6 }, (_, k) => k + i));',
         { eval: true, resourceLimits: { maxOldGenerationSizeMb: 32 } },
       );
       worker.on('error', (error) => console.log(error.code));
       worker.on('exit', () => console.log(getHeapStatistics().heap_size_limit === own));`,
    ],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=4096' } },
  );

it('keeps the memory limit of a worker when NODE_OPTIONS sets one for the whole process', () => {
  expect(run('')).toBe('true\n');
  const helper = `(await import(${JSON.stringify(HELPER)})).keepWorkerHeapLimits();`;
  expect(run(helper)).toBe('ERR_WORKER_OUT_OF_MEMORY\ntrue\n');
}, 60_000);
