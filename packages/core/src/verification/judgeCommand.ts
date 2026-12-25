import type { ExitStatus } from '@salidium/protocol';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import type { CommandWrite, UnreadWrite } from '../shell/changes.ts';
import type { Activity, VerificationOutcome } from '../state/runState.ts';
import { type GitWork, isDirect, OF_OTHERS, type PlannedCheck } from './checkTable.ts';
import { type Complaint, complaintsIn } from './complaints.ts';
import {
  type Conclusion,
  concludeChecks,
  type Ending,
  NOBODY,
  type Open,
} from './concludeChecks.ts';
import {
  absentProgram,
  addSummaries,
  failuresOf,
  missedCoverage,
  parseRunnerSummaries,
  RUNNER_METHOD,
  type RunnerSummary,
  stripAnsi,
} from './parseRunnerOutput.ts';
import { type CommandPlan, planCommand, type Work } from './planCommand.ts';
import { ANYWHERE, NOWHERE, type Said, stepsIn } from './recordedLines.ts';
import { saysItFailed } from './signsOfFailure.ts';
import { ALWAYS_SAYS, endsWell, hasFailures, saysItBroke, showsEnd } from './whoPrinted.ts';

/** A file that a command changed, by its words. */
export interface JudgedWrite extends CommandWrite {
  /** Whether a move or a removal happened: the record shows it, denies it, or leaves it open. */
  did: 'yes' | 'no' | 'open';
  /** Behind each check that may not have seen it. */
  place: number;
}

export type JudgedUnread = UnreadWrite & { place: number };

/** What a command came to: one judgment, for its checks, its files and its commits. */
export interface JudgedCommand {
  runs: CheckedRun[];
  files: JudgedWrite[];
  unread: JudgedUnread[];
  /** The place of the last step that may have written a file which its words do not name. */
  lastStep?: number;
  /** The place of the last check. */
  lastCheck?: number;
  /** Also work of the agent stands beside that of Git or of a package manager. */
  besideGit: boolean;
  /** A step of it may still be at work when its shell has ended. */
  goesOn?: true;
  git: GitWork;
  plan: CommandPlan;
  exit: ExitStatus;
  output: string;
  /** Why nothing is known of its end. */
  open?: string;
}

/** What stands in an output where the program of the agent, or Salidium, cut it. */
const CUT =
  /^<persisted-output>|^\.\.\. \[[\d,]+ (?:characters|chars|lines) truncated\] \.\.\.$|^… \[\d+ chars omitted by Salidium\] …$/m;
/** Codes of a command that a signal ended: somebody stopped it, or the system did. */
const STOPPED = new Set([130, 137, 143]);
/** `timeout` ends so when the time was over. */
const OUT_OF_TIME = 124;

/** Holds a command against its record. `from` is the session's folder. */
export function judgeCommand(
  activity: Activity & { plan?: CommandPlan },
  from?: string,
  provider?: string,
): JudgedCommand {
  const input = activity.input.kind === 'command' ? activity.input : undefined;
  const { command = '', cwd = from } = input ?? {};
  const result = activity.result?.kind === 'command' ? activity.result : undefined;
  const exit: ExitStatus = activity.exit ?? result?.exit ?? { observation: 'unknown' };
  const output = stripAnsi(result?.outputExcerpt ?? activity.errorExcerpt ?? '');
  // A line that redaction took out is of nobody.
  const lines = output.split(/\r?\n/).filter((line) => !line.includes(SUPPRESSED));
  const complaints = complaintsIn(lines);
  const plan = activity.plan
    ? { ...activity.plan, ...(complaints.length > 0 ? { lost: true as const } : {}) }
    : planCommand(command, cwd, complaints);
  const stopped = result?.interrupted
    ? 'interrupted'
    : result?.timedOut
      ? 'timed-out'
      : exit.code === OUT_OF_TIME && /\bg?timeout\s/.test(command)
        ? 'timed-out'
        : STOPPED.has(exit.code ?? 0)
          ? 'interrupted'
          : undefined;
  // An exit code of its own means the command came to its end, wherever it ran.
  const inBackground =
    exit.observation !== 'explicit' &&
    (input?.background === true || /^Command running in background/i.test(output));
  const open =
    activity.status === 'running' ? 'still-running' : inBackground ? 'background' : stopped;
  const code = exit.observation === 'explicit' ? (exit.code ?? 0) : undefined;
  const isKnown = open === undefined && exit.observation !== 'unknown';
  const fails = isKnown && (code ? code !== 0 : exit.observation === 'inferred-failure');
  const ending: Ending = {
    ...(isKnown && !(plan.quiet && !fails && provider !== 'codex')
      ? { ends: fails ? ('bad' as const) : ('ok' as const) }
      : {}),
    ...(isKnown && code ? { code } : {}),
    lines,
    // What redaction took out may have been any number of lines.
    complete:
      open === undefined &&
      result?.truncated !== true &&
      !CUT.test(output) &&
      !output.includes(SUPPRESSED),
    strict: provider === 'codex',
  };
  if (plan.checks.length + plan.works.length === 0)
    return {
      runs: [],
      files: [],
      unread: [],
      besideGit: false,
      git: {},
      plan,
      exit,
      output,
      ...(open ? { open } : {}),
    };
  const { runs, conclusion } = runsOf(plan, ending, output);
  const trials = trialsOf(plan, conclusion);
  for (const run of runs) {
    const trial = run.checks.length === 1 ? trials.get(run.place - 1) : undefined;
    if (trial) run.trial = trial;
  }
  const isStopped = open === 'interrupted' || open === 'timed-out';
  const isOpen = open !== undefined || !isKnown;
  const changed = changesOf(
    plan,
    conclusion,
    complaints,
    (work) => isOpen && !(isStopped && work.first),
  );
  return {
    runs,
    ...changed,
    plan,
    exit,
    output,
    ...(open ? { open } : {}),
  };
}

