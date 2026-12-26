import type { OtherChange, OtherSum } from '@salidium/protocol';
import { holdsHidden } from '../redaction/redactText.ts';
import { most } from './size.ts';

// What other sessions changed in the same project.

/** So many of their files are named. The rest is a number. */
const NAMED = 5;

/** What the sentence over their files says of all changes. */
export function sumOfOthers(changes: readonly OtherChange[]): OtherSum {
  const sessionsOf = (some: readonly OtherChange[]) =>
    new Set(some.map(({ session }) => session)).size;
  const helpers = sessionsOf(changes.filter(({ helper }) => helper));
  return {
    sessions: sessionsOf(changes),
    ...(helpers ? { helpers } : {}),
    at: changes.reduce((last, { at }) => (at > last ? at : last), ''),
    trees: (['same', 'other'] as const).filter((tree) => changes.some((one) => one.tree === tree)),
  };
}

/**
 * Each file once, with its newest change. One in the same folder goes before any in another working
 * tree, which has a file of its own. Those that this session changed too come first, because of the
 * others most have nothing to do with it. `isLate`: only these changes count.
 *
 * A placeholder stands for another value in each session, so a name with one is compared with none.
 */
export function theirsOf(changes: readonly OtherChange[], own: ReadonlySet<string>) {
  const inOrder = (a: OtherChange, b: OtherChange) => {
    const [mine, yours] = [a, b].map(({ path }) => own.has(path) && !holdsHidden(path));
    if (mine !== yours) return mine ? -1 : 1;
    return a.at === b.at ? 0 : a.at < b.at ? 1 : -1;
  };
  return (longest: number, isLate: (one: OtherChange) => boolean) => {
    const all = changes.filter(isLate);
    const files = new Map<string, OtherChange>();
    for (const one of all) {
      const name = holdsHidden(one.path) ? `${one.session} ${one.path}` : one.path;
      const known = files.get(name);
      const isNewer = !known || known.at < one.at;
      if (known?.tree === one.tree ? isNewer : !known || one.tree === 'same') files.set(name, one);
    }
    const { list, left } = most([...files.values()].sort(inOrder), Math.min(NAMED, longest));
    return { list, left, ...(all.length > list.length ? { sum: sumOfOthers(all) } : {}) };
  };
}
