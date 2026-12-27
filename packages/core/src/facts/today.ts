import type {
  After,
  ChangedFile,
  Counts,
  Facts,
  FileSum,
  Files,
  OtherChange,
  Run,
  RunFolder,
  ShortRun,
  Why,
  Wrote,
} from '@salidium/protocol';
import { listsAllIn, type UnseenChange, unseenChanges } from '../projections/unseenChanges.ts';
import { isSensitivePath } from '../redaction/sensitivePaths.ts';
import { commandWrites } from '../shell/commandWrites.ts';
import { groupOf, scratchFiles } from '../state/fileGroups.ts';
import { wentWithFolder } from '../state/filesBack.ts';
import type {
  Activity,
  FileState,
  RunState,
  UnreadChange,
  Verification,
} from '../state/runState.ts';
import {
  type PlannedCheck,
  plannedChecks,
  unnamedWriters,
} from '../verification/classifyCommand.ts';
import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import { beganAfter, closes, compareRuns, standsApart } from '../verification/judgeRuns.ts';
import { essenceOf, familyOf } from '../verification/sameCheck.ts';
import { isAddedUp } from './addedUp.ts';
import { cut, type Here, isAbsolute, near, visible } from './answerText.ts';
import { mayBeRefused, onlyCalled, stoppedIn, wasLeft } from './background.ts';
import {
  asRecorded,
  type Counted,
  type History,
  hasOnlyMoved,
  historyOf,
  type Listed,
  timesChanged,
} from './changes.ts';
import { type Fates, fatesOf } from './fates.ts';
import { PRINTED } from './outputs.ts';
import { lostSight, type Paused } from './pauses.ts';
import { onlyDrops, type PutBack, putBack } from './putBack.ts';
import { gotNoTurn } from './runGroups.ts';
import { endsOf, lessOf, most } from './size.ts';
import type { TellsOf } from './staged.ts';
import { theirsOf } from './theirs.ts';
import { isCut, isWhole, keptOf, lastPrinted, NO_TURN, readable, type Told } from './told.ts';
import { pathIn, type Trees, treesOf } from './trees.ts';
import {
  hasBothEnds,
  isEndless,
  PROBE,
  runsForWords,
  STEP,
  standsAlone,
  stepAt,
  stepsBehind,
  withoutTarget,
} from './whoseError.ts';

// What the judges of today say, in the shape of the page. It judges no command itself: where they do
// not know something, it stays unsaid. What is about runs goes when they do. Changed files, their
// lines, the commands that may have written, paths and times stay.

/** What only the daemon knows about a session. */
export interface Around extends Told, Paused {
  /** Files that other sessions changed in the same folder. */
  others?: OtherChange[];
}

export const nameOf = (path: string): string => path.split(/[\\/]/).findLast(Boolean) ?? path;
/** Where the session took place, for texts in which its folders are left out. */
export function hereOf({ cwd, repoRoot, worktree }: RunState): Here {
  const home = /^\/(?:Users|home)\/[^/]+/.exec(cwd)?.[0];
  return {
    ...{ cwd, project: nameOf(worktree?.mainRoot ?? repoRoot ?? cwd) },
    ...(home ? { home } : {}),
  };
}
/** Earlier first. Times are texts of one form, so they compare as such. */
export const byTime = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- Steps

const isScript = ({ toolName, input }: Activity) => toolName === 'exec' && input.kind === 'other';

/** Whether Codex refused a patch that this script made, without trying it. The script printed that. */
export const refusesPatch = (call: Activity): boolean =>
  isScript(call) && /\bapply_patch verification failed\b/.test(printedText(call));

/** The scripts of Codex among some calls, by what ran in them. */
interface Scripts {
  /** Those in which other steps ran. Codex records each of these on its own. */
  withSteps: ReadonlySet<string>;
  /** Refused patches, each with its script. A hook tells of the call, and nothing of its end. */
  refused: ReadonlyMap<string, string>;
}

export function scriptsIn(calls: readonly Activity[]): Scripts {
  const [withSteps, refused] = [new Set<string>(), new Map<string, string>()];
  if (!calls.some(isScript)) return { withSteps, refused };
  const inOrder = calls.toSorted(
    (a, b) => byTime(a.startedAt, b.startedAt) || Number(isScript(b)) - Number(isScript(a)),
  );
  const running = new Map<string | undefined, Activity[]>();
  for (const call of inOrder) {
    if (call.byPerson) continue;
    const around = running.get(call.agentId) ?? [];
    running.set(call.agentId, around);
    // A script can let go and go on while another one runs.
    while ((around.at(-1)?.endedAt ?? call.startedAt) < call.startedAt) around.pop();
    const script = around.at(-1);
    if (isScript(call)) around.push(call);
    else if (script) {
      withSteps.add(script.callId);
      const isOpen = call.input.kind === 'fileEdit' && call.seqCompleted === undefined;
      if (isOpen && refusesPatch(script)) refused.set(call.callId, script.callId);
    }
  }
  return { withSteps, refused };
}

/**
 * The scripts that are no step beside those that ran in them. One without such a step stays, because
 * something may have happened in it, and so does one that alone tells of a refused patch.
 */
export function scriptsBesideSteps(calls: readonly Activity[]): ReadonlySet<string> {
  const { withSteps, refused } = scriptsIn(calls);
  const told = new Set(refused.values());
  const isBeside = (call: Activity) =>
    withSteps.has(call.callId) && (told.has(call.callId) || !refusesPatch(call));
  return new Set(calls.filter(isBeside).map(({ callId }) => callId));
}

// ---- Runs

/** Why no result is known, by the caveat of the judge that says it. The first one that is there counts. */
const WHY: ReadonlyArray<[caveat: string, why: Why]> = [
  ['still-running', 'open'],
  ['background', 'open'],
  ['no-tests-ran', 'empty'],
  ['port-in-use', 'port-in-use'],
  ['not-reached', 'not-reached'],
  ['not-started', 'absent'],
  ['program-absent', 'missing'],
  ['timed-out', 'timeout'],
  ['interrupted', 'broken'],
  ['not-finished', 'no-end'],
  ['withheld', 'withheld'],
  ['exit-hidden', 'exit-hidden'],
  ['part-hidden', 'part-hidden'],
  ['tests-only', 'tests-only'],
  ['result-shared', 'result-shared'],
  ['failure-shared', 'failure-shared'],
  ['script-goes-on', 'script-goes-on'],
  ['maybe-skipped', 'maybe-skipped'],
  ['script', 'script'],
];
/** Whether another step may have printed the numbers that stand at a run without a result. */
export const mayBeOfAnother = (why: Why | undefined): boolean =>
  why === 'result-shared' || why === 'failure-shared' || why === 'maybe-skipped';

/** A run of a check, with how it ended. */
export interface Checked {
  is: Verification;
  end: ShortRun['end'];
  counts?: Counts;
  /** Why no result is known. Numbers that were printed all the same may not be the result then. */
  why?: Why;
  /** What else may have failed instead: other checks, and `step`: a step that is no check. */
  among?: { checks: string[]; step: boolean };
  /** It printed only passes, and the command ended with an error all the same: whose error it is. */
  broke?: ShortRun['broke'];
  /** With 'open': another check of its command stands before it, so nobody knows whether it began. */
  behind?: true;
}

/** Whether the person, or a rule of theirs, did not let a call begin. */
export const isRefused = ({ failureCause }: Pick<Activity, 'failureCause'>): boolean =>
  failureCause === 'rejected' || failureCause === 'denied';

