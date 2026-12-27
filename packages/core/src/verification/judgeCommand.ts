import type { CommandChanges, ExitStatus } from '@salidium/protocol';
import { createRedactor } from '../redaction/redactText.ts';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import { type Joint, TEMPORARY } from '../shell/readShell.ts';
import type { Activity, VerificationOutcome } from '../state/runState.ts';
import { isDirect, type PlannedCheck } from './checkTable.ts';
import { complaintsIn } from './complaints.ts';
import {
  type Conclusion,
  concludeChecks,
  type Ending,
  type Failures,
  NOBODY,
  type Open,
  type OpenWork,
} from './concludeChecks.ts';
import { resolveFolder } from './folders.ts';
import {
  absentProgram,
  notBegun,
  parseRunnerSummaries,
  type RunnerSummary,
  ranNothing,
  stripAnsi,
} from './parseRunnerOutput.ts';
import { type CommandPlan, type Plan, planCommand } from './planCommand.ts';
import { ANYWHERE, type Hider, type Places, stepsIn } from './recordedLines.ts';
import { belowFailedMake, hidesItsEnd, onlySays, scriptTextOf } from './scriptText.ts';
import { hasFailures, letsNoneThrough, saysItBroke } from './whoPrinted.ts';
import { type Printed, placeOf, printedBy } from './whoseResult.ts';

/*
 * One judgment of a command: how each of its checks went.
 *
 * "Passed" and "failed" only when it was so in every way in which the command can have gone. In all
 * other cases the end is 'unknown' with one reason, and the numbers that were printed stay.
 *
 * It takes five steps: what the record says of the end; the walk through the command with that end
 * (concludeChecks.ts); which check printed which result (whoseResult.ts); the walk once more, with
 * what the checks said; and then a row for each check, or one for several when one of them failed
 * and nobody knows which.
 */

/** Why the record does not tell how a check ended. The page has one sentence for each. */
export const REASONS = [
  /** It ran and had nothing to check. */
  'no-tests-ran',
  /**
   * There is no such script, program or project. With `port-in-use` beside it, its address was
   * taken, and with `not-reached` the command did not come to it.
   */
  'not-started',
  /** A program that it needs is not there. */
  'program-absent',
  'timed-out',
  'interrupted',
  /** No end was recorded. */
  'not-finished',
  'still-running',
  'background',
  /** Its output was taken out, because it may hold a secret. */
  'withheld',
  /** A script that is named after a check ended well, and no line tells what it checked. */
  'script',
  /** Something behind it decided how the command ended. */
  'exit-hidden',
  /** Its results came through, and the line of a failure would not have. */
  'part-hidden',
  /**
   * The same, but its numbers show that each test passed or was skipped. An error outside of them
   * would not have come through: a hook, a limit for coverage, or another step of its script.
   */
  'tests-only',
  /** This check printed the result, or another step. */
  'result-shared',
  /**
   * A failure was printed, by this check or by another step, in a command that ended well or of
   * which nobody knows the end. With `failure-not-attributed` the command itself failed.
   */
  'failure-shared',
  /** Its script goes on behind the tests that passed. */
  'script-goes-on',
  /** It may have been left out. */
  'maybe-skipped',
] as const;
export type Reason = (typeof REASONS)[number];

/** What there is to say about a run. A reader leaves out what it does not know. */
export type Caveat =
  | Reason
  /** The command failed, and nothing shows whether this check did. */
  | 'failure-not-attributed'
  /** Its results passed, and it ended with an error. */
  | 'exit-summary-mismatch'
  /** Its results failed, and the command ended well. */
  | 'exit-masked'
  /** Words in the output say that it failed, and no numbers. */
  | 'failure-printed'
  /** A failure occurred outside the test counts (such as a suite hook beside a failed test). */
  | 'failure-outside-tests'
  /**
   * Beside `exit-hidden`: nothing that it printed came through, because it was counted, asked about
   * or thrown away. So it shows no failure either.
   */
  | 'output-hidden'
  /** Beside `not-started`: another program had the address of the server that it wanted to test. */
  | 'port-in-use'
  /** Beside `not-started`: a step before it failed, which is no check. */
  | 'not-reached'
  | `hidden-by-${Hider}`;

/** How a check went, or several of which one failed and nobody knows which. */
export interface CheckedRun {
  checks: PlannedCheck[];
  /** The number of the last of them in the plan. */
  place: number;
  /** 'partial': its results passed, and it ended with an error. */
  end: VerificationOutcome;
  /** With 'unknown' one of them is the reason, or says that the command failed. */
  caveats: Caveat[];
  /** The printed numbers. With 'unknown' they may not be its result. */
  summary?: RunnerSummary;
  /** So many results are added up in them. */
  sum?: number;
  /** Another step may have failed instead, which is none of these checks. */
  step?: true;
  /**
   * Its results passed, and the command ended with an error. 'check': it was its own. 'command':
   * nobody knows whose.
   */
  broke?: 'check' | 'command';
  /** Programs behind it in its command that may have written files, and that no table knows. */
  behind?: string[];
  /**
   * The file that was changed for this run only and put back after it. `was` and `now` are the words
   * of that change, where the record shows that it was made. `unsure`: the change looked for what it
   * replaces, and nothing shows that it found it. Then the run saw the file as it is. `alone`: its
   * command left every file as it was before.
   */
  trial?: { file: string; was?: string; now?: string; unsure?: true; alone?: true };
  /**
   * Told only where a trial of the command is unsure: until then the command had made no file
   * another one, but for what it changed for this run and put back.
   */
  still?: true;
}

export interface JudgedCommand {
  runs: CheckedRun[];
  /** What became of each of `plan.works`. */
  works: readonly OpenWork[];
  plan: CommandPlan;
  exit: ExitStatus;
  output: string;
  /** Why nothing is known of its end. */
  open?: Reason;
}

/** What stands in an output where the program of the agent, or Salidium, cut it. */
const CUT =
  /^<persisted-output>|^\.\.\. \[[\d,]+ (?:characters|chars|lines) truncated\] \.\.\.$|^… \[\d+ chars omitted by Salidium\] …$/m;
/** Salidium and Codex cut out the middle and keep the end. Others may have kept only the beginning. */
const CUT_IN_TWO = /^… \[\d+ chars omitted by Salidium\] …$|…\s*[\d,]+ tokens truncated\s*…/;
/** What Claude Code says beside an end of 1 that is an answer: 1 it was one, 0 it was none. */
type Exit = ExitStatus & { answer?: 0 | 1 };

/** The number of a run that a signal ended: somebody stopped it, or the system did. */
const STOPPED: ReadonlySet<number | undefined> = new Set([130, 137, 143]);
/** `timeout` ends so when the time was over. */
const OUT_OF_TIME = 124;
/** Codex gives the same number to a command that it ended itself, and prints this line. */
const OVER_TIME = /^command timed out after \d+ milliseconds[ \t]*\r?$/m;
/** A shell ends so when it did not find a program, or could not start it. */
const NOT_FOUND: ReadonlySet<number | undefined> = new Set([126, 127]);

/**
 * Holds a command against its record. `from` is the session's folder. `earlier`: what the session did
 * before it, which is only looked at where a run may be a trial.
 */