/** What the steps that ran changed, with a place behind each check that may not have seen it. */
function changesOf(
  { checks, works }: CommandPlan,
  conclusion: Conclusion,
  complaints: readonly Complaint[],
  isOpen: (work: Work) => boolean,
): Pick<
  JudgedCommand,
  'files' | 'unread' | 'lastStep' | 'lastCheck' | 'besideGit' | 'goesOn' | 'git'
> {
  const files = new Map<string, JudgedWrite>();
  /** What each file came to before the works that are taken back. */
  const before = new Map<string, Array<{ index: number; write: JudgedWrite | undefined }>>();
  const ran = (index: number) => conclusion.works[index]?.pass || conclusion.works[index]?.fail;
  /** How often each file is moved or removed. */
  const tries = Map.groupBy(
    works.flatMap((work, index) => (ran(index) ? work.files.flatMap(goesFrom) : [])),
    (path) => path,
  );
  const unread: JudgedUnread[] = [];
  const git: GitWork = {};
  const last = checks.findLastIndex((check) => !check.script);
  let lastStep: number | undefined;
  let besideGit = false;
  for (const [index, work] of works.entries()) {
    if (!ran(index)) continue;
    const { pass, skip, after } = conclusion.works[index] ?? { ...UNKNOWN, after: last };
    // Between the last check that may not have seen it and the next one.
    const place = after + 1.5;
    if (pass) Object.assign(git, work.git);
    if (work.unread.length > 0 || work.own) lastStep = Math.max(lastStep ?? 0, place);
    if (work.files.length > 0 || work.own || work.unread.some(({ what }) => !OF_OTHERS.test(what)))
      besideGit = true;
    unread.push(...work.unread.map((one) => ({ ...one, place })));
    for (const write of work.files) {
      const known = files.get(write.path);
      if (write.back?.exact && pass && !skip && !isOpen(work)) {
        const { since } = write.back;
        const old = before.get(write.path)?.find((one) => one.index >= since);
        if (old?.write) files.set(write.path, old.write);
        else files.delete(write.path);
        continue;
      }
      const earlier = before.get(write.path);
      if (earlier) earlier.push({ index, write: known });
      else before.set(write.path, [{ index, write: known }]);
      // Made and removed again by the same command.
      if (write.change === 'delete' && known?.whole && !write.maybe && !skip) {
        files.delete(write.path);
        continue;
      }
      const [goes] = goesFrom(write);
      const isFirst = work.first && !isOpen(work);
      let did: JudgedWrite['did'] = isOpen(work) ? 'open' : 'yes';
      if (goes !== undefined) {
        const refused = timesRefused(complaints, write);
        const isAlone = work.files.length === 1 || work.byGit || refused > 0;
        if (!pass && isAlone) did = 'no';
        if (!work.byGit && refused >= (tries.get(goes)?.length ?? 1)) did = 'no';
        // What was gone after the first try is still gone when the second one fails.
        if (did === 'no' && known?.change === write.change && known.did !== 'no') continue;
      }
      // A file that was moved or made here, and then written again, still is that file.
      const same =
        write.change === 'update' && !write.movedFrom && !known?.maybe ? known : undefined;
      const movedFrom = write.movedFrom ?? same?.movedFrom;
      if (write.movedFrom && files.get(write.movedFrom)?.change !== 'delete')
        files.delete(write.movedFrom);
      files.set(write.path, {
        ...write,
        place,
        did,
        ...(movedFrom ? { movedFrom } : {}),
        ...(write.whole || same?.whole ? { whole: true as const } : {}),
        ...(write.maybe || (skip && !isFirst && goes !== undefined)
          ? { maybe: true as const }
          : {}),
      });
    }
  }
  return {
    files: [...files.values()],
    unread,
    ...(lastStep === undefined ? {} : { lastStep }),
    ...(last < 0 ? {} : { lastCheck: last + 1 }),
    besideGit,
    ...(conclusion.works.some(({ ends }, index) => ran(index) && ends === Number.POSITIVE_INFINITY)
      ? { goesOn: true as const }
      : {}),
    git,
  };
}

