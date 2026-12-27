import {
  makeEventId,
  type StoredEvent,
  type StoredEventOf,
  type ToolResult,
} from '@salidium/protocol';
import { plainText } from '../claims/markdown.ts';
import { type ChangeLog, clip, unnumbered } from './changeLog.ts';
import { byStart } from './fidelity.ts';
import { joinedWords, valuesIn } from './hiddenWords.ts';
import { ownEntry, setEntry } from './keyedRecord.ts';
import type { Activity, Round, RunState, SubagentState } from './runState.ts';
import { stopWaiting } from './waiting.ts';
import {
  beginsAlike,
  earliest,
  isOneMoment,
  LATE_MS,
  type Told,
  type Way,
  wayOf,
  waysOf,
} from './ways.ts';

/*
 * A subagent works in rounds: it begins, it ends with a report, and whoever sends it on begins the
 * next one. A hook and the record each tell both, and nothing that both of them know tells the second
 * end from the first. A hook remembers nothing and can arrive seconds later, the record leaves out
 * the ends that the main agent waited for, and either can be missing for a while. A digest of the
 * report would let whoever has the store try out what was cut out of it, and it changes with the
 * rules of redaction. So each way tells an end under an id of its own, and the state finds here the
 * round that an account belongs to.
 */

/** So many of the last rounds keep the words of their report, because the other way can still tell of them. */
const KEPT = 8;

/** Hooks that began together are read in any order. */
const TOGETHER_MS = 200;

const before = (ts: string, ms: number) => new Date(Date.parse(ts) - ms).toISOString();

/** The record of a subagent, whichever file names it first. */
export function subagentFor(state: RunState, id: string, e: StoredEvent): SubagentState {
  const known = ownEntry(state.subagents, id);
  if (known) return known;
  const lane: SubagentState = {
    id,
    startedAt: e.ts,
    toolCalls: 0,
    eventId: e.id,
    rounds: [{ start: {} }],
  };
  setEntry(state.subagents, id, lane);
  for (const a of Object.values(state.activities)) {
    if (a.agentId !== id) continue;
    lane.toolCalls += 1;
    onSubagentCalled(state, lane, a);
  }
  return lane;
}

function nextRound(
  { rounds }: SubagentState,
  round: Round = { start: {} },
  at = rounds.length,
): Round {
  rounds.splice(at, 0, round);
  // Of the one that is an older one now stay the times, and the entry that holds the report.
  const old = rounds.at(-KEPT - 1);
  if (old?.end) delete old.end.words;
  return round;
}

/** The round that it is in, or that it was in last. */
const lastRound = (lane: SubagentState): Round => lane.rounds.at(-1) ?? nextRound(lane);

/** One that was sent on began anew. */
export const atWorkSince = ({ rounds, startedAt }: SubagentState): string =>
  earliest(rounds.at(-1)?.start ?? {}) ?? startedAt;

const overAt = ({ end, closedAt }: Round) => (end ? earliest(end.at) : closedAt);

export const beganAt = (call: Activity): string =>
  call.beganAt && call.beganAt < call.startedAt ? call.beganAt : call.startedAt;

/** It is over with its last round, unless a call shows that it went on, which nobody told. */
function judge(state: RunState, lane: SubagentState): void {
  const over = overAt(lastRound(lane));
  const call = ownEntry(state.activities, lane.newestCall ?? '');
  lane.endedAt = over && call && beganAt(call) > over ? undefined : over;
}

/** The round that it is in. When a call shows that it went on after an end, nobody told this one. */
function roundNow(state: RunState, lane: SubagentState): Round {
  const last = lastRound(lane);
  const call = ownEntry(state.activities, lane.newestCall ?? '');
  if (lane.endedAt || !overAt(last) || !call) return last;
  return { start: { [call.beganAt ? 'hook' : 'record']: call.beganAt ?? call.startedAt } };
}

/** Its hook can be late, so the call is asked again when the record tells its time. */
export function onSubagentCalled(state: RunState, lane: SubagentState, call: Activity): void {
  const newest = ownEntry(state.activities, lane.newestCall ?? '');
  if (!newest || beganAt(call) > beganAt(newest)) lane.newestCall = call.callId;
  judge(state, lane);
}

/** What it belonged to is over, so it is as well. */
function closeSubagent(state: RunState, lane: SubagentState, ts: string): void {
  const last = lastRound(lane);
  // It was at work after that end, so it was sent on, and nobody told it.
  const round = last.end ? nextRound(lane) : last;
  round.closedAt = ts;
  judge(state, lane);
}

/** A state of an older Salidium has only the words. */
export const hasReport = ({ report, end }: Round) => report !== undefined || !!end?.words;

