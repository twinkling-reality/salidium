import type { After, Counts, Facts, Run, RunFolder, ShortRun, Why } from '@salidium/protocol';
import { commandWrites } from '../shell/commandWrites.ts';
import { openStashesOf } from '../state/aside.ts';
import type { Activity, RunState, Verification } from '../state/runState.ts';
import { unnamedWriters } from '../verification/classifyCommand.ts';
import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import { beganAfter, closes, compareRuns, standsApart } from '../verification/judgeRuns.ts';
import { planCommand } from '../verification/planCommand.ts';
import { essenceOf, familyOf } from '../verification/sameCheck.ts';
import { cut, visible } from './answerText.ts';
import { inBackground, mayBeRefused, onlyCalled, stoppedIn, wasLeft } from './background.ts';
import {
  type Around,
  byTime,
  commandOf,
  isRefused,
  kindOf,
  type Late,
  nameOf,
  printedText,
  runsForWords,
  type Size,
  stepAt,
  type Work,
  writers,
} from './filesOf.ts';
import { lostSight, type Paused, pausedAfter } from './pauses.ts';
import { gotNoTurn } from './runGroups.ts';
import { lessOf, most } from './size.ts';
import { theirsOf } from './theirs.ts';
import { isCut, isWhole, keptOf, lastPrinted, readable, type Told } from './told.ts';
import { pathIn } from './trees.ts';

// Runs of checks, built from the fields that the judge records on Verification.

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

/** Whether nothing of a call's output was kept. */
function keptNothing(call: Activity | undefined): boolean {
  const { text, withheld } = keptOf(printedText(call));
  return withheld === true && !text.trim();
}

const isContrary = ({ caveats }: Verification) => caveats.includes('source-conflict');
/** The judge says that the command failed, and that he cannot say whether this check did. */
const isUnowned = ({ outcome, caveats }: Verification) =>
  outcome === 'unknown' && caveats.includes('failure-not-attributed');

/** The settings that a command gets in front of its program, as `CI=1`. */
const SETTINGS = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"'])*\s+)+(?=\S)/;
/** A check without them. They do not say what was checked. */
export const withoutSettings = (check: string): string => check.replace(SETTINGS, '');

/** What a check is called on the page. Some name a hundred files, or have a long list of settings. */
const named = (check: string) => cut(check.length > 200 ? withoutSettings(check) : check, 200);
const nameOfRun = ({ is }: Checked): string => named(is.check ?? is.command);

function whyOf(is: Verification, call: Activity | undefined, told: Told, counts?: Counts): Why {
  // Two records that contradict each other leave no result, and nothing broke the run off.
  if (isContrary(is)) return 'unread';
  if (call && mayBeRefused(call, told)) return 'maybe-refused';
  const why = WHY.find(([caveat]) => is.caveats.includes(caveat))?.[1];
  // One that printed its numbers has more to show than that it goes on.
  if (why && !(why === 'open' && counts)) return why;
  return keptNothing(call) ? 'withheld' : 'unread';
}

export function allRuns(state: RunState, told: Told): Checked[] {
  const stopped = stoppedIn(state);
  return state.verifications.flatMap((known): Checked[] => {
    const call = state.activities[known.callId];
    if (call && isRefused(call)) return [];
    // Calls of one message are written down together, and each begins when the one before it ended.
    const is =
      call?.beganAt && call.beganAt !== known.startedAt
        ? { ...known, startedAt: call.beganAt, startSeq: undefined }
        : known;
    const kinds = (['passed', 'failed', 'skipped'] as const).filter((kind) => is.counts?.[kind]);
    const counts = kinds.length
      ? (Object.fromEntries(kinds.map((kind) => [kind, is.counts?.[kind]])) as Counts)
      : undefined;
    const isFailed = is.outcome === 'fail' || isUnowned(is);
    const end = isFailed ? 'failed' : is.outcome === 'unknown' ? 'unknown' : 'passed';
    const others = is.others ?? [];
    const checks = others.flatMap(({ check }) => (check ? [named(check)] : []));
    // Where a failure was only printed, the reason of the run says so.
    const isOther =
      (is.step === true && !is.caveats.includes('failure-shared')) ||
      (isUnowned(is) && checks.length === 0);
    const shared = isOther || checks.length > 0 ? { among: { checks, step: isOther } } : {};
    const broke =
      !shared.among && (is.broke || is.outcome === 'partial')
        ? { broke: is.broke ?? ('command' as const) }
        : {};
    return [
      {
        is,
        end,
        ...(counts ? { counts } : {}),
        ...(end === 'unknown'
          ? { why: stopped.has(is.callId) ? 'broken' : whyOf(is, call, told, counts) }
          : {}),
        ...shared,
        ...broke,
      },
    ];
  });
}