/** Checks that ran while a file was changed for them only, each with that file. */
function trialsOf(
  { works }: CommandPlan,
  { works: done, checks }: Conclusion,
): Map<number, string> {
  const trials = new Map<number, string>();
  for (const [index, { files }] of works.entries())
    for (const { back, path } of files) {
      const end = done[index];
      if (!back || !end?.pass) continue;
      const first = works.findIndex(
        (work, i) => i >= back.since && i < index && work.files.some((one) => one.path === path),
      );
      const begun = done[first];
      if (!begun || !(begun.pass || begun.fail)) continue;
      for (const [check, { begins }] of checks.entries())
        if (begins > begun.ends && begins < end.ends) trials.set(check, path);
    }
  return trials;
}

const UNKNOWN = { pass: true, fail: true, skip: true };

/** Where the file was that a move or a removal takes away. */
const goesFrom = ({ path, movedFrom, change }: CommandWrite): string[] =>
  movedFrom ? [movedFrom] : change === 'delete' ? [path] : [];

/** How often the record says that this move or removal did not happen. */
function timesRefused(
  complaints: readonly Complaint[],
  { path, movedFrom, named }: CommandWrite,
): number {
  const programs = movedFrom ? ['mv'] : ['rm', 'unlink'];
  const goes = movedFrom ?? path;
  const into = movedFrom ? path.replace(/\/[^/]*$/, '') : undefined;
  const isMeant = (name: string) =>
    name === named || name === goes || (into !== undefined && endsWith(into, name));
  let times = 0;
  for (const one of complaints)
    if (programs.includes(one.program) && one.names.some(isMeant)) times += one.times;
  return times;
}

const endsWith = (path: string, name: string) =>
  path === name || path.endsWith(`/${name.replace(/^\.\/|\/+$/g, '')}`);

export interface CheckedRun {
  /** Where in the command it ran: the number of its last check. */
  place: number;
  /** Several: one of them, and nobody knows which. */
  checks: PlannedCheck[];
  summary?: RunnerSummary;
  end: VerificationOutcome;
  caveats: string[];
  /** The file that was changed for this run only, and put back after it. */
  trial?: string;
}