/** What the state keeps of all that a call printed. */
function printedText(call: Activity | undefined): string {
  const { errorExcerpt = '', result } = call ?? {};
  if (result?.kind === 'command') return result.outputExcerpt;
  return result?.kind === 'generic' ? (result.excerpt ?? '') : errorExcerpt;
}
/** Whether nothing of it was kept. */
function keptNothing(call: Activity | undefined): boolean {
  const { text, withheld } = keptOf(printedText(call));
  return withheld === true && !text.trim();
}

export function allRuns(state: RunState, told: Told): Checked[] {
  const stopped = stoppedIn(state);
  return state.verifications.flatMap((known): Checked[] => {
    const call = state.activities[known.callId];
    if (call && isRefused(call)) return [];
    // Calls of one message are written down together, and each begins when the one before it ended.
    const is = call?.beganAt ? { ...known, startedAt: call.beganAt } : known;
    const kinds = (['passed', 'failed', 'skipped'] as const).filter((kind) => is.counts?.[kind]);
    const counts = kinds.length
      ? (Object.fromEntries(kinds.map((kind) => [kind, is.counts?.[kind]])) as Counts)
      : undefined;
    const isFailed = is.outcome === 'fail' || isUnowned(is);
    const end = isFailed ? 'failed' : is.outcome === 'unknown' ? 'unknown' : 'passed';
    return [
      {
        is,
        end,
        ...(counts ? { counts } : {}),
        ...(end === 'unknown'
          ? { why: stopped.has(is.callId) ? 'broken' : whyOf(is, call, told, counts) }
          : {}),
        ...errorOf(is),
      },
    ];
  });
}

/**
 * The checks of commands that have no result in the record. The judge sees a command at its end, so
 * he has not seen these. Without one that waits for a yes or was refused.
 */
export function openRuns(state: RunState): Checked[] {
  const judged = new Set(state.verifications.map(({ callId }) => callId));
  return Object.values(state.activities).flatMap((call): Checked[] => {
    const { callId, turnId, input, endedAt, status, result, beganAt, startedAt } = call;
    if (input.kind !== 'command' || judged.has(callId) || callId === state.waiting?.callId)
      return [];
    if (isRefused(call) || (endedAt && !(status === 'unknown' && !result))) return [];
    return checksIn(state, call).map(({ method, runner, scope, check, folder, place }, n) => ({
      is: {
        ...{ id: `${callId}:${place}`, callId, turnId, at: beganAt ?? startedAt },
        ...{ seq: call.seqCalled, command: input.command, method, runner, scope, check },
        ...(folder === undefined ? {} : { folder }),
        ...{ place, outcome: 'unknown', exit: { observation: 'unknown' } },
        ...{ outcomeEpistemic: 'observed', caveats: ['still-running'], stale: false },
      },
      ...{ end: 'unknown', why: 'open' },
      ...(n ? { behind: true } : {}),
    }));
  });
}

const isContrary = ({ caveats }: Verification) => caveats.includes('source-conflict');

function whyOf(is: Verification, call: Activity | undefined, told: Told, counts?: Counts): Why {
  // Two records that contradict each other leave no result, and nothing broke the run off.
  if (isContrary(is)) return 'unread';
  if (call && mayBeRefused(call, told)) return 'maybe-refused';
  const why = WHY.find(([caveat]) => is.caveats.includes(caveat))?.[1];
  // One that printed its numbers has more to show than that it goes on.
  if (why && !(why === 'open' && counts)) return why;
  return keptNothing(call) ? 'withheld' : 'unread';
}

/** What a check is called on the page. Some name a hundred files. */
const named = (check: string) => cut(check, 200);
const nameOfRun = ({ is }: Checked): string => named(is.check ?? is.command);

/** A command as far as it is recorded: from its event when it is too long for the state. */
export function commandOf({ input, callId }: Activity, { commands }: Told): string | undefined {
  if (input.kind !== 'command') return undefined;
  return input.command.endsWith('…') ? (commands?.get(callId) ?? input.command) : input.command;
}

/** The checks of a command, as the reader finds them that says what stands around each. */
interface Places {
  whole: string;
  all: readonly PlannedCheck[];
  /** The folder in which the command began. */
  from: string | undefined;
}

function placesOf(state: RunState, { callId }: Verification, told: Told): Places | undefined {
  const call = state.activities[callId];
  const whole = call && commandOf(call, told);
  if (call?.input.kind !== 'command' || whole === undefined) return undefined;
  const from = call.input.cwd ?? state.cwd;
  const kept = isCut(whole) || isEndless(whole) ? call.reading?.checks : undefined;
  return { whole, all: kept ?? plannedChecks(whole, from, true), from };
}

/** A command from this place on, in which each check is a word that is printed. */
function withoutChecks({ whole, all }: Pick<Places, 'whole' | 'all'>, from = 0): string {
  const places = all.map(({ place }) => place).filter((place) => place >= from);
  return [from, ...places].map((at, n) => whole.slice(at, places[n])).join('echo ');
}

/** Files that nobody misses. */
const FOR_NOW = /^\/(?:private\/)?(?:tmp|var\/folders)\//;

/**
 * Whether steps that the judge calls no work do some all the same: they write a file, or run a
 * script, or another command for one of their words.
 */
function writesOrRuns(steps: string, from: string | undefined): boolean {
  const writes = commandWrites(steps, from);
  return (
    writes.files.some(({ path }) => !FOR_NOW.test(path)) ||
    unnamedWriters(steps, from, writes).length > 0 ||
    runsForWords(steps)
  );
}

/**
 * Whether a command does more than its checks from this place on, which may have printed something
 * or failed. For the judge one check is work that stands before the next, so they are taken out.
 */
function doesMore({ whole, all }: Pick<Places, 'whole' | 'all'>, from = 0): boolean {
  if (isEndless(whole)) return true;
  const last = plannedChecks(`${withoutChecks({ whole, all }, from)}\n${PROBE}`).at(-1);
  // Where he does not find it, or a part of the command is not here, nobody knows.
  return isCut(whole) || last?.check !== PROBE || last.afterOtherWork;
}

/**
 * Where a check ends in its command: behind the last of its words. The judge can name it with other
 * words than were typed, and those can stand in a later step. Then it ends with its own step.
 */
function endOf(whole: string, { check, place }: PlannedCheck): number | undefined {
  if (place >= whole.length) return undefined;
  const joint = stepsBehind(whole, place)[0]?.joint ?? whole.length;
  let end = place;
  for (const word of check.split(/\s+/)) {
    const at = whole.indexOf(word, end);
    if (at < 0 || at + word.length > joint)
      return place + withoutTarget(whole.slice(place, joint)).length;
    end = at + word.length;
  }
  // A name between quotes loses them, and the one behind it belongs to the piece.
  const quote = whole[end];
  if (quote === '"' || quote === "'")
    if (whole.slice(place, end).split(quote).length % 2 === 0) end += 1;
  return end;
}

/**
 * The words of a check in its command, as they were typed. All of the command stands there where they
 * are not known, or where they hold one half of a bracket. Of a check behind the end of what is
 * recorded only its name is known.
 */
function pieceOf(whole: string, { piece, check = '' }: Verification): string {
  if (!piece) return whole;
  if (piece.from >= whole.length) return `${check}…`;
  // A loop gave the check its name, as in `npm run $s`.
  if (piece.to === piece.from) return check;
  const text = whole.slice(piece.from, piece.to);
  return hasBothEnds(text) ? text : whole;
}

/** The judge says that the command failed, and that he cannot say whether this check did. */
const isUnowned = ({ outcome, caveats }: Verification) =>
  outcome === 'unknown' && caveats.includes('failure-not-attributed');

