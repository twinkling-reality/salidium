import {
  type Apart,
  type ChangedFile,
  type Facts,
  type Files,
  type LostTest,
  PAGE_FORMAT,
  type PageMore,
  type PageTurn,
  type Run,
  type SessionPage,
  type State,
  type Waits,
} from '@salidium/protocol';
import { readCheckClaim } from '../claims/checkClaims.ts';
import { WORKING_STALE_MS } from '../projections/summarizeSession.ts';
import { openStashesOf, treeOf } from '../state/aside.ts';
import { basename } from '../state/changeLog.ts';
import { isTestFile } from '../state/fileGroups.ts';
import type { Activity, FileState, RunState } from '../state/runState.ts';
import { waitingEpistemic } from '../state/runState.ts';
import { detectGitWork } from '../verification/classifyCommand.ts';
import { beganAfter } from '../verification/judgeRuns.ts';
import { judgeSession } from '../verification/judgeSession.ts';
import { blocks, cut, inOneLine, opening, plain, replaced, sentences } from './answerText.ts';
import { firstAsked, isNotice, isSent, namedBy } from './asked.ts';
import { brokenOffIn, inBackground, onlyCalled, runningNow, wasLeft } from './background.ts';
import { leavesBranch } from './branchMoves.ts';
import { timesChanged } from './changes.ts';
import {
  byTime,
  changedFile,
  commandOf,
  hereOf,
  isRefused,
  linesOf,
  nameOf,
  type Size as SizeOfRuns,
  sumOf,
  tellsOf,
  type Work,
  workOf,
  writers,
} from './filesOf.ts';
import { notCommitted } from './leftOut.ts';
import { lostSight, pausedAfter } from './pauses.ts';
import {
  allRuns,
  type Checked,
  checkIn,
  type LastRun,
  lastRuns,
  lateFiles,
  openRuns,
  runFacts,
  shortRun,
  whereOf,
} from './runsOf.ts';
import { bytesOf, endsOf, lessOf, most, room } from './size.ts';
import { theirsOf } from './theirs.ts';
import { isCut, isWithheld, NO_MODEL, outputOf, readable, wentOn, wordsOf } from './told.ts';
import { isApart, namedOf, pathIn, treesOf } from './trees.ts';
import {
  type Around as AroundTurns,
  awaitsProgram,
  branchOf,
  commitOf,
  type Request,
  requestsOf,
  saidOnTheWay,
  shortened,
  stepsOf,
  turnOf,
} from './turnOf.ts';

// The page out of the state of a session, and what a press on it asks for. What only the daemon
// knows comes with `Around`. The daemon adds `version`, `away` and, while there is no explanation,
// the state of `written`.

export interface Around extends AroundTurns {
  /** Where no agent can be asked, and where one can: worked out by the daemon. */
  ask?: SessionPage['ask'];
  /** So many later sessions of this project were not compared. */
  uncompared?: number;
  /** So many changed files in the project that another agent could not open. */
  closed?: number;
  /** When this computer was started, when that is known. No program that ran before is there any more. */
  bootedAt?: string;
}

/** The limits of one answer: entries, and the bytes of the words and of the changed lines. */
interface Size extends SizeOfRuns {
  words: number;
  lines: number;
  files: number;
}
/** A page may have so many bytes. One that is larger is made again with the next size. */
const PAGE = 256 * 1024;
const SIZES: readonly Size[] = [
  { runs: 40, commands: 40_000, list: 50, words: 64 * 1024, lines: 64 * 1024, files: 300 },
  { runs: 40, commands: 20_000, list: 50, words: 64 * 1024, lines: 0, files: 300 },
  { runs: 40, commands: 8_000, list: 5, words: 48 * 1024, lines: 0, files: 50 },
  { runs: 10, commands: 2_000, list: 2, words: 16 * 1024, lines: 0, files: 10 },
];
/** The last request and three more are whole, 16 have their first words, 50 come on a press. */
const TURNS = { whole: 4, listed: 20, press: 50, short: 150 } as const;

/** What page and presses read out of a state, once. */
interface Read {
  state: RunState;
  around: Around;
  runs: Checked[];
  last: LastRun[];
  work: Work;
  requests: Request[];
  /** The check after whose last result a file changed. */
  late: ReturnType<typeof lateFiles>;
  /** The files as they are left out from the end: the newest first. */
  ranked: FileState[];
  /** Branch entries from the record, plus proven switches for agents that omit them. */
  branches: Branch[];
  /** When the session went to another branch, and nothing tells to which one. */
  moves: string[];
  /** The branch that the page names. None when the session left it and nothing names the next one. */
  branch: string | undefined;
}

function read(state: RunState, around: Around): Read {
  const runs = [...allRuns(state, around), ...openRuns(state)];
  const last = lastRuns(runs);
  const work = workOf(state, around);
  const late = lateFiles(state, last.slice(0, SIZES[0]?.runs), work, runs);
  const ranked = work.sure.toSorted((a, b) => b.lastChangeSeq - a.lastChangeSeq);
  const { branches, knownCalls } = knownBranches(state, around);
  const moves = movesOf(state, around, knownCalls);
  const branch = branchAtEnd(state, branches, moves);
  const requests = requestsOf(state, around);
  return { state, around, runs, last, work, requests, late, ranked, branches, moves, branch };
}