/** What each check of a command came to, by what it printed and by how the command ended. */
function runsOf(
  plan: CommandPlan,
  ending: Ending,
  output: string,
  contradicts = false,
): { runs: CheckedRun[]; conclusion: Conclusion } {
  const { checks } = plan;
  // The script or the program that is not there checked nothing, so it did not fail.
  const absent = ending.ends === 'bad' ? absentProgram(output, ending.code) : undefined;
  const missing =
    absent?.name === undefined
      ? -1
      : checks.findIndex(({ check }) => namesProgram(check, absent.name ?? ''));
  const first: Conclusion = concludeChecks(plan, ending) ?? {
    checks: checks.map(() => ({ ...UNKNOWN, at: ANYWHERE, begins: 0 })),
    works: plan.works.map(() => ({ ...UNKNOWN, ends: 0, after: checks.length - 1 })),
    whoFailed: () => NOBODY,
    own: [],
    trust: 'none',
  };
  // A result that no step can have printed, as the shell is understood: then the exit code is not
  // understood either (`setopt pipefail` in the settings of a person), and the result stands.
  if (
    ending.ends !== undefined &&
    first.checks.some(({ pass, fail }) => !pass && !fail) &&
    isPrintedByNobody(plan, first, output)
  )
    return runsOf(plan, { ...ending, ends: undefined, code: undefined }, output, true);
  const { results, perhaps, unowned, goesOn, shared, said, managed } = printedBy(
    plan,
    first,
    ending,
  );
  // `sh: esbuild: command not found` is said by the shell of a script. Of one such step it is that.
  if (absent && missing < 0) {
    const [script, another] = checks.flatMap(({ runner, script: isOwn }, index) =>
      first.checks[index]?.fail && (isOwn || /^(?:npm-script|make)$/.test(runner)) ? [index] : [],
    );
    if (script !== undefined && another === undefined) said.set(script, { end: 'bad' });
  }
  if (missing >= 0) {
    const line = ending.lines.findLastIndex((text) => text.includes(absent?.name ?? ''));
    said.set(missing, { end: 'bad', ...(first.own.includes(line) ? {} : { line }) });
  }
  // Tests can pass, and their run can still fail for another reason.
  const without = new Map(
    [...said].map(([index, { end, line }]) => [index, end === 'ok' ? { line } : { end, line }]),
  );
  const conclusion =
    (said.size === 0 ? first : concludeChecks(plan, ending, said, [first.trust])) ??
    concludeChecks(plan, ending, without, [first.trust]) ??
    first;
  const can = conclusion.checks;
  const candidates = checks.flatMap(({ script }, index) =>
    can[index]?.fail && !script ? [index] : [],
  );
  const { someFailed: isSure, suspects } = candidates.length > 0 ? conclusion.whoFailed() : NOBODY;
  const someFailed = isSure && !absent;

  const out: CheckedRun[] = [];
  const told = new Set<number>();
  const joint = (indices: readonly number[], summary?: RunnerSummary) => {
    out.push({
      checks: indices.flatMap((index) => checks[index] ?? []),
      ...(summary ? { summary } : {}),
      end: 'fail',
      caveats: ['failure-not-attributed'],
      place: (indices.at(-1) ?? 0) + 1,
    });
    for (const index of indices) if (!results.has(index)) told.add(index);
  };
  for (const { indices, summary } of shared) {
    if (summary.outcome !== 'fail') continue;
    const possible = indices.filter((index) => can[index]?.fail);
    const [only, another] = possible;
    if (another !== undefined) joint(possible, summary);
    else if (only !== undefined) results.set(only, summary);
  }
  const isSureOf = (index: number) => can[index]?.fail && !can[index]?.pass && !can[index]?.skip;
  for (const { indices, scripts } of unowned) {
    const possible = indices.filter((index) => can[index]?.fail);
    if (
      scripts &&
      possible.length > 0 &&
      !possible.some((index) => told.has(index) || isSureOf(index))
    ) {
      joint([...possible, ...scripts.filter((index) => can[index]?.fail)].sort((a, b) => a - b));
      continue;
    }
    if (possible.length === 0 || indices.some((index) => told.has(index) || isSureOf(index)))
      continue;
    const likely = possible.length === 1 ? perhaps.get(possible[0] ?? -1) : undefined;
    out.push({
      checks: possible.flatMap((index) => checks[index] ?? []),
      ...(likely ? { summary: likely } : {}),
      end: 'unknown',
      caveats: ['failure-not-attributed'],
      place: (possible.at(-1) ?? 0) + 1,
    });
    for (const index of possible) told.add(index);
  }
  const hasFailed = (index: number) =>
    told.has(index) || results.get(index)?.outcome === 'fail' || isSureOf(index);
  if (someFailed && candidates.length > 1 && !candidates.some(hasFailed)) joint(candidates);
  else if (managed.length > 1 && !managed.some(hasFailed)) joint(managed);

  const tells = [...stepsIn(plan.body)].some((step) => step.tells);
  for (const [index, check] of checks.entries()) {
    const one = can[index];
    if (!one || told.has(index)) continue;
    const { pass, fail, skip, why } = one;
    const summary = results.get(index);
    const likely = summary ? undefined : perhaps.get(index);
    const group = shared.find(({ indices }) => indices.includes(index));
    // Only what it prints shows that a script checks something.
    if (check.script && !summary && !likely) continue;
    const caveats: string[] = [];
    let end: VerificationOutcome = 'unknown';
    if (index === missing) caveats.push('not-started');
    else if (summary?.outcome === 'unknown') caveats.push('no-tests-ran');
    else if (summary?.outcome === 'fail') {
      end = 'fail';
      if (first.checks[index]?.fail === false) caveats.push('exit-masked');
    } else if (summary) {
      end = pass && said.get(index)?.end !== 'bad' ? 'pass' : 'partial';
      if (contradicts && end === 'pass') end = 'partial';
      if (end === 'partial') caveats.push('exit-summary-mismatch');
      else if (fail) caveats.push('exit-hidden', ...(why ? [`hidden-by-${why}`] : []));
      // Another package or an earlier round may have failed in the part that is missing.
      const isCut = !ending.complete || (check.again === true && check.shown !== 'all');
      if (end === 'pass' && fail && isCut) end = 'unknown';
      // The line of a failure would not have come through.
      if (
        end === 'pass' &&
        fail &&
        !summary.addsUp &&
        !isSureToShow(check, summary.runner, ending.lines, tells)
      ) {
        end = 'unknown';
        caveats.push('part-hidden');
      }
      // The tests of the script passed, and something behind them did not or says what nobody knows.
      if (end === 'pass' && fail && goesOn.has(index)) {
        end = 'unknown';
        caveats.push('script-goes-on');
      }
    } else if (!pass && !fail) continue;
    else if (group?.summary.outcome === 'fail' && fail) end = 'fail';
    else if (pass && !fail && !skip && isLeftOut(check, ending.lines))
      caveats.push('maybe-skipped');
    else if (pass && !fail && !skip) {
      // In an output that is not whole, a failure that nobody can place is a doubt about a good end.
      if (!ending.complete && (likely ?? group?.summary)?.outcome === 'fail')
        caveats.push('result-shared');
      else end = 'pass';
    } else if (absent && fail) caveats.push('program-absent');
    else if (fail && ((!pass && !skip) || (someFailed && candidates.length === 1))) {
      end = 'fail';
      if (said.get(index)?.end === 'bad') caveats.push('failure-printed');
    } else if (suspects.includes(index)) caveats.push('failure-not-attributed');
    else if (group) caveats.push('result-shared');
    else if (why === 'background') caveats.push('background');
    else if (!fail) caveats.push('maybe-skipped');
    else if (ending.ends !== undefined && why) caveats.push('exit-hidden', `hidden-by-${why}`);
    // Numbers that this check or another step printed. How it ended says only the command.
    if (likely && !caveats.includes('result-shared')) caveats.push('result-shared');
    const shownNumbers =
      summary ?? (likely && (end === 'unknown' || end === likely.outcome) ? likely : undefined);
    out.push({
      checks: [check],
      ...(shownNumbers ? { summary: shownNumbers } : {}),
      end,
      caveats,
      place: index + 1,
    });
  }
  return { runs: out.sort((a, b) => a.place - b.place), conclusion };
}

