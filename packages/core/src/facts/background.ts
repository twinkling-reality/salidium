import type { Activity, RunState, SubagentState } from '../state/runState.ts';
import { NO_TURN, type Told, wentOn } from './told.ts';

// What goes on as far as the record tells: what an agent started beside itself, and what it waits for.

/** The tools with which an agent stops what it started. */
const STOPS = new Set(['TaskStop', 'KillShell', 'KillBash']);
/** So many characters of a command are compared, because the state keeps only a part of an answer. */
const COMPARED = 100;

const isOpen = ({ result }: Activity) =>
  result?.kind === 'command' &&
  wentOn(result) &&
  result.exit.observation === 'unknown' &&
  !result.interrupted;

/** How the answer of such a tool names a command: in brackets or in quotes, as JSON writes it. */
function namesOf({ input }: Activity): string[] {
  if (input.kind !== 'command') return [];
  const text = JSON.stringify(input.command.slice(0, COMPARED)).slice(1, -1);
  const isWhole = input.command.length <= COMPARED;
  return [`(${text}${isWhole ? ')' : ''}`, `"${text}${isWhole ? '"' : ''}`];
}

/**
 * The calls and the helpers that the agent stopped again, by their marks. One stop ends one of them.
 * Where its answer names none that ran then, nobody knows which one it was, so none of them may be
 * said to run on.
 */
export function stoppedIn({ activities, subagents }: RunState): Set<string> {
  const out = new Set<string>();
  const calls = Object.values(activities).sort((a, b) => a.seqCalled - b.seqCalled);
  const stops = calls.filter((call) => STOPS.has(call.toolName) && call.status === 'completed');
  if (!stops.length) return out;
  const open = [
    ...calls.filter(isOpen).map((call) => {
      const { callId: id, seqCalled } = call;
      return { id, names: namesOf(call), isBefore: (stop: Activity) => seqCalled < stop.seqCalled };
    }),
    ...Object.values(subagents)
      .filter(({ background, endedAt }) => background === true && !endedAt)
      .map(({ id, startedAt }) => ({
        ...{ id, names: [`: ${id} (`, `"${id}"`] },
        isBefore: (stop: Activity) => startedAt <= stop.startedAt,
      })),
  ];
  for (const stop of stops) {
    const answer = stop.result?.kind === 'generic' ? (stop.result.excerpt ?? '') : '';
    const ran = open.filter((one) => !out.has(one.id) && one.isBefore(stop));
    const named = ran.find(({ names }) => names.some((name) => answer.includes(name)));
    for (const { id } of named ? [named] : ran) out.add(id);
  }
  return out;
}

/** Helpers and commands that went on beside the agent. Neither their end is recorded nor that of the session. */
export function inBackground(
  state: RunState,
  { begunAt = '' }: Told,
): { helpers: SubagentState[]; commands: Activity[] } {
  if (state.endedAt) return { helpers: [], commands: [] };
  const stopped = stoppedIn(state);
  const isOf = ({ startedAt }: { startedAt: string }) => startedAt >= begunAt;
  return {
    helpers: Object.values(state.subagents).filter(
      (one) => isOf(one) && one.background === true && !one.endedAt && !stopped.has(one.id),
    ),
    commands: Object.values(state.activities).filter(
      (call) => isOf(call) && !call.agentId && isOpen(call) && !stopped.has(call.callId),
    ),
  };
}

/**
 * Of a call without a result: whether nobody knows that it began. A hook tells it. Without one the
 * program may still ask the person for a yes, because no record has its question.
 */
export const onlyCalled = ({ beganAt, result }: Activity): { called?: true } =>
  beganAt === undefined && !result ? { called: true } : {};

/**
 * The commands for which an agent waits, those of the main agent first. One answer of an agent can
 * hold several calls, and some of them wait for the others: hooks tell which began, and without them
 * it is at the first that has no end. Where an agent went on, by its words or by a call that came
 * after a later result, the end was only not recorded.
 */
export function runningNow(state: RunState, { spoke }: Told): Activity[] {
  const { activities, running, subagents, turns } = state;
  if (!running.length) return [];
  const calls = Object.values(activities);
  const [lastCall, lastEnd] = [new Map<string, number>(), new Map<string, number>()];
  const later = (of: Map<string, number>, { agentId = '' }: Activity, seq: number) =>
    of.set(agentId, Math.max(seq, of.get(agentId) ?? -1));
  for (const call of calls) later(lastCall, call, call.seqCalled);
  for (const call of calls) {
    const { agentId = '', seqCompleted = -1 } = call;
    if (seqCompleted < (lastCall.get(agentId) ?? -1)) later(lastEnd, call, seqCompleted);
  }
  const said = spoke?.get(turns.at(-1)?.id ?? NO_TURN)?.at ?? '';
  const open = running
    .flatMap((id) => activities[id] ?? [])
    .filter(({ agentId, seqCalled, startedAt }) => {
      if (seqCalled < (lastEnd.get(agentId ?? '') ?? -1)) return false;
      return agentId === undefined ? startedAt >= said : !subagents[agentId]?.endedAt;
    })
    .sort((a, b) => a.seqCalled - b.seqCalled);
  const isHooked = calls.some(({ beganAt }) => beganAt);
  const runs = open.filter((call) =>
    isHooked ? call.beganAt : open.find(({ agentId }) => agentId === call.agentId) === call,
  );
  const commands = runs.filter(({ input }) => input.kind === 'command');
  return [
    ...commands.filter(({ agentId }) => agentId === undefined),
    ...commands.filter(({ agentId }) => agentId !== undefined),
  ];
}