/** The round before, when this one is only the report that the record had left out of its end. */
function completedBy({ rounds }: SubagentState, round: Round): Round | undefined {
  const before = rounds[rounds.indexOf(round) - 1];
  // A hook tells an end and its report at once.
  const canCome = before?.silent && (hasReport(before) || !before.end?.at.hook);
  const isOnlyReport = hasReport(round) && !earliest(round.start) && !round.end?.at.hook;
  const isNear =
    !!before?.end &&
    !!round.end &&
    isOneMoment(earliest(before.end.at) ?? '', earliest(round.end.at) ?? '');
  return canCome && isOnlyReport && isNear ? before : undefined;
}

/** Each way tells the starts in their order: this is the one after the last that it told. */
function roundOfStart(lane: SubagentState, way: Way, ts: string, byMessage: boolean): Round {
  const [first] = lane.rounds;
  // The file of the subagent tells the first start, and it can be read after the one that tells the
  // messages to it.
  if (first && way === 'record' && !byMessage && !first.start.record) return first;
  const told = lane.rounds.findLastIndex(({ start }) => start[way]);
  const from = Math.max(told + 1, byMessage ? 1 : 0);
  const earliestEnd = way === 'hook' ? before(ts, LATE_MS) : ts;
  const canBe = (round: Round) =>
    (overAt(round) ?? earliestEnd) >= earliestEnd && !completedBy(lane, round);
  return lane.rounds.find((round, i) => i >= from && canBe(round)) ?? nextRound(lane);
}

export function onSubagentStarted(
  state: RunState,
  e: StoredEventOf<'subagent.started'>,
  log: ChangeLog,
): void {
  const lane = subagentFor(state, e.subagentId, e);
  const wasOver = lane.endedAt !== undefined;
  const parts = ['subagent', lane.id, 'start'];
  // Nobody waits for one that was sent on by a message.
  const byMessage =
    wayOf(e) === 'record' && e.id.startsWith(`${makeEventId(e.sessionId, ...parts)}:`);
  const round = roundOfStart(lane, wayOf(e), e.ts, byMessage);
  const isNews = !earliest(round.start) && !round.returned;
  for (const way of waysOf(e, ...parts)) round.start[way] ??= e.ts;
  if (byMessage) round.returned = true;
  if (e.ts < lane.startedAt) lane.startedAt = e.ts;
  lane.agentType = e.agentType ?? lane.agentType;
  lane.description = e.description ?? lane.description;

  const isFirst = round === lane.rounds[0];
  if (round === lastRound(lane)) {
    if (byMessage) lane.background = true;
    else if (!isFirst && !round.returned)
      lane.background = waitedFor(state).has(lane.id) ? undefined : true;
    // Its call failed or was stopped, which was read first.
    const stopped = Object.values(state.activities).find(
      (a) => a.kind === 'subagent' && isStopped(a) && startedDuring(a, lane, round),
    );
    if (isNews && stopped) round.closedAt = stopped.endedAt;
    judge(state, lane);
  }
  if (isFirst && isNews)
    log.add(
      'how',
      `Delegated to ${lane.agentType ?? 'subagent'}: ${lane.description ?? e.subagentId}`,
      'observed',
    );
  else if (wasOver && !lane.endedAt)
    log.add('how', `Subagent works again: ${lane.description ?? lane.id}`, 'observed');
}

/** So much of a report the state keeps. */
export const keptReport = (report: string): string => clip(plainText(report), 600);

/** A report without what differs in its two accounts. */
const wordsOf = (report = '') => report.replace(/\s+/g, ' ').trim().slice(0, 600);

/** The record can put a warning before the words. */
function isSame(...reports: [string, string]): boolean {
  const [a, b] = reports.map(unnumbered) as [string, string];
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return short ? long.endsWith(short) || beginsAlike(long, short) : !long;
}

/** Of a cut report a hidden value leaves another length than its placeholder. */
const oneReport = (a: string, b: string) => joinedWords(a, b, true)?.text;

