import type {
  Hunk,
  PageWay,
  Said,
  StoredEvent,
  StoredEventOf,
  WayEntry,
  WayHelper,
  WaySaid,
  WayStep,
  Words,
} from '@salidium/protocol';
import { holdsHidden } from '../redaction/redactText.ts';
import { isSensitivePath } from '../redaction/sensitivePaths.ts';
import { cutWord } from '../state/accounts.ts';
import { unnumbered } from '../state/changeLog.ts';
import { ownEntry } from '../state/keyedRecord.ts';
import type { Activity, Round, RunState, SubagentState } from '../state/runState.ts';
import {
  beganAt,
  hasReport,
  isLateCall,
  isStartTold,
  keptReport,
  taskAt,
  tasksOf,
} from '../state/subagentRounds.ts';
import { compareRuns } from '../verification/judgeRuns.ts';
import { cut, inOneLine } from './answerText.ts';
import { mayBeRefused, onlyCalled, wasLeft } from './background.ts';
import { byTime, commandOf, isRefused, refusesPatch, scriptsIn } from './filesOf.ts';
import { lostSight, type Paused } from './pauses.ts';
import { allRuns, type Checked, shortRun } from './runsOf.ts';
import { endsOf, most } from './size.ts';
import {
  allPrinted,
  eventsOf,
  hiding,
  isHiddenEnd,
  isSameText,
  isWithheld,
  keptOf,
  NO_TURN,
  OPENS,
  outputOf,
  readable,
  type Told,
  toldIn,
  wordsOf,
} from './told.ts';
import { pathIn } from './trees.ts';
import { callsOf, idsOf, type Request, requestsOf, saidAtEnd } from './turnOf.ts';

// The steps of one request, on a press. Words and outputs come from its events, because the state
// keeps only how they begin.

/** Steps and words on one press, and as many steps inside one subagent. */
const STEPS = 200;
/** Characters of one command and of one output while they stand in a list. A step alone is whole. */
const LISTED = { command: 4_000, printed: 4_000, together: 200_000, least: 200 } as const;

/** What the events of a request tell of its steps. */
interface Seen {
  state: RunState;
  told: Told & Paused;
  printed: Map<string, string>;
  runs: Map<string, Checked[]>;
  /** The patches that Codex refused in a script. */
  refused: ReadonlyMap<string, string>;
}

function seenIn(state: RunState, events: readonly StoredEvent[], told: Told & Paused): Seen {
  const printed = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== 'tool.completed' && event.kind !== 'tool.failed') continue;
    const result = event.kind === 'tool.completed' ? event.result : undefined;
    const text = event.kind === 'tool.failed' ? event.errorExcerpt : outputOf(result);
    if (text === undefined) continue;
    const before = printed.get(event.callId);
    // One of two records can come before its command is known. Then its output is withheld.
    if (
      before === undefined ||
      isWithheld(before) ||
      (!isWithheld(text) && text.length > before.length)
    )
      printed.set(event.callId, text);
  }
  const runs = new Map<string, Checked[]>();
  for (const run of allRuns(state, told).sort((a, b) => compareRuns(a.is, b.is)))
    runs.set(run.is.callId, [...(runs.get(run.is.callId) ?? []), run]);
  const { refused } = scriptsIn(Object.values(state.activities));
  return { state, told, printed, runs, refused };
}

const HOW: Record<Activity['status'], WayStep['how']> = {
  running: 'open',
  completed: 'done',
  failed: 'failed',
  unknown: 'unknown',
};

function howOf(call: Activity, { told, refused }: Seen): WayStep['how'] {
  if (isRefused(call)) return call.byHook ? 'blocked' : 'refused';
  if (refused.has(call.callId)) return 'not-applied';
  if (refusesPatch(call)) return 'failed';
  const { status, input, exit, failureCause } = call;
  // A test can print such words too, but it ends with a code. One that was stopped has none, or that of
  // a signal.
  if (failureCause === 'interrupted' && (exit?.code ?? 128) >= 128)
    return mayBeRefused(call, told) ? 'maybe-refused' : 'interrupted';
  if (call.byPerson && exit?.observation === 'unknown') return 'unknown';
  const isEdit = input.kind === 'fileEdit' || input.kind === 'fileWrite';
  // Its request ended without it.
  if (status === 'unknown' && !call.result) return 'open';
  return status === 'failed' && isEdit ? 'not-applied' : HOW[status];
}

