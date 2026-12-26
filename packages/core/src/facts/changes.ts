import type { FileChange } from '@salidium/protocol';
import type { Activity, RunState } from '../state/runState.ts';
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
  return { changes, from };
}

/** `count` changes of a file, or those in `list`, without those that only moved it. */
export const timesChanged = (
  list: ReadonlyArray<Pick<Listed, 'change'>> = [],
  count = list.length,
): number => Math.max(1, count - list.filter(hasOnlyMoved).length);
