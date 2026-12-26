import type { CommandWrite } from '../shell/commandWrites.ts';
import { renameFile } from './fileChanges.ts';
import { valuesIn } from './hiddenWords.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState } from './runState.ts';

type Named = Pick<CommandWrite, 'path' | 'movedFrom'>;

const namesOf = (all: readonly Named[]) =>
  new Set(all.flatMap(({ path, movedFrom = path }) => [path, movedFrom]));

/**
 * The files of one call as an earlier account of it named them, and as a better one does. A name that
 * only the better one hides belongs to the same file, which has the hidden name from now on.
 */
export function hideNames(
  state: RunState,
  a: Activity,
  before: readonly Named[],
  now: readonly Named[],
): void {
  const names = namesOf(now);
  const hiddenOf = new Map<string, string>();
  for (const shown of namesOf(before)) {
    if (names.delete(shown)) continue;
    // Both have them in the same order.
    const hidden = [...names].find((name) => valuesIn(name, shown));
    if (hidden === undefined) continue;
    hiddenOf.set(shown, hidden);
    names.delete(hidden);
  }
  if (hiddenOf.size === 0) return;
  for (const one of [...before, ...(a.openWrites ?? [])]) {
    one.path = hiddenOf.get(one.path) ?? one.path;
    if (one.movedFrom) one.movedFrom = hiddenOf.get(one.movedFrom) ?? one.movedFrom;
  }
  for (const [shown, hidden] of hiddenOf) hideName(state, a, shown, hidden);
}

function hideName(state: RunState, a: Activity, shown: string, hidden: string): void {
  const [open, there] = [ownEntry(state.files, shown), ownEntry(state.files, hidden)];
  if (!open || !there) {
    if (open) renameFile(state, shown, hidden, '');
    for (const one of state.unreadChanges ?? []) if (one.path === shown) one.path = hidden;
    return;
  }
  delete state.files[shown];
  state.counters.filesChanged -= 1;
  if (open.inferred && open.lastCallId === a.callId && open.changeCount === 1) {
    // Only this command named it, and nobody knew then that the session has the file already. So the
    // better record tells once more what became of it.
    for (const turn of state.turns)
      turn.filesTouched = turn.filesTouched.filter((name) => name !== shown);
    state.unreadChanges = state.unreadChanges?.filter(
      ({ callId, path }) => callId !== a.callId || path !== shown,
    );
    const again = a.writes?.files.filter(
      ({ path, movedFrom }) => path === hidden || movedFrom === hidden,
    );
    a.openWrites = [...new Set([...(a.openWrites ?? []), ...(again ?? [])])];
    return;
  }
  for (const turn of state.turns)
    turn.filesTouched = [...new Set(turn.filesTouched.map((it) => (it === shown ? hidden : it)))];
  for (const one of state.unreadChanges ?? []) if (one.path === shown) one.path = hidden;
  setEntry(state.files, hidden, { ...asOne(open, there), path: hidden });
}

/** The histories of two names of one file, as if all of it had been told with one. */
function asOne(a: FileState, b: FileState): FileState {
  const [first, last] = a.firstChangedAt <= b.firstChangedAt ? [a, b] : [b, a];
  const newest = last.lastChangedAt >= first.lastChangedAt ? last : first;
  const { made, wasThere, inferred, ...file } = newest;
  const lastHunks = newest.lastHunks ?? (newest === last ? first : last).lastHunks;
  for (const flag of [
    'linesUnknown',
    'linesRemovedUnknown',
    'meant',
    'userModifiedBefore',
  ] as const)
    if (a[flag] || b[flag]) file[flag] = true;
  return {
    ...file,
    firstChangedAt: first.firstChangedAt,
    changeCount: a.changeCount + b.changeCount,
    linesAdded: a.linesAdded + b.linesAdded,
    linesRemoved: a.linesRemoved + b.linesRemoved,
    kinds: [...new Set([...first.kinds, ...last.kinds])],
    turnIds: [...new Set([...first.turnIds, ...last.turnIds])],
    ...(lastHunks ? { lastHunks } : {}),
    ...(first.made ? { made: true } : {}),
    ...(first.wasThere ? { wasThere: true } : {}),
    // What a record says of it counts more than the words of a command.
    ...(a.inferred && b.inferred ? { inferred: true } : {}),
  };
}