/**
 * What a step printed: all of it, or so many characters of its beginning and its end. `of` counts all
 * that the program printed.
 */
function stepPrinted(call: Activity, seen: Seen, longest?: number): Pick<WayStep, 'printed'> {
  const { result, errorExcerpt } = call;
  const whole = seen.printed.get(call.callId) ?? outputOf(result) ?? errorExcerpt;
  if (!whole) return {};
  const chars = result?.kind === 'command' ? result.outputChars : 0;
  const { text, withheld } = keptOf(whole);
  // Without its event only the beginning is known, with the sign that the state puts behind it.
  const isCut = !seen.printed.has(call.callId) && text.endsWith('…') && chars !== text.length;
  const kept = allPrinted(isCut ? text.slice(0, -1) : text);
  const of = Math.max(kept.text.length + (kept.gap?.n ?? 0), isCut || withheld ? chars : 0);
  const { length } = kept.text;
  // The events of a request are all here, so the rest of it is not stored any more.
  const words = isCut ? { ...kept, gap: { at: length, n: of - length } } : kept;
  const rest = withheld ? { of, withheld } : { of };
  if (longest === undefined) return { printed: { ...words, ...rest } };
  if (!words.text.trim() && !withheld) return {};
  if (length <= longest) return { printed: { ...words, ...rest } };
  const [start, end] = endsOf(words.text, longest);
  // What stands behind a hole of the record is not its beginning.
  const at = Math.min(start.length, words.gap?.at ?? length);
  const from = Math.max(length - end.length, words.gap?.at ?? 0);
  const shown = words.text.slice(0, at) + words.text.slice(from);
  const gap = { at, n: of - shown.length };
  return { printed: { text: shown, gap, left: length - shown.length, ...rest } };
}

/** How many files a step changed, as far as a record lists them. */
function filesOf({ result }: Activity): number {
  if (result?.kind === 'command')
    return (result.changed?.files.length ?? 0) + (result.changed?.more ?? 0);
  return result?.kind === 'fileChanges'
    ? result.changes.filter(({ applied }) => applied).length
    : 0;
}

/** What the person answered at a question. An older Salidium kept the whole sentence of the program. */
function answerTo({ input, result }: Activity): string {
  if (input.kind !== 'question' || result?.kind !== 'generic') return '';
  return result.excerpt?.startsWith('Your answer: ') ? ` ${result.excerpt}` : '';
}

/** `longest`: so many characters of its output. Without it the step is whole. */
function stepOf(call: Activity, seen: Seen, longest?: number): WayStep {
  const { state, told, runs } = seen;
  const { input, exit, callId } = call;
  const raw = call.eventIds.at(-1);
  const command = readable(commandOf(call, told) ?? '');
  const isLong = longest !== undefined && command.length > LISTED.command;
  const [commit, ...others] = state.git.commits.filter((one) => one.callId === callId);
  // Of a command the agent says itself what it is for. Other steps have a name from their record.
  const isCommand = input.kind === 'command';
  const { title, name } = isCommand
    ? { title: input.description, name: undefined }
    : { title: undefined, name: `${call.title}${answerTo(call)}` };
  const how = howOf(call, seen);
  return {
    is: 'step',
    id: callId,
    ...(raw ? { raw } : {}),
    at: call.startedAt,
    ...(call.endedAt ? { end: call.endedAt } : {}),
    ...(title ? { title } : {}),
    ...(name ? { name } : {}),
    ...(command ? { command: isLong ? `${command.slice(0, LISTED.command)}…` : command } : {}),
    ...('path' in input && input.path ? { path: pathIn(state, input.path) } : {}),
    how,
    ...(how === 'open'
      ? {
          ...onlyCalled(call, told),
          ...wasLeft(state, callId, told),
          ...lostSight(call.beganAt ?? call.startedAt, told),
        }
      : {}),
    ...(exit?.code ? { exit: exit.code } : {}),
    ...(call.byPerson ? { byPerson: true } : {}),
    runs: (runs.get(callId) ?? []).map((run) => {
      const { byPerson: _, ...one } = shortRun(state, run, told);
      return one;
    }),
    files: filesOf(call),
    ...(commit
      ? {
          commit: {
            ...(commit.sha ? { sha: commit.sha.slice(0, 7) } : {}),
            ...(others.length ? { more: others.length } : {}),
          },
        }
      : {}),
    ...stepPrinted(call, seen, longest),
  };
}

