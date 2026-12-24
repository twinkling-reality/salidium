import type { StoredEventOf } from '@salidium/protocol';
import { ownEntry } from './keyedRecord.ts';
import type { RunState, WaitingState } from './runState.ts';

/**
 * Who waits for the person. Several agents can wait at once, so each keeps its own request, and
 * `state.waiting` is the newest of them. A request ends only through its own agent: its call
 * finishes, the agent moves on, or its turn ends.
 */

export function startWaiting(state: RunState, wait: WaitingState): void {
  state.waits = [
    ...(state.waits ?? []).filter(
      (w) => w.agentId !== wait.agentId || (w.callId !== undefined && w.callId !== wait.callId),
    ),
    wait,
  ];
  showNewest(state);
}

export function stopWaiting(state: RunState, isOver: (wait: WaitingState) => boolean): void {
  if (!state.waits || state.waits.length === 0) return;
  state.waits = state.waits.filter((wait) => !isOver(wait));
  showNewest(state);
}

function showNewest(state: RunState): void {
  let newest: WaitingState | undefined;
  for (const wait of state.waits ?? []) if (!newest || wait.since >= newest.since) newest = wait;
  state.waiting = newest;
}

/** The agent made or finished a call: what it waited for before that is over. */
export function agentMovedOn(
  state: RunState,
  agentId: string | undefined,
  callId: string,
  ts: string,
): void {
  stopWaiting(state, (wait) => {
    if (wait.agentId !== agentId) return false;
    if (wait.callId !== undefined) return wait.callId === callId;
    return wait.kind !== 'question' && ts >= wait.since;
  });
}

/**
 * A permission request names a tool and not its call, so the call is looked up. A request that is
 * read after its call or its turn ended was answered long ago.
 */
export function onPermissionRequested(
  state: RunState,
  e: StoredEventOf<'permission.requested'>,
): void {
  const asked = [...state.activityOrder]
    .reverse()
    .map((id) => ownEntry(state.activities, id))
    .filter(
      (a) =>
        a !== undefined &&
        a.agentId === e.agentId &&
        a.toolName === e.toolName &&
        a.startedAt <= e.ts,
    );
  const call =
    asked.find((a) => a?.title === e.summary) ?? asked.find((a) => a?.endedAt === undefined);
  if (call?.endedAt !== undefined && call.endedAt >= e.ts) return;
  if (turnIsOver(state, e.agentId, e.ts)) return;
  startWaiting(state, {
    kind: 'permission',
    since: e.ts,
    summary: e.summary,
    seq: e.seq,
    epistemic: 'observed',
    ...(e.agentId ? { agentId: e.agentId } : {}),
    ...(call && call.endedAt === undefined ? { callId: call.callId } : {}),
  });
}

/**
 * `idle_prompt` says that nobody typed for a while. After a finished turn that is no news, and it
 * must not replace the result. Without an end it is the only sign that the agent stopped.
 */
export function onNotification(state: RunState, e: StoredEventOf<'notification'>): void {
  if (e.notificationType !== 'idle_prompt' && e.notificationType !== 'agent_needs_input') return;
  const last = state.turns.at(-1);
  if (e.notificationType === 'idle_prompt' && (last?.endedAt || state.waiting)) return;
  if (last?.endedAt && last.endedAt >= e.ts) return;
  startWaiting(state, {
    kind: 'input',
    since: e.ts,
    summary: e.message,
    seq: e.seq,
    epistemic: 'observed',
    ...(e.agentId ? { agentId: e.agentId } : {}),
  });
}

function turnIsOver(state: RunState, agentId: string | undefined, ts: string): boolean {
  if (state.endedAt && state.endedAt >= ts) return true;
  if (agentId) {
    const lane = ownEntry(state.subagents, agentId);
    return lane?.endedAt !== undefined && lane.endedAt >= ts;
  }
  const last = state.turns.at(-1);
  return last?.endedAt !== undefined && !last.endInferred && last.endedAt >= ts;
}