/**
 * The time of day, as a page may ask for it: only whether a moment is over. So it is known until when
 * what the page says of now holds, and nothing else on it changes by time alone.
 */
interface Clock {
  isOver(moment: number): boolean;
  /** The next moment after which another page comes out of the same record. */
  until?: number;
}

function clockAt(now: number): Clock {
  const clock: Clock = {
    isOver(moment) {
      if (now > moment) return true;
      if (Number.isFinite(moment)) clock.until = Math.min(moment, clock.until ?? moment);
      return false;
    },
  };
  return clock;
}

/** So long an agent of which nothing more is recorded counts as at work, as in the summary. */
const atWorkUntil = ({ lastEventAt = '' }: RunState) => Date.parse(lastEventAt) + WORKING_STALE_MS;

/** So long an agent counts as one that waits for the person, when nothing more is recorded of it. */
export const WAITS_AT_MOST_MS = 3 * 24 * 60 * 60 * 1_000;

/** What was recorded before this computer was started came from a program that is not there any more. */
const isBeforeStart = ({ lastEventAt = '' }: RunState, { bootedAt = '' }: Around): boolean =>
  Date.parse(lastEventAt) < Date.parse(bootedAt);

/** A question that core only read out of the last answer is no waiting: it stands in the answer. */
const hasAsked = ({ status, waiting }: RunState): boolean =>
  status === 'waiting' && waiting !== undefined && waitingEpistemic(waiting) === 'observed';

/** Whether an agent was at work or waited at a moment behind the last entry. */
function openAt(
  { state, around }: Read,
  { isOver }: Pick<Clock, 'isOver'>,
): 'works' | 'waits' | undefined {
  if (isBeforeStart(state, around)) return undefined;
  const waitsUntil = Date.parse(state.lastEventAt ?? '') + WAITS_AT_MOST_MS;
  if (hasAsked(state) && !isOver(waitsUntil)) return 'waits';
  const isAtWork = state.status === 'working' && !awaitsProgram(state);
  return isAtWork && !isOver(atWorkUntil(state)) ? 'works' : undefined;
}

function stateOf(from: Read, clock: Clock, answered: boolean): State {
  // In a pause that came after the last entry the agent can have ended, and the person answered it.
  const isLost = pausedAfter(from.state.lastEventAt ?? '', from.around) !== undefined;
  return (isLost ? undefined : openAt(from, clock)) ?? (answered ? 'answered' : 'ended');
}

/** Since when recording is paused, when the session was not over then. */
function pausedNow(from: Read): Pick<SessionPage, 'paused'> {
  const { pausedSince: paused = '' } = from.around;
  if (!paused || paused < (from.state.lastEventAt ?? '')) return {};
  return openAt(from, { isOver: (moment) => Date.parse(paused) > moment }) ? { paused } : {};
}

const WAITS = { permission: 'permission', question: 'answer', input: 'person' } as const;

/** So many characters of a command that waits stand on the page. */
const SHOWN = 4_000;

function shownOf(command: string): Pick<Waits, 'command' | 'left'> {
  if (command.length <= SHOWN) return { command };
  const [start, end] = endsOf(command, SHOWN);
  return {
    command: `${start}\n…\n${end}`,
    left: command.length - start.length - end.length,
  };
}

/** What the agent waits for, or did. The question itself is answered in the program where it runs. */
function waitsFor({ state, around }: Read): Pick<SessionPage, 'waits'> {
  const { waiting } = state;
  if (!waiting) return {};
  const call = state.activities[waiting.callId ?? ''];
  const command = readable((call && commandOf(call, around)) ?? '');
  const more = call?.input.kind === 'question' ? call.input.questions.length - 1 : 0;
  const waits: Waits = {
    for: WAITS[waiting.kind],
    since: waiting.since,
    ...(waiting.summary ? { words: waiting.summary } : {}),
    ...(command ? shownOf(command) : {}),
    ...(more > 0 ? { more } : {}),
  };
  return { waits };
}

// ---- The facts beside the answer