/** The checks in a command, whether they ran or not. */
function checksIn({ cwd }: RunState, { input, reading }: Activity) {
  if (input.kind !== 'command') return [];
  const checks = reading?.checks ?? planCommand(input.command, input.cwd ?? cwd).checks;
  return checks.filter(({ script }) => !script);
}

/** The first of them. */
export const checkIn = (state: RunState, call: Activity): string | undefined =>
  checksIn(state, call)[0]?.check;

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

/** Where another step of the command may have failed, all of it stands there and has to run again. */
const isShared = ({ among, broke, why }: Checked) =>
  among !== undefined || broke === 'command' || why === 'missing';

/** So many names of other checks stand at a run. The rest is counted. */
const NAMED = 3;
/** So many characters of a command stand at a step, at an earlier request and in a row. */
const SHORT = 300;
/** A path that a shell takes as it stands. */
const PLAIN_PATH = /^[\w@%+=:,./-]+$/;
/** Files that nobody misses when checking whether a prefix does work. */
const FOR_NOW = /^\/(?:private\/)?(?:tmp|var\/folders)\//;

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

/** The words of a check from its recorded span in `Verification.piece`. */
function shownPiece(whole: string, { piece, check = '' }: Verification): string {
  if (!piece) return whole;
  if (piece.from >= whole.length) return `${check}…`;
  // A loop gave the check its name, as in `npm run $s`.
  if (piece.to === piece.from) return check;
  const text = whole.slice(piece.from, piece.to);
  return hasBalancedBrackets(text) ? text : whole;
}

const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
function hasBalancedBrackets(piece: string): boolean {
  const open: string[] = [];
  for (const mark of piece.replace(QUOTED, '""').match(/[(){}]/g) ?? [])
    if (mark === '(' || mark === '{') open.push(mark === '(' ? ')' : '}');
    else if (open.pop() !== mark) return false;
  return !open.length;
}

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
    ...shownCommand(isShared(one) ? whole : shownPiece(whole, is), longest),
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

/** Whether a command prefix does work outside of its checks (writes, scripts, unknown programs, or substitutions). */
function prefixDoesWork(
  whole: string,
  checks: ReadonlyArray<{ place: number; to?: number | undefined }>,
  to: number,
  from: string | undefined,
): boolean {
  let without = '';
  let pos = 0;
  for (const check of checks) {
    if (check.place >= to) break;
    if (check.place > pos) without += whole.slice(pos, check.place);
    without += 'echo ';
    const end = Math.min(to, check.to ?? check.place);
    pos = Math.max(pos, end);
  }
  if (pos < to) without += whole.slice(pos, to);
  const writes = commandWrites(without, from);
  if (
    writes.files.some(({ path }) => !FOR_NOW.test(path)) ||
    unnamedWriters(without, from, writes).length > 0 ||
    runsForWords(without)
  )
    return true;
  const open: string[] = [];
  for (const mark of without.replace(QUOTED, '""').match(/[(){}]/g) ?? [])
    if (mark === '(' || mark === '{') open.push(mark === '(' ? ')' : '}');
    else if (open.at(-1) === mark) open.pop();
  const plan = planCommand(`${without}\n:${open.toReversed().join('')}`, from);
  if (plan.damaged || plan.works.some((work) => Boolean(work.git || work.files?.length)))
    return true;
  // Reject non-check steps before `to` that print external text (like `cat .env` or `curl`).
  const hasOtherStep = (node: typeof plan.body): boolean => {
    if (node.is === 'step') return node.check === undefined && node.tells === 'text';
    if (node.is === 'list') return node.items.some(({ plan: item }) => hasOtherStep(item));
    if (node.is === 'pipe') return node.parts.some(hasOtherStep);
    if (node.is === 'shell' || node.is === 'call' || node.is === 'not')
      return hasOtherStep(node.body);
    if (node.is === 'if')
      return (
        node.arms.some((arm) => hasOtherStep(arm.test) || hasOtherStep(arm.body)) ||
        (node.other !== undefined && hasOtherStep(node.other))
      );
    if (node.is === 'loop')
      return (node.test !== undefined && hasOtherStep(node.test)) || hasOtherStep(node.body);
    if (node.is === 'case') return node.arms.some(hasOtherStep);
    return false;
  };
  return hasOtherStep(plan.body);
}

/** Format the rerun command relative to `cwd`, honoring `/private/tmp` as `/tmp`. */
function withFolder(cwd: string, from: string | undefined, text: string, longest: number) {
  const folder = from && cwd ? pathIn({ cwd }, from) : '';
  if (folder && !PLAIN_PATH.test(folder)) return undefined;
  const command = folder ? `cd ${folder} && ${text}` : text;
  if (command.length > longest || visible(command) !== command) return undefined;
  return command;
}