/** Whose error a command reported that gives no other sign of it. */
function errorOf(is: Verification): Partial<Checked> {
  const { others = [], step, broke, outcome } = is;
  const checks = others.flatMap(({ check }) => (check ? [named(check)] : []));
  // Where a failure was only printed, the reason of the run says so.
  const isOther =
    (step === true && !is.caveats.includes('failure-shared')) ||
    (isUnowned(is) && checks.length === 0);
  if (isOther || checks.length > 0) return { among: { checks, step: isOther } };
  // The check of a tool knows no other step.
  return broke || outcome === 'partial' ? { broke: broke ?? 'command' } : {};
}
/** Where another step of the command may have failed, all of it stands there and has to run again. */
const isShared = ({ among, broke, why }: Checked) =>
  among !== undefined || broke === 'command' || why === 'missing';

/** So many names of other checks stand at a run. The rest is counted. */
const NAMED = 3;

/** So many characters of a command stand at a step, at an earlier request and in a row. */
const SHORT = 300;

/** A command to show and to run again. `half`: it is not here to its end, or not as it was. */
const shownCommand = (command: string, longest: number): Pick<ShortRun, 'command' | 'half'> => {
  const text = readable(command);
  const isLong = text.length > longest;
  return {
    command: isLong ? `${text.slice(0, longest)}…` : text,
    ...(isLong || !isWhole(command) ? { half: true } : {}),
  };
};

/** Of a run without tests the numbers are its result, and none of them is worth a word. */
const laterTry = ({ is, counts }: Checked, why: Why, times: number): Run['again'] => ({
  ...{ times, at: is.at, why },
  ...(counts && why !== 'empty' ? { counts } : {}),
});

const mayNotHaveBegun = (state: RunState, { is, behind }: Checked, told: Told): boolean => {
  const call = state.activities[is.callId];
  return behind === true || (call !== undefined && onlyCalled(call, told).called === true);
};

/** `tries`, `open`, `before`: as in `LastRun`. */
export function shortRun(
  state: RunState,
  one: Checked,
  told: Told & Paused,
  { tries = [], open, before, longest = SHORT }: Partial<LastRun> & { longest?: number } = {},
): ShortRun {
  const { is, end, counts, why, among, broke } = one;
  const call = state.activities[is.callId];
  const whole = (call && commandOf(call, told)) ?? is.command;
  const [again] = tries;
  // Of checks in several folders nobody knows in which one it failed.
  const isApart = among && is.others?.some(({ folder }) => folder !== is.folder);
  return {
    check: nameOfRun(one),
    ...shownCommand(isShared(one) ? whole : pieceOf(whole, is), longest),
    at: is.at,
    end,
    ...(counts ? { counts } : {}),
    ...(is.sum ? { sum: is.sum } : {}),
    ...(among ? { among: among.checks.slice(0, NAMED) } : {}),
    ...(among && among.checks.length > NAMED ? { amongMore: among.checks.length - NAMED } : {}),
    ...(among?.step ? { amongStep: true } : {}),
    ...(broke ? { broke } : {}),
    ...(isContrary(is) ? { conflict: true } : {}),
    // Of a run without any result nobody knows what it covered.
    ...(is.scope === 'partial' && is.method === 'test' && (counts || !why) ? { part: true } : {}),
    ...(isApart ? {} : whereOf(state, is)),
    ...(again?.why ? { again: laterTry(again, again.why, tries.length) } : {}),
    ...(open ? { later: mayNotHaveBegun(state, open, told) ? 'call' : 'run' } : {}),
    ...(before?.counts ? { before: before.counts } : {}),
    ...(why ? { why } : {}),
    ...(why === 'open' ? { since: is.startedAt ?? is.at } : {}),
    ...(why === 'open' ? lostSight(is.startedAt ?? is.at, told) : {}),
    ...(why === 'open' ? wasLeft(state, is.callId, told) : {}),
    ...(is.method === 'design' ? { tool: true } : {}),
    ...(call?.byPerson ? { byPerson: true } : {}),
  };
}

/** A path that a shell takes as it stands. */
const PLAIN_PATH = /^[\w@%+=:,./-]+$/;

/**
 * The beginning of a command up to the end of this check. Where a bracket is open there, it goes on
 * over steps that only print.
 */
function upTo(
  { whole, from: folder }: Places,
  last: { place: number; end: number | undefined },
  longest: number,
) {
  const behind = stepsBehind(whole, last.place);
  const stop = behind.findIndex(
    ({ endsWell, runs, from, to }) =>
      runs !== 'as a pipe that prints' &&
      (!endsWell || writesOrRuns(whole.slice(from, to), folder)),
  );
  const along = stop < 0 ? behind : behind.slice(0, stop + 1);
  const ends = [last.end ?? longest + 1, ...along.map(({ joint }) => joint)];
  if (stop < 0) ends.push(whole.length);
  return ends
    .filter((end) => end <= longest)
    .map((end) => whole.slice(0, end).trim())
    .find(standsAlone);
}

/**
 * What runs a check again from the folder of the session: the beginning of its command, with the
 * folder, the variables, the brackets and the checks that stand before it. Nobody may deploy, or
 * write old lines over new ones, because they wanted to see a test again. So it ends behind the
 * check, and there is none when something else stands before it or in one bracket with it.
 */
function rerunOf(
  { cwd }: RunState,
  run: Checked,
  places: Places | undefined,
  longest: number,
): Pick<Run, 'rerun'> {
  if (!places || run.is.method === 'design') return {};
  const { whole, all, from } = places;
  const { place: own = 0, piece } = run.is;
  // Where another check may have failed instead, or has printed the only result, it runs too.
  const isOpen = run.among !== undefined || run.why === 'missing';
  const others = isOpen ? all.filter(({ place }) => place > own) : [];
  const lasts = [
    { place: own, end: piece?.to },
    ...others.map((one) => ({ place: one.place, end: endOf(whole, one) })),
  ];
  const last = lasts.findLast(({ place }) => {
    const before = { all, whole: whole.slice(0, place) };
    return place < longest && !doesMore(before) && !writesOrRuns(withoutChecks(before), from);
  });
  const text = last && upTo(places, last, longest);
  if (text === undefined || !isWhole(text)) return {};
  // A command that began in another folder needs its way there.
  const folder = from && cwd && from !== cwd ? pathIn({ cwd }, from) : '';
  if (from !== cwd && !PLAIN_PATH.test(folder)) return {};
  const command = folder ? `cd ${folder} && ${text}` : text;
  // A hidden sign would run without having been seen.
  if (command.length > longest || visible(command) !== command) return {};
  const isEntire = text === whole.trim() && text !== pieceOf(whole, run.is).trim();
  return { rerun: { command, ...(isEntire ? { entire: true } : {}) } };
}

/** Where a run took place, when that was not the folder of the session. */
function whereOf({ cwd }: RunState, { folder }: Pick<Verification, 'folder'>): Pick<Run, 'where'> {
  if (folder === undefined || folder === cwd) return {};
  if (folder === null) return { where: { name: '', inside: false } };
  if (!cwd || !isWithinFolder(cwd, folder))
    return { where: { name: nameOf(folder), inside: false } };
  const name = pathBelow(cwd, folder);
  return name ? { where: { name, inside: true } } : {};
}

/** Where all of a command began, when that was not the folder of the session. */
function beganIn(state: RunState, places: Places | undefined): Pick<Run, 'began'> {
  const { where } = places?.from ? whereOf(state, { folder: places.from }) : {};
  return where ? { began: where } : {};
}

/** What a failed run printed: up to its result, or the end of it, which is what the judge keeps. */
function printedBy(state: RunState, { is, end }: Checked, told: Told): Pick<Run, 'printed'> {
  if (end !== 'failed') return {};
  const { withheld } = keptOf(printedText(state.activities[is.callId]));
  // The check of a tool has only its end.
  const {
    text,
    cut: isCutOff,
    mixed,
  } = is.printed ?? {
    text: is.failureExcerpt ?? '',
    cut: is.failureExcerpt?.length === PRINTED,
  };
  const printed = told.outputs?.get(is.id) ?? {
    ...lastPrinted(keptOf(text).text, false),
    ...(isCutOff ? { tail: true as const } : {}),
  };
  if (!printed.text.trim() && !withheld) return {};
  return {
    printed: { ...printed, more: mixed === true, ...(withheld ? { withheld } : {}) },
  };
}