/** Whether a runner printed a result that is asked for only by checks that cannot have run. */
function isPrintedByNobody({ checks }: CommandPlan, { checks: can }: Conclusion, output: string) {
  const ran = new Set(
    checks.flatMap(({ runner }, index) => (can[index]?.pass || can[index]?.fail ? [runner] : [])),
  );
  return checks.some((check, index) => {
    if (can[index]?.pass || can[index]?.fail || !isDirect(check) || ran.has(check.runner))
      return false;
    return parseRunnerSummaries(check.runner, output, check.method).some(
      ({ runner }) => runner === check.runner,
    );
  });
}

/** Its words let it end well where there is nothing to run. */
const isLeftOut = ({ check, shown }: PlannedCheck, lines: readonly string[]) =>
  (/ --if-present\b/.test(check) &&
    !(shown === 'all' && lines.some((line) => /^> \S+@\S+ /.test(line)))) ||
  (/ (?:--filter|-F|-r|--recursive)\b/.test(check) &&
    (shown !== 'all' || lines.some((line) => /^No projects matched the filters/.test(line))));

/** Whether the record would show it for sure when this check had failed, or only when it had passed. */
const isSureToShow = (
  { shown, through = [] }: PlannedCheck,
  runner: string,
  printed: readonly string[],
  others: boolean,
  of: 'any' | 'pass' = 'any',
) =>
  shown === 'all' ||
  (shown === 'cut' && through.length > 0 && showsEnd(runner, through, printed, others, of));

interface Printed {
  /** The results that a check printed. */
  results: Map<number, RunnerSummary>;
  /** A result that this check or another step printed. */
  perhaps: Map<number, RunnerSummary>;
  /** One of these checks, or another program that the command ran, printed a failure. */
  unowned: Array<{ indices: number[]; scripts?: readonly number[] }>;
  /** Scripts below whose last result stands something that is no end of a runner. */
  goesOn: Set<number>;
  /** Checks of one kind that printed more or fewer results than there are checks. */
  shared: Array<{ indices: number[]; summary: RunnerSummary }>;
  /** The same for the walk. */
  said: Map<number, Said>;
  /** Scripts of which a package manager or make says that one failed. */
  managed: number[];
}

