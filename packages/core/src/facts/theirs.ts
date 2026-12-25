import type { OtherChange, OtherSum } from '@salidium/protocol';
import { most } from './size.ts';

// What other sessions changed in the same project.

/** So many of their files are named. The rest is a number. */
const NAMED = 5;

/** What the sentence over their files says of all changes. */
export const sumOfOthers = (changes: readonly OtherChange[]): OtherSum => ({
  sessions: new Set(changes.map(({ session }) => session)).size,
  at: changes.reduce((last, { at }) => (at > last ? at : last), ''),
  trees: (['same', 'other'] as const).filter((tree) => changes.some((one) => one.tree === tree)),
});

/**
 * Each file once, with its newest change. Those that this session changed too come first, because of
 * the others most have nothing to do with it. `isLate`: only these changes count.
 */
export function theirsOf(changes: readonly OtherChange[], own: ReadonlySet<string>) {
  const newest = new Map<string, OtherChange>();
  for (const one of changes) {
    const known = newest.get(one.path);
    if (!known || known.at < one.at) newest.set(one.path, one);
  }
  const files = [...newest.values()].sort((a, b) => {
    const [mine, yours] = [own.has(a.path), own.has(b.path)];
    if (mine !== yours) return mine ? -1 : 1;
    return a.at === b.at ? 0 : a.at < b.at ? 1 : -1;
  });
  return (longest: number, isLate: (one: OtherChange) => boolean) => {
    const { list, left } = most(files.filter(isLate), Math.min(NAMED, longest));
    const all = changes.filter(isLate);
    return { list, left, ...(all.length > list.length ? { sum: sumOfOthers(all) } : {}) };
  };
}
