import { AGAIN, fateOf, inFull, outerNames, wentWithFolder, writesOf } from '../state/filesBack.ts';
import type { FileState, RunState, UnreadChange } from '../state/runState.ts';
import type { PutBack } from './putBack.ts';

// What became of files after they were changed: as it stands now, and by the steps of one request.

/** A step that took a file away for sure, or that put one where it is. */
interface Touch {
  callId: string;
  /** The number of its call among all, and its place in it. */
  call: number;
  place: number;
  takes: boolean;
}

/** What one request made of a file, whatever later ones did. */
export interface Fate {
  made: boolean;
  gone: boolean;
  back?: PutBack | undefined;
}

export interface Fates {
  /** What later steps may have made of the files, by the path that the state has. */
  back: Map<string, PutBack>;
  /** The calls that took a file away for sure since it was changed first. */
  takers(file: FileState): string[];
  within(file: FileState, isOwn: (callId: string) => boolean): Fate;
}

/**
 * The state knows it of a file that a command removed or may have removed, and the words of Git tell
 * it of the others.
 */
export function fatesOf(
  state: RunState,
  files: readonly FileState[],
  byWords: (files: readonly FileState[]) => Map<string, PutBack>,
): Fates {
  const { activities, unreadChanges = [] } = state;
  const notes = new Map<string | undefined, UnreadChange[]>();
  for (const one of unreadChanges)
    if (one.goes) notes.set(one.path, [...(notes.get(one.path) ?? []), one]);
  const fates = files.flatMap((file) => {
    const fate = file.gone ? undefined : (fateOf(state, file) ?? wentWithFolder(state, file));
    return fate ? [{ file, fate }] : [];
  });
  const removed = new Set(
    fates.flatMap(({ file, fate }) => (fate.what === AGAIN ? [file.path] : [])),
  );
  const put = byWords(files.filter(({ path, gone }) => !gone && !removed.has(path)));
  /** Of what Git may have put back and of what may have gone the later one is told. */
  const later = ({ made }: FileState, back: PutBack | undefined, fate: UnreadChange): PutBack => {
    const isLater = back && (activities[back.step]?.seqCompleted ?? 0) >= fate.seq;
    return isLater ? back : { step: fate.callId, lost: true, ...(made ? {} : { mayGo: true }) };
  };
  const back = new Map(put);
  for (const { file, fate } of fates) {
    const { path, made, lastCallId } = file;
    const step = fate.callId;
    if (!removed.has(path)) back.set(path, later(file, put.get(path), fate));
    else if (made) back.set(path, { step: lastCallId, lost: true });
    else back.set(path, { step, ...(step === lastCallId ? {} : { gone: true }) });
  }

  const touches = touchesOf(state);
  return {
    back,
    takers: (file) => touches(file).flatMap(({ takes, callId }) => (takes ? [callId] : [])),
    within(file, isOwn) {
      const { path, lastCallId, lastChangeSeq } = file;
      const about = notes.get(path) ?? [];
      const own = about.filter(({ callId }) => isOwn(callId));
      const its = touches(file);
      const first = its.findIndex(({ callId }) => isOwn(callId));
      // It was not there when the request began, or an earlier one had taken it away.
      const made = file.made === true && (first === 0 || its[first - 1]?.takes === true);
      const n = its.findLastIndex(({ callId }) => isOwn(callId));
      const last = its[n];
      if (last?.takes) {
        const since = activities[last.callId]?.seqCompleted ?? 0;
        const isAgain = ({ what, seq }: UnreadChange) => what === AGAIN && seq >= since;
        const again = own.find(isAgain);
        if (again)
          return made
            ? { made, gone: false, back: { step: again.callId, lost: true } }
            : { made, gone: true, back: { step: again.callId, gone: true } };
        // Where nothing says who brought it back, a step of this request can have done it.
        if (file.gone || n < its.length - 1 || about.some(isAgain)) return { made, gone: true };
      }
      if (file.gone) return { made, gone: isOwn(lastCallId) };
      const step = put.get(path);
      const mine = step && isOwn(step.step) ? step : undefined;
      const fate =
        own.findLast(({ what, seq }) => what !== AGAIN && seq >= lastChangeSeq) ??
        (isOwn(lastCallId) ? wentWithFolder(state, file) : undefined);
      return { made, gone: false, back: fate ? later(file, mine, fate) : mine };
    },
  };
}

/** Finds the steps that touched a file since it was changed first, in their order. */
function touchesOf(state: RunState): (file: FileState) => Touch[] {
  const byName = new Map<string, Array<Touch & { staged?: true | undefined }>>();
  for (const [call, callId] of state.activityOrder.entries()) {
    const activity = state.activities[callId];
    const all = activity ? writesOf(activity) : [];
    const add = (name: string, takes: boolean, { place = Infinity, staged }: (typeof all)[0]) => {
      const list = byName.get(inFull(state, name)) ?? [];
      list.push({ callId, call, place, takes, staged });
      byName.set(inFull(state, name), list);
    };
    for (const one of all) {
      if (one.doubtful || one.unproven || one.maybe || one.aside) continue;
      if (one.movedFrom) add(one.movedFrom, true, one);
      add(one.path, one.change === 'delete', one);
    }
  }
  // Each request asks for all files.
  const known = new Map<FileState, Touch[]>();
  return (file) => {
    const found = known.get(file);
    if (found) return found;
    const { path, made, firstChangedAt } = file;
    const [name = '', ...folders] = outerNames(inFull(state, path));
    // What is done to a folder is done to its files, but Git leaves those that it does not know.
    const outer = folders.flatMap((folder) =>
      (byName.get(folder) ?? []).filter(({ takes, staged }) => takes && !(staged && made)),
    );
    const its = [...(byName.get(name) ?? []), ...outer]
      .filter(({ callId }) => (state.activities[callId]?.endedAt ?? '') >= firstChangedAt)
      .sort((a, b) => a.call - b.call || a.place - b.place);
    known.set(file, its);
    return its;
  };
}