/** Which check printed what. In doubt none of them gets it. */
function printedBy(plan: CommandPlan, conclusion: Conclusion, ending: Ending): Printed {
  const { checks } = plan;
  const { checks: can, own } = conclusion;
  const { lines } = ending;
  const out: Printed = {
    results: new Map(),
    perhaps: new Map(),
    unowned: [],
    goesOn: new Set(),
    shared: [],
    said: new Map(),
    managed: [],
  };
  const ran = checks.flatMap(({ shown }, index) =>
    shown !== 'none' && (can[index]?.pass || can[index]?.fail) ? [index] : [],
  );
  /** Between which two of the lines that steps printed themselves it ran. */
  const pieceOf = (index: number) => {
    const at = can[index]?.at ?? NOWHERE;
    const isOne = at > 0 && (at & (at - 1)) === 0;
    return isOne && checks[index]?.shown !== 'later' && can[index]?.why !== 'background'
      ? Math.log2(at)
      : -1;
  };
  // Of a script called `check` nobody knows what it prints. It gets what no other check can have printed.
  const isAnything = (index: number) =>
    checks[index]?.method === 'other' || checks[index]?.script === true;
  const [scripts, known] = [ran.filter(isAnything), ran.filter((index) => !isAnything(index))];
  // Programs that print results of their own form are told apart by them.
  const hasOwnForm = known.every((index) => {
    const check = checks[index];
    return check !== undefined && isDirect(check) && RUNNER_METHOD[check.runner] !== undefined;
  });
  const kindOf = (index: number) => checks[index]?.[hasOwnForm ? 'runner' : 'method'];
  const families = [
    ...Map.groupBy(known, kindOf).values(),
    ...(scripts.length > 0 ? [scripts] : []),
  ];
  /** Whether a check whose kind is known may have printed this result. */
  const isOfKnown = ({ runner }: RunnerSummary) =>
    known.some((index) => {
      const check = checks[index];
      return check && isDirect(check) && RUNNER_METHOD[check.runner] !== undefined
        ? check.runner === runner
        : check?.method === RUNNER_METHOD[runner];
    });
  // A script of the shell, of a package manager or of make often runs the tests itself. A file of
  // code that is named after a check has its own work.
  const runsTests = scripts.some((index) => !CODE_FILE.test(checks[index]?.check ?? ''));
  const order = new Map<number, number>();
  const tellers: number[] = [];
  /** Checks and programs that may print words of their own, in the order in which they stand. */
  const prints: string[] = [];
  let hasText = false;
  let steps = 0;
  for (const [at, step] of [...stepsIn(plan.body)].entries()) {
    steps = at + 1;
    if (step.check !== undefined) {
      order.set(step.check, at);
      prints[at] = checks[step.check]?.check ?? '';
    } else if (step.tells) {
      tellers.push(at);
      prints[at] = `${step.by} `;
      hasText ||= step.tells === 'text';
    }
  }
  const saysOf = (index: number, text: string) => {
    const check = checks[index];
    const behind = prints.slice((order.get(index) ?? 0) + 1).filter(Boolean);
    return check !== undefined && saysItFailed(check, text, behind);
  };
  for (const alike of families) {
    const isScripts = alike === scripts;
    const isPlaced = alike.every((index) => pieceOf(index) >= 0);
    for (const [piece, group] of Map.groupBy(alike, (index) => (isPlaced ? pieceOf(index) : -1))) {
      const text =
        piece < 0
          ? lines.join('\n')
          : lines.slice(piece > 0 ? (own[piece - 1] ?? -1) + 1 : 0, own[piece]).join('\n');
      const before = out.results.size;
      const places = group.map((index) => order.get(index) ?? 0);
      const beside = [
        ...tellers,
        ...(isScripts ? [] : scripts.map((index) => order.get(index) ?? 0)),
      ];
      const isLoop = group.some((index) => checks[index]?.again);
      const others: Others | undefined =
        beside.length === 0
          ? undefined
          : isLoop
            ? 'loop'
            : beside.every((at) => places.every((place) => place < at))
              ? 'after'
              : beside.every((at) => places.every((place) => place > at))
                ? 'before'
                : 'any';
      readPiece(out, plan, can, group, text, ending, {
        isAlone: isScripts || group.length === ran.length,
        ...(others ? { others } : {}),
        hasText,
        ...(isScripts ? { not: isOfKnown } : { mayRunTests: runsTests }),
        ...(tellers.length === 0 && !isScripts ? { scripts } : {}),
        // Any step behind it may have printed a line below its result.
        isLast: Math.max(...places) + 1 >= steps && !isLoop,
      });
      if (piece < 0 || out.results.size === before) continue;
      for (const index of group) {
        // In the order of the command, between the lines around it.
        const line = (piece > 0 ? (own[piece - 1] ?? 0) : -1) + (index + 1) / (checks.length + 1);
        if (out.results.has(index)) out.said.set(index, { ...out.said.get(index), line });
      }
    }
  }
  // It ended with an error, and words that only a check of this kind prints say whose it was.
  if (ending.ends === 'bad' && !hasText)
    for (const alike of Map.groupBy(ran, (index) => checks[index]?.method ?? '').values()) {
      const [only, another] = alike.filter((index) => can[index]?.fail);
      const check = checks[only ?? -1];
      if (!check || only === undefined || another !== undefined) continue;
      if (out.results.has(only) || out.said.has(only)) continue;
      const text = lines.join('\n');
      // A type check prints what a build prints too.
      const isOfOthers = ran.some((index) => {
        return checks[index]?.method !== check.method && saysOf(index, text);
      });
      if (!isOfOthers && saysOf(only, text)) out.said.set(only, { end: 'bad' });
    }
  // A package manager and make say when a script of theirs failed.
  for (const [runner, managed] of Map.groupBy(ran, (index) => checks[index]?.runner ?? '')) {
    if (!/^(?:npm-script|make)$/.test(runner) || plan.scripts > 0) continue;
    const failures = failuresOf(lines.join('\n'), runner);
    const possible = managed.filter((index) => can[index]?.fail);
    if (failures > 0 && failures < possible.length) out.managed = possible;
    else if (failures > 0)
      for (const index of possible) out.said.set(index, { ...out.said.get(index), end: 'bad' });
  }
  return out;
}

