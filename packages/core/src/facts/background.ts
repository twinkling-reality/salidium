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

/**
 * Whether something is older than the last start of its program. The record can have a call from
 * before the hook of that start was heard, so where a hook tells the call too, its time counts.
 */
const isBefore = (
  { beganAt, startedAt }: Pick<Activity, 'beganAt' | 'startedAt'>,
  { begunAt = '' }: Told,
) => (beganAt ?? startedAt) < begunAt;

/** Helpers and commands that went on beside the agent. Neither their end is recorded nor that of the session. */
export function inBackground(
  state: RunState,
  told: Told,
): { helpers: SubagentState[]; commands: Activity[] } {
  if (state.endedAt) return { helpers: [], commands: [] };
  const stopped = stoppedIn(state);
  return {
    helpers: Object.values(state.subagents).filter(
      (one) =>
        !isBefore(one, told) && one.background === true && !one.endedAt && !stopped.has(one.id),
    ),
    commands: Object.values(state.activities).filter(
      (call) => !isBefore(call, told) && !call.agentId && isOpen(call) && !stopped.has(call.callId),
    ),
  };
}

/** Hooks that come together are read in any order. */
const TOGETHER_MS = 200;

/**
 * Whether a call surely began. Without a hook nobody knows it, because no record has the question
 * of a program that asks the person for a yes. A hook tells it before that question, and no entry
 * has the answer, so it is not sure either once the program asked for this call.
 */
function hasBegun(
  { beganAt, endedAt, agentId, inputMark }: Activity,
  { asked = [] }: Told,
): boolean {
  if (beganAt === undefined) return false;
  const from = Date.parse(beganAt) - TOGETHER_MS;
  const until = endedAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(endedAt);
  return !asked.some(
    (one) =>
      one.at >= from &&
      one.at <= until &&
      (one.agentId === undefined || one.agentId === agentId) &&
      (one.mark === undefined || inputMark === undefined || one.mark === inputMark),
  );
}

/** Whether a call that seems to have been interrupted may never have been allowed to begin. */
export const mayBeRefused = (call: Activity, told: Told): boolean =>
  call.maybeRefused === true && !hasBegun(call, told);

/** Of a call without a result: whether nobody knows that it began. */
export const onlyCalled = (call: Activity, told: Told): { called?: true } =>
  call.result || hasBegun(call, told) ? {} : { called: true };

/**
 * Of something without an end in the record: whether it was left behind, because the agent went on to
 * a later request without it, or the program of the agent began again since. It runs no more then.
 */
export function wasLeft(state: RunState, callId: string, told: Told): { left?: true } {
  const call = state.activities[callId];
  if (!call || isBefore(call, told)) return { left: true };
  return call.result || state.running.includes(callId) ? {} : { left: true };
}

/**
 * The commands among these calls for which an agent waits, those of the main agent first. One answer
 * of an agent can hold several calls, and some of them wait for the others: hooks tell which began,
 * and without them it is at the first that has no end. Where an agent went on, by its words or by a
 * call that came after a later result, the end was only not recorded.
 */
function waitedFor(state: RunState, { spoke }: Told, without: readonly Activity[]): Activity[] {
  if (!without.length) return [];
  const { activities, subagents, turns } = state;
  // What the person ran meanwhile says nothing about the agent.
  const calls = Object.values(activities).filter(({ byPerson }) => !byPerson);
  const [lastCall, lastEnd] = [new Map<string, number>(), new Map<string, number>()];
  const later = (of: Map<string, number>, { agentId = '' }: Activity, seq: number) =>
    of.set(agentId, Math.max(seq, of.get(agentId) ?? -1));
  for (const call of calls) later(lastCall, call, call.seqCalled);
  for (const call of calls) {
    const { agentId = '', seqCompleted = -1 } = call;
    if (seqCompleted < (lastCall.get(agentId) ?? -1)) later(lastEnd, call, seqCompleted);
  }
  const said = spoke?.get(turns.at(-1)?.id ?? NO_TURN)?.at ?? '';
  const open = without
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

/** The commands at which an agent is now. */
export const runningNow = (state: RunState, told: Told): Activity[] =>
  waitedFor(
    state,
    told,
    state.running
      .flatMap((id) => state.activities[id] ?? [])
      .filter(({ callId }) => !wasLeft(state, callId, told).left),
  );

/** The commands at which an agent was when nothing more came. They began, and have no end. */
export function brokenOffIn(state: RunState, told: Told): Activity[] {
  const turn = state.turns.at(-1)?.id;
  const open = Object.values(state.activities).filter((call) => {
    const { status, result, failureCause } = call;
    const hasNoEnd = status === 'running' || (status === 'unknown' && !failureCause);
    return call.turnId === turn && hasNoEnd && !result && hasBegun(call, told);
  });
  return waitedFor(state, told, open);
}