/** Programs that only print what a pipe gives them, and steps that always end well. */
const ONLY_PRINTS = /^&?\s*(?:cat|head|sed|tail|tee)(?=\s|$)/;
const ENDS_WELL = /^(?:(?:echo|printf|true|:)(?=[\s)}]|$)|#|(?:(?:done|fi|esac)\b|[\s)}])*$)/;
const GOES_ON =
  /<<|`|(?<![&<>|])&(?![&>])|(?:^|[;&|({\n])\s*(?:if|for|while|until|case|select|function)\s/;

const standsAlone = (piece: string) =>
  !GOES_ON.test(piece.replace(QUOTED, '""')) && hasBalancedBrackets(piece);

/** Extends a check's end offset safely over trailing printing pipes/echoes. */
function safeEnd(
  whole: string,
  start: number,
  end: number | undefined,
  from: string | undefined,
  longest: number,
) {
  const candidates: number[] = [];
  if (end !== undefined && end <= longest) candidates.push(end);
  let at = start;
  let prevAfter = start;
  for (let steps = 0; steps < 40 && at < whole.length && at <= longest; steps += 1) {
    const step = stepAt(whole, at);
    if (!step.text) break;
    const nextJoint = whole.indexOf(step.text, at);
    if (nextJoint < 0) break;
    const after = nextJoint + step.text.length;
    if (after <= at || after > longest) break;
    const trimmed = whole.slice(0, after).trim();
    const record = () => {
      if (standsAlone(trimmed)) {
        candidates.push(after);
        return;
      }
      // Include closing `)` / `}` right after this step so `(cd api && go test ./...)` balances.
      let close = after;
      while (close < whole.length && close <= longest && /[ \t)}]/.test(whole[close] ?? '')) {
        close += 1;
        if (standsAlone(whole.slice(0, close).trim())) {
          candidates.push(close);
          break;
        }
      }
    };
    if (at === start) {
      record();
    } else {
      const sep = whole.slice(prevAfter, nextJoint);
      const isPipe = sep.includes('|') && !sep.includes('||') && ONLY_PRINTS.test(step.text);
      const writes = commandWrites(step.text, from);
      const clean =
        ENDS_WELL.test(step.text) &&
        !writes.files.some(({ path }) => !FOR_NOW.test(path)) &&
        !unnamedWriters(step.text, from, writes).length &&
        !runsForWords(step.text);
      if (isPipe || clean) record();
      else break;
    }
    const next = whole.slice(after).search(/[^\s;|&\n]/);
    if (next < 0) {
      if (standsAlone(whole.trim()) && whole.length <= longest) candidates.push(whole.length);
      break;
    }
    prevAfter = after;
    const nextAt = after + next;
    if (nextAt <= at) break;
    at = nextAt;
  }
  return candidates.map((pos) => whole.slice(0, pos).trim()).find(standsAlone);
}

/**
 * What runs a check again from the folder of the session, using the judge's recorded `piece` and
 * falling back to `planCommand` when other steps stand around it.
 */
function rerunOf(state: RunState, run: Checked, told: Told, longest: number): Pick<Run, 'rerun'> {
  const { is } = run;
  if (is.method === 'design' || run.why === 'withheld') return {};
  const call = state.activities[is.callId];
  const whole = call && commandOf(call, told);
  if (call?.input.kind !== 'command' || whole === undefined || isCut(whole)) return {};
  const from = call.input.cwd ?? state.cwd;
  const shown = shownPiece(whole, is).trim();
  const plan = planCommand(whole, from);
  if (plan.damaged) return {};
  const own = is.place ?? 0;
  const isOpen = run.among !== undefined || run.why === 'missing';
  const others = isOpen ? plan.checks.filter(({ place }) => place > own) : [];
  const lasts = [
    { place: own, end: is.piece?.to },
    ...others.map((one) => ({ place: one.place, end: one.to })),
  ];
  const last = lasts.findLast(
    ({ place }) => place < longest && !prefixDoesWork(whole, plan.checks, place, from),
  );
  const text = last && safeEnd(whole, last.place, last.end, from, longest);
  if (text === undefined || !isWhole(text)) return {};
  const command = withFolder(state.cwd, from, text, longest);
  if (!command) return {};
  const isEntire = text === whole.trim() && text !== shown;
  return { rerun: { command, ...(isEntire ? { entire: true } : {}) } };
}

/** Where a run took place, when that was not the folder of the session. */
export function whereOf(
  { cwd }: RunState,
  { folder }: Pick<Verification, 'folder'>,
): Pick<Run, 'where'> {
  if (folder === undefined) return {};
  if (folder === null) return { where: { name: '', inside: false } };
  if (!cwd || !isWithinFolder(cwd, folder))
    return { where: { name: nameOf(folder), inside: false } };
  const name = pathBelow(cwd, folder);
  return name ? { where: { name, inside: true } } : {};
}

/** Where all of a command began, when that was not the folder of the session. */
function beganIn(state: RunState, { is }: Checked): Pick<Run, 'began'> {
  const call = state.activities[is.callId];
  const from = call?.input.kind === 'command' ? (call.input.cwd ?? state.cwd) : undefined;
  const { where } = from ? whereOf(state, { folder: from }) : {};
  return where ? { began: where } : {};
}

function wholeRun(
  state: RunState,
  { run, ...beside }: LastRun,
  told: Told & Paused,
  longest: number,
): Omit<Run, 'after'> {
  const { is, end } = run;
  const raw = state.activities[is.callId]?.eventIds.at(-1);
  // Read `is.printed` for every run that did not pass (failed, unknown, or partial).
  let printed: Pick<Run, 'printed'> = {};
  if (end !== 'passed' || is.outcome === 'partial') {
    const { withheld } = keptOf(printedText(state.activities[is.callId]));
    const fallback =
      end === 'failed'
        ? {
            text: is.failureExcerpt ?? '',
            cut: is.failureExcerpt?.length === 800,
            mixed: undefined,
          }
        : undefined;
    const saved = is.printed ?? fallback;
    if (saved) {
      const fromTold = told.outputs?.get(is.id) ?? {
        ...lastPrinted(keptOf(saved.text).text, false),
        ...(saved.cut ? { tail: true as const } : {}),
      };
      if (fromTold.text.trim() || withheld) {
        printed = {
          printed: {
            ...fromTold,
            more: saved.mixed === true,
            ...(withheld ? { withheld } : {}),
          },
        };
      }
    } else if (withheld) {
      printed = { printed: { text: '', more: false, withheld } };
    }
  }
  return {
    ...shortRun(state, run, told, { ...beside, longest }),
    ...(isShared(run) ? beganIn(state, run) : {}),
    step: is.callId,
    ...(raw ? { raw } : {}),
    ...rerunOf(state, run, told, longest),
    ...printed,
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

function cameAfter(
  state: RunState,
  run: Checked,
  work: Work,
  around: Around,
  others: ReturnType<typeof theirsOf>,
  size: Size,
  bg: ReturnType<typeof inBackground>,
  openStashes: ReturnType<typeof openStashesOf>,
): After {
  const { is, why, counts } = run;
  // Nothing changed after a run that perhaps never was one.
  if (gotNoTurn(run)) return { changed: [], perhaps: [], wrote: [], others: [], pauses: 0 };
  const { pauses = [], perhapsPaused = [], gaps = [] } = around;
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
  // Include programs from `is.behind` that ran after a non-failing check and are not already in `unread`.
  const behindPrograms =
    run.end !== 'failed' && !run.among && !isCutShort
      ? (is.behind ?? []).filter(() => !writing.has(is.callId))
      : [];
  const behindWriters: Work['unread'] = behindPrograms.map((what, idx) => ({
    what,
    callId: is.callId,
    place: (is.place ?? 0) + idx + 1,
    at: is.at,
    seq: is.seq,
  }));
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
  const wrote = most(writers([...unread, ...silent.values(), ...behindWriters]), size.list);
  const theirs = others(size.list, (one) => one.at > (is.startedAt ?? is.at));
  const pauseCount = [...pauses, ...perhapsPaused].filter(
    (one) => one.to > (is.startedAt ?? is.at),
  ).length;
  const hasActivePause = pausedAfter(is.startedAt ?? is.at, around) !== undefined;
  const hasGap = gaps.some(({ to }) => to === null || to > (is.startedAt ?? is.at));
  const hasBackground =
    bg.helpers.length > 0 || bg.commands.some(({ callId }) => callId !== is.callId);
  const hasOpenStash = openStashes.some(({ at }) => at >= (is.startedAt ?? is.at));
  const hasBehind = Boolean(is.behind?.length);
  const hasPassingAfter = work.passing.some((file) => !beganAfter(is, file));
  const isHeld =
    why !== 'open' &&
    changed.list.length === 0 &&
    changed.left === 0 &&
    guessed.list.length === 0 &&
    guessed.left === 0 &&
    shared.list.length === 0 &&
    shared.left === 0 &&
    wrote.list.length === 0 &&
    wrote.left === 0 &&
    theirs.list.length === 0 &&
    theirs.left === 0 &&
    !around.uncompared &&
    !hasBehind &&
    !hasPassingAfter &&
    !hasBackground &&
    !hasOpenStash &&
    pauseCount === 0 &&
    !hasActivePause &&
    !hasGap;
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
    pauses: pauseCount,
    ...(isHeld ? { held: 'record' as const } : {}),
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
  const bg = inBackground(state, around);
  const openStashes = openStashesOf(state);
  const placeOf = (run: Checked) => {
    const came = cameAfter(state, run, work, around, others, size, bg, openStashes);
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