/** The numbers differ where the daemon began again between a message and the end that repeats it. */
const holds = ({ text }: Words, part: string): boolean =>
  unnumbered(text).includes(unnumbered(part));

/** What the agent said on the way. The account at the end stands on the page already. */
function saidIn(
  events: readonly StoredEvent[],
  ends: readonly Words[],
  told: Told,
): Array<WaySaid & Placed> {
  const over = new Set(
    events.flatMap((event) => (event.kind === 'turn.ended' && !event.agentId ? [event.ts] : [])),
  );
  const said = events.flatMap((event) =>
    event.kind === 'agent.message' && !event.agentId && event.text.trim() ? [event] : [],
  );
  type Message = (typeof said)[number] | undefined;
  /** The halves of the word in which an answer was cut between two of its messages. */
  const halves = (a: Message, b: Message) => {
    const isOne = a?.messageId !== undefined && a.messageId === b?.messageId;
    const isCut = !isOne && a && b && [a, b].every(({ id }) => told.pieces?.has(id));
    return isCut ? cutWord(a.text, b.text) : (['', ''] as const);
  };
  /** Under another number it can be another value. Only the message at an end has the words of it. */
  const isAnswer = (words: Said, turn: string) => (one: Words) =>
    isSameText(one, words) &&
    (one.text === words.text ||
      !holdsHidden(words.text) ||
      (told.ends?.get(turn) ?? []).some(
        ({ text, at, begun = at }) => text === one.text && begun <= words.at && words.at <= at,
      ));
  return said.flatMap((event, i) => {
    const { id, ts: at, turnId: turn = NO_TURN, seq } = event;
    if (told.pieces?.get(id)) return [];
    const [begin, end] = [halves(said[i - 1], event)[1], halves(event, said[i + 1])[0]];
    const text = event.text.slice(begin.length, event.text.length - end.length).trim();
    const words = hiding(wordsOf(text, id), told.hidden?.get(turn));
    // A long account is written down in pieces, each at the moment at which the request ends.
    const isEnd =
      !text ||
      ends.some(isAnswer({ at, ...words }, turn)) ||
      ends.some(
        (one) =>
          (told.pieces?.has(id) && holds(one, words.text)) ||
          (over.has(at) && holds(one, words.text.slice(0, OPENS))),
      ) ||
      isHiddenEnd({ at, ...words }, turn, told);
    return isEnd ? [] : [{ is: 'said', id, at, ...words, seq }];
  });
}

/** What an entry holds of the words of another agent: its report, or what it said on the way. */
function wordsBy(id: string, event: StoredEvent): string | undefined {
  if (event.kind === 'subagent.ended' && event.subagentId === id) return event.lastMessage?.trim();
  if (event.kind === 'agent.message' && event.agentId === id) return event.text.trim();
  const result = event.kind === 'tool.completed' ? event.result : undefined;
  return result?.kind === 'subagent' && result.agentId === id
    ? result.summaryExcerpt?.trim()
    : undefined;
}

/**
 * The report of another agent, as whole as an event holds it. The state keeps the beginning of it and
 * the event that told it. An earlier report of that agent can begin with the same words, and the last
 * words of that agent are the report too.
 */
function reportOf(
  { id, lastMessage, eventId }: Pick<SubagentState, 'id' | 'lastMessage' | 'eventId'>,
  events: readonly StoredEvent[],
): { report?: Words } {
  if (!lastMessage) return {};
  const texts = events.flatMap((event): Array<[text: string, raw: string]> => {
    const text = wordsBy(id, event);
    return text ? [[text, event.id]] : [];
  });
  const kept = lastMessage.replace(/…$/, '');
  const same = texts.filter(
    ([text]) =>
      text.length >= kept.length && unnumbered(keptReport(text)) === unnumbered(lastMessage),
  );
  const whole =
    same.find(([text, raw]) => raw === eventId && !wordsOf(text).gap) ??
    same.sort(([a], [b]) => b.length - a.length)[0];
  if (whole) return { report: wordsOf(...whole) };
  const words = wordsOf(kept);
  const isCut = kept !== lastMessage && !words.gap;
  return { report: isCut ? { ...words, gap: { at: kept.length, n: 0 } } : words };
}