function wholeRun(
  state: RunState,
  { run, ...beside }: LastRun,
  told: Told & Paused,
  longest: number,
): Omit<Run, 'after'> {
  const { is } = run;
  const raw = state.activities[is.callId]?.eventIds.at(-1);
  const places = placesOf(state, is, told);
  return {
    ...shortRun(state, run, told, { ...beside, longest }),
    ...(isShared(run) ? beganIn(state, places) : {}),
    step: is.callId,
    ...(raw ? { raw } : {}),
    ...rerunOf(state, run, places, longest),
    ...printedBy(state, run, told),
  };
}

/** The check of a run, and those that may have failed instead, each as a run of its own. */
const checksOf = ({ is }: Checked): Verification[] => [
  is,
  ...(is.others ?? []).map((other) => ({ ...is, ...other })),
];

/** Whether a later run looked at all of an earlier check, whatever came out of it, on any files. */
const covers = ({ is: { trial: _, aside: __, ...later } }: Checked, earlier: Verification) =>
  closes({ ...later, outcome: 'pass' }, earlier);
/** Whether it is the same check, and not a larger one that holds it. */
const isSameCheck = ({ is }: Checked, earlier: Verification) =>
  essenceOf(is) === essenceOf(earlier);

type Folder = Verification['folder'];
const folderKey = (folder: Folder): Folder =>
  folder && (resolveFolder(undefined, folder) ?? folder).replace(/\/$/, '');

/** Where a later run may have covered this folder: there, above it, or in one that is not recorded. */
function foldersOver(folder: Folder): Folder[] {
  const own = folderKey(folder);
  if (typeof own !== 'string') return [undefined, own];
  const names = own.split('/');
  return [undefined, ...names.map((_, at) => names.slice(0, at + 1).join('/'))];
}

/** One command in one folder. */
const sharedKey = ({ is: { command, folder } }: Checked) => `${command}\0${folder}`;

/** Runs by what can be compared with them, because comparing all with all holds everything else up. */
class Known {
  /** By check, and those that are no part by the family of their check. Then by folder. */
  readonly #runs = new Map<string, Map<Folder, Checked[]>>();
  /** Commands that failed, and nobody knows at which step, each with its call. */
  readonly #shared = new Map<string, string>();

  constructor(runs: readonly Checked[] = []) {
    for (const run of runs) this.add(run);
  }

  add(run: Checked): void {
    if (run.among) this.#shared.set(sharedKey(run), run.is.callId);
    const folder = folderKey(run.is.folder);
    const keys = [essenceOf(run.is)];
    if (run.is.scope !== 'partial') keys.push(`all ${familyOf(run.is)}`);
    for (const key of keys) {
      const folders = this.#runs.get(key) ?? new Map<Folder, Checked[]>();
      this.#runs.set(key, folders);
      const runs = folders.get(folder);
      if (runs) runs.push(run);
      else folders.set(folder, [run]);
    }
  }

  /** Runs that may look at all of this check. */
  #near({ method, folder, check = '' }: Verification): Checked[] {
    return [essenceOf({ method, check }), `all ${familyOf({ method, check })}`].flatMap((key) => {
      const folders = this.#runs.get(key);
      if (!folders) return [];
      if (folder === undefined) return [...folders.values()].flat();
      return foldersOver(folder).flatMap((one) => folders.get(one) ?? []);
    });
  }

  /**
   * Whether each check of this run ran again later. Where nobody knows which one had failed, each of
   * them has to. The same command that failed again in the same way stands for both. One command can
   * have two such runs, and none of them stands for the other. `isOne`: which later runs count.
   */
  repeat(run: Checked, isOne: (later: Checked) => boolean = () => true): boolean {
    const again = run.among && this.#shared.get(sharedKey(run));
    if (again && again !== run.is.callId) return true;
    return checksOf(run).every((one) =>
      this.#near(one).some((later) => isOne(later) && covers(later, one)),
    );
  }

  /** The runs that each are another try of all of this one. */
  triesOf(run: Checked): Set<Checked> {
    const [first, ...rest] = checksOf(run);
    const isTry = (later: Checked) => (one: Verification) =>
      isSameCheck(later, one) && covers(later, one);
    const near = first ? this.#near(first).filter((later) => isTry(later)(first)) : [];
    return new Set(near.filter((later) => rest.every(isTry(later))));
  }
}

/** Of runs in their order, the newest first, those that no later one repeats. */
function lastOfEach(runs: readonly Checked[]): Checked[] {
  const known = new Known();
  return runs.filter((run) => {
    if (known.repeat(run)) return false;
    known.add(run);
    return true;
  });
}

/** Failed ones first. Where another step of the command may have failed instead, that says less. */
const rank = (run: Checked) => {
  const { end, among, broke, is, why } = run;
  const isOther = among?.step || broke === 'command' || why === 'failure-shared';
  const hasFailed = end === 'failed' || broke || (hasFailures(run) && !isContrary(is));
  return (isOther ? 2 : hasFailed ? 0 : 4) + (is.method === 'test' ? 0 : 1);
};
/** Then tests before the rest, then the newest, and in one command as they ran. */
const inOrder = (a: Checked, b: Checked) =>
  rank(a) - rank(b) ||
  (a.is.callId === b.is.callId ? (a.is.place ?? 0) - (b.is.place ?? 0) : compareRuns(b.is, a.is));
const newestFirst = (a: Checked, b: Checked) => compareRuns(b.is, a.is);

/** Failed tests that were printed have failed, however the run ended behind them. */
const hasFailures = ({ counts, why }: Checked) => Boolean(counts?.failed) && !mayBeOfAnother(why);
const hasResult = (run: Checked) => !run.why || hasFailures(run);

/** All of its tests passed, and an error outside of them would not have come through. */
const isTestsOnly = ({ why }: Checked) => why === 'tests-only';
/** What failed in it were tests, as far as its numbers show, and nothing outside of them. */
const failedInTests = ({ counts, among, broke, is }: Checked) =>
  Boolean(counts?.failed) && !among && !broke && !is.caveats.includes('failure-outside-tests');
const failedOutside = (run: Checked) =>
  Boolean(run.end === 'failed' || run.among || run.broke) && !failedInTests(run);
/** Whether so many tests passed in a run that all which ran in the other one can be among them. */
const holdsAllOf = (run: Checked, { counts = {} }: Checked) =>
  (run.counts?.passed ?? 0) >= (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0);

/**
 * The last run of a check, and its later tries without a result, the newest first. `apart`: a later
 * run of it looked at other files. `open`: a later one that has no end in the record. `before`: an
 * earlier one whose failed tests may be missing in it.
 */
export interface LastRun {
  run: Checked;
  tries: Checked[];
  apart?: true;
  open?: Checked | undefined;
  before?: Checked | undefined;
}

/**
 * The runs with a result that no later one repeats. One whose tests all passed is among them: it takes
 * the place of a run that passed and of tests that failed. A failure outside of the tests stays, and a
 * later run of its check that would not show it is one without a result.
 */
