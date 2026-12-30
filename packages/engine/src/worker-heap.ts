import { setFlagsFromString } from 'node:v8';

const SET_FOR_ALL = /--max[-_]old[-_]space[-_]size/;

/**
 * Makes the memory limit of a worker thread count. `--max-old-space-size`, which many people have in
 * NODE_OPTIONS, holds for every thread and wins over `resourceLimits`. A thread reads it when it
 * starts, so taking it back leaves the memory of this process as it is.
 */
export function keepWorkerHeapLimits(): void {
  if (SET_FOR_ALL.test([process.env.NODE_OPTIONS ?? '', ...process.execArgv].join(' ')))
    setFlagsFromString('--max-old-space-size=0');
}