/** A file of code that a program runs, and no script of the shell. */
const CODE_FILE =
  /^(?:\w+=\S* )*(?:npx )?(?:node|tsx|ts-node|bun|deno|python[\d.]*|ruby|perl|php)\s/;
/** Where steps stand that may have printed a result which is none of these checks. */
type Others = 'after' | 'before' | 'any' | 'loop';
/** What stands where a check that broke would say so: before its result, behind it, or anywhere. */
const beside = (
  text: string,
  others: Others,
  read: (part: string) => ReadonlyMap<string, unknown>,
) =>
  others === 'after'
    ? beforeFirst(text, read)
    : others === 'before'
      ? behindLast(text, read)
      : text;

/** The results of these checks among those of other steps, by their number and their order. */
function ownOf(
  summaries: readonly RunnerSummary[],
  checks: number,
  isOneRunner: boolean,
  others: Others,
): readonly RunnerSummary[] | undefined {
  const isSaid = isOneRunner && ALWAYS_SAYS.test(summaries[0]?.runner ?? '');
  if (!isSaid || others === 'loop' || summaries.length < checks) return undefined;
  if (summaries.length === checks) return summaries;
  if (others === 'any') return undefined;
  return others === 'after' ? summaries.slice(0, checks) : summaries.slice(-checks);
}

/** What stands below the last result. */
function behindLast(text: string, read: (part: string) => ReadonlyMap<string, unknown>): string {
  const lines = text.split('\n');
  let [yes, no] = [0, lines.length];
  while (no - yes > 1) {
    const middle = (no + yes) >> 1;
    if (read(lines.slice(middle).join('\n')).size > 0) yes = middle;
    else no = middle;
  }
  const last = lines.slice(yes);
  return last.slice(beforeFirst(last.join('\n'), read).split('\n').length + 1).join('\n');
}

/** Whether the later parts of a script, below its first results, all went well as far as they say. */
function restEndsWell(text: string, others: boolean): boolean {
  let rest = text;
  for (let round = 0; round < 5; round += 1) {
    const [one, ...more] = parseRunnerSummaries('npm-script', rest, 'test');
    if (!one) return endsWell(rest, others);
    if ([one, ...more].some(({ outcome }) => outcome !== 'pass') || hasFailures(rest)) return false;
    const { runner } = one;
    rest = behindLast(rest, (part) => {
      const found = parseRunnerSummaries('npm-script', part, 'test');
      return new Map(found[0]?.runner === runner ? [[runner, found]] : []);
    });
  }
  return false;
}

/** What stands above the first result. */
function beforeFirst(text: string, read: (part: string) => ReadonlyMap<string, unknown>): string {
  const lines = text.split('\n');
  const isIn = (n: number) => read(lines.slice(0, n).join('\n')).size > 0;
  let [no, yes] = [0, lines.length];
  while (yes - no > 1) {
    const middle = (no + yes) >> 1;
    if (isIn(middle)) yes = middle;
    else no = middle;
  }
  return lines.slice(0, no).join('\n');
}

/** What else is known of a piece of the output. */
interface Around {
  /** No other check may have printed a result of another kind there. */
  isAlone: boolean;
  others?: Others;
  /** One of the others shows a text that was written before. */
  hasText: boolean;
  /** A script beside them may run the same tests. */
  mayRunTests?: boolean;
  /** Nothing but these scripts, which are checks too, may have printed it instead. */
  scripts?: readonly number[];
  /** Results that other checks of the command may have printed. */
  not?: (one: RunnerSummary) => boolean;
  /** No step stands behind them. */
  isLast: boolean;
}