export function judgeCommand(
  activity: Activity,
  from?: string,
  provider?: string,
  earlier?: () => Iterable<Activity>,
): JudgedCommand {
  const input = activity.input.kind === 'command' ? activity.input : undefined;
  const { cwd = from } = input ?? {};
  const command = activity.whole ?? input?.command ?? '';
  const result = activity.result?.kind === 'command' ? activity.result : undefined;
  const exit: Exit = activity.exit ?? result?.exit ?? { observation: 'unknown' };
  const output = stripAnsi(result?.outputExcerpt ?? activity.errorExcerpt ?? '');
  const open = whyOpen(activity, exit, output, provider);
  // A line that redaction took out is of nobody.
  const lines = output.split(/\r?\n/).filter((line) => !line.includes(SUPPRESSED));
  const complaints = complaintsIn(lines);
  const plan = planCommand(command, cwd, complaints);
  const judged = { exit, output, ...(open ? { open } : {}) };
  // Most commands check nothing. What became of a file says state/didWrite.ts, so without a check
  // only what Git did is asked for.
  if (plan.checks.length === 0 && !plan.works.some(({ git }) => git))
    return { runs: [], works: [], plan, ...judged };
  const isTaken = output.includes(SUPPRESSED);
  const isKnown = open === undefined && exit.observation !== 'unknown';
  const fails =
    exit.observation === 'inferred-failure' ||
    (exit.observation === 'explicit' && (exit.code ?? 0) !== 0);
  // Claude Code tells an end of 1 of these programs like a success.
  const isHidden =
    plan.quiet === true && exit.answer === undefined && !fails && provider !== 'codex';
  const code = exit.answer || (exit.observation === 'explicit' && exit.code) || undefined;
  const isKept = open === undefined && !isTaken;
  const isCut = result?.truncated === true || CUT.test(output);
  const ending: Ending = {
    ...(isKnown && !isHidden ? { ends: fails || code ? ('bad' as const) : ('ok' as const) } : {}),
    ...(isKnown && code ? { code } : {}),
    lines,
    // What redaction took out may have been any number of lines, and what still runs goes on to
    // print. Of what a person ran the end is never told, and then it is over.
    complete: isKept && !isCut && (exit.observation !== 'unknown' || activity.byPerson === true),
    ...(isKept && isCut ? wholeFrom(lines) : {}),
    strict: provider === 'codex',
  };
  const known = holdAgainst(plan, ending, output, {
    ...{ command, folder: cwd },
    isEnded: exit.observation !== 'unknown',
    isAnswer: exit.answer === 1,
    isBlamed: complaints.length > 0,
  });
  const runs = rowsOf(known).map((row) =>
    open
      ? leftOpen(row, open)
      : isTaken
        ? withoutOutput(row)
        : row.summary?.outsideHook && !row.caveats.includes('failure-outside-tests')
          ? { ...row, caveats: [...row.caveats, 'failure-outside-tests' as const] }
          : row,
  );
  if (isKnown) noteTrials(runs, known, listOf(activity, earlier));
  return { runs, works: known.conclusion.works, plan, ...judged };
}

/** Below the last cut nothing is missing. The first line there may be half of one. */
function wholeFrom(lines: readonly string[]): Pick<Ending, 'whole'> {
  const cut = lines.findLastIndex((line) => CUT.test(line) || CUT_IN_TWO.test(line));
  return CUT_IN_TWO.test(lines[cut] ?? '') ? { whole: cut + 2 } : {};
}

/** Why nobody saw the command come to its own end. */
function whyOpen(
  { status, input, result }: Activity,
  exit: ExitStatus,
  output: string,
  provider?: string,
): Reason | undefined {
  if (status === 'running') return 'still-running';
  // An exit code of its own means the command came to its end, wherever it ran.
  const inBackground =
    (input.kind === 'command' && input.background === true) ||
    (result?.kind === 'command' && result.background === true) ||
    /^Command running in background/i.test(output);
  if (inBackground && exit.observation !== 'explicit') return 'background';
  if (result?.kind === 'command' && result.interrupted) return 'interrupted';
  const isOverTime =
    (result?.kind === 'command' && result.timedOut) ||
    (provider === 'codex' && exit.code === OUT_OF_TIME && OVER_TIME.test(output));
  return isOverTime ? 'timed-out' : undefined;
}

/** A row of a command that nobody saw end. What its checks printed may not be all. */
function leftOpen(row: CheckedRun, reason: Reason): CheckedRun {
  const { checks, place, summary, sum, behind } = row;
  // What still runs takes no failure back that the check printed.
  if (reason === 'background' && row.end === 'fail' && summary?.outcome === 'fail') return row;
  return {
    ...{ checks, place, end: 'unknown', caveats: [reason] },
    ...(summary ? { summary } : {}),
    ...(sum ? { sum } : {}),
    ...(behind ? { behind } : {}),
  };
}

/** Reasons that what was taken out of an output might have answered. */
const BY_OUTPUT: ReadonlySet<Caveat> = new Set(['exit-hidden', 'maybe-skipped', 'failure-shared']);

/** Where nothing is left that the check printed, it is told that its output was not kept. */
const withoutOutput = (row: CheckedRun): CheckedRun =>
  row.end === 'unknown' && !row.summary && row.caveats.some((one) => BY_OUTPUT.has(one))
    ? { ...row, caveats: ['withheld'] }
    : row;

/** What the record says beside the lines and the end. */
interface Recorded {
  command: string;
  /** Where it began. */
  folder: string | undefined;
  /** An end was recorded, although it may not tell anything. */
  isEnded: boolean;
  /** The command ended with 1, and that was the answer of its last program and no error. */
  isAnswer: boolean;
  /** A line of the output says of a step that it failed. */
  isBlamed: boolean;
}

/** What did not begin because a script, a program or a project is not there. */
interface Absent {
  /** The checks that are not there themselves, with the line that says so. */
  checks: ReadonlyMap<number, number | undefined>;
  /** Checks that failed because something else is not there. */
  others: ReadonlySet<number>;
}

/** All that is known of a command before its rows are written. */
interface Known extends Recorded {
  plan: CommandPlan;
  ending: Ending;
  /** How each check can have gone by the end alone, and with what the checks said. */
  first: Conclusion;
  conclusion: Conclusion;
  printed: Printed;
  absent: Absent;
  /** It ended with an error. */
  hasFailed: boolean;
}

function holdAgainst(plan: CommandPlan, ending: Ending, output: string, record: Recorded): Known {
  const { lines, complete } = ending;
  const first = concludeChecks(plan, ending) ?? nothingFollows(plan);
  // Then its shell did not do what its words say (`setopt pipefail` in the settings of a person), or
  // a script complained in words that were taken for those of a step before it. So the end is not
  // understood either, and nothing is left but what the checks printed.
  const isStrange =
    isPrintedByNobody(plan, first, output) || (record.isBlamed && hasBegun(plan, first, output));
  return {
    ...(isStrange
      ? whatFollows(plan, { lines, complete }, nothingFollows(plan), record)
      : whatFollows(plan, ending, first, record)),
    ...record,
    hasFailed: ending.ends === 'bad' && !record.isAnswer,
  };
}

/** Who printed what, and what follows from the end and from that together. */
function whatFollows(
  plan: CommandPlan,
  ending: Ending,
  first: Conclusion,
  { command, folder }: Recorded,
): Omit<Known, keyof Recorded | 'hasFailed'> {
  const { checks } = plan;
  const hiding = checks.map(
    (check, index) =>
      first.checks[index]?.pass === true &&
      !first.checks[index]?.fail &&
      !isDirect(check) &&
      hidesItsEnd(check, command, folder, ending.lines),
  );
  // Such a script ends well whatever became of its checks, so its own end tells nothing of them.
  const withHidden = (one: Conclusion): Conclusion => ({
    ...one,
    checks: one.checks.map((open, index) =>
      hiding[index] ? { ...open, fail: true, isMasked: true } : open,
    ),
  });
  const absent = whatIsAbsent(plan, first, ending, command);
  const printed = printedBy(plan, withHidden(withoutAbsent(plan, first, ending, absent)), ending);
  const { said } = printed;
  const killed = killedIn(plan, first, command, ending.lines);
  if (killed !== undefined) printed.killed.add(killed);
  for (const [index, isHiding] of hiding.entries()) {
    if (!isHiding) continue;
    const isMake = checks[index]?.runner === 'make';
    const text = (isMake ? belowFailedMake(ending.lines) : ending.lines).join('\n');
    if (hasFailures(text) || saysItBroke(text)) printed.broken.add(index);
  }
  for (const [index, line] of absent.checks) said.set(index, { end: 'bad', line });
  if (absent.checks.size === 0 && absent.others.size > 0) {
    // `sh: esbuild: command not found` is said by the shell of a script. Of one such step it is that.
    const [script, another] = checks.flatMap(({ runner, script: isOwn }, index) =>
      first.checks[index]?.fail && (isOwn || /^(?:npm-script|make)$/.test(runner)) ? [index] : [],
    );
    if (script !== undefined && another === undefined) said.set(script, { end: 'bad' });
  }
  const ends = new Map(
    [...said].map(([index, one]) => [index, hiding[index] ? { line: one.line } : one]),
  );
  // Tests can pass, and their run can still fail for another reason.
  const without = new Map(
    [...ends].map(([index, { end, line }]) => [index, end === 'ok' ? { line } : { end, line }]),
  );
  const conclusion = withHidden(
    (ends.size === 0 ? first : concludeChecks(plan, ending, ends, [first.trust])) ??
      concludeChecks(plan, ending, without, [first.trust]) ??
      first,
  );
  return { plan, ending, first, conclusion, printed, absent };
}