/** The round whose end this is: by its words, else by its time. Undefined when it says nothing. */
function roundOfEnd(lane: SubagentState, way: Way, words: string, ts: string): Round | undefined {
  const began = ({ start, end }: Round) =>
    start[way] ?? earliest(start) ?? earliest(end?.at ?? {}) ?? '';
  const at = Math.max(
    0,
    lane.rounds.findLastIndex((round) => began(round) <= ts),
  );
  const round = lane.rounds[at];
  const isNear = ({ end }: Round) => isOneMoment(earliest(end?.at ?? {}) ?? '', ts);
  // Its words are gone, so record only a missing end or a near end from the other way.
  if (at < lane.rounds.length - KEPT)
    return !round?.end || round.report === undefined || (!round.end.at[way] && isNear(round))
      ? round
      : undefined;
  const isUntold = (one: Round) =>
    one.end && !one.end.at[way] && !completedBy(lane, one)?.end?.at[way];
  const isHidden = (one: Round) => isNear(one) && oneReport(one.end?.words ?? '', words);
  const isSameOrHidden = (one: Round) => isSame(one.end?.words ?? '', words) || isHidden(one);
  // Codex sends a final answer after its silent record end; attach it there when the hook report matches.
  if (
    way === 'record' &&
    words &&
    round?.silent &&
    round.end?.at.hook &&
    isNear(round) &&
    isSameOrHidden(round)
  )
    return round;
  const untold = lane.rounds.slice(-KEPT).filter(isUntold);
  // Without words only the time can tell, and matching words cannot reach forward to a future end.
  const canMatchTime = (one: Round) => isNear(one) || (earliest(one.end?.at ?? {}) ?? '') <= ts;
  const comparable = untold.filter((one) => canMatchTime(one) && (words || isNear(one)));
  const same =
    comparable.find(({ end }) => isSame(end?.words ?? '', words)) ?? untold.find(isHidden);
  if (same) return same;
  // Only one of the two may have the words, and the time of the other can be a little later.
  const canBe = (one?: Round) => one && isUntold(one) && !(words && one.end?.words);
  if (!round?.end || canBe(round)) return round;
  const next = lane.rounds[at + 1];
  if (next && canBe(next) && isNear(next)) return next;
  if (!words && lane.endedAt) return undefined;
  // The record can tell an end after the whole next round.
  const earlier = isUntold(round) && lane.rounds.slice(-KEPT, at).find(({ end }) => !end);
  if (earlier) return earlier;
  if ((overAt(round) ?? '') <= ts) return nextRound(lane, { start: {} }, at + 1);
  // Move the known end before splicing so pruning at the kept boundary cannot drop its words.
  const added: Round = { start: {}, end: round.end, report: round.report, silent: round.silent };
  round.silent = undefined;
  round.end = undefined;
  round.report = undefined;
  nextRound(lane, added, at + 1);
  return round;
}

/** Whether somebody told the end that it is over by. */
const hasEnd = (lane: SubagentState) => lane.endedAt !== undefined && !!lastRound(lane).end;

function endRound(
  state: RunState,
  lane: SubagentState,
  round: Round,
  told: Told,
  { id, seq }: StoredEvent,
  report = '',
): void {
  const { at = {}, words: before = '' } = round.end ?? {};
  const next = wordsOf(report);
  // The words that hide a value stay, whichever account they are of.
  const replaces =
    !hasReport(round) ||
    ((valuesIn(next, before, true)?.length ?? 0) > 0 && !valuesIn(before, next, true)?.length);
  const words = replaces ? next : before;
  round.end = { at: { ...told, ...at }, ...(words ? { words } : {}) };
  if (told.record && !report && state.provider === 'codex') round.silent = true;
  if (replaces && words) {
    round.report = seq;
    if (lane.rounds.findLast(hasReport) === round) {
      lane.lastMessage = keptReport(report);
      lane.eventId = id;
    }
  }
  if (!lane.rounds.slice(-KEPT).includes(round)) delete round.end.words;
  judge(state, lane);
}

export function onSubagentEnded(
  state: RunState,
  e: StoredEventOf<'subagent.ended'>,
  log: ChangeLog,
): void {
  const lane = subagentFor(state, e.subagentId, e);
  const hadEnd = hasEnd(lane);
  const round = roundOfEnd(lane, wayOf(e), wordsOf(e.lastMessage), e.ts);
  if (!round) return;
  const ways = waysOf(e, 'subagent', lane.id, 'end');
  endRound(
    state,
    lane,
    round,
    Object.fromEntries(ways.map((way) => [way, e.ts])),
    e,
    e.lastMessage,
  );
  if (!lane.endedAt) return;
  stopWaiting(state, (wait) => wait.agentId === lane.id);
  if (!hadEnd) log.add('how', `Subagent finished: ${lane.description ?? lane.id}`, 'observed');
}

/** A call whose hook is missing, where those of others were read, was written and never began. */
const hasBegun = (state: RunState, a: Activity) =>
  a.beganAt !== undefined || !Object.values(state.activities).some((other) => other.beganAt);

const isStopped = (a: Activity) => a.isError || a.failureCause !== undefined;