/** Gives the results in a piece of the output to the checks that ran there. */
function readPiece(
  out: Printed,
  { checks }: CommandPlan,
  can: readonly Open[],
  group: readonly number[],
  text: string,
  { lines: printed, complete }: Ending,
  { isAlone, others, hasText, mayRunTests, scripts, not, isLast }: Around,
): void {
  const summariesIn = (part: string) => {
    const byRunner = new Map<string, RunnerSummary[]>();
    const kinds = Map.groupBy(
      group,
      (index) => `${checks[index]?.runner} ${checks[index]?.method}`,
    );
    for (const [index = 0] of kinds.values()) {
      const { runner = '', method = '' } = checks[index] ?? {};
      const found = parseRunnerSummaries(runner, part, method).filter(
        (one) => (isAlone || (RUNNER_METHOD[one.runner] ?? method) === method) && !not?.(one),
      );
      if (found[0]) byRunner.set(found[0].runner, found);
    }
    return byRunner;
  };
  /** The same without the lines that say that no test ran: they are words of a run that broke. */
  const resultsIn = (part: string) =>
    new Map(
      [...summariesIn(part)].filter(([, all]) => all.some(({ outcome }) => outcome !== 'unknown')),
    );
  /** Only the results of these runners: that of another one below them is a later part. */
  const onlyOf = (runners: ReadonlyMap<string, unknown>) => (part: string) =>
    new Map([...resultsIn(part)].filter(([runner]) => runners.has(runner)));
  const byRunner = summariesIn(text);
  let summaries = [...byRunner.values()].flat();
  if (others && summaries.length > 0) {
    const mine = ownOf(summaries, group.length, byRunner.size === 1, others);
    const { runner } = summaries[0] ?? { runner: '' };
    const passShows =
      complete &&
      group.every((index) => {
        const check = checks[index];
        return check && isSureToShow(check, runner, printed, true, 'pass');
      });
    const [first, second] = mine ?? [];
    // One that passed would have said so, and one that broke would have said that. Whether a
    // failure would have shown is asked for each check by itself.
    const isOwn =
      mine !== undefined &&
      passShows &&
      ((!hasText && !mayRunTests) || group.every((index) => !can[index]?.skip)) &&
      !(mayRunTests && group.some((index) => !isDirect(checks[index] as PlannedCheck))) &&
      ((first?.outcome === 'fail' && !second) || !saysItBroke(beside(text, others, resultsIn)));
    if (!isOwn) {
      const [one, another] = group;
      const sum = others === 'loop' || summaries.length === 1 ? addSummaries(summaries) : first;
      // What fails now, fails in this command, whoever ran it.
      const hasFailed =
        !hasText &&
        (summaries.some(({ outcome }) => outcome === 'fail') || missedCoverage(text).length > 0);
      if (one !== undefined && another === undefined && sum) {
        out.perhaps.set(one, sum);
        if (hasFailed) out.unowned.push({ indices: [one], ...(scripts ? { scripts } : {}) });
      } else {
        out.shared.push({
          indices: [...group],
          summary: { runner, rule: 'others', outcome: 'unknown' },
        });
        if (hasFailed) out.unowned.push({ indices: [...group], ...(scripts ? { scripts } : {}) });
      }
      return;
    }
    summaries = [...mine];
  }
  for (const index of group) {
    const check = checks[index];
    if (!check || isDirect(check) || summaries.length === 0) continue;
    if (!restEndsWell(behindLast(text, onlyOf(byRunner)), !isLast)) out.goesOn.add(index);
  }
  const summary = addSummaries(summaries);
  const [only = 0] = group;
  const isEach =
    group.length === 1 ||
    (summaries.length === group.length &&
      byRunner.size === 1 &&
      group.every((index) => !checks[index]?.again && can[index]?.why !== 'background'));
  const isOfTests = checks[only]?.method === 'test';
  const limits = isOfTests ? missedCoverage(text) : [];
  // What a check behind a pipe prints as an error comes out before its results.
  const isInOrder = group.length === 1 || group.every((index) => checks[index]?.shown === 'all');
  // The sum of several is the number of none.
  const { counts: _, ...plain } = summary ?? {
    runner: checks[only]?.runner ?? '',
    rule: 'coverage',
  };
  if (limits.length > 0 && !(isEach && isInOrder)) {
    out.shared.push({ indices: [...group], summary: { ...plain, outcome: 'fail' } });
    return;
  }
  if (summary && isEach)
    for (const [i, index] of group.entries())
      out.results.set(index, group.length === 1 ? summary : (summaries[i] ?? summary));
  else if (summary) {
    const [bad, another] = summaries.filter(({ outcome }) => outcome === 'fail');
    out.shared.push({
      indices: [...group],
      summary: bad && !another ? bad : { ...plain, outcome: summary.outcome },
    });
  }

  for (const index of group) {
    const check = checks[index];
    const outcome = out.results.get(index)?.outcome;
    if (outcome === 'fail') out.said.set(index, { end: 'bad' });
    const isWhole = check?.shown === 'all' && complete && limits.length === 0;
    if (outcome === 'pass' && isWhole && isDirect(check)) out.said.set(index, { end: 'ok' });
  }
  // A limit for the coverage that was missed belongs to the run printed before it.
  for (const at of limits) {
    const before = [...summariesIn(text.slice(0, at)).values()].flat().length;
    const index = group.length === 1 ? only : isEach ? group[before - 1] : undefined;
    // When the exit code shows that it passed, a test printed these words.
    if (index !== undefined && can[index]?.fail) out.said.set(index, { end: 'bad' });
  }
}

/** Whether a check is run by this program, or is this script. */
function namesProgram(check: string, name: string): boolean {
  const words = check.split(/\s+/);
  const base = (word: string | undefined) => word?.replace(/^.*\//, '');
  return words.some((word) => base(word) === base(name));
}
