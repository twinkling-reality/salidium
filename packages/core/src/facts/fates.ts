import {
  AGAIN,
  fateOf,
  inFull,
  madeBy,
  outerNames,
  wentWithFolder,
  writesOf,
} from '../state/filesBack.ts';
import type { FileState, RunState, UnreadChange } from '../state/runState.ts';
import type { PutBack } from './putBack.ts';

// What became of files after they were changed: as it stands now, and by the steps of one request.

/** A step that removed a file for sure, or that put one where it is. */
interface Touch {
  callId: string;
  /** The number of its call among all, and its place in it. */
  call: number;
  place: number;
  takes: boolean;
  /** The name that the file had until then. */
  from?: string | undefined;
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
  /** The calls that removed a file for sure since it was changed first, and those that wrote it. */
  takers(file: FileState): string[];
  writers(file: FileState): string[];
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
  /** By request: its last step that can make a file which it does not name. */
  const makers = new WeakMap<(callId: string) => boolean, { call: number; place: number }>();
  const lastMaker = (isOwn: (callId: string) => boolean) => {
    const known = makers.get(isOwn);
    if (known) return known;
    const madeIn = (callId = '') => {
      const by = isOwn(callId) ? activities[callId] : undefined;
      return by ? madeBy(state, by).map(({ place }) => place) : [];
    };
    const call = state.activityOrder.findLastIndex((callId) => madeIn(callId).length > 0);
    const last = { call, place: Math.max(...madeIn(state.activityOrder[call])) };
    makers.set(isOwn, last);
    return last;
  };
  const mayMake = (since: Touch, isOwn: (callId: string) => boolean) => {
    const { call, place } = lastMaker(isOwn);
    return call > since.call || (call === since.call && place > since.place);
  };
  return {
    back,
    takers: (file) => touches(file).flatMap(({ takes, callId }) => (takes ? [callId] : [])),
    writers: (file) => touches(file).flatMap(({ takes, callId }) => (takes ? [] : [callId])),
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
        const isByOthers = n < its.length - 1 || about.some(isAgain);
        // Where nothing says who brought it back, a step of this request can have done it.
        if (file.gone || isByOthers || !mayMake(last, isOwn)) return { made, gone: true };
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
    const add = (name: string, takes: boolean, one: (typeof all)[0]) => {
      const { place = Infinity, staged, movedFrom } = one;
      const list = byName.get(inFull(state, name)) ?? [];
      const from = movedFrom && inFull(state, movedFrom);
      list.push({ callId, call, place, takes, staged, from });
      byName.set(inFull(state, name), list);
    };
    // A record can list a file that was moved as one that was deleted.
    const moved = new Set(all.flatMap(({ movedFrom }) => (movedFrom ? [movedFrom] : [])));
    for (const one of all) {
      if (one.doubtful || one.unproven || one.maybe || one.aside) continue;
      const takes = one.change === 'delete';
      if (!(takes && moved.has(one.path))) add(one.path, takes, one);
    }
  }
  const isBefore = (a: Touch, b: Touch) =>
    a.call < b.call || (a.call === b.call && a.place < b.place);
  /** Also what was done to it under the names that it had before. */
  const underNames = (name: string, names: readonly string[] = []): Touch[] => {
    const its = byName.get(name) ?? [];
    const [first] = its;
    if (!first?.from || names.includes(name)) return its;
    return [
      ...underNames(first.from, [...names, name]).filter((one) => isBefore(one, first)),
      ...its,
    ];
  };
  // Each request asks for all files.
  const known = new Map<string, Touch[]>();
  return (file) => {
    const found = known.get(file.path);
    if (found) return found;
    const { path, made, firstChangedAt } = file;
    const [name = '', ...folders] = outerNames(inFull(state, path));
    // What is done to a folder is done to its files, but Git leaves those that it does not know.
    const outer = new Set(
      folders.flatMap((folder) =>
        (byName.get(folder) ?? []).filter(({ takes, staged }) => takes && !(staged && made)),
      ),
    );
    const its = [...underNames(name), ...outer]
      .filter(({ callId }) => (state.activities[callId]?.endedAt ?? '') >= firstChangedAt)
      .sort((a, b) => a.call - b.call || a.place - b.place)
      // It was not in its folder any more.
      .filter((one, n, all) => !(all[n - 1]?.takes && outer.has(one)));
    known.set(path, its);
    return its;
  };
}
