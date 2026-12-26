import type { FileChange } from '@salidium/protocol';
import { withoutPrivate } from '../state/commandWrites.ts';
import type { Activity, FileState, RunState } from '../state/runState.ts';
import { pathIn } from './trees.ts';

// The changes of each file, one by one, as the calls that made them recorded them.

/** One change of a file, by the record of the call that made it. The state keeps no lines here. */
export interface Listed {
  callId: string;
  turnId: string | undefined;
  change: FileChange;
}

/**
 * What a call changed, as far as its record lists it. A file that Git moved stands there twice, as a
 * new one and as a deleted one, and is not new. That it moved may stand in the words alone.
 */
function changesOf({ result, writes, status }: Activity): FileChange[] {
  const all =
    result?.kind === 'fileChanges'
      ? result.changes.filter((change) => change.applied)
      : result?.kind === 'command'
        ? (result.changed?.files ?? [])
        : [];
  const moves = new Map<string, string>();
  for (const { path, movedFrom } of writes?.files ?? []) if (movedFrom) moves.set(path, movedFrom);
  const gone = new Map(all.flatMap((one) => (one.change === 'delete' ? [[one.path, one]] : [])));
  const listed = all.map((change): FileChange => {
    const from = change.change === 'add' ? moves.get(change.path) : undefined;
    const old = from && gone.get(from);
    moves.delete(change.path);
    if (!old) return change;
    gone.delete(from);
    const more = change.linesAdded - old.linesRemoved;
    return {
      ...change,
      ...{ change: 'move', movedFrom: from },
      ...{ linesAdded: Math.max(0, more), linesRemoved: Math.max(0, -more) },
      ...(more || old.linesUnknown ? { linesUnknown: true } : {}),
    };
  });
  const onlyTold = status === 'completed' ? [...moves] : [];
  return [
    ...listed.filter((one) => one.change !== 'delete' || gone.has(one.path)),
    ...onlyTold.map(
      ([path, movedFrom]): FileChange => ({
        ...{ path, movedFrom, change: 'move', applied: true },
        ...{ linesAdded: 0, linesRemoved: 0 },
      }),
    ),
  ];
}

export const hasOnlyMoved = ({ change }: Pick<Listed, 'change'>) =>
  change.movedFrom !== undefined &&
  !(change.linesAdded || change.linesRemoved || change.linesUnknown);

export interface History {
  /** By the path that a file has now: its changes, and the path that it had first. */
  changes: Map<string, Listed[]>;
  from: Map<string, string>;
}

/** Follows each file through its changes and moves. */
export function historyOf(state: RunState): History {
  const [changes, from] = [new Map<string, Listed[]>(), new Map<string, string>()];
  for (const id of state.activityOrder) {
    const call = state.activities[id];
    for (const change of call ? changesOf(call) : []) {
      if (call?.besides?.includes(change.path)) continue;
      const path = pathIn(state, change.path);
      const old = change.movedFrom && pathIn(state, change.movedFrom);
      const list = changes.get(path) ?? changes.get(old ?? path) ?? [];
      if (old) {
        const first = from.get(old) ?? old;
        for (const name of [old, path]) from.delete(name);
        if (first !== path) from.set(path, first);
        changes.delete(old);
      }
      changes.set(path, list);
      list.push({ callId: id, turnId: call?.turnId, change });
    }
  }
  for (const [path, list] of changes) changes.set(path, eachOnce(state, list));
  return { changes, from };
}

/**
 * The list of a command says how its files differ between its start and its end. What a tool of the
 * agent changed meanwhile stands there a second time, and only the rest is the work of the command.
 * When other commands ran beside it, what it does not name counts for one of them, without lines.
 */
