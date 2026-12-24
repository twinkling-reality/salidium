import type { RunState, Turn } from './runState.ts';

/**
 * Ended turns whose last judgment changed nothing. Helpers send thousands of results after a turn
 * has ended, and most of them only read. Such a result needs no new look at the turn, so whatever a
 * judgment rests on (files, runs, the turn itself, review items) has to say here when it changes.
 * A state that was read back from a checkpoint starts without this and looks once more.
 */
const settled = new WeakMap<RunState, Set<Turn>>();

export function isSettled(state: RunState, turn: Turn): boolean {
  return settled.get(state)?.has(turn) ?? false;
}

export function markSettled(state: RunState, turn: Turn): void {
  const turns = settled.get(state);
  if (turns) turns.add(turn);
  else settled.set(state, new Set([turn]));
}

/** What ended turns were judged by is not the same any more. */
export function judgeTurnsAgain(state: RunState): void {
  settled.get(state)?.clear();
}