/** The script, the program or the project that is not there checked nothing, so it did not fail. */
function whatIsAbsent(
  { checks }: CommandPlan,
  first: Conclusion,
  { ends, code, lines }: Ending,
  command: string,
): Absent {
  const missing = new Map<number, number | undefined>();
  const others = new Set<number>();
  const own = new Set(first.own);
  const look = (from: number, to: number, its: readonly number[], ended: number | undefined) => {
    // What the command prints itself about the end stands below the words of the shell.
    const text = lines.slice(from, to).filter((_, at) => !own.has(from + at));
    const output = text.join('\n');
    const absent = absentProgram(output, ended);
    const name = absent ? absent.name : notBegun(output);
    const said = lines.findLastIndex((line, at) => at < to && line.includes(name ?? ''));
    const below = said < 0 ? '' : lines.slice(said + 1, to).join('\n');
    const [index] =
      name === undefined
        ? []
        : its.filter((index) => namesProgram(checks[index] as PlannedCheck, name, command));
    const { runner = '', method = '' } = checks[index ?? its[0] ?? -1] ?? {};
    // A test printed the words when the result stands below them.
    if (parseRunnerSummaries(runner, below, method).length > 0) return;
    if (index !== undefined) missing.set(index, own.has(said) ? undefined : said);
    else if (absent) for (const one of its) others.add(one);
  };
  const failed = [...checks.keys()].filter((index) => first.checks[index]?.fail);
  // Of two that start it, it is the one that surely ended badly.
  const sure = failed.filter((index) => {
    const one = first.checks[index];
    return one && ((!one.pass && !one.skip) || NOT_FOUND.has(one.code));
  });
  for (const index of sure) {
    const { at = ANYWHERE, code: ended } = first.checks[index] ?? {};
    const [from, to] = linesAt(first, at, lines.length);
    look(from, to, [index], ends === 'bad' ? code : ended);
  }
  if (ends === 'bad' && missing.size + others.size === 0) look(0, lines.length, failed, code);
  return { checks: missing, others };
}

/** Nothing in the output is a result of a check that did not begin, or did not run because of that. */
function withoutAbsent(
  plan: CommandPlan,
  first: Conclusion,
  ending: Ending,
  { checks }: Absent,
): Conclusion {
  if (checks.size === 0) return first;
  const said = new Map([...checks].map(([index, line]) => [index, { end: 'bad' as const, line }]));
  const began = concludeChecks(plan, ending, said, [first.trust]) ?? first;
  return {
    ...began,
    checks: began.checks.map((one, index) =>
      checks.has(index) ? { ...one, pass: false, fail: false } : one,
    ),
  };
}

/** The lines between which something ran, where the steps show that. */
function linesAt({ own, trust }: Conclusion, at: Places, end: number): [from: number, to: number] {
  if (trust !== 'order' || !at) return [0, end];
  const [first = 0, last = 0] = [Math.clz32(at & -at), Math.clz32(at)].map((bits) => 31 - bits);
  return [first > 0 ? (own[first - 1] ?? -1) + 1 : 0, own[last] ?? end];
}

const UNKNOWN = { pass: true, fail: true, skip: true };

const nothingFollows = ({ checks, works, body }: CommandPlan): Conclusion => ({
  checks: checks.map(() => ({ ...UNKNOWN, at: ANYWHERE, begins: 0 })),
  works: works.map(() => ({ ...UNKNOWN, ends: 0, after: checks.length - 1 })),
  tellers: new Map([...stepsIn(body)].flatMap((step) => (step.tells ? [[step, ANYWHERE]] : []))),
  whoFailed: () => NOBODY,
  own: [],
  trust: 'none',
});

/** Whether a runner printed a result that is asked for only by checks that cannot have run. */
function isPrintedByNobody({ checks }: CommandPlan, { checks: can }: Conclusion, output: string) {
  const hasRun = (index: number) => can[index]?.pass || can[index]?.fail;
  const ran = new Set(checks.flatMap(({ runner }, index) => (hasRun(index) ? [runner] : [])));
  return checks.some(
    (check, index) =>
      !hasRun(index) &&
      isDirect(check) &&
      // A file into which it did not print may hold the result of an earlier run.
      !(check.elsewhere || check.shown === 'later') &&
      !ran.has(check.runner) &&
      parseRunnerSummaries(check.runner, output, check.method).some(
        ({ runner }) => runner === check.runner,
      ),
  );
}

/** Whether a script that cannot have run says that it began, or a runner printed a result in it. */
const hasBegun = ({ checks }: CommandPlan, { checks: can }: Conclusion, output: string): boolean =>
  checks.some((check, index) => {
    if (can[index]?.pass || can[index]?.fail || isDirect(check)) return false;
    return (
      scriptTextOf(check.check, output.split(/\r?\n/))?.begins.length ||
      parseRunnerSummaries(check.runner, output, check.method).length > 0
    );
  });