function eachOnce(state: RunState, list: Listed[]): Listed[] {
  const all = list.map((one) => {
    const { result, startedAt = '', endedAt = '' } = state.activities[one.callId] ?? {};
    const changed = result?.kind === 'command' ? result.changed : undefined;
    return { one, isListed: !!changed, isShared: changed?.shared, from: startedAt, to: endedAt };
  });
  const isPlain = all.every(({ isListed }) => isListed) || !all.some(({ isListed }) => isListed);
  if (isPlain && !all.some(({ isShared }) => isShared)) return list;
  const inTime = all.toSorted((a, b) =>
    a.to === b.to ? Number(a.isListed) - Number(b.isListed) : a.to < b.to ? -1 : 1,
  );
  const again = new Map<Listed, Listed | undefined>();
  for (const [at, { one, isListed, isShared, from }] of inTime.entries()) {
    if (!isListed) continue;
    const { callId, change } = one;
    const isNamed = isNamedBy(state, callId, change.path);
    const isOthers = isShared && !isNamed;
    let { linesAdded, linesRemoved } = change;
    let isTwice = false;
    for (let n = at - 1; (inTime[n]?.to ?? '') > from; n -= 1) {
      const other = inTime[n];
      if (!other || (other.isListed && !isOthers)) continue;
      isTwice = true;
      linesAdded = Math.max(0, linesAdded - other.one.change.linesAdded);
      linesRemoved = Math.max(0, linesRemoved - other.one.change.linesRemoved);
    }
    if (!isTwice && !isOthers) continue;
    if (isOthers) [linesAdded, linesRemoved] = [0, 0];
    const isMore = linesAdded + linesRemoved > 0 || isNamed || !isTwice;
    const rest = { ...change, linesAdded, linesRemoved, linesUnknown: true as const };
    again.set(one, isMore ? { ...one, change: rest } : undefined);
  }
  return list.flatMap((one) => (again.has(one) ? (again.get(one) ?? []) : [one]));
}

const isNamedBy = (state: RunState, callId: string, path: string) =>
  state.activities[callId]?.writes?.files.some(
    (named) => withoutPrivate(named.path) === withoutPrivate(path),
  );

export type Counted = Pick<
  FileState,
  'changeCount' | 'linesAdded' | 'linesRemoved' | 'linesUnknown' | 'linesRemovedUnknown'
>;

/**
 * What these changes of a file come to. Of a file that is `made` here those lines count that it has,
 * and not what it held before it was removed and made again. `takers`: the calls that removed it for
 * sure, of which there need not be a record.
 */
export function addUp(
  list: readonly Listed[],
  takers: readonly string[],
  made: boolean | undefined,
): Counted {
  const again = made ? list.findLastIndex(({ change }) => change.change === 'add') : 0;
  const lasting = list.slice(Math.max(0, again)).map(({ change }) => change);
  // Something without a record brought it back, with lines that no change here has.
  const cameBack = lasting.some(
    ({ change }, n) => lasting[n - 1]?.change === 'delete' && change !== 'add',
  );
  const calls = new Set(list.map(({ callId }) => callId));
  const unlisted = made ? 0 : takers.filter((callId) => !calls.has(callId)).length;
  const sum = (of: 'linesAdded' | 'linesRemoved') =>
    lasting.reduce((all, change) => all + change[of], 0);
  return {
    changeCount: list.length + unlisted,
    linesAdded: sum('linesAdded'),
    linesRemoved: sum('linesRemoved'),
    ...(cameBack || lasting.some((change) => change.linesUnknown) ? { linesUnknown: true } : {}),
    ...(unlisted || lasting.some((change) => change.linesRemovedUnknown)
      ? { linesRemovedUnknown: true }
      : {}),
  };
}

/**
 * A file with its recorded changes, and nothing else, in its numbers. The state also counts a change
 * again that a second record has, and what the words of a command may have done.
 */
export function asRecorded(
  state: RunState,
  file: FileState,
  list: readonly Listed[],
  takers: readonly string[],
): FileState {
  if (!list.length) return file;
  const counted = { ...file, ...addUp(list, takers, file.made) };
  const calls = new Set(list.map(({ callId }) => callId));
  const last = state.activities[file.lastCallId];
  const path = pathIn(state, file.path);
  const isAgain =
    !calls.has(file.lastCallId) &&
    last &&
    changesOf(last).some((change) => pathIn(state, change.path) === path);
  if (!isAgain) return counted;
  const ends = [...calls].flatMap((callId) => state.activities[callId] ?? []);
  const by = ends.reduce((a, b) => ((a.endedAt ?? '') > (b.endedAt ?? '') ? a : b));
  const { lastChangePlace: _, lastHunks, ...rest } = counted;
  return {
    ...rest,
    // Those of another session are not the lines of this change.
    ...(lastHunks && !last.besides ? { lastHunks } : {}),
    lastCallId: by.callId,
    lastChangedAt: by.endedAt ?? file.lastChangedAt,
    lastChangeSeq: by.seqCompleted ?? file.lastChangeSeq,
  };
}

/** `count` changes of a file, or those in `list`, without those that only moved it. */
export const timesChanged = (
  list: ReadonlyArray<Pick<Listed, 'change'>> = [],
  count = list.length,
): number => Math.max(1, count - list.filter(hasOnlyMoved).length);