/** The title of a test in the languages that are met most. */
const TITLE =
  /\b(?:test|it|specify)(?:\.\w+)*\(\s*(['"`])(.+?)\1|\bdef (test_\w+)|\bfunc (Test\w+)|\bfn (\w+)\(/;

const numbersIn = (line: string) => line.match(/\d+(?:\.\d+)*/g) ?? [];

/**
 * Lines in test files in which only a number changed. Not a version, and not the title of a test. A
 * file that was changed before had another number before, and one that was taken back has the old one.
 */
function changedNumbers({ state, work, around }: Read): Facts['numbers'] {
  const shape = (line: string) => line.replace(/[\d.]+/g, '#');
  const deep = (line: string) => line.slice(1).search(/\S|$/);
  // The name of the project and of the folders over it says nothing about a file.
  const { root } = treesOf(state);
  const isTest = (path: string) => isTestFile(pathIn({ cwd: root }, path));
  const tells = tellsOf(state, around);
  const seqOf = (step: string) => state.activities[step]?.seqCompleted ?? 0;
  /** The other calls that wrote the file or may have. */
  const others = (file: FileState) =>
    work.fates.writers(file).filter((step) => step !== file.lastCallId);
  const isFirst = (file: FileState) =>
    !work.fates.back.has(file.path) &&
    others(file).every((step) => seqOf(step) > file.lastChangeSeq);
  /** With the old number in its words a later command can have brought it back. */
  const mayBeOld = (file: FileState, old: string, now: string) => {
    const left = numbersIn(old).filter((one, n) => one !== numbersIn(now)[n]);
    return others(file).some((step) =>
      numbersIn(tells(step)?.command ?? '').some((one) => left.includes(one)),
    );
  };
  return work.sure
    .filter((file) => isTest(file.path) && isFirst(file))
    .flatMap((file) =>
      (file.lastHunks ?? []).flatMap(({ lines }) =>
        replaced(lines).flatMap(({ old, now, to }) => {
          if (!/\d/.test(old) || shape(old) !== shape(now) || /\d\.\d+\.\d/.test(old)) return [];
          if (old.replace(TITLE, '') === now.replace(TITLE, '')) return [];
          if (mayBeOld(file, old, now)) return [];
          const own = lines[to] ?? '';
          const above = lines.slice(0, to).toReversed();
          const line = [own, ...above.filter((one) => one[0] !== '-')].find((one) =>
            TITLE.test(one),
          );
          const title = line && (line === own || deep(line) < deep(own)) ? TITLE.exec(line) : null;
          const test = title?.slice(2).find((one) => one);
          const path = pathIn(state, file.path);
          return [{ path, ...(test ? { test } : {}), before: old.trim(), now: now.trim() }];
        }),
      ),
    );
}

type Unsure = NonNullable<RunState['git']['unsure']>[number];

/** The commits and pushes in calls without an end, but not of those at which an agent is now. */
function withoutEnd({ state, around }: Read, status: State): Unsure[] {
  const isNow = (callId: string) =>
    (status === 'works' || status === 'waits') && !wasLeft(state, callId, around).left;
  return Object.values(state.activities).flatMap((call) => {
    const { callId, input, reading, result, failureCause, startedAt: at } = call;
    if (input.kind !== 'command' || result || failureCause || isNow(callId)) return [];
    const work = reading?.git ?? detectGitWork(input.command);
    return (['commit', 'push'] as const).flatMap((what) =>
      (work[what] ?? []).map(({ folder }) => ({ what, at, callId, folder })),
    );
  });
}

function gitOf(from: Read, status: State): Facts['git'] {
  const { state, work, branch: page } = from;
  const files = work.sure;
  const isAway = ({ folder }: { folder?: string | null }) => isApart(state, work.folder, folder);
  const commits = state.git.commits.filter((one) => !isAway(one));
  const away = state.git.commits.filter(isAway);
  const pushes = state.git.pushes.filter((one) => !isAway(one));
  const isOther = ({ branch }: { branch?: string }) => branch !== undefined && branch !== page;
  // A push of another branch says nothing of the one that the page names.
  const push = (page && pushes.findLast((one) => !isOther(one))) || pushes.at(-1);
  const [last, lastAway] = [commits.at(-1), away.at(-1)];
  const folders = new Set(away.map(({ folder }) => folder)).size;
  const seqOf = (callId?: string) => {
    const call = callId ? state.activities[callId] : undefined;
    return call ? (call.seqCompleted ?? call.seqCalled) : -1;
  };
  const pushSeq = push ? seqOf(push.callId) : -1;
  const isAfter = (one: (typeof commits)[number]) => {
    if (push === undefined || one.callId === push.callId || isOther(one)) return false;
    if (one.at !== push.at) return one.at > push.at;
    const oneSeq = seqOf(one.callId);
    return oneSeq >= 0 && pushSeq >= 0 && oneSeq > pushSeq;
  };
  const after = commits.filter(isAfter).length + (push?.before ?? 0);
  const pushedBefore = Math.min(after, commits.length);
  const more = {
    ...(push ? { pushed: push.at } : {}),
    ...(push && isOther(push)
      ? { pushedBranch: push.branch }
      : { ...(pushedBefore ? { pushedBefore } : {}) }),
    ...(lastAway
      ? { elsewhere: { n: away.length, folders, last: commitOf(state, lastAway, work, page) } }
      : {}),
    ...unsureOf([...(state.git.unsure ?? []), ...withoutEnd(from, status)], push?.at),
  };
  if (!last) return { commits: 0, ...more };
  const { at, callId } = last;
  const seq = state.activities[callId ?? '']?.seqCompleted ?? 0;
  const tells = tellsOf(state, from.around);
  const {
    left,
    went = 0,
    mayHaveGone = 0,
    place: end,
  } = notCommitted(state, work, tells, treesOf(state).root);
  /** Whether a call came after the last commit, or a step of the same command stands behind it. */
  const isLater = (step: string, place = -1, time = '', order = 0) =>
    step === callId ? place > (end ?? place) : time > at || (time === at && order > seq);
  const later = new Set(
    files.filter((file) =>
      isLater(file.lastCallId, file.lastChangePlace, file.lastChangedAt, file.lastChangeSeq),
    ),
  );
  const mayBeLater = (step: string, path?: string) => {
    const { endedAt, seqCompleted } = state.activities[step] ?? {};
    const its = work.unread.filter((one) => one.callId === step && one.path === path);
    return isLater(step, its.at(-1)?.place, endedAt, seqCompleted);
  };
  const perhaps = files.filter((file) => {
    if (later.has(file)) return false;
    const back = work.fates.back.get(file.path);
    // What came back from the last commit is as in it.
    if (back && !back.mayGo) return back.older === true && mayBeLater(back.step);
    const names = work.naming.get(pathIn(state, file.path));
    return names?.some((step) => mayBeLater(step, file.path));
  });
  const [changedAfter, perhapsAfter] = [later.size + went, perhaps.length + mayHaveGone];
  return {
    commits: commits.length,
    last: {
      ...commitOf(state, last, work, page),
      changedAfter,
      ...(perhapsAfter ? { perhapsAfter } : {}),
      ...(left ? { leftOut: left } : {}),
    },
    ...more,
  };
}

function unsureOf(all: readonly Unsure[], pushed = ''): Pick<Facts['git'], 'unsure'> {
  // What an earlier push did not send, a later one did.
  const open = all
    .filter(({ what, at }) => what === 'commit' || at > pushed)
    .sort((a, b) => byTime(a.at, b.at));
  const of = (kind: 'commit' | 'push') => {
    const those = open.filter(({ what }) => what === kind);
    return { n: those.length, at: those.at(-1)?.at ?? '' };
  };
  const [commits, pushes] = [of('commit'), of('push')];
  if (!open.length) return {};
  return { unsure: { ...(commits.n ? { commits } : {}), ...(pushes.n ? { pushes } : {}) } };
}

function planOf({ plan }: RunState): Pick<Facts, 'plan'> {
  // The steps of a plan that was shown for a yes are no list. Nothing can mark them as complete.
  const items = plan.items.filter(
    ({ id, status }) => status !== 'cancelled' && !id.startsWith('plan:'),
  );
  const open = items.filter(({ status }) => status !== 'completed');
  if (!items.length) return {};
  return {
    plan: {
      done: items.length - open.length,
      all: items.length,
      open: open.slice(0, 3).map(({ text }) => cut(text, 200)),
    },
  };
}

/** Whether the record does not hold what a command printed. It may have been a run that passed. */
function isUnseen({ input, result, errorExcerpt = '' }: Activity): boolean {
  if (input.kind !== 'command') return false;
  if (result?.kind !== 'command') return isWithheld(errorExcerpt) || !errorExcerpt.trim();
  const [printed, isOver] = [outputOf(result) ?? '', result.exit.observation !== 'unknown'];
  // Of one that went on, what it had printed until then says nothing about its end.
  if (wentOn(result)) return !(printed.trim() && isOver);
  return isWithheld(printed) || !(printed.trim() || isOver);
}

/** Whether something of the session is not in the record: a pause, or an agent without its steps. */
function hasGap(
  { activities, subagents }: RunState,
  { pauses = [], perhapsPaused = [] }: Around,
): boolean {
  const known = new Set(Object.values(activities).map(({ agentId }) => agentId));
  return (
    pauses.length + perhapsPaused.length > 0 || Object.keys(subagents).some((id) => !known.has(id))
  );
}

/** The sentence with which the agent reports passing checks, when no run in the record may have. */
function claimOf({ state, around, runs }: Read): Pick<Facts, 'claim'> {
  const mayHavePassed = ({ end, counts, why }: Checked) =>
    end === 'passed' || (end === 'unknown' && (counts || why === 'unread'));
  if (runs.some(mayHavePassed) || Object.values(state.activities).some(isUnseen)) return {};
  if (hasGap(state, around)) return {};
  const open = state.review.find(
    ({ rule, resolvedSeq }) => rule === 'claim-without-evidence' && resolvedSeq === undefined,
  );
  const turn = open && state.turns.find(({ id }) => open.id.endsWith(`:${id}`));
  const said = blocks(wordsOf(turn?.lastMessage ?? ''))
    .flatMap((block) => ('text' in block && block.kind !== 'code' ? sentences(block.text) : []))
    .map((one) => plain(one).trim());
  // "I ran the tests. All pass." says it in two sentences.
  for (const [at, one] of said.entries())
    for (const quote of [one, `${said[at - 1] ?? ''} ${one}`.trim()]) {
      const { passes, tests } = readCheckClaim(quote);
      if (open && passes)
        return { claim: { quote: cut(quote, 300), at: turn?.endedAt ?? open.createdAt, tests } };
    }
  return {};
}

/** A command as the facts name one that runs. */
const nameOfCommand = (call: Activity, around: Around) =>
  inOneLine(readable(commandOf(call, around) ?? '')).slice(0, 200);

/** The command at which the agent is. A check has its own line. */
function nowOf({ state, around }: Read, { started }: Facts): Pick<SessionPage, 'now'> {
  const checks = new Set(started.map(({ step }) => step));
  const call = runningNow(state, around).find(
    ({ callId, beganAt, startedAt }) =>
      !checks.has(callId) && !pausedAfter(beganAt ?? startedAt, around),
  );
  const command = call && nameOfCommand(call, around);
  if (!command) return {};
  const title = call.input.kind === 'command' ? call.input.description?.trim() : undefined;
  return {
    now: {
      command,
      ...(title ? { title } : {}),
      since: call.beganAt ?? call.startedAt,
      ...onlyCalled(call, around),
    },
  };
}

/** The commands at which the agent was, once it no longer counts as at work, without the checks. */
function brokenOff({ state, around }: Read, checks: Facts['started'], status: State) {
  if (status !== 'ended') return [];
  const known = new Set(checks.map(({ step }) => step));
  return brokenOffIn(state, around).flatMap((call): Facts['started'] => {
    const label = known.has(call.callId) ? undefined : nameOfCommand(call, around);
    const at = call.beganAt ?? call.startedAt;
    return label ? [{ label, at, step: call.callId, ...lostSight(at, around) }] : [];
  });
}

/** So many commands in the background are named. */
const NAMED = 3;

function backgroundOf({ state, around, runs }: Read, started: Facts['started'], clock: Clock) {
  const { helpers, commands } = inBackground(state, around);
  // A check has its own line.
  const checks = new Set([...runs.map(({ is }) => is.callId), ...started.map(({ step }) => step)]);
  const others = commands.filter(({ callId }) => !checks.has(callId));
  if (!helpers.length && !others.length) return { left: 0 };
  const { list, left } = most(
    others.map((call) => nameOfCommand(call, around)),
    NAMED,
  );
  // One that began before a pause can have ended in it.
  const isLost = [...helpers, ...commands].some(({ startedAt }) => pausedAfter(startedAt, around));
  const isLate = isLost || isBeforeStart(state, around) || clock.isOver(atWorkUntil(state));
  const lately = isLate ? {} : { lately: true as const };
  return { background: { helpers: helpers.length, commands: list, ...lately }, left };
}

function factsOf(from: Read, clock: Clock, size: Size, status: State): Facts {
  const { state, around, runs, last, work } = from;
  const { sure } = work;
  const { list: n } = size;
  const facts = runFacts(state, runs, last, work, around, size);
  const calls = state.activityOrder.flatMap((id) => state.activities[id] ?? []);
  const waiting = state.waiting?.kind === 'permission' ? state.waiting.callId : undefined;
  const commands = calls.flatMap((call) => {
    const command = commandOf(call, around);
    // One that only the state has cut was read as a whole before.
    const isKnown = call.reading && !around.commands?.has(call.callId);
    return command === undefined ? [] : [{ isCut: !isKnown && isCut(command) }];
  });
  const hasRun = last.length > 0;
  const refused = hasRun ? [] : calls.filter((call) => isRefused(call) && checkIn(state, call));
  const changed = new Map(sure.map((file) => [pathIn(state, file.path), file.lastChangedAt]));
  const taken = theirsOf(hasRun ? [] : (around.others ?? []), work.own)(
    n,
    ({ path, at }) => (changed.get(path) ?? at) < at,
  );
  const all = changedNumbers(from);
  // A line that does not fit is counted and not cut, because the number may stand in the rest.
  const numbers = most(
    all.filter(({ before, now }) => before.length + now.length <= 600),
    n,
  );
  const open = [...facts.started, ...brokenOff(from, facts.started, status)];
  const [started, pauses] = [most(open, n), most(around.pauses ?? [], n)];
  const trials = runs.toReversed().flatMap((run): Apart[] => {
    const { trial, aside } = run.is;
    if (aside) return [{ ...aside, run: shortRun(state, run, around) }];
    if (!trial) return [];
    const { alone, ...words } = trial;
    const file = pathIn(state, trial.file);
    return [{ kind: 'trial', run: shortRun(state, run, around), ...words, file }];
  });
  const apart = most(trials, n);
  const stashes = openStashesOf(state).map(({ at, callId, folder }) => ({
    at,
    step: callId,
    ...(folder ? whereOf(state, { folder }) : {}),
  }));
  const { background, left } = backgroundOf(from, facts.started, clock);
  const judged = judgeSession(state);
  const lostTests: LostTest[] = judged.lostTests
    .filter((file) => judged.lastPass && beganAfter(judged.lastPass, file))
    .map((file) => ({
      kind: file.gone === true ? 'deleted' : (file.testLost?.kind ?? 'deleted'),
      name: file.testLost?.name ?? basename(file.path),
      ...(file.testLost?.folder ? { folder: true as const } : {}),
    }));
  return {
    known:
      hasRun || facts.started.length || trials.length
        ? 'runs'
        : calls.some((call) => call.callId === waiting && checkIn(state, call))
          ? status === 'waits'
            ? 'waits'
            : 'unanswered'
          : refused.length
            ? refused.every(({ byHook }) => byHook)
              ? 'blocked'
              : 'refused'
            : commands.length
              ? 'no-check'
              : calls.length || sure.length
                ? 'no-command'
                : 'nothing',
    ...facts,
    started: started.list,
    ...(lostTests.length > 0 ? { lostTests } : {}),
    ...(background ? { background } : {}),
    apart: apart.list,
    ...(stashes.length > 0 ? { stashes } : {}),
    others: taken.list,
    ...(taken.sum ? { otherSum: taken.sum } : {}),
    ...(around.uncompared ? { uncompared: around.uncompared } : {}),
    cut: hasRun ? 0 : commands.filter((one) => one.isCut).length,
    numbers: numbers.list,
    git: gitOf(from, status),
    pauses: pauses.list,
    ...planOf(state),
    ...claimOf(from),
    ...lessOf({
      started: started.left,
      background: left,
      apart: apart.left,
      others: taken.left,
      numbers: all.length - numbers.list.length,
      pauses: pauses.left,
    }),
  };
}

type Branch = { name: string; from: string; left?: true; bySwitch?: true; afterSeq?: number };

/** Whether a target of `git switch`/`git checkout` names a branch rather than a commit, variable or `-`. */
const isBranchName = (name: string) =>
  name !== 'HEAD' &&
  !/^(?:[0-9a-f]{7,40}|refs\/(?!heads\/)|(?:origin|upstream)\/)/i.test(name) &&
  !/@\{|\.\.|[~^:?*[\]\\]/.test(name) &&
  /^[A-Za-z0-9_][A-Za-z0-9._/+@-]*$/.test(name);

/**
 * Branch switches proven by `git switch` or `git checkout` when the agent does not report the
 * branch with each entry.
 */
function knownBranches(
  state: RunState,
  { branches = [] }: Around,
): { branches: Branch[]; knownCalls: Set<string> } {
  if (state.provider === 'claude-code' || !state.gitSteps?.length)
    return { branches, knownCalls: new Set() };
  const own = treeOf(state, undefined)?.root;
  const knownCalls = new Set<string>();
  const merged: Branch[] = branches.map((one) => ({ ...one }));
  const byCall = Map.groupBy(
    state.gitSteps.filter(
      ({ does, folder }) =>
        does === 'goes' && own !== undefined && treeOf(state, folder)?.root === own,
    ),
    ({ callId }) => callId,
  );
  for (const [callId, steps] of byCall) {
    const call = state.activities[callId];
    const last = steps.at(-1);
    if (!call || call.agentId || !last || !steps.every((one) => one.isSure && one.to)) continue;
    const to = last.to as string;
    const name = !last.detached && isBranchName(to) ? to : 'HEAD';
    const from = call.endedAt ?? call.startedAt;
    const afterSeq = call.seqCompleted ?? call.seqCalled;
    const at = merged.findLastIndex(
      (one) => one.from < from || (one.from === from && (one.afterSeq ?? -1) <= afterSeq),
    );
    const before = merged[at];
    if (name !== 'HEAD') knownCalls.add(callId);
    if (before?.name === name) continue;
    if (before) before.left = true;
    const next = merged[at + 1];
    merged.splice(at + 1, 0, {
      name,
      from,
      bySwitch: true,
      afterSeq,
      ...(next ? { left: true } : {}),
    });
  }
  return { branches: merged, knownCalls };
}

/**
 * When the session went to another branch by itself. Claude Code names the branch with every entry.
 * Other programs name it only when they start, so there nothing tells to which one it went unless
 * Git printed the branch it switched to.
 */
const movesOf = (state: RunState, around: Around, knownCalls: ReadonlySet<string>): string[] =>
  state.provider === 'claude-code'
    ? []
    : Object.values(state.activities).flatMap((call) => {
        if (knownCalls.has(call.callId)) return [];
        const command = isRefused(call) ? undefined : commandOf(call, around);
        const leaves = command && leavesBranch(state, call, command, branchOf(state));
        return leaves ? [call.startedAt] : [];
      });

const hasLeft = (moves: readonly string[], named = '', until = '~') =>
  moves.some((at) => at >= named && at < until);

function branchAtEnd(state: RunState, branches: readonly Branch[], moves: readonly string[]) {
  const last = branches.at(-1);
  const turnEnd = state.git.atTurnEnd;
  if (
    state.provider !== 'claude-code' &&
    last?.bySwitch &&
    turnEnd &&
    !turnEnd.branch &&
    turnEnd.at >= last.from
  )
    return undefined;
  const named =
    state.provider !== 'claude-code' && last?.bySwitch && last.from >= (turnEnd?.at ?? '')
      ? last.name
      : branchOf(state);
  // A look with git at the end of a request finds the new one.
  const looks = [state.git.atStart, turnEnd].filter((look) => look?.branch === named);
  const namedAt = [branches.at(-1)?.from, ...looks.map((look) => look?.at)];
  return namedAt.some((at) => !hasLeft(moves, at)) ? named : undefined;
}

/**
 * The branch of the page. When the session was on several, each run gets the one on which it began.
 * Not when it was changed in that time: nobody knows whether that was before the check.
 */
function onBranches(from: Read, facts: Facts): Pick<SessionPage, 'branch' | 'switched' | 'facts'> {
  const { state, around, branches, moves, branch: last } = from;
  const named = state.provider !== 'claude-code' && last ? last : branchOf(state);
  // So Claude Code names a detached head, which is on no branch.
  const on = (name?: string) => (name && name !== 'HEAD' ? { branch: name } : {});
  const others = [...branches.map(({ name }) => name), state.git.atStart?.branch];
  const callOf = ({ step = '' }: Run) => state.activities[step];
  // One that comes back in the same command leaves no other name in the record.
  const went = facts.runs.filter((run) => {
    const call = callOf(run);
    return call && leavesBranch(state, call, commandOf(call, around) ?? '', named);
  });
  const isElsewhere = facts.apart.some(({ kind }) => kind === 'other');
  const hasSwitched = branches.some(({ bySwitch }) => bySwitch);
  if (
    !went.length &&
    !isElsewhere &&
    !hasSwitched &&
    !moves.length &&
    !others.some((name) => name && name !== last)
  )
    return { ...on(last), facts };
  const runs = facts.runs.map((run) => {
    const call = callOf(run);
    const one =
      call &&
      branches.findLast(
        ({ from, afterSeq }) =>
          from <= call.startedAt && (afterSeq === undefined || afterSeq < call.seqCalled),
      );
    const isKnown = one?.left || (one === branches.at(-1) && one?.name === named);
    const wentOn =
      went.includes(run) ||
      hasLeft(moves, one?.from, call?.startedAt) ||
      branches.some(({ from }) => call && from > call.startedAt && from <= (call.endedAt ?? from));
    // To which one another agent went by itself does not stand in the entries of this one.
    return isKnown && !wentOn && !call?.agentId ? { ...run, ...on(one?.name) } : run;
  });
  return { ...on(last), switched: true, facts: { ...facts, runs } };
}

// ---- The changed files

/** So many files from this place on, in the order in which they changed first, with their lines. */
function listed({ state, work, late, ranked }: Read, from: number, size: Size): ChangedFile[] {
  let free = size.lines;
  const shown = new Map(
    ranked.slice(from, from + size.files).map((file) => {
      const { hunks, ...one } = changedFile(state, file, work, late.get(file.path));
      const bytes = (hunks ?? []).reduce(
        (sum, { lines }) => sum + bytesOf(lines.join('\n')) + 60,
        0,
      );
      if (!hunks) return [file, one];
      if (bytes > free) return [file, { ...one, left: hunks.length }];
      free -= bytes;
      const left = one.left ? { left: one.left } : {};
      return [file, { ...one, hunks, ...left }];
    }),
  );
  return work.sure.flatMap((file) => shown.get(file) ?? []);
}

function filesOf(from: Read, size: Size): Files {
  const { state, work, ranked, around } = from;
  const { sure, named: perhaps, shared, beyond } = work;
  const namesOf = (files: Work['sure']) =>
    most(
      files.map((file) => pathIn(state, file.path)),
      size.list,
    );
  const [named, both] = [namesOf(perhaps), namesOf(shared)];
  const wrote = most(writers(work.unread), size.list);
  const passed = namedOf(state, work.passing);
  const isMore = (state.counters.unreadChanges ?? 0) > (state.unreadChanges?.length ?? 0);
  return {
    sum: sumOf(
      sure.map((file) => ({
        ...{ ...file, ...linesOf({ ...file, back: work.fates.back.get(file.path) }) },
        back: work.fates.back.get(file.path),
        changes: timesChanged(work.changes.get(pathIn(state, file.path)), file.changeCount),
      })),
      perhaps.length + shared.length,
    ),
    list: listed(from, 0, size),
    more: Math.max(0, ranked.length - size.files),
    perhaps: named.list,
    ...(both.list.length ? { shared: both.list } : {}),
    wrote: wrote.list,
    ...lessOf({ perhaps: named.left, shared: both.left, wrote: wrote.left }),
    ...(passed ? { passed } : {}),
    ...(isMore ? { wroteMore: true as const } : {}),
    ...(work.folder && sure.length ? { folder: { name: nameOf(work.folder), inside: false } } : {}),
    ...(beyond.paths.length
      ? { outside: { ...beyond, paths: beyond.paths.slice(0, size.list) } }
      : {}),
    ...(around.closed ? { closed: around.closed } : {}),
  };
}

// ---- The page

const turnIn = ({ state, runs, work, around, branch }: Read, request: Request) =>
  turnOf(state, request, runs, work, around, branch);

/** The newest requests, the last ones whole. They get their words from the last one back. */
function turnsOf(from: Read, size: Size): PageTurn[] {
  const take = room(size.words);
  return from.requests
    .slice(-TURNS.listed)
    .toReversed()
    .map((one, back) =>
      shortened(turnIn(from, one), take, back < TURNS.whole ? undefined : TURNS.short),
    )
    .toReversed();
}

function writtenOf({ explained }: RunState): SessionPage['written'] {
  if (!explained) return { state: 'none' };
  const { at, model, what, why, how, approachChange } = explained;
  return { state: 'ready', at, model, what, why, how, approachChange };
}

/** When the record begins. Of what happened in a pause only the start of the session is kept. */
function recordedFrom(
  { startedAt = '', lastEventAt = '' }: RunState,
  { pauses = [] }: Around,
): string {
  const to = pauses.find(({ from, to }) => from <= startedAt && startedAt <= to)?.to;
  return to && (!lastEventAt || to <= lastEventAt) ? to : startedAt;
}

/** Words in one line, as a title is kept. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

function pageIn(from: Read, clock: Clock, size: Size): SessionPage {
  const { state, around, requests } = from;
  const { usage } = state;
  const turns = turnsOf(from, size);
  const last = turns.at(-1);
  const status = stateOf(from, clock, Boolean(last?.answer && !last.end));
  if (last && (status === 'works' || status === 'waits')) delete last.end;
  // What was recorded before the first request has no words.
  const first = firstAsked(requests.map(({ turns }) => turns[0]?.prompt ?? ''));
  const given =
    isNotice(state.title ?? '') || isSent(state.title ?? '') ? '' : oneLine(state.title ?? '');
  // A title can be the beginning of the first request, as it was stored or as it stands here.
  const isFirst = [first, state.turns[0]?.prompt].some((text) =>
    oneLine(text ?? '')
      .toLowerCase()
      .startsWith(given.replace(/…$/, '').toLowerCase()),
  );
  // Without the words of a request the session can only be told by what the agent said.
  const [said = ''] = (last?.answer ?? last?.spoke)?.text.trim().split(/\n\s*\n/) ?? [];
  const name = given && !isFirst ? given : first ? undefined : plain(opening(said));
  const steps = stepsOf(state, state.activityOrder);
  const isTitled = steps.some(({ input }) => input.kind === 'command' && input.description);
  const ended = steps.reduce((end, { startedAt, endedAt = startedAt }) => {
    return endedAt > end ? endedAt : end;
  }, '');
  const helpers = Object.keys(state.subagents).length;
  const hasSaid = !steps.length && requests.some((one) => saidOnTheWay(one, from.around));
  const facts = factsOf(from, clock, size, status);
  const models = [...(from.around.models ?? [])];
  const model = from.around.model ?? state.model;
  return {
    format: PAGE_FORMAT,
    version: String(state.revision),
    id: state.sessionId,
    ...(name ? { name: cut(name, 300) } : {}),
    ...(first ? { first: cut(plain(opening(namedBy(wordsOf(first).text))), 300) } : {}),
    ...hereOf(state),
    program: state.provider,
    ...(state.entrypoint ? { app: state.entrypoint } : {}),
    ...(model && model !== NO_MODEL ? { model } : {}),
    ...(models.length > 1 ? { models } : {}),
    ...(state.startedAt ? { from: recordedFrom(state, around) } : {}),
    ...(state.lastEventAt ? { to: state.lastEventAt, last: state.lastEventAt } : {}),
    // Work after it is the work of a session that was opened again.
    ...(state.endedAt && state.endedAt === around.closedAt ? { closed: state.endedAt } : {}),
    state: status,
    ...pausedNow(from),
    ...(status === 'waits' || (status === 'ended' && hasAsked(state)) ? waitsFor(from) : {}),
    ...(status === 'works' ? nowOf(from, facts) : {}),
    requests: requests.length,
    turns,
    ...onBranches(from, facts),
    files: filesOf(from, size),
    way: {
      steps: steps.length,
      ...(steps[0] ? { from: steps[0].startedAt, to: ended } : {}),
      ...(isTitled ? { titled: true } : {}),
      ...(helpers ? { helpers } : {}),
      ...(hasSaid ? { said: true } : {}),
    },
    written: writtenOf(state),
    ask: status === 'answered' ? (around.ask ?? { can: 'none' }) : { can: 'none' },
    ...(usage.messages
      ? {
          usage: {
            messages: usage.messages,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
          },
        }
      : {}),
  };
}

/** A page, and until when it holds. Without a moment only a new entry brings another one. */
export interface HeldPage {
  page: SessionPage;
  until?: number;
}

export function heldPageOf(state: RunState, now: number, around: Around): HeldPage {
  const from = read(state, around);
  const clock = clockAt(now);
  let page: SessionPage | undefined;
  for (const size of SIZES) {
    page = pageIn(from, clock, size);
    if (bytesOf(JSON.stringify(page)) <= PAGE) break;
  }
  const { until } = clock;
  return { page: page as SessionPage, ...(until === undefined ? {} : { until }) };
}

export const pageOf = (state: RunState, now: number, around: Around): SessionPage =>
  heldPageOf(state, now, around).page;

/** What a page left out: the requests before the one with the number `before`, the newest of them. */
export function moreTurns(state: RunState, before: number, around: Around): PageMore {
  const from = read(state, around);
  const older = from.requests.filter(({ n }) => n < before);
  const take = room(SIZES[0]?.words ?? 0);
  const turns = older
    .slice(-TURNS.press)
    .map((one) => shortened(turnIn(from, one), take, TURNS.short));
  return { turns, more: older.length - turns.length };
}

/** The changed files after the first `skip`, which the page has already. */
export function moreFiles(state: RunState, skip: number, around: Around): PageMore {
  const from = read(state, around);
  const [size] = SIZES;
  const files = size ? listed(from, skip, size) : [];
  return { files, more: Math.max(0, from.ranked.length - skip - files.length) };
}

/** One request with all of its words. */
export function wholeTurn(state: RunState, id: string, around: Around): PageTurn | undefined {
  const from = read(state, around);
  const request = from.requests.find((one) => one.id === id);
  return request && turnIn(from, request);
}