/**
 * How long after a call a round began, or undefined when the call cannot have begun it. The record
 * tells when a call was written, which can be long before it began. Only its hook tells that it did,
 * and that can be late, so the round can seem to have begun a little before it.
 */
function gapAfter(call: Activity, lane: SubagentState, round: Round): number | undefined {
  const type = call.input.kind === 'subagent' ? call.input.agentType : undefined;
  if (type && lane.agentType && lane.agentType !== type) return undefined;
  const { start, end } = round;
  const unknown = round === lane.rounds[0] ? lane.startedAt : earliest(end?.at ?? {});
  const first = earliest(start) ?? unknown;
  if (!first || (call.endedAt && first > call.endedAt)) return undefined;
  // Two hooks are compared with each other.
  const at = (call.beganAt && start.hook) || first;
  if (call.startedAt !== call.beganAt && at < call.startedAt) return undefined;
  const gap = Date.parse(at) - Date.parse(call.beganAt ?? call.startedAt);
  return gap > -LATE_MS ? gap : undefined;
}

/** The one that began next to the call. */
function nextTo<T extends { lane: SubagentState; round: Round }>(
  call: Activity,
  ones: readonly T[],
): T | undefined {
  let nearest = Number.POSITIVE_INFINITY;
  let found: T | undefined;
  for (const one of ones) {
    const gap = Math.abs(gapAfter(call, one.lane, one.round) ?? Number.POSITIVE_INFINITY);
    if (gap >= nearest) continue;
    nearest = gap;
    found = one;
  }
  return found;
}

function startedDuring(call: Activity, lane: SubagentState, round: Round): boolean {
  const gap = gapAfter(call, lane, round);
  return gap !== undefined && gap >= -TOGETHER_MS;
}

/** A subagent call that failed or was stopped names no subagent. One that began during it is it. */
export function onSubagentStopped(state: RunState, a: Activity): void {
  if (!hasBegun(state, a) || !a.endedAt) return;
  const lanes = Object.values(state.subagents).filter(
    (lane) => !lane.endedAt && !roundNow(state, lane).returned,
  );
  const near = lanes.filter((lane) => startedDuring(a, lane, roundNow(state, lane)));
  const far = lanes.filter((lane) => gapAfter(a, lane, roundNow(state, lane)) !== undefined);
  const [lane, ...others] = near.length > 0 ? near : far;
  if (lane && others.length === 0) closeSubagent(state, lane, a.endedAt);
}

/**
 * The main agent, the subagents it waited for, and those that one of these waited for. The call of
 * a subagent names it only when it comes back. Until then it is the one that began next to the call.
 */
export function waitedFor(state: RunState): Set<string | undefined> {
  const waited = new Set<string | undefined>([undefined]);
  const lanes = Object.values(state.subagents)
    .map((lane) => ({ lane, round: roundNow(state, lane) }))
    .filter(({ round }) => !round.returned);
  const calls = Object.values(state.activities).filter(
    (a) => a.kind === 'subagent' && (!a.endedAt || isStopped(a)) && hasBegun(state, a),
  );
  for (const call of calls.sort(byStart)) {
    const next = nextTo(call, lanes);
    if (!next) continue;
    lanes.splice(lanes.indexOf(next), 1);
    const beside = call.input.kind === 'subagent' && call.input.background;
    if (!beside && waited.has(call.agentId)) waited.add(next.lane.id);
  }
  return waited;
}

/** The end of a turn closes the subagents that do not go on after it. */
export function closeSubagents(state: RunState, ts: string, goesOn: (id: string) => boolean): void {
  for (const lane of Object.values(state.subagents)) {
    const startedAt = earliest(roundNow(state, lane).start) ?? lane.startedAt;
    if (!lane.endedAt && startedAt <= ts && !goesOn(lane.id)) closeSubagent(state, lane, ts);
  }
}

/** The round that a call began. The call names its subagent only now. */
function roundOfCall(lane: SubagentState, call: Activity): Round {
  const began = nextTo(
    call,
    lane.rounds.map((round) => ({ lane, round })),
  );
  if (began) return began.round;
  const over = overAt(lastRound(lane));
  // Of one that a second call sent on the record tells nothing else.
  if (over && beganAt(call) > over) return nextRound(lane, { start: { record: call.startedAt } });
  return lane.rounds.find(({ returned }) => !returned) ?? lastRound(lane);
}