/** Whether a check is run by this program, or is this script. The program may only start it. */
function namesProgram({ check, place }: PlannedCheck, name: string, command: string): boolean {
  const base = (word: string) => word.replace(/^.*\//, '');
  const starts = command
    .slice(place)
    .split(/\s+/)
    .find((word) => !/^\w+=/.test(word));
  return [...check.split(/\s+/), starts ?? ''].some((word) => base(word) === base(name));
}

/** How a shell says that a program was ended from outside, with its words where it knows them. */
const KILLED =
  /^(?:\S*sh: (?:line \d+: +)?(?:\d+ +)?)?(?:killed|terminated)(?:: \d+)?(?: +(\S.*?))?\s*$/i;
/** The same of a package manager. */
const KILLED_BY =
  /^npm (?:ERR!|error) signal SIG|^\s*\[?ELIFECYCLE\b.*\bkilled (?:with|by) |^error Command failed with signal /;

/** The check that was ended from outside, as the output says. It printed no result below that. */
function killedIn(
  { checks }: CommandPlan,
  { checks: can }: Conclusion,
  command: string,
  lines: readonly string[],
): number | undefined {
  const at = lines.findLastIndex((line) => KILLED.test(line) || KILLED_BY.test(line));
  if (at < 0) return undefined;
  const [, words = ''] = KILLED.exec(lines[at] ?? '') ?? [];
  const possible = [...checks.keys()].filter((index) => can[index]?.fail);
  const named = possible.filter((index) => words.includes(checks[index]?.check ?? ''));
  // It may have been another step: a server that the command stopped itself.
  const isOther = words !== '' && named.length === 0 && command.includes(words);
  const [only = -1, another] = named.length > 0 ? named : possible;
  const { runner = '', method } = checks[only] ?? {};
  const isOpen = isOther || only < 0 || another !== undefined;
  const below = lines.slice(at + 1).join('\n');
  return isOpen || parseRunnerSummaries(runner, below, method).length > 0 ? undefined : only;
}

/** A run that was ended from outside did not fail, although a number says so. */
function cutOff(known: Known, index: number, open: Open): Reason | undefined {
  const { command, printed } = known;
  const { fail, code } = open;
  if (!fail) return undefined;
  if (STOPPED.has(code)) return 'interrupted';
  const hasLimit = /\bg?timeout\s/.test(command);
  if (printed.killed.has(index)) return hasLimit ? 'timed-out' : 'interrupted';
  return code === OUT_OF_TIME && hasLimit ? 'timed-out' : undefined;
}

function rowsOf(known: Known): CheckedRun[] {
  const { plan, conclusion, printed } = known;
  const { checks } = plan;
  const candidates = [...checks.keys()].filter((index) => conclusion.checks[index]?.fail);
  // An answer is no failure of anything, and neither is an end from outside.
  const isAsked =
    !known.isAnswer && !conclusion.checks.some((open, index) => cutOff(known, index, open));
  const isAbsent = known.absent.checks.size + known.absent.others.size > 0;
  const { someFailed, suspects } =
    isAsked && candidates.length > 0 ? conclusion.whoFailed() : NOBODY;
  const failures = { someFailed: someFailed && !isAbsent, suspects };
  const { rows, written, oneOf } = rowsOfSeveral(known, candidates, failures);
  /** Checks that may have failed, or another step of the command did. */
  const maybe: number[] = [];
  const isFailed = failures.someFailed && candidates.length === 1;
  const can = oneOf ? besideOneOf(known, oneOf) : conclusion.checks;
  for (const [index, check] of checks.entries()) {
    const open = can[index];
    if (!open || written.has(index)) continue;
    const summary = printed.results.get(index);
    const row = summary
      ? byItsResult(known, index, check, open, isFailed, summary)
      : byTheEnd(known, index, open, isFailed, suspects);
    if (row === 'maybe failed') maybe.push(index);
    else if (row) {
      // Only what it prints shows that a script checks something.
      const isScript = check.script && !summary && row.end === 'pass';
      const reason = isScript ? 'script' : whyNothing(known, check, row);
      if (reason) Object.assign(row, { end: 'unknown', caveats: [reason] });
      rows.push({ checks: [check], place: index, ...row });
    }
  }
  if (maybe.length > 0) {
    const [only = -1, another] = maybe;
    const summary = another === undefined ? printed.perhaps.get(only) : undefined;
    rows.push({
      checks: maybe.flatMap((index) => checks[index] ?? []),
      place: maybe.at(-1) ?? 0,
      ...{ end: 'unknown', caveats: ['failure-not-attributed'], step: true },
      ...(summary ? { summary } : {}),
    });
  }
  if (rows.every(({ end }) => end === 'pass')) rows.push(...neverReached(known));
  rows.sort((a, b) => a.place - b.place);
  noteBroke(rows, known);
  noteBehind(rows, plan);
  return rows;
}

/** The checks that did not run because a step before them failed. */
function neverReached({ plan, conclusion, hasFailed }: Known): CheckedRun[] {
  return [...checksInTurn(plan.body)].flatMap(({ index, isLed }) => {
    const { pass, fail } = conclusion.checks[index] ?? UNKNOWN;
    const check = plan.checks[index];
    // Without `&&` only the end says whether the shell left with an error.
    if (!check || pass || fail || !(isLed || hasFailed)) return [];
    const caveats: Caveat[] = ['not-started', 'not-reached'];
    return [{ checks: [check], place: index, end: 'unknown' as const, caveats }];
  });
}

/** The checks that run when no step before them fails. `isLed`: one of them stands before it with `&&`. */
function* checksInTurn(plan: Plan, isLed = false): Generator<{ index: number; isLed: boolean }> {
  if (plan.is === 'step' && plan.check !== undefined) yield { index: plan.check, isLed };
  else if (plan.is === 'shell') yield* checksInTurn(plan.body, isLed);
  else if (plan.is === 'pipe') for (const part of plan.parts) yield* checksInTurn(part, isLed);
  else if (plan.is === 'list') {
    let before: Joint = '';
    for (const { plan: item, joint } of plan.items) {
      if (before !== '||') yield* checksInTurn(item, isLed || before === '&&');
      before = joint;
    }
  }
}

type Row = Omit<CheckedRun, 'checks' | 'place'>;

/** The rows of checks of which one failed, or may have, by what the output says. */
function rowsOfSeveral(
  { plan: { checks }, conclusion: { checks: can }, printed, hasFailed: isError }: Known,
  candidates: readonly number[],
  { someFailed }: Failures,
): { rows: CheckedRun[]; written: ReadonlySet<number>; oneOf: readonly number[] | undefined } {
  const { results, perhaps, shared, unowned, managed } = printed;
  const rows: CheckedRun[] = [];
  const written = new Set<number>();
  /** The first group of which one failed for sure. */
  let oneOf: readonly number[] | undefined;
  const canFail = (index: number) => can[index]?.fail === true;
  const isSure = (index: number) => canFail(index) && !can[index]?.pass && !can[index]?.skip;
  const add = (indices: readonly number[], row: Row) => {
    // Of a command that ended well nobody can say that it failed. There each has its own row.
    for (const group of isError ? [indices] : indices.map((index) => [index]))
      rows.push({
        checks: group.flatMap((index) => checks[index] ?? []),
        place: group.at(-1) ?? 0,
        ...(isError ? row : { ...row, end: 'unknown', caveats: ['failure-shared'] }),
      });
    for (const index of indices) if (!results.has(index)) written.add(index);
  };
  const oneFailed = (indices: readonly number[], summary?: RunnerSummary) => {
    // One that printed its pass is never named. Its script may have failed behind the tests, so
    // then another step than those that are named can be the one.
    const named = indices.filter((index) => results.get(index)?.outcome !== 'pass');
    if (named.length === 0) return;
    const isOneOfThem = named.length === indices.length && named.length > 1;
    if (isOneOfThem && isError) oneOf ??= named;
    add(named, {
      ...{ end: isOneOfThem ? 'fail' : 'unknown', caveats: ['failure-not-attributed'] },
      ...(isOneOfThem ? {} : { step: true }),
      ...(summary ? { summary } : {}),
    });
  };

  for (const { checks: indices, summary } of shared) {
    const possible = indices.filter(canFail);
    // One that found no test ended the command, and one that ran its tests would have said so.
    if (summary.stopped === 'no-tests-ran' && isError && possible.length > 1)
      add(possible, { end: 'unknown', caveats: ['no-tests-ran'] });
    if (summary.outcome !== 'fail') continue;
    const [only, another] = possible;
    if (another !== undefined) oneFailed(possible, summary);
    else if (only !== undefined) results.set(only, summary);
  }
  for (const { checks: indices, scripts } of unowned) {
    const possible = indices.filter(canFail);
    if (possible.length === 0) continue;
    if (scripts && !possible.some((index) => written.has(index) || isSure(index)))
      oneFailed([...possible, ...scripts.filter(canFail)].sort((a, b) => a - b));
    else if (!indices.some((index) => written.has(index) || isSure(index))) {
      const summary = possible.length === 1 ? perhaps.get(possible[0] ?? -1) : undefined;
      add(possible, {
        ...{ end: 'unknown', caveats: ['failure-not-attributed'], step: true },
        ...(summary ? { summary } : {}),
      });
    }
  }
  const hasFailed = (index: number) =>
    written.has(index) || results.get(index)?.outcome === 'fail' || isSure(index);
  if (someFailed && candidates.length > 1 && !candidates.some(hasFailed)) oneFailed(candidates);
  else if (managed.length > 1 && !managed.some(hasFailed)) oneFailed(managed);
  return { rows, written, oneOf };
}

/**
 * How each check can have gone when one of these failed for sure. What stood behind it with `&&` did
 * not run, and what stood before it passed.
 */
function besideOneOf(
  { plan, ending, conclusion, printed }: Known,
  group: readonly number[],
): Open[] {
  const its = printed.shared.find(({ checks }) => checks.includes(group[0] ?? -1));
  // Where no step printed a line of its own, all of the output is one piece.
  const from = its ? its.from : conclusion.own.length === 0 ? 0 : undefined;
  const found = group.map((index) => {
    // With the place of what it printed it is certain that it ran.
    const line = from === undefined ? undefined : placeOf(plan, index, from);
    const said = new Map(printed.said).set(index, { end: 'bad', line });
    return concludeChecks(plan, ending, said, [conclusion.trust])?.checks;
  });
  return conclusion.checks.map((open, index) => {
    const all = found.map((checks) => checks?.[index] ?? open);
    const can = (how: 'pass' | 'fail' | 'skip') => all.some((one) => one[how]);
    return { ...open, pass: can('pass'), fail: can('fail'), skip: can('skip') };
  });
}

/** How a check went that printed a result of its own. */
function byItsResult(
  known: Known,
  index: number,
  check: PlannedCheck,
  open: Open,
  isFailed: boolean,
  { sum, ...summary }: RunnerSummary & { sum?: number },
): Row {
  const { first, printed } = known;
  const row = (end: VerificationOutcome, ...caveats: Caveat[]): Row => ({
    ...{ end, caveats, summary },
    ...(sum ? { sum } : {}),
  });
  // Some runners end with an error where there is no test, and say so. Another error is a failure.
  if (summary.stopped === 'port-in-use') return row('unknown', 'not-started', 'port-in-use');
  if (summary.stopped === 'interrupted') return row('unknown', 'interrupted');
  const cut = cutOff(known, index, open);
  if (ranNothing(summary)) {
    if (cut) return row('unknown', cut);
    return open.pass || summary.stopped ? row('unknown', 'no-tests-ran') : row('fail');
  }
  const isOpen = summary.byWords && open.pass && open.fail;
  if (isOpen) return row('unknown', 'exit-hidden', ...hiddenBy(open.why));
  if (summary.outcome === 'fail')
    return first.checks[index]?.fail === false ? row('fail', 'exit-masked') : row('fail');
  if (cut) return row('unknown', cut);
  // In a loop the rounds that printed a pass are not the one that failed. Where it only ran again
  // until it passed, the last one counts.
  const isOtherRound = check.again === true && !open.untilPassed && isFailed;
  if (!open.pass || isOtherRound || printed.said.get(index)?.end === 'bad')
    if (summary.counts?.passed)
      // Tests that passed did so whatever failed beside them. A build that printed it is done, or a
      // linter that found no errors, is no more than the check, and that failed.
      return { ...row('partial', 'exit-summary-mismatch'), broke: 'check' };
    // Of a script it was another program that failed, and it does not take the name of this one.
    else if (!isDirect(check)) return { end: 'fail', caveats: [] };
    else return row('fail', 'exit-summary-mismatch');
  if (!open.fail) return row('pass');
  // Only the end tells what the warnings beside its passed tests mean.
  if (summary.outcome === 'unknown') return row('unknown', 'exit-hidden', ...hiddenBy(open.why));
  // Its end is hidden, so its results stand alone. A failure may have been printed where a part is
  // missing: by another package, by an earlier round, or in a line that did not come through.
  const isPart = !printed.whole.has(index) || (check.again === true && check.shown !== 'all');
  if (isPart || !printed.sure.has(index)) {
    const isTold = !isPart && printed.told.has(index);
    return row('unknown', !known.isEnded ? 'not-finished' : isTold ? 'tests-only' : 'part-hidden');
  }
  if (printed.goesOn.has(index)) return row('unknown', 'script-goes-on');
  if (printed.broken.has(index)) return row('unknown', 'exit-hidden', ...hiddenBy(open.why));
  return row('pass', 'exit-hidden', ...hiddenBy(open.why));
}

/**
 * How a check went that printed no result of its own. Nothing: it never ran. Maybe failed: the
 * command did, and nothing shows whose failure it was.
 */
function byTheEnd(
  known: Known,
  index: number,
  open: Open,
  isFailed: boolean,
  suspects: readonly number[],
): Row | 'maybe failed' | undefined {
  const { ending, printed, hasFailed } = known;
  const { pass, fail, skip, why } = open;
  // Numbers that this check printed, or another step.
  const likely = printed.perhaps.get(index);
  const group = printed.shared.find(({ checks }) => checks.includes(index))?.summary;
  const row = (end: VerificationOutcome, ...caveats: Caveat[]): Row => {
    const isShown = likely && (end === 'unknown' || (likely.counts && end === likely.outcome));
    const isMarked = isShown && end !== 'unknown';
    return {
      end,
      caveats: isMarked ? [...caveats, 'result-shared'] : caveats,
      ...(isShown ? { summary: likely } : {}),
    };
  };
  if (known.absent.checks.has(index)) return row('unknown', 'not-started');
  if (!pass && !fail) return undefined;
  if (pass && !fail && !skip) {
    // Where a part is missing, a failure that nobody can place is a doubt about a good end.
    if (likely && ranNothing(likely)) return row('unknown', 'no-tests-ran');
    // A loop that waits for a pass may still wait.
    if (open.untilPassed && !known.isEnded) return row('unknown', 'not-finished');
    const isDoubted = !ending.complete && (likely ?? group)?.outcome === 'fail';
    return isDoubted ? row('unknown', 'failure-shared') : row('pass');
  }
  if (fail && known.absent.others.has(index)) return row('unknown', 'program-absent');
  const cut = cutOff(known, index, open);
  if (cut) return row('unknown', cut);
  if (fail && ((!pass && !skip) || isFailed))
    return printed.said.get(index)?.end === 'bad' ? row('fail', 'failure-printed') : row('fail');
  if (fail && suspects.includes(index))
    return hasFailed ? 'maybe failed' : row('unknown', 'failure-shared');
  if (likely || group) return row('unknown', 'result-shared');
  if (why === 'background') return row('unknown', 'background');
  if (!fail) return row('unknown', 'maybe-skipped');
  if (!known.isEnded) return row('unknown', 'not-finished');
  if (hasFailed && !why) return 'maybe failed';
  if (printed.worded.has(index)) return row('unknown', 'failure-shared');
  const isUnheard = letsNothingOut(known.plan.checks[index]);
  return row(
    'unknown',
    'exit-hidden',
    ...(ending.ends ? hiddenBy(why) : []),
    ...(isUnheard ? (['output-hidden'] as const) : []),
  );
}

const MAY_HIDE_ALL = /^(?:awk|python[\d.]*)$/;

/** Whether no line that it prints can stand in the record: `tsc | wc -l`, `test -z "$(tsc)"`. */
const letsNothingOut = ({
  shown,
  through = [],
  wordsHidden,
}: Partial<PlannedCheck> = {}): boolean =>
  shown === 'none' ||
  shown === 'later' ||
  wordsHidden === true ||
  through.some((filter) => letsNoneThrough(filter) || MAY_HIDE_ALL.test(filter.program));

const hiddenBy = (why: Hider | undefined): Caveat[] => (why ? [`hidden-by-${why}`] : []);

/** Why the end of a check does not tell how it went, by its words and by what was printed. */
function whyNothing(
  { ending: { lines, complete }, command }: Known,
  { check, method, runner, shown, place }: PlannedCheck,
  { end, summary }: Row,
): Reason | undefined {
  const says = (form: RegExp) => lines.filter((line) => form.test(line)).length;
  // ESLint names each file that it was given and left out, and calls that a warning.
  const ignored = summary?.runner === 'eslint' ? says(/\bwarning\s+File ignored because /) : 0;
  if (ignored > 0) return filesIn(check).length <= ignored ? 'no-tests-ran' : undefined;
  if (summary) return undefined;
  // A build that has nothing to do is as good as done. For tests a folder of their name is enough.
  if (runner === 'make' && method !== 'build' && end === 'pass') {
    const idle = new Set(lines.map((line) => MADE_NOTHING.exec(line)?.slice(1).find(Boolean)));
    if (check.split(' ').some((word) => idle.has(word))) return 'no-tests-ran';
  }
  // Its name in the row leaves some of the words out.
  const words = command.slice(place).split(/[;&|\n]/, 1)[0] ?? '';
  const script = shown === 'all' ? scriptTextOf(words, lines) : undefined;
  const { texts = [], isSilent } = script ?? {};
  if (texts.length > 0 && texts.every(onlySays)) return 'no-tests-ran';
  if (end !== 'pass') return undefined;
  // It names the file that it built from each project with tests, and what became of them.
  const isRestored =
    runner === 'dotnet' && says(/^\s*All projects are up-to-date for restore\./) > 0;
  if (isRestored && shown === 'all' && says(/\.dll\b|^Test /) === 0) return 'no-tests-ran';
  // It says nothing then.
  if (/ --pass-with-no-tests\b/.test(words) && shown === 'all' && complete) return 'no-tests-ran';
  if (/ --if-present\b/.test(words)) {
    if (texts.length > 0) return undefined;
    return script && complete && !isSilent ? 'no-tests-ran' : 'maybe-skipped';
  }
  if (!/ (?:--filter|-F|-r|--recursive)\b/.test(words)) return undefined;
  if (
    says(/^No(?:ne of the selected packages has a ".+" script| projects matched the filters)/) > 0
  )
    return 'no-tests-ran';
  return shown === 'all' ? undefined : 'maybe-skipped';
}

/** Make names a target for which it did nothing. */
const MADE_NOTHING =
  /^g?make: (?:Nothing to be done for [`']([^']+)'|[`']([^']+)' is up to date)\.$/;

/** The files and folders among the words of a check. */
const filesIn = (check: string) =>
  check.split(/\s+/).filter((word, i) => i > 0 && !/^-|^\d+$|^\.\w+(?:,\.\w+)*$/.test(word));

/**
 * When the command ended with an error and no check is shown to have failed, the last one that
 * printed a pass says so. Whether that was its own error nobody knows where its end is hidden.
 */
function noteBroke(rows: readonly CheckedRun[], { hasFailed }: Known): void {
  if (!hasFailed) return;
  const isExplained = rows.some(
    ({ end, broke, caveats, summary }) =>
      end === 'fail' || broke || summary?.stopped || caveats.some((one) => TOLD.has(one)),
  );
  if (isExplained) return;
  const hasPassed = ({ end, summary, caveats }: CheckedRun) =>
    end === 'pass' ||
    (end === 'unknown' &&
      summary?.outcome === 'pass' &&
      caveats.some((one) => END_UNSEEN.has(one)));
  const last = rows.findLast(hasPassed);
  if (!last) return;
  if (last.end === 'pass' || last.summary?.counts?.passed) last.broke = 'command';
  // Without a number nothing is left to tell but that the command failed.
  else Object.assign(last, { caveats: ['failure-not-attributed'], step: true });
}

/** A pass was printed, and nobody saw whether it was the end of the check. */
const END_UNSEEN: ReadonlySet<Caveat> = new Set([
  'exit-hidden',
  'part-hidden',
  'tests-only',
  'script-goes-on',
  'result-shared',
]);

const TOLD: ReadonlySet<Caveat> = new Set([
  'failure-not-attributed',
  'not-started',
  'program-absent',
]);

/** Notes the programs behind each check that nobody knows. What Git does is known. */
function noteBehind(rows: readonly CheckedRun[], { body, checks }: CommandPlan): void {
  const places = new Map<PlannedCheck | undefined, number>();
  const programs: Array<{ at: number; by: string }> = [];
  for (const [at, { check, tells, by }] of [...stepsIn(body)].entries())
    if (check !== undefined) places.set(checks[check], at);
    else if (tells === 'program' && by && by !== 'git') programs.push({ at, by });
  if (programs.length === 0) return;
  for (const row of rows) {
    const [first] = row.checks;
    // In a loop what stands before it runs again behind it.
    const from = first?.again ? -1 : (places.get(first) ?? -1);
    const behind = new Set(programs.flatMap(({ at, by }) => (at > from ? [by] : [])));
    if (behind.size > 0) row.behind = [...behind];
  }
}

/*
 * The trials. A command can change a file for one run and put it back behind it: `cp a.ts /tmp/a;
 * sed -i s/1/2/ a.ts; npm test; cp /tmp/a a.ts`. What that run says is not about the files as they
 * are now.
 *
 * A mark that is wrong hides a real failure, so only what is proven gets one. The steps are gone
 * through once more, and each file has a sign for what it holds: the same sign, the same text. A
 * step gives a new one to what it writes, or that of the file that it copies. A run is a trial of a
 * file that held another text for it than it holds at the end, where that is the text from before
 * the change, and where between its copy and its way back nothing else was written that stays.
 */

/** A step that wrote a file, or may have. */
interface Wrote {
  /** Absent: nobody knows which. */
  path?: string;
  /** The signs of the file before the step and behind it. */
  before: string;
  sign: string;
  /** As far as anybody can tell the step ran, and did what it says. */
  hasRun: boolean;
  /** No run reads this file. */
  aside?: true;
  /** Which of these steps wrote the file that this one copies. */
  copied?: number;
  /** A check that is a script of the project, which may have written as well. */
  of?: number;
  /** All that `sed` did to it, where that surely ran. */
  by?: string;
  /** It may have found nothing to change. */
  searched?: true;
}

/** What the record lists of the files that a command changed. */
interface Listed {
  names: (path: string) => boolean;
  isEmpty: boolean;
  /** The list is complete, and would name the file if it were another one than before. */
  isAsBefore: (path: string) => boolean;
  /** What stood in the only line that is another one than before, and what stands there now. */
  lineOf: (path: string) => [was: string, is: string] | undefined;
}

/** With more of them nobody made a trial. */
const MAX_TOUCHES = 500;
const ANY_FILE = '';
/** The sign of a file that no step has written. */
const first = (path: string) => `0 ${path}`;
const GONE = 'gone';

const isIn = (folder: string, path: string): boolean => {
  const [outer, inner] = [folder.toLowerCase(), path.toLowerCase()];
  return folder === ANY_FILE || inner === outer || inner.startsWith(`${outer}/`);
};

/** The signs of texts. The record can show that two of them stand for the same. */
class Signs {
  private readonly same = new Map<string, string>();
  private readonly doubted = new Set<string>();
  private count = 0;

  /** Of a text that is another one than before. `isOpen`: or it is the same, nobody knows. */
  fresh(isOpen = false): string {
    this.count += 1;
    const sign = `new ${this.count}`;
    if (isOpen) this.doubted.add(sign);
    return sign;
  }

  private rootOf(sign: string): string {
    let root = sign;
    for (let next = this.same.get(root); next !== undefined; next = this.same.get(root))
      root = next;
    return root;
  }

  isSame = (a: string, b: string): boolean => this.rootOf(a) === this.rootOf(b);

  /** Both hold the same, as the record shows. */
  merge(a: string, b: string): void {
    const [from, to] = [this.rootOf(a), this.rootOf(b)];
    if (from !== to) this.same.set(from, to);
  }

  doubt(sign: string): void {
    this.doubted.add(this.rootOf(sign));
  }

  /**
   * Whether no text that has another sign can be the same. A file that no step wrote, and what Git
   * keeps, may hold what stood here before.
   */
  isAlone(sign: string): boolean {
    const root = this.rootOf(sign);
    return root === GONE || (root.startsWith('new ') && !this.doubted.has(root));
  }
}

/** Marks the runs for which files were changed that the command put back behind them. */
function noteTrials(rows: readonly CheckedRun[], known: Known, listed: Listed): void {
  const story = storyOf(known, listed);
  if (!story) return;
  const { wrote, checked, signs } = story;
  const last = new Map<string, Wrote>();
  for (const one of wrote) if (one.path !== undefined && !one.aside) last.set(one.path, one);
  // The words and the record contradict each other.
  for (const [path, one] of last)
    if (signs.isSame(one.sign, first(path)) && listed.names(path)) return;
  const turned = new Map<string, Pick<Trial, 'was' | 'now'>>();
  for (const [path, one] of last) {
    const steps = wrote.filter((other) => other.path === path);
    const [begin = one] = steps;
    const [from, to] = [wrote.indexOf(begin), wrote.indexOf(one)];
    // Of no other file the list can tell anything.
    if (!one.hasRun || !checked.some(({ at }) => at > from && at <= to)) continue;
    if (listed.isAsBefore(path)) signs.merge(one.sign, first(path));
    // Of one step more nobody knows what it makes of the lines.
    const line = steps.length === 3 ? listed.lineOf(path) : undefined;
    const words = line && turnedRound(steps, line);
    if (!words) continue;
    signs.merge(one.sign, begin.sign);
    // Alone a word may look like a secret that was none in its line.
    const isShown = Object.values(words).every(
      (word) => createRedactor().redact(word).text === word,
    );
    turned.set(path, isShown ? words : {});
  }
  const files = new Map<PlannedCheck | undefined, Pick<Trial, 'file' | 'unsure'>>();
  for (const run of checked) {
    const file = run.beside ? undefined : changedFor(run, story, last);
    if (file !== undefined) files.set(known.plan.checks[run.check], file);
  }
  for (const row of rows) {
    const [one, ...others] = row.checks.map((check) => files.get(check));
    if (!one || others.some((other) => other?.file !== one.file)) continue;
    const isUnsure = [one, ...others].some((other) => other?.unsure);
    const words = turned.get(one.file);
    row.trial = { file: one.file, ...(words ?? (isUnsure ? { unsure: true } : {})) };
  }
  if (!rows.some(({ trial }) => trial)) return;
  const { checks } = known.plan;
  /** Whether each file held after so many steps what it held before the command. */
  const isAsFirst = (at: number, who: PlannedCheck | undefined, own?: string) => {
    const held = new Map<string, string>();
    for (const { path, sign, aside, of = -1 } of wrote.slice(0, at)) {
      if (aside) continue;
      // What the same check wrote when it ran before says nothing against it.
      if (path === undefined && (!who || checks[of]?.check !== who.check)) return false;
      if (path !== undefined) held.set(path, path === own ? (last.get(path)?.sign ?? '') : sign);
    }
    return [...held].every(([path, sign]) => signs.isSame(sign, first(path)));
  };
  const isUnsure = rows.some(({ trial }) => trial?.unsure);
  for (const row of rows) {
    const [who] = row.checks;
    if (row.trial && isAsFirst(wrote.length, who)) row.trial.alone = true;
    const run = checked.find(({ check }) => checks[check] === who);
    if (isUnsure && run && !run.beside && isAsFirst(run.at, who, row.trial?.file)) row.still = true;
  }
}

type Trial = NonNullable<CheckedRun['trial']>;

/**
 * The words that `sed` took out of a file and put in again: `s/^const A = .*$/const A = 1;/`, then
 * `s/1/2/`, and `s/2/1/` behind the run. `steps` are these three and all that wrote the file.
 * `line`: what stood in the only line that is another one than before, and what stands there now.
 *
 * That the words are turned round proves nothing: a 2 that stood there before is a 1 behind it. So
 * the first step has to replace whole lines. Then every line that it changed holds the same text,
 * and what the two others make of that one is worked out here. Of all other lines the list shows
 * that they are what they were.
 */
function turnedRound(
  steps: readonly Wrote[],
  [was, is]: readonly [string, string],
): { was: string; now: string } | undefined {
  const [real, trial, back] = steps.map(({ by = '' }) => substitution(by));
  if (!real?.isWholeLine || real.on(was) !== is || !trial || !back) return undefined;
  const [word = ''] = trial.of.exec(is) ?? [];
  const tried = trial.on(is);
  return tried !== is && back.on(tried) === is ? { was: word, now: trial.to } : undefined;
}

/** `s/a/b/g` of `sed`, where its signs are few enough that it means the same here. */
const SUBSTITUTION =
  /^s([/|#,@:])(\^?(?:\\[.*[\]^$/]|\.\*|(?!\1)[^\\*[\]^$\n])+\$?)\1((?:\\\/|(?!\1)[^\\&\n])*)\1(g?)$/;

function substitution(text: string) {
  const [, , signs = '', put = '', flags = ''] = SUBSTITUTION.exec(text) ?? [];
  // More than one `.*` could take very long. Longer words are in no line that is compared.
  if (!signs || signs.length > 1000 || signs.split('.*').length > 2) return undefined;
  // Without `-E` these are only signs.
  const of = new RegExp(signs.replace(/[+?(){}|]/g, '\\$&'), `s${flags}`);
  const to = put.replaceAll('\\/', '/');
  const on = (line: string) => line.replace(of, () => to);
  return { of, to, on, isWholeLine: /^\^.*(?:\.\*|[^\\]\$)$/.test(signs) };
}

/** The steps that wrote, and between which of them each check ran. */
interface Story {
  wrote: Wrote[];
  /** `at`: so many of them stand before it. */
  checked: Array<{ check: number; at: number; beside: true | undefined }>;
  signs: Signs;
}

/**
 * The file that was changed for this run and is again what it was. Undefined: there is none, or more
 * was changed. `last`: the last step that wrote each file.
 */
function changedFor(
  { check, at }: Story['checked'][number],
  { wrote, checked, signs }: Story,
  last: ReadonlyMap<string, Wrote>,
): Pick<Trial, 'file' | 'unsure'> | undefined {
  /** The files that are again what they were before their change, which is this step. */
  const changed = new Map<string, number>();
  for (const [path, { sign: end }] of last) {
    for (let i = at - 1; i >= 0; i -= 1) {
      const one = wrote[i];
      if (one?.path !== path) continue;
      if (signs.isSame(one.sign, end)) break;
      if (!signs.isSame(one.before, end)) continue;
      changed.set(path, i);
      break;
    }
  }
  const isBack = ({ path = '', sign }: Wrote) =>
    changed.has(path) && signs.isSame(sign, last.get(path)?.sign ?? '');
  const isAnother = ([path, from]: [string, number]) => {
    const now = wrote.findLastIndex((one, i) => i < at && one.path === path);
    // Behind another run a second change can have turned the first one round.
    const isTwice = checked.some((other) => other.at > from && other.at <= now);
    return !isTwice && signs.isAlone(wrote[now]?.sign ?? '');
  };
  const [file, begin = 0] = [...changed].sort(([, a], [, b]) => a - b).find(isAnother) ?? [];
  if (file === undefined) return undefined;
  const isUnsure = wrote.slice(begin, at).every((one) => one.path !== file || one.searched);

  /** The first step of the trial: the one that made the copy, or that changed the file. */
  let start = at;
  const away = new Set(changed.keys());
  for (const [path, from] of changed) {
    const back = wrote.find((one, i) => i >= at && one.path === path && isBack(one));
    start = Math.min(start, from, back?.copied ?? from);
  }
  /** What each other file held when it began. */
  const others = new Map<string, string>();
  for (const [i, one] of wrote.entries()) {
    const { path, before, aside, of } = one;
    if (i === at && [...others].some(([other, was]) => !isAsAt(other, was))) return undefined;
    if (i < start || aside) continue;
    if (path === undefined) {
      if (of === undefined || (of !== check && away.size > 0)) return undefined;
      continue;
    }
    if ([...changed.keys()].some((own) => own !== path && isIn(path, own))) return undefined;
    if (away.size === 0 || (i < at && changed.has(path))) continue;
    if (i < at) others.set(path, others.get(path) ?? before);
    else if (isBack(one)) away.delete(path);
    else return undefined;
  }
  return { file, ...(isUnsure ? { unsure: true } : {}) };

  function isAsAt(path: string, was: string): boolean {
    const now = wrote.findLast((one, i) => i < at && one.path === path);
    return now !== undefined && signs.isSame(now.sign, was);
  }
}

/** What `diff` or `cmp` prints of a difference. What tests and `git diff` print looks much like it. */
const A_DIFFERENCE =
  /^(?:\+\+\+ (?!b\/)\S|\d+(?:,\d+)?[acd]\d+(?:,\d+)?$|(?:Binary f|F)iles .+ differ$|\S+ \S+ differ: )/;
/**
 * A shell complains behind what another step printed without the end of a line. Where such a line
 * begins with it, complaints.ts knows of which step it is.
 */
const BY_A_SHELL = /(?:\(eval\)|(?:zsh|bash|sh)):(?:\w+:)?(?: line)? ?\d+: /;
const AT_FIRST = new RegExp(`^(?:\\S*/)?${BY_A_SHELL.source}`);

/** Goes through the steps that write. Undefined: there is nothing to tell, or nobody knows when they ran. */
function storyOf({ plan, conclusion, ending }: Known, listed: Listed): Story | undefined {
  const { moments, works, checks } = plan;
  const [from, to] = [
    moments.findIndex(({ work }) => work !== undefined),
    moments.findLastIndex(({ work }) => work !== undefined),
  ];
  if (!moments.some(({ check }, at) => check !== undefined && at > from && at < to))
    return undefined;
  const touches = moments.flatMap(({ work = -1, beside }) =>
    beside ? (works[work]?.touches ?? []) : [],
  );
  const isTooMuch = works.reduce((sum, work) => sum + (work.touches?.length ?? 0), 0) > MAX_TOUCHES;
  // Of what is written at any time nobody knows what it holds. A temporary file may do that.
  if (isTooMuch || touches.some(({ aside }) => !aside)) return undefined;
  const restless = touches.map(({ path = ANY_FILE }) => path);
  const { lines, complete } = ending;
  // What a step complained of may be in the part that was left out.
  if (!complete || lines.some((line) => BY_A_SHELL.test(line.replace(AT_FIRST, ''))))
    return undefined;
  const isDifferent = lines.some((line) => A_DIFFERENCE.test(line));
  const complaints = new Map<string, boolean>();
  /** Whether one of these words stands anywhere. */
  const hasComplained = (words: readonly string[]): boolean => {
    const key = words.join('\n');
    const known = complaints.get(key);
    if (known !== undefined) return known;
    const found = lines.some((line) => words.some((word) => line.includes(word)));
    complaints.set(key, found);
    return found;
  };

  const wrote: Wrote[] = [];
  const checked: Story['checked'] = [];
  const signs = new Signs();
  const stands = new Map<string, { path: string; sign: string; at?: number }>();
  /** Folders of which every file may be another one since. */
  const renewed: string[] = [];
  const signOf = (path: string) => {
    const known = stands.get(path.toLowerCase());
    // On a Mac `A.ts` and `a.ts` are one file, and elsewhere two.
    if ((known && known.path !== path) || restless.some((one) => isIn(one, path)))
      return signs.fresh(true);
    return known?.sign ?? `${renewed.filter((folder) => isIn(folder, path)).length} ${path}`;
  };
  const renew = (folder: string) => {
    renewed.push(folder);
    for (const [key, one] of stands) if (isIn(folder, one.path)) stands.delete(key);
  };
  const write = (path: string, sign: string, more: Omit<Wrote, 'path' | 'before' | 'sign'>) => {
    wrote.push({ path, before: signOf(path), sign, ...more });
    for (const one of stands.values())
      if (mayBeTheSame(one.path, path)) one.sign = signs.fresh(true);
    stands.set(path.toLowerCase(), { path, sign, at: wrote.length - 1 });
  };
  const nobodyKnows = { before: '', sign: '', hasRun: true };

  for (const { check, work = -1, loose, beside, mute, of } of moments) {
    if (check !== undefined) {
      checked.push({ check, at: wrote.length, beside });
      continue;
    }
    const { pass, fail, skip } = conclusion.works[work] ?? UNKNOWN;
    const isSure = pass && !fail && !skip;
    const { complains, touches = [] } = works[work] ?? {};
    const isKnown = isSure || (complains !== undefined && pass && !skip && !mute);
    const hasRun = isKnown && !hasComplained(complains ?? []);
    for (const touch of touches) {
      const { path = ANY_FILE, from, aside } = touch;
      if (touch.compared) {
        if (isDifferent) continue;
        // The change of one of them may have done nothing.
        for (const one of [path, from ?? '']) signs.doubt(signOf(one));
      } else if (path === ANY_FILE && of !== undefined && checks[of]?.script) {
        wrote.push({ ...nobodyKnows, of });
      } else if (touch.below && from && !loose && listed.isEmpty) {
        // The list shows that it put back what the command changed there, and nothing else.
        const own = new Set(wrote.flatMap((one) => (one.aside ? [] : (one.path ?? []))));
        for (const file of own) if (isIn(path, file)) write(file, signOf(from + file), { hasRun });
      } else if (path === ANY_FILE || touch.below || loose) {
        renew(path);
        if (aside) continue;
        if (path === ANY_FILE || loose) wrote.push(nobodyKnows);
        else wrote.push({ path, before: '', sign: signs.fresh(), hasRun });
      } else {
        const source = from === undefined ? undefined : stands.get(from.toLowerCase());
        const isArrived = !touch.mayBeFolder || signOf(path) !== GONE;
        let sign = signs.fresh(!(hasRun && touch.other));
        if (hasRun && touch.gone) sign = GONE;
        else if (hasRun && from !== undefined && isArrived) sign = signOf(from);
        write(path, sign, {
          hasRun,
          ...(aside ? { aside } : {}),
          ...(source?.at !== undefined ? { copied: source.at } : {}),
          ...(isSure && touch.by ? { by: touch.by } : {}),
          ...(touch.searched ? { searched: true } : {}),
        });
      }
    }
  }
  return { wrote, checked, signs };
}

/** Whether a path in a folder of which nobody knows the name can be the other one: `$TMPDIR/a`. */
const mayBeTheSame = (a: string, b: string): boolean =>
  a.startsWith(TEMPORARY) !== b.startsWith(TEMPORARY) &&
  a.slice(a.lastIndexOf('/')) === b.slice(b.lastIndexOf('/'));

function listOf({ callId, input, result }: Activity, earlier?: () => Iterable<Activity>): Listed {
  const changed = result?.kind === 'command' ? result.changed : undefined;
  // Names that differ in upper and lower case only can be one file.
  const own = new Set(namesIn(changed).map((path) => path.toLowerCase()));
  const names = (path: string) => own.has(path.toLowerCase());
  const isWhole = changed?.complete === true && !changed.shared;
  const folder = input.kind === 'command' ? input.cwd : undefined;
  let before: Set<string> | undefined;
  /** An ignored file is in no list. One that a list from the same folder named is not ignored. */
  const mayBeNamed = (path: string) => {
    before ??= new Set(
      [...(earlier?.() ?? [])].flatMap((one) =>
        one.callId !== callId &&
        one.input.kind === 'command' &&
        one.input.cwd === folder &&
        one.result?.kind === 'command'
          ? namesIn(one.result.changed)
          : [],
      ),
    );
    return before.has(path);
  };
  const lineOf = (path: string): [string, string] | undefined => {
    const file = changed?.files.find((one) => nameOf(one.path) === path);
    if (!isWhole || file?.change !== 'update' || file.linesUnknown) return undefined;
    if (file.linesAdded !== 1 || file.linesRemoved !== 1) return undefined;
    const lines = file.hunks?.flatMap((hunk) => hunk.lines) ?? [];
    const at = lines.findIndex((line) => line.startsWith('-'));
    const [was = '', is = ''] = lines.slice(at, at + 2);
    if (lines.filter((line) => /^[-+]/.test(line)).length !== 2 || !is.startsWith('+')) return;
    return A_PLAIN_LINE.test(was) && A_PLAIN_LINE.test(is)
      ? [was.slice(1), is.slice(1)]
      : undefined;
  };
  return {
    lineOf,
    names,
    isEmpty: own.size === 0,
    isAsBefore: (path) => isWhole && folder !== undefined && !names(path) && mayBeNamed(path),
  };
}

/** What `sed` counts as one sign is one here as well, and nothing in it was made unreadable. */
const A_PLAIN_LINE = /^(?!.*\[redacted)[\t -~]{1,1000}$/i;

const nameOf = (path: string): string => resolveFolder('/', path) ?? path;
const namesIn = (changed: CommandChanges | undefined): string[] =>
  (changed?.files ?? []).flatMap(({ path, movedFrom = path }) => [path, movedFrom]).map(nameOf);