/** Reads one entry of the session by its number. */
type Read = (seq: number) => StoredEvent[];

/**
 * The number of the task on which another agent worked in a request: that of its last step there, or
 * without a step the last that began or ended there.
 */
function taskHere(tasks: readonly Round[][], { steps, signs }: HelperToBe): number {
  const told = signs.map(({ kind, ts }) =>
    tasks.findLastIndex((rounds) =>
      rounds.some(({ start, end }) => {
        const times = kind === 'subagent.started' ? start : end?.at;
        return times?.hook === ts || times?.record === ts;
      }),
    ),
  );
  if (!steps.length) return Math.max(...told);
  const last = steps.map(beganAt).reduce((a, b) => (a > b ? a : b));
  // Where nobody tells that it was sent on, only its next report shows that it was.
  const untold = told.filter((at) => !tasks[at]?.some(isStartTold));
  return Math.max(taskAt(tasks, last), ...untold);
}

/**
 * The report of the task to which the steps of a request belong. It can come many requests later. As
 * long as it is not there nothing is said, because the report before it answers another task.
 */
function reportHere(
  state: RunState,
  helper: HelperToBe,
  events: readonly StoredEvent[],
  read: Read,
): { report?: Words } {
  const { lane } = helper;
  const tasks = tasksOf(lane, state);
  if (tasks.length < 2) return reportOf(lane, events);
  const here = taskHere(tasks, helper);
  const last = lane.rounds.at(-1);
  if (here === tasks.length - 1 && !lane.endedAt && !(last && isLateCall(state, lane, last)))
    return {};
  const { report: seq, end } = tasks[here]?.findLast(hasReport) ?? {};
  const isIt = (event: StoredEvent) => event.seq === seq;
  const entry = seq === undefined ? undefined : (events.find(isIt) ?? read(seq)[0]);
  const text = entry && wordsBy(lane.id, entry);
  // What it said last can be longer there.
  const own = events.filter(
    ({ kind, agentId, ts }) =>
      kind === 'agent.message' && agentId === lane.id && taskAt(tasks, ts) === here,
  );
  return reportOf(
    { id: lane.id, lastMessage: text ? keptReport(text) : end?.words, eventId: entry?.id ?? '' },
    entry ? [entry, ...own] : own,
  );
}

/** Where an entry stands among those of the same moment. It does not leave this file. */
interface Placed {
  seq: number;
}

/**
 * The steps of one request with what the agent said between them, in their order. `events`: those of
 * the request, others do no harm. `told`: what all events of the session tell, because its requests
 * are counted from the first. The steps of another agent stand together, with its report.
 * `step`: the answer goes on as far as this step stands. `after`: only what stands behind this entry.
 * Behind a step of another agent that is one entry, with the next steps of that agent. `read`: for the
 * report of another agent that is not among `events`. Undefined when there is no such request or entry.
 */