function withResult(newest: readonly Checked[]) {
  const sure = lastOfEach(newest.filter(hasResult));
  const passed = new Known(newest.filter(isTestsOnly));
  const silent = new Set(sure.filter(failedOutside).flatMap((run) => [...passed.triesOf(run)]));
  const isResult = (run: Checked) => hasResult(run) || (isTestsOnly(run) && !silent.has(run));
  const last = lastOfEach(newest.filter(isResult));
  const stands = new Set(last);
  const gone = sure.filter((run) => !stands.has(run));
  const open = gone.filter(
    (run) => failedInTests(run) && !passed.repeat(run, (later) => holdsAllOf(later, run)),
  );
  return {
    known: [...last, ...gone.filter(failedOutside)],
    isResult,
    before: (run: Checked) =>
      isTestsOnly(run) ? open.find(({ is }) => covers(run, is)) : undefined,
  };
}

/**
 * The last run of each check. Later tries without a result stand at the run that they repeat, and for
 * themselves only when no run of their check has a result. One that is still open is no run yet, and
 * the run before it says that it came.
 */
export function lastRuns(runs: readonly Checked[]): LastRun[] {
  const newest = runs.filter(({ is }) => !standsApart(is)).sort(newestFirst);
  const { known, isResult, before } = withResult(newest);
  // Runs without a result, those of one check together under the newest of them.
  const alike = new Map<Checked, Checked[]>();
  const newestOf = new Map<string, Checked>();
  for (const run of newest) {
    const { is, why } = run;
    if (isResult(run) || why === 'open') continue;
    const key = [is.check ?? is.command, is.folder, is.method, is.scope].join('\0');
    const last = newestOf.get(key) ?? run;
    newestOf.set(key, last);
    const list = alike.get(last);
    if (list) list.push(run);
    else alike.set(last, [run]);
  }
  const open = new Known([...alike.keys()]);
  const tries = new Map<Checked, Checked[]>();
  const told = new Set<Checked>();
  for (const run of known) {
    const later = [...open.triesOf(run)].flatMap((last) => {
      told.add(last);
      return (alike.get(last) ?? []).filter((one) => compareRuns(one.is, run.is) > 0);
    });
    if (later.length) tries.set(run, later);
  }
  const all = new Known(known);
  const apart = new Known(runs.filter(({ is }) => standsApart(is)));
  const alone = [...alike.keys()].filter((last) => !told.has(last) && !all.repeat(last));
  const goesOn = new Known(newest.filter(({ why }) => why === 'open'));
  const openAfter = (run: Checked) =>
    [...goesOn.triesOf(run)].find((one) => compareRuns(one.is, run.is) > 0);
  const rest = lastOfEach(alone.sort(newestFirst));
  const shared = rest.filter((run) => run.why === 'failure-shared');
  const other = rest.filter((run) => run.why !== 'failure-shared');
  return [...[...known, ...shared].sort(inOrder), ...other.sort(inOrder)].map((run) => {
    // One in another folder is told apart by its folder.
    const isAlike = ({ is }: Checked) =>
      compareRuns(is, run.is) > 0 && folderKey(is.folder) === folderKey(run.is.folder);
    const isApart = [...apart.triesOf(run)].some(isAlike);
    const later = (tries.get(run) ?? []).sort(newestFirst);
    return {
      run,
      tries: later,
      open: openAfter(run),
      before: before(run),
      ...(isApart ? { apart: true } : {}),
    };
  });
}

/** The checks in a command, whether they ran or not. */
function checksIn({ cwd }: RunState, { input, reading }: Activity): PlannedCheck[] {
  if (input.kind !== 'command') return [];
  const checks = reading?.checks ?? plannedChecks(input.command, input.cwd ?? cwd);
  return checks.filter(({ script }) => !script);
}
/** The first of them. */
export const checkIn = (state: RunState, call: Activity): string | undefined =>
  checksIn(state, call)[0]?.check;

/**
 * Whether a step of a command did not run, because it stands behind `||` and what is before that is
 * a check that passed.
 */
function wasSkipped(
  state: RunState,
  { callId, place }: Pick<UnreadChange, 'callId' | 'place'>,
  told: Told,
): boolean {
  return state.verifications.some((is) => {
    if (is.callId !== callId || is.outcome !== 'pass' || (is.place ?? 0) > place) return false;
    const { whole, all = [] } = placesOf(state, is, told) ?? {};
    const own = all.find((one) => one.place === is.place);
    if (whole === undefined || !own || own.hiddenBy === 'negation') return false;
    const behind = stepsBehind(whole, own.place);
    const at = behind.findIndex(({ to }) => place < to);
    const between = behind.slice(0, at + 1).filter(({ runs }) => runs !== 'as a pipe that prints');
    return between.length > 0 && between.every(({ runs }) => runs === 'otherwise');
  });
}

/** Checks that began and have no end in the record, the newest first. */
function startedChecks(
  state: RunState,
  runs: readonly Checked[],
  told: Told & Paused,
): Facts['started'] {
  return runs
    .filter(({ why, behind }) => why === 'open' && !behind)
    .map((run) => {
      const { callId, at, startedAt } = run.is;
      const call = state.activities[callId];
      const since = startedAt ?? at;
      return {
        ...{ label: nameOfRun(run), at: since, step: callId },
        ...whereOf(state, run.is),
        ...(call ? onlyCalled(call, told) : {}),
        ...wasLeft(state, callId, told),
        ...lostSight(since, told),
      };
    })
    .sort((a, b) => byTime(b.at, a.at));
}

// ---- Files

/** What a session changed, for sure and perhaps. */
export interface Work extends History {
  /** Files of the project, in the order in which they changed first. */
  sure: FileState[];
  /** Made and removed here, so nothing of them is left. The requests that did it have to say so. */
  passing: FileState[];
  /** Of these only the words of a command tell. */
  perhaps: FileState[];
  /**
   * Those of them that stand among the changed files. Where the record of a command lists what it
   * changed, one that it does not list stands at that step alone.
   */
  named: FileState[];
  /** These changed while another command or session worked here too. */
  shared: FileState[];
  /** Changed files at a later command that lists them, of which another session may be the cause. */
  sharedAgain: FileState[];
  /** The paths of all that this session changed, or of which that is not sure. */
  own: Set<string>;
  /** Outside of the folder of these files, as in `Files`. */
  beyond: NonNullable<Files['outside']>;
  /** That folder, when it is another one of the project than the session took place in. */
  folder: string | undefined;
  /** Commands and tools that may have written more, as the page names them. With a path: that file. */
  unread: Array<
    Pick<UnreadChange, 'what' | 'callId' | 'path' | 'place' | 'at' | 'seq'> & { tool?: true }
  >;
  /** All calls that may have changed files of which nothing tells. */
  unseen: UnseenChange[];
  /** The requests in which one of them ran that names no file. */
  unreadIn: Set<string>;
  /** Of these commands no word names a file that they may have changed, moved or brought back. */
  silent: Array<Work['unread'][number] & { path: string }>;
  /** By the path of a file: the commands that name or list it, and of which nobody knows more. */
  naming: Map<string, string[]>;
  /** Whether the record of a command lists all files that it changed. */
  lists: (callId: string) => boolean;
  fates: Fates;
}

/** So many characters of what a command was given. */
const GIVEN = 80;

/**
 * How a command that may have written is named. Its script or its target says enough. A program alone,
 * as `cp`, says nothing, so its step stands there as it was typed. Where core has no name for it and
 * says "a script", the command does, from the place on where it may write.
 */
function writerOf(
  state: RunState,
  { what, callId, place }: Pick<UnreadChange, 'what' | 'callId' | 'place'>,
  told: Told,
): string {
  const call = state.activities[callId];
  const typed = (call && commandOf(call, told)) || '';
  const inLine = (text: string) => readable(text).replace(/\s+/g, ' ');
  const from = Math.max(0, place);
  if (what.startsWith('a '))
    return cut(inLine(typed.slice(from, from + STEP) || typed || what), GIVEN);
  if (/[./]/.test(what)) return what;
  const { text, more } = stepAt(typed, from);
  // Without a known place it is that step only when there is no other.
  if (!text.includes(what.split(' ')[0] ?? what) || (place < 0 && text !== typed.trim()))
    return what;
  const step = near(inLine(text), hereOf(state));
  if (more || step.length <= GIVEN + 4) return cut(step, GIVEN);
  const [start, end] = endsOf(step, GIVEN, GIVEN / 2);
  return `${start.trimEnd()} … ${end.trimStart()}`;
}

