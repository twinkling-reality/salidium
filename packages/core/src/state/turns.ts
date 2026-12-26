import { byStart } from './fidelity.ts';
import { ownEntry } from './keyedRecord.ts';
import type { RunState, Turn } from './runState.ts';

/** From the end on, because a session can have thousands and most events belong to the newest. */
export const turnById = (state: RunState, id: string | undefined): Turn | undefined =>
  id === undefined ? undefined : state.turns.findLast((turn) => turn.id === id);

/**
 * Puts the turns in the order they began again, after `turn` came or began at another time. Nearly
 * always they are in it already. All others are, so only those beside it have to be asked.
 */
export function orderTurns({ turns }: RunState, turn: Turn): void {
  const [before, after] = [turns[turn.index - 1], turns[turn.index + 1]];
  const { startedAt } = turn;
  if ((!before || before.startedAt <= startedAt) && (!after || startedAt <= after.startedAt))
    return;
  turns.sort(byStart);
  for (const [index, one] of turns.entries()) one.index = index;
}

export const workedAfter = (state: RunState, turn: Turn, ts: string, until = '~'): boolean =>
  turn.activityIds.some((callId) => {
    const a = ownEntry(state.activities, callId);
    return a !== undefined && !a.agentId && !a.byPerson && a.startedAt > ts && a.startedAt < until;
  });
