import type { SessionStatus } from '@salidium/protocol';
import { maxTs } from './fidelity.ts';
import { ownEntry } from './keyedRecord.ts';
import type { RunState, SubagentState } from './runState.ts';
import { atWorkSince } from './subagentRounds.ts';

/** A helper's call from before the last start of the program. That one ended with its program. */
function wasLeft({ activities, begunAt = '' }: RunState, callId: string): boolean {
  const call = ownEntry(activities, callId);
  return call?.agentId !== undefined && (call.beganAt ?? call.startedAt) < begunAt;
}

/**
 * A helper of Codex goes on when the agent has answered, and between two of its calls none is running.
 * Nobody tells the end of one that was left behind, when Codex was closed or the person stopped it. So
 * it counts only when it showed a sign of work since the last request, and since Codex was started.
 */
function isAtWork(state: RunState, lane: SubagentState): boolean {
  if (lane.endedAt) return false;
  const since = maxTs(state.begunAt, state.turns.at(-1)?.startedAt ?? '');
  const call = ownEntry(state.activities, lane.newestCall ?? '');
  return [atWorkSince(lane), call?.startedAt, call?.endedAt].some((sign = '') => sign >= since);
}

/** Session status derived purely from state: waiting > working > idle > ended. */
export function deriveStatus(state: RunState): SessionStatus {
  if (state.endedAt) return 'ended';
  if (state.waiting) return 'waiting';
  const last = state.turns[state.turns.length - 1];
  if (last && !last.endedAt) return 'working';
  if (state.running.some((callId) => !wasLeft(state, callId))) return 'working';
  const helpers = state.provider === 'codex' ? Object.values(state.subagents) : [];
  if (helpers.some((lane) => isAtWork(state, lane))) return 'working';
  if (last) return 'idle';
  return state.startedAt ? 'idle' : 'unknown';
}