/** Where the programs keep their own files. Copies of projects lie there too. */
const PROGRAMS: ReadonlyArray<[program: string, of: RegExp]> = [
  [
    'claude-code',
    /\/\.claude\/(?:plans|projects|todos)\/|^(?:\/(?:Users|home)\/[^/]+|\/root|~)\/\.claude(?:\.json$|\/(?!worktrees\/))/,
  ],
  [
    'codex',
    /\/\.codex\/(?:memories|sessions)\/|^(?:\/(?:Users|home)\/[^/]+|\/root|~)\/\.codex\/(?!worktrees\/)/,
  ],
];
const programOf = ({ path }: FileState) => PROGRAMS.find(([, of]) => of.test(path))?.[0];

/** So many other working trees are named. */
const TREES = 3;

/** What changed outside of the folder that the page tells of. */
function beyondOf(
  all: readonly FileState[],
  scratch: ReadonlySet<string>,
  { otherOf }: Trees,
): Work['beyond'] {
  const inTree = new Map(
    all.flatMap((file) => {
      const root = scratch.has(file.path) ? undefined : otherOf(file.path);
      return root ? [[file, nameOf(root)]] : [];
    }),
  );
  const files = all.filter((file) => inTree.has(file) || (!file.inferred && !otherOf(file.path)));
  // That a command may have left a log or a note of the agent there nobody has to know.
  const maybe = all.filter((file) => file.inferred && !inTree.has(file) && !scratch.has(file.path));
  const own = PROGRAMS.flatMap(([program]) => {
    const n = files.filter((file) => programOf(file) === program).length;
    return n ? [{ program, files: n }] : [];
  });
  const perhaps = [...inTree.keys()].filter((file) => file.inferred).length;
  const { list: names, left } = most([...new Set(inTree.values())], TREES);
  return {
    files: files.length,
    scratch: files.filter((file) => scratch.has(file.path) && !programOf(file) && !inTree.has(file))
      .length,
    ...(own.length ? { own } : {}),
    ...(inTree.size
      ? { trees: { files: inTree.size - perhaps, perhaps, names, ...(left ? { more: left } : {}) } }
      : {}),
    ...(maybe.length ? { perhaps: maybe.length } : {}),
    paths: [...files, ...maybe].map((file) => file.path),
  };
}

