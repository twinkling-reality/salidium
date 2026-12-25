import { statfsSync } from 'node:fs';

/**
 * What Salidium needs to count on recording. Zero would be too late: an APFS volume of 300 GB takes
 * no more while it still tells of 38 MB, and the largest hook stops fitting at 46 MB. Twice that,
 * because a larger volume can keep back more.
 */
const LEAST_FREE_BYTES = 100_000_000;

/**
 * What is free on the disk of Salidium's home when that is too little, and otherwise nothing. A small
 * disk keeps back less, so there it is a tenth of the disk. A file system that gives no numbers, as
 * some in a network or a container, is not judged.
 */
export function shortOfRoom(home: string): number | undefined {
  try {
    const { blocks, bavail, bsize } = statfsSync(home);
    const free = bavail * bsize;
    return free < Math.min(LEAST_FREE_BYTES, (blocks * bsize) / 10) ? free : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How little there is, and what to do. In whole megabytes, because the menu bar shows what stands
 * before the first full stop.
 */
export function roomAdvice(free: number): string {
  return `Only ${Math.round(free / 1_000_000)} MB is left on the disk that holds Salidium's store. Free some space, or Salidium may miss what your agents do.`;
}
