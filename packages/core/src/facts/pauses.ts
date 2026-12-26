import type { Facts } from '@salidium/protocol';

/** What the daemon knows of the times in which nothing was recorded. */
export interface Paused {
  /** Times in which the person had paused Salidium, the first one first. */
  pauses?: Facts['pauses'];
  /** Times in which they may have. Nobody is told of them, but then nothing is certain to be here. */
  perhapsPaused?: Facts['pauses'];
  /** Since when they pause it now. */
  pausedSince?: string;
}

/**
 * When recording was paused first after this moment. What was open then can have ended in the pause,
 * and nobody recorded it. So it is not known how it stands, until an entry behind the pause tells it.
 */
export const pausedAfter = (
  moment: string,
  { pauses = [], pausedSince }: Paused,
): string | undefined =>
  [...pauses.map(({ from }) => from), pausedSince].find((from) => from && from >= moment);

/** The same as a mark on something that began then and has no end in the record. */
export function lostSight(began: string, around: Paused): { paused?: string } {
  const paused = pausedAfter(began, around);
  return paused ? { paused } : {};
}