/** What stands between the names in a command. */
const NO_NAME = /[\s'"`=:;,|&()<>/\\]+/;

/** A command as the record has it, for what reads the words of Git. */
export const tellsOf =
  (state: RunState, told: Told): TellsOf =>
  (callId) => {
    const call = state.activities[callId];
    const command = call && commandOf(call, told);
    return command === undefined ? undefined : { command, output: printedText(call) };
  };

export function workOf(state: RunState, told: Told & Paused): Work {
  const scratch = scratchFiles(state);
  const trees = treesOf(state);
  const { root } = trees;
  const isInside = ({ path }: FileState) =>
    !root || isWithinFolder(root, path) || !isAbsolute(path);
  const all = Object.values(state.files).sort((a, b) => byTime(a.firstChangedAt, b.firstChangedAt));
  const kept = all.filter((file) => isInside(file) && !scratch.has(file.path));
  // One that went with its folder is not deleted, though nobody knows where it is.
  const sure = kept
    .filter((file) => !file.inferred)
    .map((file) => {
      if (!wentWithFolder(state, file)) return file;
      const { gone: _, ...rest } = file;
      return rest;
    });
  const { activities, unreadChanges: open = [] } = state;
  const wordsOf = (callId: string) => {
    const call = activities[callId];
    return (call && commandOf(call, told)) ?? '…';
  };
  /** What was cut off can have its name. */
  const isNamed = (callId: string, path: string) =>
    isCut(wordsOf(callId)) || wordsOf(callId).includes(nameOf(path));
  const unread = open
    .filter((one) => !wasSkipped(state, one, told))
    .map((one) => ({ ...one, what: writerOf(state, one, told) }));
  const known = new Set(open.map(({ callId }) => callId));
  // That no code changed is said of all that ran, so there each command counts that may write.
  const noCode = sure.every((file) => kindOf(state, file) === 'text');
  const scripts = scriptsIn(Object.values(state.activities)).withSteps;
  const asked = new Set([state.waiting, ...(state.waits ?? [])].map((wait) => wait?.callId));
  const unseen = unseenChanges(state).filter(({ callId }) => {
    // It did not run without the answer, which can have come only in a pause of the recording.
    const isAsked =
      asked.has(callId) && !lostSight(activities[callId]?.startedAt ?? '', told).paused;
    return !isAsked && !scripts.has(callId);
  });
  const mayHaveWritten = unseen.flatMap(({ what, callId, tool }) => {
    const call = activities[callId];
    if (!call || known.has(callId)) return [];
    // Only its end puts a command among the unread ones, so one that began and has none counts here.
    const goesOn = call.seqCompleted === undefined && !onlyCalled(call, told).called;
    if (!tool && !noCode && !goesOn) return [];
    const [at, seq] = [call.endedAt ?? call.startedAt, call.seqCompleted ?? call.seqCalled];
    // At which place it stands is not known.
    const name = writerOf(state, { what, callId, place: -1 }, told);
    return [{ what: name, callId, at, seq, place: 0, ...(tool ? { tool } : {}) }];
  });
  let words: Set<string> | undefined;
  /** Git may have brought back a file of a folder that was moved, and no command names that file. */
  const isOld = ({ path, lastCallId }: FileState) => {
    const command = wordsOf(lastCallId);
    const names = pathIn(state, path).split('/');
    if (isNamed(lastCallId, path) || /[*?$`]/.test(command)) return false;
    if (names.some((name) => command.includes(name))) return false;
    words ??= new Set(Object.keys(state.activities).flatMap((id) => wordsOf(id).split(NO_NAME)));
    return !words.has(nameOf(path));
  };
  const perhaps = kept.filter((file) => file.inferred && !file.shared && !isOld(file));
  const itsLast = ({
    path,
    lastCallId,
    lastChangedAt,
    lastChangeSeq,
    lastChangePlace,
  }: FileState) => {
    const one = { callId: lastCallId, path, place: lastChangePlace ?? 0 };
    const what = writerOf(state, { ...one, what: 'a command' }, told);
    return { ...one, what, at: lastChangedAt, seq: lastChangeSeq };
  };
  const history = historyOf(state);
  const byGit = (files: readonly FileState[]) =>
    putBack(state, files, unread, tellsOf(state, told));
  const fates = fatesOf(state, sure, byGit);
  const counted = (file: FileState) => {
    const list = history.changes.get(pathIn(state, file.path)) ?? [];
    const recorded = asRecorded(state, file, list, fates.takers(file));
    // A command that names it too may have changed more of its lines, but not the one that may have
    // put it back.
    const by = fates.back.get(file.path)?.step;
    const isMore = naming.get(pathIn(state, file.path))?.some((callId) => callId !== by);
    return isMore ? { ...recorded, linesUnknown: true as const } : recorded;
  };
  const passing = all.filter((file) => {
    const { gone, ...before } = file;
    const isGone = file.made && gone && !file.inferred && isInside(file);
    return isGone && groupOf(state, before) !== 'scratch';
  });
  const isBack = byGit(passing);
  const naming = new Map<string, string[]>();
  const names = (callId: string, path: string) => {
    const by = naming.get(pathIn(state, path)) ?? [];
    naming.set(pathIn(state, path), by);
    by.push(callId);
  };
  const mine = new Map(sure.map((file) => [pathIn(state, file.path), file]));
  const sharedAgain = new Map<string, FileState>();
  for (const { callId, besides = [], endedAt, seqCompleted } of Object.values(state.activities))
    for (const path of besides) {
      names(callId, path);
      const file = mine.get(pathIn(state, path));
      if (!file || !endedAt || endedAt < file.lastChangedAt) continue;
      const { lastChangePlace: _, ...rest } = file;
      const last = { lastCallId: callId, lastChangedAt: endedAt, lastChangeSeq: seqCompleted ?? 0 };
      sharedAgain.set(file.path, { ...rest, ...last });
    }
  const seqOf = (callId = '') => activities[callId]?.seqCompleted ?? 0;
  const commits = (state.git.made ?? state.git.commits).map(({ callId }) => seqOf(callId));
  /** Git found the file as a commit has it, so a command that puts it back left it as it was. */
  const isHeld = (one: (typeof unread)[number], path: string) => {
    const its = history.changes.get(pathIn(state, path)) ?? [];
    const before = its.map(({ callId }) => seqOf(callId));
    const last = Math.max(0, ...before.filter((seq) => seq < one.seq));
    const isCommitted = commits.some((seq) => seq >= last && seq <= one.seq);
    return (!last || isCommitted) && onlyDrops(state, one, tellsOf(state, told));
  };
  const listsAll = listsAllIn(state);
  /** Whether a command that names a file and does not list it left it as it was. */
  const lists = (callId: string) => listsAll(state.activities[callId]);
  for (const one of unread) {
    const { path, callId } = one;
    if (path === undefined || lists(callId) || !isNamed(callId, path)) continue;
    if (!isHeld(one, path)) names(callId, path);
  }
  const mayWrite: Work['unread'] = [...unread, ...mayHaveWritten];
  return {
    sure: sure.map(counted),
    passing: passing.filter(({ path }) => !isBack.has(path)).map(counted),
    own: new Set(kept.map((file) => pathIn(state, file.path))),
    perhaps,
    named: perhaps.filter(({ lastCallId }) => !lists(lastCallId)),
    shared: kept.filter((file) => file.shared),
    sharedAgain: [...sharedAgain.values()],
    beyond: beyondOf(
      all.filter((file) => !isInside(file)),
      scratch,
      trees,
    ),
    folder: trees.isOther ? root : undefined,
    unread: mayWrite,
    unseen,
    unreadIn: new Set(
      mayWrite.flatMap(({ path, callId }) =>
        path ? [] : [state.activities[callId]?.turnId ?? NO_TURN],
      ),
    ),
    silent: [...unread, ...perhaps.map(itsLast)].flatMap(({ path, ...one }) =>
      path && !isNamed(one.callId, path) ? [{ ...one, path }] : [],
    ),
    naming,
    lists,
    fates,
    ...history,
  };
}

type Fated = Counted & { made?: boolean; gone?: boolean; back?: PutBack | undefined };
/** With a file that may be gone all its lines may be. */
const isFloor = (file: Fated) =>
  Boolean(file.linesUnknown || file.linesRemovedUnknown || file.back?.mayGo);
/** Of a file that is new here the lines count as it stands now, of others those of each change. */
export const linesOf = (file: Fated) => ({
  ...(file.made && !file.gone && !isFloor(file)
    ? { added: Math.max(0, file.linesAdded - file.linesRemoved), removed: 0 }
    : { added: file.linesAdded, removed: file.linesRemoved }),
  ...(isFloor(file) ? { least: true as const } : {}),
});

export function sumOf(
  files: ReadonlyArray<{
    made?: boolean;
    gone?: boolean;
    back?: PutBack | undefined;
    added: number;
    removed: number;
    least?: true;
    changes: number;
  }>,
  perhaps: number,
): FileSum {
  const mayGo = files.filter((one) => one.back?.mayGo).length;
  const back = files.filter((one) => one.back).length - mayGo;
  const lost = files.filter((one) => one.back?.lost).length - mayGo;
  return {
    files: files.length,
    made: files.filter((one) => one.made && !one.gone).length,
    gone: files.filter((one) => one.gone || one.back?.gone).length,
    ...(back ? { back } : {}),
    ...(lost ? { lost } : {}),
    ...(mayGo ? { mayGo } : {}),
    perhaps,
    added: files.reduce((sum, one) => sum + one.added, 0),
    removed: files.reduce((sum, one) => sum + one.removed, 0),
    ...(files.some((one) => one.least) ? { least: true as const } : {}),
    ...(files.some(isAddedUp) ? { changes: files.reduce((sum, one) => sum + one.changes, 0) } : {}),
  };
}

const kindOf = (state: RunState, file: FileState) =>
  groupOf(state, file) === 'document' ? ('text' as const) : ('code' as const);

/** The state keeps so many pieces of the last change of a file. */
const PIECES = 20;

/**
 * The lines of the last change that was more than a move. The state keeps those of an earlier one
 * when the last came without lines, so their number has to be the one that the last change has.
 */
function lastLines(
  { lastHunks: hunks = [], lastCallId }: FileState,
  changes: readonly Listed[],
): Pick<ChangedFile, 'hunks' | 'left'> {
  if (changes.at(-1)?.callId !== lastCallId) return {};
  const last = changes.findLast((one) => !hasOnlyMoved(one))?.change;
  if (!last) return { hunks: [] };
  if (!hunks.length || last.linesUnknown) return {};
  const lines = hunks.flatMap((hunk) => hunk.lines);
  const missing = (sign: '+' | '-', of: number) =>
    of - lines.filter((one) => one[0] === sign).length;
  const removed = last.linesRemovedUnknown ? 0 : missing('-', last.linesRemoved);
  const rest = [missing('+', last.linesAdded), removed];
  if (rest.every((n) => n === 0)) return { hunks };
  const isCut = hunks.length === PIECES && rest.every((n) => n >= 0);
  return isCut ? { hunks, left: 1 } : {};
}

/** What a file says of the run after which it changed. */
type Late = Pick<ChangedFile, 'late' | 'lateAgain' | 'lateApart' | 'lateWhere' | 'lateRuns'>;

export function changedFile(
  state: RunState,
  file: FileState,
  work: Pick<Work, 'changes' | 'from' | 'fates'>,
  late?: Late,
): ChangedFile {
  const call = state.activities[file.lastCallId];
  const raw = call?.eventIds.at(-1);
  const path = pathIn(state, file.path);
  const changes = work.changes.get(path) ?? [];
  // A new file has no earlier place, and one that another file replaced did not come from there.
  const from = file.kinds.includes('move') && !file.made ? work.from.get(path) : undefined;
  const back = work.fates.back.get(file.path);
  const isSecret = isSensitivePath(file.path);
  const lines = isSecret ? {} : lastLines(file, changes);
  const isMade = file.made && !file.gone;
  // The agent wrote it itself. What a command makes need not stand in the record of that command.
  const isWritten = call?.input.kind === 'fileWrite' || call?.input.kind === 'fileEdit';
  return {
    path,
    at: file.lastChangedAt,
    kind: kindOf(state, file),
    step: file.lastCallId,
    ...(raw ? { raw } : {}),
    ...(isMade ? { made: true } : {}),
    ...(file.gone || back?.gone ? { gone: true } : {}),
    ...(back ? { back: back.step } : {}),
    ...(back?.lost ? { lost: true } : {}),
    ...(back?.mayGo ? { mayGo: true } : {}),
    ...(from ? { from } : {}),
    ...linesOf({ ...file, back }),
    changes: timesChanged(changes, file.changeCount),
    ...late,
    ...(file.userModifiedBefore ? { yours: true } : {}),
    ...(isSecret ? { withheld: true } : {}),
    ...(isMade && isWritten && raw && !isSecret && !lines.hunks ? { inRecord: true } : {}),
    ...lines,
  };
}

/** Commands and tools that may have written files that nobody listed, each once. */
export function writers(list: Work['unread']): Wrote[] {
  const out = new Map<string, Wrote>();
  for (const { what, callId, path, tool } of list) {
    if (path !== undefined) continue;
    const times = (out.get(what)?.times ?? 0) + 1;
    out.set(what, { what, times, step: callId, ...(tool ? { tool } : {}) });
  }
  return [...out.values()];
}

// ---- What came after a run

/** The limits of one answer, in entries. */
export interface Size {
  /** Checks, and characters of their commands together. */
  runs: number;
  commands: number;
  /** Entries of each list that has no limit of its own. */
  list: number;
}

function cameAfter(
  state: RunState,
  run: Checked,
  work: Work,
  around: Around,
  others: ReturnType<typeof theirsOf>,
  size: Size,
): After {
  const { is, why, counts } = run;
  // Nothing changed after a run that perhaps never was one.
  if (gotNoTurn(run)) return { changed: [], perhaps: [], wrote: [], others: [], pauses: 0 };
  const { pauses = [], perhapsPaused = [] } = around;
  // Nobody knows how far a command came that was interrupted, unless this check printed its numbers.
  const isCutShort = !counts && (why === 'broken' || why === 'maybe-refused');
  // Where nobody knows which step failed, the run is all of the command, and none came later.
  const ends = run.among || isCutShort ? Number.POSITIVE_INFINITY : (is.place ?? 0);
  const later = work.sure.filter((file) => !beganAfter(is, file));
  const isLater = (one: Work['unread'][number]) =>
    one.callId === is.callId
      ? one.place > ends
      : one.at > is.at || (one.at === is.at && one.seq > is.seq);
  const unread = work.unread.filter(isLater);
  const quiet = new Set(work.silent.map(({ callId, path }) => `${callId} ${path}`));
  const isQuiet = (callId: string, path: string) => quiet.has(`${callId} ${path}`);
  const told = new Set(
    unread.flatMap(({ callId, path }) => (path && !isQuiet(callId, path) ? [path] : [])),
  );
  // Of a command that does not name the file only that is said, that it may have written.
  const writing = new Set(unread.flatMap(({ path, callId }) => (path ? [] : [callId])));
  const silent = new Map(
    work.silent
      .filter((one) => isLater(one) && !writing.has(one.callId))
      .map(({ path: _, ...one }) => [one.callId, one]),
  );
  const guessed = most(
    [
      ...work.sure.filter((file) => told.has(file.path) && beganAfter(is, file)),
      ...work.perhaps.filter(
        (file) =>
          (told.has(file.path) || !(beganAfter(is, file) || isQuiet(file.lastCallId, file.path))) &&
          !(isCutShort && file.lastCallId === is.callId),
      ),
    ],
    size.list,
  );
  const isShown = new Set(later.map(({ path }) => path));
  const shared = most(
    [...work.shared, ...work.sharedAgain].filter(
      (file) => !beganAfter(is, file) && !isShown.has(file.path),
    ),
    size.list,
  );
  // Code first, because a text says nothing against the run. Then in their order again.
  const kinds = new Map(later.map((file) => [file, kindOf(state, file)]));
  const changed = most(
    [
      ...later.filter((file) => kinds.get(file) === 'code'),
      ...later.filter((file) => kinds.get(file) !== 'code'),
    ],
    size.list,
  );
  const shown = new Set(changed.list);
  const wrote = most(writers([...unread, ...silent.values()]), size.list);
  const theirs = others(size.list, (one) => one.at > (is.startedAt ?? is.at));
  return {
    changed: later
      .filter((file) => shown.has(file))
      .map((file) => ({
        path: pathIn(state, file.path),
        at: file.lastChangedAt,
        kind: kinds.get(file) ?? 'code',
        ...(file.gone ? { gone: true as const } : {}),
        ...(work.fates.back.has(file.path) ? { back: true as const } : {}),
        ...(work.fates.back.get(file.path)?.lost ? { lost: true as const } : {}),
        ...(work.fates.back.get(file.path)?.mayGo ? { mayGo: true as const } : {}),
      })),
    ...(changed.left ? { more: changed.left } : {}),
    perhaps: guessed.list.map((file) => pathIn(state, file.path)),
    ...(shared.list.length ? { shared: shared.list.map((file) => pathIn(state, file.path)) } : {}),
    wrote: wrote.list,
    others: theirs.list,
    ...(theirs.sum ? { otherSum: theirs.sum } : {}),
    ...lessOf({
      perhaps: guessed.left,
      shared: shared.left,
      wrote: wrote.left,
      others: theirs.left,
    }),
    pauses: [...pauses, ...perhapsPaused].filter((one) => one.to > is.at).length,
  };
}

type Named = Pick<ShortRun, 'check' | 'where'>;

/** The folder of a run, when its name alone could mean another one of these too. */
export const folderAmong = (
  runs: readonly Named[],
  { check, where }: Named,
): RunFolder | undefined =>
  runs.filter((one) => one.check === check).length > 1
    ? (where ?? { name: '', inside: true })
    : undefined;

/**
 * The check after whose last run with a result each file changed: the first one in the order of the
 * page, which names the same files at that run.
 */
export function lateFiles(
  state: RunState,
  list: readonly LastRun[],
  { sure }: Work,
  all: readonly Checked[],
): Map<string, Late> {
  const late = new Map<string, Late>();
  const apart = all
    .filter(({ is }) => standsApart(is))
    .map((run) => ({ check: nameOfRun(run), ...whereOf(state, run.is) }));
  const runs = list.map((one) => ({
    ...one,
    check: nameOfRun(one.run),
    ...whereOf(state, one.run.is),
  }));
  for (const one of runs) {
    if (gotNoTurn(one.run)) continue;
    const elsewhere = apart.filter(({ where }) => where?.name !== one.where?.name);
    const lateWhere = folderAmong([...runs, ...elsewhere], one);
    for (const file of sure)
      if (!late.has(file.path) && !beganAfter(one.run.is, file)) {
        const hadResult =
          hasResult(one.run) || isTestsOnly(one.run) || one.run.why === 'failure-shared';
        late.set(file.path, {
          late: one.check,
          ...(hadResult && (one.tries.length || one.open) ? { lateAgain: true } : {}),
          ...(one.apart ? { lateApart: true } : {}),
          ...(lateWhere ? { lateWhere } : {}),
        });
      }
  }
  return late;
}

/** The runs of a session with what came after them. Runs with the same later changes share those. */
export function runFacts(
  state: RunState,
  runs: readonly Checked[],
  last: readonly LastRun[],
  work: Work,
  around: Around,
  size: Size,
): Pick<Facts, 'runs' | 'more' | 'after' | 'started'> {
  const shown = most(last, size.runs);
  const after: After[] = [];
  const places = new Map<string, number>();
  const others = theirsOf(around.others ?? [], work.own);
  const placeOf = (run: Checked) => {
    const came = cameAfter(state, run, work, around, others, size);
    const key = JSON.stringify(came);
    const place = places.get(key) ?? after.push(came) - 1;
    places.set(key, place);
    return place;
  };
  let free = size.commands;
  const list = shown.list.map((one): Run => {
    const whole = wholeRun(state, one, around, Math.max(SHORT, free));
    free -= whole.command.length + (whole.rerun?.command.length ?? 0);
    return { ...whole, after: placeOf(one.run) };
  });
  return { runs: list, more: shown.left, after, started: startedChecks(state, runs, around) };
}