/** The call that began a round came back: with its report, or only with "started". */
export function onSubagentResult(
  state: RunState,
  a: Activity,
  result: Extract<ToolResult, { kind: 'subagent' }>,
  e: StoredEvent,
): void {
  if (!result.agentId) return;
  const lane = subagentFor(state, result.agentId, e);
  if (a.startedAt < lane.startedAt) lane.startedAt = a.startedAt;
  if (a.input.kind === 'subagent') {
    lane.description ??= a.input.description;
    lane.agentType ??= a.input.agentType;
  }
  const round = roundOfCall(lane, a);
  round.returned = true;
  lane.background = result.status === 'launched';
  if (result.status === 'launched') judge(state, lane);
  else endRound(state, lane, round, { record: e.ts }, e, result.summaryExcerpt);
}

const isBefore = (a: Told, b: Told) => (earliest(a) ?? '') < (earliest(b) ?? '');

/** Whether a hook, the record or a call that came back tells what began it. */
export const isStartTold = ({ start, returned }: Round) => !!returned || !!earliest(start);

/**
 * Whether a round is another task than the one before it. Nobody tells when a subagent of Codex is
 * sent on, but the record tells the end of each task. A hook also tells the end of one that was sent
 * back to its work, and the record can tell one end twice: without the report, and with it.
 */
function isNextTask(lane: SubagentState, before: Round, round: Round): boolean {
  const { end } = round;
  if (isStartTold(round)) return true;
  const over = before.end?.at;
  if (!over?.record) return false;
  // A Codex record end without words can still receive its report shortly after.
  if (before.silent && !(over.hook || hasReport(before))) return !!end && !completedBy(lane, round);
  if (end && !end.at.record) return !!over.hook || !isOneMoment(over.record, end.at.hook ?? '');
  return !completedBy(lane, round);
}

/**
 * A start that a hook told soon after an end can stand in one round with it. That end is one of the
 * task before.
 */
function apart(round: Round, i: number): Round[] {
  const { start, returned, ...rest } = round;
  const over = rest.end && earliest(rest.end.at);
  const began = earliest(start);
  // A hook start arriving within LATE_MS of its own end belongs to that same round.
  const lateHook = start.hook && !start.record && over && began && isOneMoment(over, began);
  const isOfTwo = i > 0 && rest.end && isBefore(rest.end.at, start) && !lateHook;
  return isOfTwo
    ? [
        { ...rest, start: {} },
        { start, returned },
      ]
    : [round];
}

/** Whether the newest call is a late hook from before the end of `before`. */
export function isLateCall(state: RunState, lane: SubagentState, before: Round): boolean {
  if (!before.end) return false;
  const latest = ownEntry(state.activities, lane.newestCall ?? '');
  if (!latest?.beganAt || latest.beganAt !== latest.startedAt) return false;
  const over = earliest(before.end.at) ?? '';
  const began = beganAt(latest);
  return isOneMoment(over, began) || (!!before.end.at.record && began <= before.end.at.record);
}

/** Whether the subagent began working again after `before` without a reported next start. */
function wentOn(state: RunState | undefined, lane: SubagentState, before: Round): boolean {
  if (!before.end || lane.endedAt) return false;
  if (!state) return isNextTask(lane, before, { start: {} });
  if (isLateCall(state, lane, before)) return false;
  if (before.end.at.record) return isNextTask(lane, before, { start: {} });
  // Without a record end, a step in a later request well after the hook end begins a new task.
  const latest = ownEntry(state.activities, lane.newestCall ?? '');
  const over = earliest(before.end.at) ?? '';
  const turn = latest && state.turns.find((t) => t.id === latest.turnId);
  return !!turn && turn.startedAt > over;
}

/** The rounds of each task that a subagent was given. One that nobody told yet has none. */
export function tasksOf(lane: SubagentState, state?: RunState): Round[][] {
  const tasks: Round[][] = [];
  let before: Round | undefined;
  for (const round of lane.rounds.flatMap(apart)) {
    if (!before || isNextTask(lane, before, round)) tasks.push([]);
    tasks.at(-1)?.push(round);
    before = round;
  }
  // It went on after its report.
  if (before && wentOn(state, lane, before)) tasks.push([]);
  return tasks;
}

/** The number of the task at which a subagent was at this moment. */
export function taskAt(tasks: ReadonlyArray<readonly Round[]>, ts: string): number {
  const at = tasks.findLastIndex(([first], i) => {
    const began = first && earliest(first.start);
    const last = tasks[i - 1]?.at(-1);
    const over = last && overAt(last);
    // An explicit future start bounds the previous task unless a hook start arrived slightly late.
    if (began) {
      return (
        began <= ts ||
        (!!over &&
          over < ts &&
          !isOneMoment(over, ts) &&
          !first.start.record &&
          isOneMoment(began, ts))
      );
    }
    return !!over && over < ts;
  });
  return Math.max(0, at);
}