export function wayOf(
  state: RunState,
  events: readonly StoredEvent[],
  told: Told & Paused,
  request: string,
  { after, step }: { after?: string; step?: string } = {},
  read: Read = () => [],
): PageWay | undefined {
  const asked = requestsOf(state, told).find(({ id }) => id === request);
  if (!asked) return undefined;
  const own = eventsOf(events, idsOf(asked));
  const seen = seenIn(state, events, told);
  const calls = callsOf(state, asked);
  let free: number = LISTED.together;
  const listed = (call: Activity) => {
    const one = stepOf(call, seen, Math.min(LISTED.printed, Math.max(LISTED.least, free)));
    free -= (one.printed?.text.length ?? 0) + (one.command?.length ?? 0);
    return one;
  };
  const upTo = (index: number) => STEPS * Math.max(1, Math.ceil((index + 1) / STEPS));
  const helpers = Object.values(state.subagents).flatMap((lane): Array<Placed & HelperToBe> => {
    const steps = calls.filter((call) => call.agentId === lane.id);
    // Its start can be missing in a record that was read from its middle on. One that names no
    // request can be read long after its request. Then the steps tell it.
    const signs = own.filter(
      (one): one is StartOrEnd =>
        (one.kind === 'subagent.started' || one.kind === 'subagent.ended') &&
        one.subagentId === lane.id &&
        (one.turnId !== undefined || lane.toolCalls === 0),
    );
    if (!steps.length && !signs.length) return [];
    const seq = signs[0]?.seq ?? steps[0]?.seqCalled ?? 0;
    return [{ lane, steps, signs, at: lane.startedAt, seq }];
  });
  const known = new Set(helpers.map(({ lane }) => lane.id));
  const all = [
    ...saidIn(own, saidAtEnd(asked, seen.told), seen.told),
    ...helpers,
    ...calls
      .filter((call) => !known.has(call.agentId ?? ''))
      .map((call) => ({ call, at: call.startedAt, seq: call.seqCalled })),
  ].sort((a, b) => byTime(a.at, b.at) || a.seq - b.seq);
  const has = (steps: readonly Activity[], id?: string) =>
    steps.some(({ callId }) => callId === id);
  const place = all.findIndex((one) => {
    if ('call' in one) return one.call.callId === after;
    return ('lane' in one ? one.lane.id : one.id) === after;
  });
  const inside = place < 0 ? helpers.find(({ steps }) => has(steps, after)) : undefined;
  if (after !== undefined && place < 0 && !inside) return undefined;
  const rest = inside ? [inside] : all.slice(place + 1);
  const wanted = rest.findIndex((one) => {
    if ('call' in one) return one.call.callId === step;
    return 'lane' in one && has(one.steps, step);
  });
  const shown = most(rest, upTo(wanted));
  const entries = shown.list.map((one): WayEntry => {
    if ('call' in one) return listed(one.call);
    if (!('lane' in one)) {
      const { seq: _, ...said } = one;
      return said;
    }
    const { lane } = one;
    const next = one.steps.slice(one.steps.findIndex(({ callId }) => callId === after) + 1);
    const steps = most(next, upTo(next.findIndex(({ callId }) => callId === step)));
    const { description: what, agentType: kind } = lane;
    const helper: WayHelper = {
      is: 'helper',
      id: lane.id,
      at: lane.startedAt,
      ...(what ? { what } : {}),
      ...(kind ? { kind: cut(inOneLine(kind), 60) } : {}),
      ...reportHere(state, one, events, read),
      steps: steps.list.map(listed),
      ...(steps.left ? { more: steps.left } : {}),
    };
    return helper;
  });
  return { turn: request, entries, more: shown.left };
}
type StartOrEnd = StoredEventOf<'subagent.started' | 'subagent.ended'>;
interface HelperToBe {
  lane: SubagentState;
  steps: Activity[];
  /** The starts and ends of it that the request holds. */
  signs: StartOrEnd[];
  at: string;
}

/** The request that holds a step. A run or a file knows only its step. */
export function requestOfStep(
  state: RunState,
  told: Told & Paused,
  step: string,
): Request | undefined {
  const requests = requestsOf(state, told);
  return requests.find((one) => callsOf(state, one).some(({ callId }) => callId === step));
}

/** One step with its whole command and all recorded output. `events`: its own are enough. */
export function wholeStep(
  state: RunState,
  events: readonly StoredEvent[],
  step: string,
  paused: Paused = {},
): WayStep | undefined {
  const call = ownEntry(state.activities, step);
  return call && stepOf(call, seenIn(state, events, { ...toldIn(events), ...paused }));
}

/** All lines of the last change of a file, out of the event of its last step. */
export function allLines(state: RunState, events: readonly StoredEvent[], path: string): Hunk[] {
  const file = Object.values(state.files).find((one) => pathIn(state, one.path) === path);
  if (!file || isSensitivePath(file.path)) return [];
  const changes = events.flatMap((event) => {
    if (event.kind !== 'tool.completed' || event.callId !== file.lastCallId) return [];
    const { result } = event;
    if (result.kind === 'fileChanges') return result.changes;
    return result.kind === 'command' ? (result.changed?.files ?? []) : [];
  });
  const last = changes.findLast((one) => one.hunks && pathIn(state, one.path) === path);
  return last?.hunks ?? file.lastHunks ?? [];
}
