import type { Facts } from '@salidium/protocol';

/** What the daemon knows of the times in which nothing was recorded. */
export interface Paused {
  /** Times in which the person had paused Salidium, the first one first. */
  pauses?: Facts['pauses'];
}

/**
 * When recording was paused first after this moment. What was open then can have ended in the pause,
 * and nobody recorded it. So it is not known how it stands, until an entry behind the pause tells it.
 */
export const pausedAfter = (moment: string, { pauses = [] }: Paused): string | undefined =>
  pauses.find(({ from }) => from >= moment)?.from;

/** The same as a mark on something that began then and has no end in the record. */
export function lostSight(began: string, around: Paused): { paused?: string } {
  const paused = pausedAfter(began, around);
  return paused ? { paused } : {};
}
