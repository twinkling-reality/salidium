import type { FileChange, Hunk } from '@salidium/protocol';
import type { CommandWrite } from '../shell/commandWrites.ts';
import { renameFile } from './fileChanges.ts';
import { fits, valuesIn, withoutPlaceholders } from './hiddenWords.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState } from './runState.ts';

type Named = Pick<CommandWrite, 'path' | 'movedFrom'>;
type Shown = Named & Pick<FileChange, 'hunks'>;

/** So many pieces of a change the state keeps. */
const PIECES = 20;

/** A file with what is kept of it from before. */
function statesOf(file: FileState | undefined): FileState[] {
  const all: FileState[] = [];
  for (let one = file; one; one = one.before) all.push(one);
  return all;
}

const textOf = (hunks: readonly Hunk[]) => hunks.flatMap(({ lines }) => lines).join('\n');
/** Whether the first lines are the second, with something hidden in them. */
const isHidden = (hunks: readonly Hunk[], open: readonly Hunk[] = []) =>
  fits(textOf(hunks.slice(0, PIECES)), textOf(open));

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
  now: readonly Shown[],
): void {
  hideNamesOf(state, a, before, now);
  // The better account can hide words in the lines as well. A command that lists a file without its
  // lines leaves those of the change before it, so they can stand there more than once.
  for (const { path, hunks } of now) {
    if (!hunks) continue;
    const isIts = (one: FileState) => (one.linesOf ?? one.lastCallId) === a.callId;
    let all = statesOf(ownEntry(state.files, path));
    // A command can have moved the file since. Then its lines stand under the new name, and the call
    // can have changed other files too.
    if (!all.some(isIts) && withoutPlaceholders(textOf(hunks)) !== textOf(hunks))
      all =
        Object.values(state.files)
          .map(statesOf)
          .find((states) => states.some((one) => isIts(one) && isHidden(hunks, one.lastHunks))) ??
        [];
    const its = all.find(isIts);
    if (!its) continue;
    const old = JSON.stringify(its.lastHunks);
    for (const one of all)
      if (JSON.stringify(one.lastHunks) === old) one.lastHunks = hunks.slice(0, PIECES);
  }
}

function hideNamesOf(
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
  for (const call of Object.values(state.activities))
    if (call.besides?.includes(shown))
      call.besides = [...new Set(call.besides.map((name) => (name === shown ? hidden : name)))];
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
  const file = asOne(open, there);
  for (let one: FileState | undefined = file; one; one = one.before) one.path = hidden;
  setEntry(state.files, hidden, file);
}

/** The histories of two names of one file, as if all of it had been told with one. */
function asOne(a: FileState, b: FileState): FileState {
  const [first, last] = a.firstChangedAt <= b.firstChangedAt ? [a, b] : [b, a];
  const newest = last.lastChangedAt >= first.lastChangedAt ? last : first;
  const other = newest === last ? first : last;
  const { made, wasThere, inferred, before, linesOf: _, ...file } = newest;
  const lines = newest.lastHunks ? newest : other;
  const { lastHunks, linesOf = lines.lastCallId } = lines;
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
    ...(lastHunks ? { lastHunks, ...(linesOf === newest.lastCallId ? {} : { linesOf }) } : {}),
    ...(first.made ? { made: true } : {}),
    ...(first.wasThere ? { wasThere: true } : {}),
    // What a record says of it counts more than the words of a command.
    ...(a.inferred && b.inferred ? { inferred: true } : {}),
    ...(before ? { before: asOne(before, other) } : {}),
  };
}
