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
  const { latest, calls, recorded } = orderOf(state);
  const sameCall = run.callId !== undefined && calls.has(run.callId);
  if (!sameCall && (run.startedAt ?? run.at) > latest) return false;
  return Object.values(state.files).some(
    (file) =>
      !(recorded.size > 0 && file.inferred) &&
      !beganAfter(run, file) &&
      groupOf(state, file) === 'judged',
  );
}
