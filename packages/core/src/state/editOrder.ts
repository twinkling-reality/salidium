import { beganAfter } from '../verification/judgeRuns.ts';
import { groupOf } from './fileGroups.ts';
import type { FileState, RunState, Verification } from './runState.ts';

/**
 * Which runs began before an edit, kept from one event to the next: a long session has thousands of
 * both, and comparing each new one with all of the others would take longer with every event. A
 * state that was read back from a checkpoint is read once from the start.
 */
interface EditOrder {
  /** No file changed later than this. */
  latest: string;
  /** No sequenced file changed later than this. */
  latestSeq: number;
  hasUnsequenced: boolean;
  /** Calls that changed a file. Inside one of them the place decides, not the time. */
  calls: Set<string>;
  /** The files that have a record, and not only words that name them. */
  recorded: Set<FileState>;
  /** The folder that tells which files are of the project. */
  cwd: string;
  /** The list the runs were read from, how many of them, and those that are not outdated. */
  list: readonly Verification[];
  read: number;
  current: Verification[];
}

const known = new WeakMap<RunState, EditOrder>();

function orderOf(state: RunState): EditOrder {
  let order = known.get(state);
  if (order?.cwd !== state.cwd) {
    order = {
      latest: '',
      latestSeq: -1,
      hasUnsequenced: false,
      calls: new Set(),
      recorded: new Set(),
      cwd: state.cwd,
      list: [],
      read: 0,
      current: [],
    };
    known.set(state, order);
    for (const file of Object.values(state.files))
      if (groupOf(state, file) === 'judged') takeInEdit(order, file);
  }
  return order;
}

function takeInEdit(order: EditOrder, file: FileState): void {
  if (file.lastChangedAt > order.latest) order.latest = file.lastChangedAt;
  if (file.lastChangeSeq !== undefined) {
    if (file.lastChangeSeq > order.latestSeq) order.latestSeq = file.lastChangeSeq;
  } else {
    order.hasUnsequenced = true;
  }
  if (file.lastCallId !== undefined) order.calls.add(file.lastCallId);
  if (!file.inferred) order.recorded.add(file);
}

/** Has to be told of every new last edit of a file. */
export function noteEdit(state: RunState, file: FileState): void {
  const order = known.get(state);
  if (!order) return;
  // A file that was made here and is gone again is no record of a change any more.
  order.recorded.delete(file);
  if (groupOf(state, file) === 'judged') takeInEdit(order, file);
}

/** For a file that went, or that turned out to have no record of its own. */
export function forgetEdits(state: RunState): void {
  known.delete(state);
}

/**
 * For changes that turned out to be no work of the session: a run that missed only them is current.
 * Most runs that are outdated missed one of the last files, so those are looked at first.
 */
export function judgeRunsAgain(state: RunState): void {
  const outdated = state.verifications.filter(({ stale }) => stale);
  if (outdated.length === 0) return;
  const order = orderOf(state);
  const files = Object.values(state.files);
  for (const run of outdated)
    if (!files.findLast((file) => hasToBeSeen(state, order, file) && !beganAfter(run, file))) {
      run.stale = false;
      order.current.push(run);
    }
}

/** Whether a run has to come after the edits of this file. What only words name counts alone. */
const hasToBeSeen = (state: RunState, { recorded }: EditOrder, file: FileState) =>
  !(recorded.size > 0 && file.inferred) && groupOf(state, file) === 'judged';

/** Whether the session has a record of any changed file that a check has to cover. */
export function hasRecordedFile(state: RunState): boolean {
  return orderOf(state).recorded.size > 0;
}

/** Marks the runs that did not see this edit. */
export function outdateRuns(state: RunState, file: FileState): void {
  if (groupOf(state, file) !== 'judged') return;
  const order = orderOf(state);
  const { verifications } = state;
  if (order.list !== verifications || order.read > verifications.length) {
    order.list = verifications;
    order.read = 0;
    order.current = [];
  }
  for (; order.read < verifications.length; order.read += 1) {
    const run = verifications[order.read];
    if (run && !run.stale) order.current.push(run);
  }
  let outdated = false;
  for (const run of order.current)
    if (!beganAfter(run, file)) {
      run.stale = true;
      outdated = true;
    }
  if (outdated) order.current = order.current.filter((run) => !run.stale);
}

/** Whether a run did not see an edit that was read before it. What only words name counts alone. */
export function missedAnEdit(state: RunState, run: Verification): boolean {
  const { latest, latestSeq, hasUnsequenced, calls } = orderOf(state);
  const sameCall = run.callId !== undefined && calls.has(run.callId);
  const startSeq = run.startSeq ?? run.seq;
  if (!sameCall) {
    if (startSeq !== undefined && !hasUnsequenced && startSeq > latestSeq) return false;
    if (startSeq === undefined && (run.startedAt ?? run.at) > latest) return false;
  }
  return missesAnEdit(state)(run);
}

const isLaterByTime = (a: FileState, b: FileState | undefined) =>
  !b || a.lastChangedAt > b.lastChangedAt;
const isLaterBySeq = (a: FileState, b: FileState | undefined) =>
  !b || (a.lastChangeSeq ?? -1) > (b.lastChangeSeq ?? -1);

function trackTwo(
  pair: { newest?: FileState; second?: FileState },
  file: FileState,
  isLater: (a: FileState, b: FileState | undefined) => boolean,
): void {
  if (isLater(file, pair.newest)) {
    if (pair.newest?.lastCallId !== file.lastCallId) pair.second = pair.newest;
    pair.newest = file;
  } else if (file.lastCallId !== pair.newest?.lastCallId && isLater(file, pair.second)) {
    pair.second = file;
  }
}

const otherThan = (pair: { newest?: FileState; second?: FileState }, callId: string | undefined) =>
  callId !== undefined && pair.newest?.lastCallId === callId ? pair.second : pair.newest;

/**
 * The same question for many runs, with one look at the files. A run that saw the newest edit saw
 * all of them, but for those of its own call, where the place decides.
 */
export function missesAnEdit(state: RunState): (run: Verification) => boolean {
  const order = orderOf(state);
  const byCall = new Map<string | undefined, FileState[]>();
  const bySeq: { newest?: FileState; second?: FileState } = {};
  const byUnseqTime: { newest?: FileState; second?: FileState } = {};
  const byAnyTime: { newest?: FileState; second?: FileState } = {};
  for (const file of Object.values(state.files)) {
    if (!hasToBeSeen(state, order, file)) continue;
    const same = byCall.get(file.lastCallId);
    if (same) same.push(file);
    else byCall.set(file.lastCallId, [file]);
    if (file.lastChangeSeq !== undefined) trackTwo(bySeq, file, isLaterBySeq);
    else trackTwo(byUnseqTime, file, isLaterByTime);
    trackTwo(byAnyTime, file, isLaterByTime);
  }
  return (run) => {
    const own = run.callId === undefined ? undefined : byCall.get(run.callId);
    if (own?.some((file) => !beganAfter(run, file))) return true;
    const startSeq = run.startSeq ?? run.seq;
    if (startSeq !== undefined) {
      const otherSeq = otherThan(bySeq, run.callId);
      if (otherSeq !== undefined && !beganAfter(run, otherSeq)) return true;
      const otherTime = otherThan(byUnseqTime, run.callId);
      return otherTime !== undefined && !beganAfter(run, otherTime);
    }
    const other = otherThan(byAnyTime, run.callId);
    return other !== undefined && !beganAfter(run, other);
  };
}
