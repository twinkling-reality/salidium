import { makeEventId, type StoredEvent } from '@salidium/protocol';

/*
 * A hook tells what happens at once, the record of the program a moment later. Each of them can be
 * missing, and nothing that both know says that two accounts are of one thing. So the state keeps
 * which ways told it: the same words from the other way are its second account, and from the same way
 * they are another thing with the same words.
 */

export type Way = 'hook' | 'record';

export const wayOf = (e: StoredEvent): Way => (e.source.channel === 'hook' ? 'hook' : 'record');

/** Version 0.9.0 gave what a hook told the id of the record's, which the store then left out. */
export function waysOf(e: StoredEvent, ...parts: string[]): Way[] {
  const way = wayOf(e);
  return way === 'hook' && e.id === makeEventId(e.sessionId, ...parts) ? ['hook', 'record'] : [way];
}

/** When each way told one thing: a hook when it arrived, the record when it happened. */
export type Told = Partial<Record<Way, string>>;

/** The nearest that is known. Neither of the two can be from before it happened. */
export const earliest = ({ hook, record }: Told): string | undefined =>
  hook && record && hook < record ? hook : (record ?? hook);

/** A hook arrives earlier than so long after what it tells. */
export const LATE_MS = 5_000;

/** Whether the hook and the record can have told one thing at these two times. */
export const isOneMoment = (a: string, b: string): boolean =>
  Math.abs(Date.parse(a) - Date.parse(b)) < LATE_MS;

/** More is never told in one moment, unless a session was made to take long to compare. */
export const AT_ONCE = 8;

/** So much of a long text tells it from others. */
export const BEGINNING = 200;

/** Two accounts of a long text can be cut in other places, and one can have something before it. */
export function beginsAlike(a: string, b: string): boolean {
  const holds = (whole: string, part: string) => whole.includes(part.slice(0, BEGINNING));
  return Math.min(a.length, b.length) >= BEGINNING && (holds(a, b) || holds(b, a));
}
