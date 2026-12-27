import { isDirect, type PlannedCheck } from './checkTable.ts';
import type { Conclusion, Ending, Open } from './concludeChecks.ts';
import {
  addSummaries,
  endsOfResults,
  failuresBeside,
  hasFailureBeside,
  isClosing,
  isOfOneRun,
  isRestOfList,
  RUNNER_METHOD,
  type RunnerSummary,
  ranNothing,
  scriptFailed,
  summariesOf,
  withoutOthers,
  withoutPackagePrefix,
  withoutWords,
} from './parseRunnerOutput.ts';
import { type CommandPlan, planCommand, type Step } from './planCommand.ts';
import {
  ANYWHERE,
  backward,
  behindLines,
  common,
  NOWHERE,
  onward,
  type Places,
  type Said,
  stepsIn,
} from './recordedLines.ts';
import { goesOnUnseen, type ScriptText, scriptTextOf } from './scriptText.ts';
import { saysItFailed } from './signsOfFailure.ts';
import {
  ALWAYS_SAYS,
  type Asked,
  breaksBelow,
  closes,
  endsWell,
  hasFailures,
  hidesResult,
  holdsItsEnd,
  isFailure,
  mayComeThrough,
  ranItsScripts,
  SAYS_ONCE,
  saysItBroke,
  showsEnd,
} from './whoPrinted.ts';
import {
  brokeAbove,
  cutsAway,
  linesLeft,
  mayHideLimit,
  missedCoverage,
  missedLimits,
  saysAbove,
} from './wordsOfRunners.ts';

/*
 * Which check of a command printed which result.
 *
 * A runner does not say in which step it ran. So the results of an output are given to the checks by
 * what they are: those of one kind, in one piece of the output, in the order in which they stand.
 * That holds only when nothing else can have printed one of them. Where another step can have, a
 * result stays open: it is shown at the check with its numbers, and says nothing about its end.
 *
 * Checks are named here by their number in the plan.
 */
export interface Printed {
  /** The result that a check printed itself, and how many are added up in it. */
  results: Map<number, RunnerSummary & { sum?: number }>;
  /** A result that this check printed, or another step. */
  perhaps: Map<number, RunnerSummary>;
  /**
   * Results of these checks, and nobody knows which is whose. `from`: below which line they stand, when
   * the steps show that.
   */
  shared: Array<{ checks: number[]; summary: RunnerSummary; from?: number }>;
  /**
   * A failure that one of these checks printed, or another program that the command ran. `scripts`:
   * only these can have printed it instead, and they are checks too.
   */
  unowned: Array<{ checks: number[]; scripts?: readonly number[] }>;
  /** Scripts that printed something behind their last result which is no end of a runner. */
  goesOn: Set<number>;
  /** Checks below whose result stand the words of a program that broke. */
  broken: Set<number>;
  /** Scripts of which their package manager, or make, says that one failed. */
  managed: number[];
  /** Targets of make of which it says that they were ended from outside. */
  killed: Set<number>;
  /** Checks whose failure the output tells in words that are no result, if it is theirs. */
  worded: Set<number>;
  /** Checks that printed a result, and where they had failed that would stand there too. */
  sure: Set<number>;
  /** Of the others those whose numbers show that no test failed. An error outside of them would not. */
  told: Set<number>;
  /** Checks that printed a result, and nothing is missing of what they printed. */
  whole: Set<number>;
  /** What follows from all that for the walk through the command. */
  said: Map<number, Said>;
}

/** A step that may have printed a result which is none of the checks. */
interface Teller {
  /** Its place among the steps. */
  place: number;
  /** Between which of the recorded lines it ran. */
  at: Places;
  /** What it shows. */
  tells: Step['tells'];
}

const isText = ({ tells }: Teller) => tells === 'text' || tells === 'record';

/** What a step prints besides the results of its checks. */
interface Beside {
  /** The place of each check among the steps, or of the step that shows what it printed. */
  order: ReadonlyMap<number, number>;
  /** The steps that may have printed a result which is none of these checks. */
  tellers: readonly Teller[];
  /** How many steps there are. */
  steps: number;
  /** Whether no step stands between these two, but for what the first one goes through. */
  follows: (one: number, next: number) => boolean;
  /** Whether these words are those of a failure that only this check can have printed. */
  isFailureOf: (check: number, text: string) => boolean;
}

/** What `git log --oneline` prints: `1a2b3c4 Repair 2 failed tests`. */
const A_COMMIT = /^[0-9a-f]{7,40} (?:\([^)]*\) )?\S/;

/** In doubt none of the checks gets a result. */
export function printedBy(plan: CommandPlan, conclusion: Conclusion, ending: Ending): Printed {
  const { checks } = plan;
  const { checks: can, own, trust } = conclusion;
  const { lines } = ending;
  // The message of a commit may tell of a failure, and it is none of a check.
  const hasGit = [...stepsIn(plan.body)].some(({ loud }) => loud === 'git');
  const bare = withoutPackagePrefix(lines.join('\n'))
    .split('\n')
    .map((line) => (hasGit && A_COMMIT.test(line) ? '' : line));
  const out: Printed = {
    results: new Map(),
    perhaps: new Map(),
    shared: [],
    unowned: [],
    goesOn: new Set(),
    broken: new Set(),
    managed: [],
    killed: new Set(),
    worded: new Set(),
    sure: new Set(),
    told: new Set(),
    whole: new Set(),
    said: new Map(),
  };
  const beside = besideOf(plan, conclusion, ending);
  const orderOf = (index: number) => beside.order.get(index) ?? 0;
  const ran = checks
    .flatMap(({ shown, elsewhere }, index) => {
      const hasRun = can[index]?.pass || can[index]?.fail;
      // Where the step that shows its file did not run, nothing of it stands there.
      return shown !== 'none' && hasRun && !(elsewhere && !can[index]?.at) ? [index] : [];
    })
    .sort((a, b) => orderOf(a) - orderOf(b));
  const hasText = beside.tellers.some(isText);
  // Of a script called `check` nobody knows what it prints. It gets what no other can have printed.
  const isAnything = (index: number) =>
    checks[index]?.method === 'other' || checks[index]?.script === true;
  const [scripts, known] = [ran.filter(isAnything), ran.filter((index) => !isAnything(index))];
  // Their errors look alike, so another line has to tell whose they are.
  const compilers = COMPILERS.map((one) => ({
    ...one,
    alike: known.filter((index) => one.runs(checks[index] as PlannedCheck)),
  })).filter(({ alike }) => alike.length > 1);
  const isOfCompiler = (one: RunnerSummary) => compilers.some(({ rules }) => rules.test(one.rule));
  const starts = (index: number) => isDirect(checks[index] as PlannedCheck);
  // A script of the shell, of a package manager or of make often runs the tests itself. A file of
  // code that is named after a check has its own work.
  const pieces = new Map<number, Piece>();
  if (ending.complete && beside.tellers.length === 0 && scripts.length === 0)
    for (const alike of familiesOf(checks, known))
      for (const [index, piece] of piecesOf(alike, checks, bare, beside.follows))
        pieces.set(index, piece);
  const families = [
    ...familiesOf(checks, known).flatMap((alike) =>
      alike.some((index) => pieces.has(index)) ? alike.map((index) => [index]) : [alike],
    ),
    ...(scripts.length > 0 ? [scripts] : []),
  ];
  /**
   * The first and the last piece of the output in which a check may have run. The lines that steps
   * printed themselves cut it into pieces.
   */
  const spanOf = (index: number): Span => {
    const at = can[index]?.at ?? NOWHERE;
    if (trust !== 'order' || !at || checks[index]?.shown === 'later') return [0, own.length];
    const [first, last] = [Math.clz32(at & -at), Math.clz32(at)].map((bits) => 31 - bits);
    return [first ?? 0, Math.min(last ?? 0, own.length)];
  };
  /** Whether no step stands behind these, but for what only passes on what they print. */
  const isLast = (group: readonly number[]) =>
    !group.some((index) => checks[index]?.again) &&
    group.some((index) => {
      const place = beside.order.get(index) ?? 0;
      return place + (checks[index]?.through?.length ?? 0) + 1 >= beside.steps;
    });
  for (const alike of families) {
    const isScripts = alike === scripts;
    const isAlike = new Set(alike);
    const isDirectGroup = alike.every(starts);
    for (const { span, group } of apart(alike, spanOf)) {
      group.sort((a, b) => orderOf(a) - orderOf(b));
      const [first, last] = span;
      const piece = pieces.get(group[0] ?? -1);
      const from = piece?.from ?? (first > 0 ? (own[first - 1] ?? -1) + 1 : 0);
      const to = piece?.to ?? own[last];
      const part = bare.slice(from, to);
      const below = ending.complete
        ? part
        : bare.slice(Math.max(from, ending.whole ?? lines.length), to);
      const here = common(onward(behindLines(first)), backward(behindLines(last)));
      const isHere = (at: Places = NOWHERE) => common(at, here) !== NOWHERE;
      const tellers = beside.tellers.filter(({ at }) => isHere(at));
      /** Checks that may have run in this piece, and what one that printed into a file is shown in. */
      const near = ran.filter(
        (index) => checks[index]?.shown === 'later' || isHere(can[index]?.at),
      );
      /** Scripts that may have run the same tests and printed the end of this runner. */
      const mayRunTests = (runner: string) =>
        near.filter(
          (index) => scripts.includes(index) && !cutsAway(runner, checks[index]?.through),
        );
      const places = group.map(orderOf);
      const others = near.filter((index) => !isAlike.has(index));
      /** Scripts of another kind that ran here. They may run this kind of check as well. */
      const besideThem = others.filter((index) => !starts(index));
      /** The runners that a check of another kind starts itself. */
      const started = new Set(others.filter(starts).map((index) => checks[index]?.runner));
      const isLoop = group.some((index) => checks[index]?.again);
      const [before, sharedBefore] = [out.results.size, out.shared.length];
      const ownLines = readPiece(out, plan, can, group, part.join('\n'), ending, {
        isAlone: isScripts || group.length === ran.length,
        others: (runner = '') =>
          whereOthersStand(
            places,
            [
              ...tellers.map(({ place }) => place),
              ...(isScripts ? [] : mayRunTests(runner)).map(orderOf),
            ],
            isLoop,
          ),
        scriptsStand: whereOthersStand(places, besideThem.map(orderOf), isLoop),
        // A script may end well all the same: `eslint . || true`.
        isOfAnother: (one) =>
          others.some(
            (index) => (can[index]?.fail || !starts(index)) && mayPrint(checks[index], one),
          ),
        hasText: tellers.some(isText),
        hasRecord: tellers.some(({ tells }) => tells === 'record'),
        onlyCode: tellers.every(({ tells }) => tells === 'text'),
        ...(isScripts
          ? { not: (one) => known.some((index) => mayPrint(checks[index], one)) }
          : {
              mayRunTests: (runner) =>
                mayRunTests(runner).some((index) => !CODE_FILE.test(checks[index]?.check ?? '')),
              not: (one) => isOfCompiler(one) || (!isDirectGroup && started.has(one.runner)),
            }),
        ...(tellers.length === 0 && !isScripts ? { scripts: mayRunTests('') } : {}),
        beside: (own) => {
          const alike = compilers.flatMap(({ alike }) =>
            own.some((index) => alike.includes(index)) ? alike.map(orderOf) : [],
          );
          const others = [...tellers.map(({ place }) => place), ...alike];
          const its = own.map(orderOf);
          // Each round of a loop runs behind the one before, and all of them count.
          if (isLoop) {
            const isAny = others.some((at) => !its.includes(at));
            return { before: isAny, behind: isAny };
          }
          return {
            before: others.some((at) => at < Math.max(...its)),
            behind: others.some((at) => at > Math.min(...its)),
          };
        },
        isLast,
        ...(piece ? { started: piece.runner } : {}),
        follows: beside.follows,
        below: below.join('\n'),
      });
      const isPlaced = first === last && trust === 'order';
      if (isPlaced) for (const one of out.shared.slice(sharedBefore)) one.from = from;
      if (out.results.size === before) continue;
      for (const index of group) {
        const result = out.results.get(index);
        const check = checks[index];
        if (!result || !check) continue;
        const others =
          tellers.length > 0 || near.some((i) => i !== index && mayPrint(checks[i], result));
        const own = others ? ownLines.get(index) : part;
        if (isSureToShow(check, result.runner, part, own)) out.sure.add(index);
        else if (result.allTold && isSureToShow(check, result.runner, part, own, 'tests'))
          out.told.add(index);
        if (isPlaced)
          out.said.set(index, { ...out.said.get(index), line: placeOf(plan, index, from) });
      }
    }
  }
  // It ended with an error, and words that only a check of this kind prints say whose it was.
  if (ending.ends === 'bad' && !hasText) sayByWords(out, plan, can, ran, lines, beside);
  sayByManager(out, plan, can, ran, lines);
  sayByMake(out, plan, can, ran, ending);
  for (const { alike, ...compiler } of compilers)
    sayByCompiler(out, plan, conclusion, alike, compiler, ending, beside);
  const open = ran.filter((index) => can[index]?.pass && can[index]?.fail);
  if (out.results.size + out.perhaps.size + out.shared.length === 0 && !hasText)
    for (const [method, alike] of Map.groupBy(open, (index) => checks[index]?.method ?? 'other'))
      if (saysItFailed({ method, check: '' }, lines.join('\n'), []))
        for (const index of alike) out.worded.add(index);
  return out;
}

/** Where a check ran in a piece of the output that begins here: in the order of the command. */
export const placeOf = (
  { checks }: Pick<CommandPlan, 'checks'>,
  index: number,
  from: number,
): number => from - 1 + (index + 1) / (checks.length + 1);

/** The lines in which a check printed the result of this runner. */
interface Piece {
  from: number;
  to: number;
  runner: string;
}

/**
 * The lines of each of these checks, where they printed one result each and not all with the same
 * runner: `npm test` started vitest, and the next one node. Read as one, only one kind is found.
 */
function piecesOf(
  alike: readonly number[],
  checks: readonly PlannedCheck[],
  lines: readonly string[],
  follows: Beside['follows'],
): Map<number, Piece> {
  const out = new Map<number, Piece>();
  const own = alike.map((index) => checks[index] as PlannedCheck);
  if (own.length < 2 || own.every(isDirect) || own.some(({ again }) => again)) return out;
  const names = own.map(({ runner }) => runner);
  const found = endsOfResults(names, lines, own[0]?.method ?? '');
  const isMixed = new Set(found.map(({ runner }) => runner)).size > 1;
  if (!isMixed || found.length !== own.length || startsSeveral(own, lines)) return out;
  const isTheirs = own.every(
    (check, i) =>
      ALWAYS_SAYS.test(found[i]?.runner ?? '') &&
      (!isDirect(check) || check.runner === found[i]?.runner) &&
      !(
        i > 0 &&
        follows(alike[i - 1] ?? -1, alike[i] ?? -1) &&
        mayPrintBoth(own.slice(i - 1, i + 1), found.slice(i - 1, i + 1), lines)
      ),
  );
  if (!isTheirs) return out;
  let from = 0;
  for (const [i, index] of alike.entries()) {
    const next = found[i + 1]?.line ?? lines.length;
    const end = (found[i]?.line ?? 0) + 1;
    // The line with which npm begins the next one, or else all before its result is of both.
    const header = own[i + 1]
      ? scriptTextOf(own[i + 1]?.check ?? '', lines.slice(end, next))?.begins[0]
      : undefined;
    const to = header === undefined ? next : end + header;
    out.set(index, { from, to, runner: found[i]?.runner ?? '' });
    from = header === undefined ? end : end + header;
  }
  return out;
}

type Span = readonly [first: number, last: number];

/** These checks in groups of which no two can have run in the same piece of the output. */
function apart(
  checks: readonly number[],
  spanOf: (index: number) => Span,
): Array<{ span: Span; group: number[] }> {
  const out: Array<{ span: Span; group: number[] }> = [];
  for (const index of checks.toSorted((a, b) => spanOf(a)[0] - spanOf(b)[0])) {
    const [first, last] = spanOf(index);
    const before = out.at(-1);
    if (before && first <= before.span[1]) {
      before.span = [before.span[0], Math.max(before.span[1], last)];
      before.group.push(index);
    } else out.push({ span: [first, last], group: [index] });
  }
  return out;
}

/** Checks whose results look alike. Runners with results of their own form are told apart by them. */
function familiesOf(checks: readonly PlannedCheck[], known: readonly number[]): number[][] {
  const by = known.every((index) => hasOwnForm(checks[index] as PlannedCheck))
    ? 'runner'
    : 'method';
  return [...Map.groupBy(known, (index) => checks[index]?.[by]).values()];
}

/** A check that starts its runner itself prints only the results of that one. */
const hasOwnForm = (check: PlannedCheck) =>
  isDirect(check) && RUNNER_METHOD[check.runner] !== undefined;

/** Whether a check whose kind is known may have printed a result of this runner. */
export const mayPrint = (check: PlannedCheck | undefined, { runner }: RunnerSummary) =>
  check !== undefined &&
  (hasOwnForm(check) ? check.runner === runner : check.method === RUNNER_METHOD[runner]);

function besideOf(
  { body, checks }: CommandPlan,
  { tellers: places }: Conclusion,
  { lines, complete }: Ending,
): Beside {
  const isWithoutScripts = complete && !ranItsScripts(lines);
  const order = new Map<number, number>();
  const tellers: Teller[] = [];
  /** Checks and programs that may print words of their own, in the order in which they stand. */
  const prints: string[] = [];
  let steps = 0;
  for (const [place, step] of [...stepsIn(body)].entries()) {
    steps = place + 1;
    const at = places.get(step);
    const { shows = [] } = step;
    for (const [i, check] of shows.entries()) order.set(check, place + i / shows.length);
    if (step.check !== undefined) {
      order.set(step.check, place);
      prints[place] = checks[step.check]?.check ?? '';
    } else if (at) {
      const { hasOwnWords, tells, by } = step;
      if (!hasOwnWords || (hasOwnWords === 'without scripts' && !isWithoutScripts))
        tellers.push({ place, at, tells });
      prints[place] = `${by} `;
    }
  }
  const isFailureOf = (index: number, text: string) => {
    const check = checks[index];
    const behind = prints.slice((order.get(index) ?? 0) + 1).filter(Boolean);
    return check !== undefined && saysItFailed(check, text, behind);
  };
  const follows = (one: number, next: number) =>
    Math.floor(order.get(next) ?? 0) <=
    Math.floor(order.get(one) ?? 0) + (checks[one]?.through?.length ?? 0) + 1;
  return { order, tellers, steps, follows, isFailureOf };
}

function sayByWords(
  out: Printed,
  { checks }: CommandPlan,
  can: readonly Open[],
  ran: readonly number[],
  lines: readonly string[],
  { isFailureOf }: Beside,
): void {
  const text = lines.join('\n');
  for (const alike of Map.groupBy(ran, (index) => checks[index]?.method ?? '').values()) {
    const [only, another] = alike.filter((index) => can[index]?.fail);
    if (only === undefined || another !== undefined) continue;
    if (out.results.has(only) || out.said.has(only)) continue;
    // It passed, and what stands below that was printed by something else: by a hook of Git.
    if (out.perhaps.get(only)?.outcome === 'pass') continue;
    // A type check prints what a build prints too, and nothing tells which of the two it was.
    const isOfOthers = ran.some((index) => {
      const other = checks[index];
      return other && other.method !== checks[only]?.method && saysItFailed(other, text, []);
    });
    if (!isOfOthers && isFailureOf(only, text)) out.said.set(only, { end: 'bad' });
  }
}

/** The compiler of a language runs under several checks. */
interface Compiler {
  runs: (check: PlannedCheck) => boolean;
  /** The results that what it prints is read as. */
  rules: RegExp;
  error: RegExp;
  /** With it, it says that it is through. Absent: it says nothing then. */
  done?: RegExp;
}
const COMPILERS: readonly Compiler[] = [
  {
    runs: ({ runner }) => /^(?:cargo|cargo-build|clippy)$/.test(runner),
    rules: /^cargo\.(?:compile-error|finished)$/,
    error: /^error\[E\d+\]: |^error: could not compile /,
    done: /^\s*Finished\s/,
  },
  {
    runs: ({ runner }) => /^swift(?:-build)?$/.test(runner),
    rules: /^swift\.compile-error$/,
    error: /^(?:\S+:\d+: )?error: /,
    done: /^Build complete!/,
  },
  {
    runs: ({ method, runner }) =>
      /^(?:typecheck|build)$/.test(method) &&
      !/^(?:cargo|clippy|go|swift|xcodebuild|dotnet|maven|gradle|mypy|pyright)/.test(runner),
    rules: /^tsc\.errors$/,
    error: /^(?!\S+?:\d+:\D).*\berror TS\d+:/,
  },
];
/** What a compiler could not compile was a test: `(lib test)`, `(test "pay")`. */
const OF_A_TEST = /^error: could not compile .*\((?:.* )?test\b.*\)/;

/** Its errors are those of the first check that did not get past it. */
function sayByCompiler(
  out: Printed,
  { checks }: CommandPlan,
  { checks: can, own, trust }: Conclusion,
  alike: readonly number[],
  { rules, error, done }: Compiler,
  { lines, complete }: Ending,
  { tellers }: Beside,
): void {
  const at = lines.findIndex((line) => error.test(line));
  if (at < 0) return;
  const hasProgram = tellers.some(({ tells }) => tells === 'program');
  const isTold =
    done !== undefined &&
    complete &&
    !hasProgram &&
    alike.every((index) => {
      const { check = '', shown } = checks[index] ?? {};
      return shown === 'all' && !/ (?:-q|--quiet)\b/.test(check);
    });
  const tests = alike.filter((index) => /^test$/.test(checks[index]?.method ?? ''));
  const past = lines.slice(0, at).filter((line) => done?.test(line)).length;
  /** One that printed a result came past the compiler. */
  const isPast = (index: number) =>
    out.results.has(index) && !rules.test(out.results.get(index)?.rule ?? '');
  /** Those that may have run between the lines around it, and failed. */
  const before = own.filter((line) => line < at);
  const here = trust === 'order' ? behindLines(before.length) : ANYWHERE;
  const possible = alike.filter(
    (index) =>
      can[index]?.fail && !isPast(index) && common(can[index]?.at ?? NOWHERE, here) !== NOWHERE,
  );
  // Where a line is missing that says that one came through, the number does not tell.
  const next = isTold ? alike[past] : undefined;
  const index =
    next !== undefined && !isPast(next)
      ? next
      : tests.length === 1 && lines.some((line) => OF_A_TEST.test(line))
        ? tests[0]
        : possible.length === 1 && !hasProgram
          ? possible[0]
          : undefined;
  // With the place of the error, because it shows that this check did run.
  const line = placeOf({ checks }, index ?? 0, (before.at(-1) ?? -1) + 1);
  if (index !== undefined && can[index]?.fail) out.said.set(index, { end: 'bad', line });
  else if (index === undefined)
    out.unowned.push({ checks: [...alike], ...(hasProgram ? {} : { scripts: [] }) });
}

/** A package manager says when a script of it failed. */
function sayByManager(
  out: Printed,
  { checks, scripts }: CommandPlan,
  can: readonly Open[],
  ran: readonly number[],
  lines: readonly string[],
): void {
  // It may have been one that is no check.
  const hasFailed =
    scriptFailed(lines.join('\n')) || lines.some((line) => COMMAND_FAILED.test(line));
  if (scripts > 0 || !hasFailed) return;
  const possible = ran.filter(
    (index) => checks[index]?.runner === 'npm-script' && can[index]?.fail,
  );
  if (possible.length > 1) out.managed = possible;
  else for (const index of possible) sayBad(out, index);
}

/** It stands below the name of the script, which a `tail` takes away. */
const COMMAND_FAILED = /^npm (?:ERR!|error) (?:command failed|code [1-9]\d*)$/;

const sayBad = (out: Printed, index: number) =>
  out.said.set(index, { ...out.said.get(index), end: 'bad' });

/** What make says when something in it failed, and a shell when there is no make. */
const MAKE_BROKE =
  /\bg?make(?:\[\d+\]|')?: (?:\*\*\* |(?:command )?not found|No such file)|not found: g?make$|^xcrun: error: /;
/** What `make -k` says at its end of a target that it could not make because another one failed. */
const NOT_MADE = /^g?make: Target [`'"]([^'"]+)['"] not remade because of errors\.$/;
/** What bash says of a make that was killed: that one says nothing itself. */
const MAKE_KILLED =
  /: line \d+: +\d+ (?:Killed|Terminated|[A-Z]\w+ (?:trap|fault|error))\b.*\sg?make\b/;
/**
 * The same with the target that failed, or was ended by a signal: `make: *** [test] Killed: 9`. One
 * that it was told to ignore has no stars.
 */
const MAKE_FAILED = /^g?make: (\*\*\* )?\[(?:[^\]\s]+: )?([^\]\s]+)\] (Error \d+|[A-Z]\w+)/;

/**
 * Make names the target that failed, once for each time that it was started. So where that could be
 * seen and is not there, nothing in it failed.
 */
function sayByMake(
  out: Printed,
  { checks, scripts }: CommandPlan,
  can: readonly Open[],
  ran: readonly number[],
  { lines, complete }: Ending,
): void {
  const made = ran.filter((index) => checks[index]?.runner === 'make');
  if (made.length === 0) return;
  const wordsOf = (index: number) => checks[index]?.check.split(' ') ?? [];
  const failures = lines.flatMap((line) => {
    const [, isLast, target = '', how = ''] = MAKE_FAILED.exec(line) ?? [];
    const isKilled = /^(?:Killed|Terminated|Interrupt)$/.test(how);
    return target ? [{ target, isLast: isLast !== undefined, isKilled }] : [];
  });
  const possible = made.filter((index) => can[index]?.fail);
  for (const line of lines) {
    const target = NOT_MADE.exec(line)?.[1] ?? '';
    const named = possible.filter((index) => wordsOf(index).includes(target));
    const [only, more] = target && named.length === 0 ? possible : named;
    if (only !== undefined && more === undefined) sayBad(out, only);
  }
  const [first, another] = failures.filter(({ isLast }) => isLast);
  const [named, alike] = possible.filter((index) => wordsOf(index).includes(first?.target ?? ''));
  const isTold = named !== undefined && alike === undefined && another === undefined;
  if (first && isTold) sayBad(out, named);
  // It may have been one that is no check.
  else if (first && scripts === 0) {
    if (failures.length < possible.length) out.managed = possible;
    else for (const index of possible) sayBad(out, index);
  }
  const troubles = lines.filter((line) => MAKE_BROKE.test(line) || MAKE_KILLED.test(line)).length;
  const isRestWell = complete && troubles === (isTold ? 1 : 0);
  for (const index of made) {
    const check = checks[index] as PlannedCheck;
    const result = out.results.get(index);
    const words = wordsOf(index);
    if (possible.includes(index) && failures.some(({ isKilled }) => isKilled))
      out.killed.add(index);
    if (out.said.get(index)?.end) continue;
    // It goes on behind such an error and ends well, and the check failed all the same.
    if (failures.some(({ target, isLast }) => !isLast && words.includes(target))) {
      if (result) sayBad(out, index);
      else out.results.set(index, { runner: 'make', rule: 'make.ignored', outcome: 'fail' });
    }
    // `make -q` only asks, and says nothing of what it finds.
    else if (
      isRestWell &&
      result?.outcome !== 'fail' &&
      !words.includes('-q') &&
      isSureToShow(check, 'make', lines, undefined)
    )
      out.said.set(index, { ...out.said.get(index), end: 'ok' });
  }
}

/** A file of code that a program runs, and no script of the shell. */
const CODE_FILE =
  /^(?:\w+=\S* )*(?:npx )?(?:node|tsx|ts-node|bun|deno|python[\d.]*|ruby|perl|php)\s/;

/** Where the steps stand that may have printed a result which is none of these checks. */
type Others = 'after' | 'before' | 'any' | 'loop';

function whereOthersStand(
  places: readonly number[],
  others: readonly number[],
  isLoop: boolean,
): Others | undefined {
  if (others.length === 0) return undefined;
  if (isLoop) return 'loop';
  if (others.every((at) => places.every((place) => place < at))) return 'after';
  return others.every((at) => places.every((place) => place > at)) ? 'before' : 'any';
}

/** What else is known of a piece of the output. */
interface Around {
  /** No other check may have printed a result of another kind there. */
  isAlone: boolean;
  /** Where other steps stand that may have printed a result there, or one of this runner. */
  others: (runner?: string) => Others | undefined;
  /** Where scripts of another kind stand. Such a one may have run a check of this kind as well. */
  scriptsStand: Others | undefined;
  /** Whether a check of another kind, which ran there too, may have printed this failure. */
  isOfAnother: (one: RunnerSummary) => boolean;
  /** One of them shows a text that was written before. */
  hasText: boolean;
  /** One of them may show what a run printed. */
  hasRecord: boolean;
  /** Each of them shows a file of the project, or what Git knows of one. */
  onlyCode: boolean;
  /** Whether a script beside them may run the same tests and print a result of this runner. */
  mayRunTests?: (runner: string) => boolean;
  /** Nothing but these scripts, which are checks too, may have printed it instead. */
  scripts?: readonly number[];
  /** Whether a step before these checks, or behind them, may have printed that it broke as they do. */
  beside: (group: readonly number[]) => { before: boolean; behind: boolean };
  /** Results that other checks of the command may have printed. */
  not?: (one: RunnerSummary) => boolean;
  /** No step stands behind them, so what is printed below their results is their own. */
  isLast: (group: readonly number[]) => boolean;
  /** Whether no step stands between these two, but for what the first one goes through. */
  follows: (one: number, next: number) => boolean;
  /** The runner that the only check there started, where the order of the results tells it. */
  started?: string;
  /** What stands there below the last cut. Of that nothing is missing. */
  below: string;
}

type ByRunner = ReadonlyMap<string, RunnerSummary[]>;
/** Whether a result stands in a part of the output. */
type Reads = (part: string) => boolean;

/**
 * Gives the results in a piece of the output to the checks that ran there. It returns the lines that
 * each of them printed itself up to its result, where that is known.
 *
 * A result is that of a check when two things hold. Without the first it stays open (`leaveOpen`), and
 * without the second it belongs to all of them (`shared`).
 * 1. No other step can have printed it, or its place and its form show that none did (`isOwn`).
 * 2. It is the only one there, or there are as many results as checks, in the same order (`isEach`).
 *
 * With a hidden end a check passed by its result alone, and four more things have to hold for that.
 * 3. Nothing is missing of what it printed (`whole`).
 * 4. Where it had failed, that would stand there too (`sure`, which `printedBy` asks).
 * 5. No later step of its script can have failed unseen (`goesOn`).
 * 6. No program broke directly below it (`broken`).
 */
function readPiece(
  out: Printed,
  { checks }: CommandPlan,
  can: readonly Open[],
  all: readonly number[],
  text: string,
  ending: Ending,
  around: Around,
): ReadonlyMap<number, readonly string[]> {
  const { isAlone, not, isLast, follows, started, below } = around;
  const isBeside = around.others() !== undefined;
  const mayBeIts = (one: RunnerSummary) => (!isBeside || isClosing(one)) && !not?.(one);
  const summariesIn = (part: string): ByRunner => {
    const byRunner = new Map<string, RunnerSummary[]>();
    const kinds = Map.groupBy(all, (index) => `${checks[index]?.runner} ${checks[index]?.method}`);
    for (const [index = 0] of kinds.values()) {
      const { runner = '', method = '' } = checks[index] ?? {};
      const near = summariesOf(started ?? runner, part, method).filter(
        (one) => isAlone || (RUNNER_METHOD[one.runner] ?? method) === method,
      );
      const found = near.filter(mayBeIts);
      // Errors without an end below them are given to nobody, but something failed there.
      if (near.some((one) => one.outcome === 'fail' && !mayBeIts(one) && !not?.(one)))
        for (const one of all) if (can[one]?.pass && can[one]?.fail) out.worded.add(one);
      if (found[0]) byRunner.set(found[0].runner, found);
      const [read] = near;
      const hasMore = read && !isDirect(checks[index] as PlannedCheck);
      for (const one of hasMore ? failuresBeside(read, runner, part) : [])
        if (mayBeIts(one) && !around.isOfAnother(one))
          byRunner.set(one.runner, [...(byRunner.get(one.runner) ?? []), one]);
    }
    return byRunner;
  };
  const byRunner = ofScript(summariesIn(text), all, can);
  let summaries = [...byRunner.values()].flat();
  const beside = around.beside(all);
  // A later part of a script is another run as well.
  beside.behind ||= !all.every((index) => isDirect(checks[index] as PlannedCheck));
  summaries = summaries.map((one) => withoutOthers(one, beside));
  /**
   * Whether one of these runners printed a result in a part of it. That of another one below them is a
   * later step of the script. A line that says that no test ran is a word of a run that broke.
   */
  const hasResult: Reads = (part) =>
    [...byRunner.keys()].some((name) =>
      summariesOf(name, part, RUNNER_METHOD[name]).some((one) => mayBeIts(one) && !ranNothing(one)),
    );
  const [runner = ''] = byRunner.size === 1 ? byRunner.keys() : [];
  const group = all.filter(
    (index) =>
      !cutsAway(runner, checks[index]?.through) &&
      (all.length === 1 || !hidesResult(runner, checks[index]?.through)),
  );
  // Of the results in a file that was only added to nobody can tell which are the new ones.
  const isInOldFile = group.some((index) => checks[index]?.shown === 'later');
  /** A check that never ran left its file as it was, with the result of an earlier run. */
  const mayBeOld = group.some((index) => checks[index]?.elsewhere && can[index]?.skip);
  const isOther = around.others(runner) !== undefined || mayBeOld;
  const others = isOther && (isInOldFile || mayBeOld) ? 'any' : around.others(runner);
  // They end well for sure, so a test printed the words of a failure.
  if (group.every((index) => !can[index]?.fail)) summaries = summaries.flatMap(asProven);
  const [only = 0] = group;
  if (can[only]?.untilPassed && group.length === 1)
    summaries = lastOf(summaries, checks[only], can[only]);
  // It prints one, at its end. Those above were printed by a test of it that runs the runner.
  const isOneRun =
    group.length === 1 && !checks[only]?.again && isDirect(checks[only] as PlannedCheck);
  // A filtered node --test run hides its exit code, so an earlier failing/incomplete block may be real.
  const hasEarlierNodeFailure =
    runner === 'node-test' &&
    Boolean(checks[only]?.through?.length) &&
    can[only]?.fail === true &&
    summaries.some((one) => one.outcome !== 'pass' || !one.allTold);
  if (isOneRun && !others && SAYS_ONCE.test(runner) && !hasEarlierNodeFailure)
    summaries = around.scriptsStand === 'after' ? summaries.slice(0, 1) : summaries.slice(-1);
  /**
   * Whether nothing is missing of what these checks printed. What stands last in the output does so
   * below a cut as well, but a script may have printed more than its last result.
   */
  const isAllThere = (mine: readonly RunnerSummary[]) =>
    below === text ||
    ((others ?? 'before') === 'before' &&
      group.every((index) => {
        const check = checks[index];
        const lines = below.split('\n');
        return (
          check &&
          (isDirect(check) || linesLeft(check.through) <= lines.length) &&
          !mayHideLimit(runner, check.check, lines)
        );
      }) &&
      holdsItsEnd(runner, below) &&
      summariesOf(runner, below).length >= mine.length);
  /** How many results stand above those of these checks. */
  let above = 0;
  if (others && summaries.length > 0) {
    const mine = byOrder(summaries, group.length, byRunner.size === 1, others);
    const read = { checks, can, group, text, summaries };
    const isTheirs =
      mine && !mayBeOld && isAllThere(mine) && isOwn(mine, others, hasResult, read, ending, around);
    if (!isTheirs) {
      leaveOpen(out, checks, group, summaries, mine, text, others, around);
      return new Map();
    }
    above = summaries.indexOf(mine[0] as RunnerSummary);
    summaries = [...mine];
  }
  // A round that broke before it had a result left none, or only words that nobody knows.
  const hasEachRound = group.every((index) => {
    const { again, rounds = 0 } = checks[index] ?? {};
    return !again || can[index]?.untilPassed || (rounds > 0 && summaries.length >= rounds);
  });
  const isWhole = hasEachRound && isAllThere(summaries);
  if (isWhole) for (const index of group) out.whole.add(index);
  const summary = addSummaries(summaries);
  /** By their number each of these checks can have printed one of the results. */
  const isOneEach =
    group.length > 1 &&
    summaries.length === group.length &&
    byRunner.size === 1 &&
    group.every((index) => !checks[index]?.again && can[index]?.why !== 'background') &&
    // Of a file that no known step shows nobody knows where its result stands.
    !isInOldFile &&
    !startsSeveral(
      group.map((index) => checks[index] as PlannedCheck),
      ending.lines,
    );
  const isEach =
    group.length === 1 ||
    (isOneEach &&
      !group.some((index, i) => {
        const before = group[i - 1];
        return (
          before !== undefined &&
          follows(before, index) &&
          mayPrintBoth(
            [before, index].map((one) => checks[one] as PlannedCheck),
            [{ runner }, { runner }],
            ending.lines,
          )
        );
      }));
  const resultsAbove = (part: string) =>
    [...summariesIn(part)].flatMap(([name, its]) => (byRunner.has(name) ? its : [])).length - above;
  const shownLines = text.split('\n');
  // That stands above the result to which it belongs.
  const isStopped = (line = '') => brokeAbove(runner, line);
  const breaks = breaksBelow(text, hasResult).filter((at) => !isStopped(shownLines[at]));
  for (const at of breaks) {
    const place = resultsAbove(shownLines.slice(0, at).join('\n')) - 1;
    const its = isEach && group.length > 1 ? group.slice(place, place + 1) : group;
    if (place >= 0 && place < summaries.length) for (const index of its) out.broken.add(index);
    if (group.every((index) => out.broken.has(index))) break;
  }
  const ownLines: ReadonlyMap<number, readonly string[]> =
    isEach && summaries.length === group.length ? linesOfEach(group, runner, text) : new Map();
  for (const index of group)
    if ((ownLines.get(index) ?? shownLines).some(isStopped)) out.broken.add(index);
  // Asked once for all of them: with many scripts and many results it would take too long.
  const scripts = group.flatMap((index) => {
    const check = checks[index];
    return check && !isDirect(check) && summaries.length > 0 ? [{ ...check, index }] : [];
  });
  const isRestGood =
    scripts.length > 0 && restEndsWell(behindLast(text, hasResult), !isLast(group));
  const last = summaries.at(-1)?.runner ?? '';
  // The errors of a check that ran before these say nothing about them.
  const isOfAnother = (line: string) => summariesOf('make', line).some(around.isOfAnother);
  const hasFailed = (lines: readonly string[]) =>
    lines.some((line) => isFailure(line) && !isOfAnother(line));
  const hasFailure = scripts.length > 0 && hasFailed(shownLines);
  const names = [...new Set(scripts.map(({ check }) => check))];
  const unseen = new Set(
    names.filter((name) => goesOnUnseen(name, last, ending.lines, !isLast(group))),
  );
  // Make says at its end when something in it failed. Another script may go on behind that, and where
  // its first lines are missing nobody knows whether it does.
  const mayGoOn = new Set(
    names.filter(
      (name) =>
        hasFailure && !/^g?make\b/.test(name) && !scriptTextOf(name, ending.lines)?.texts.length,
    ),
  );
  // What a script file holds is not printed. Of the rounds before the last one nobody knows where
  // they end.
  for (const { index, check, again, script } of scripts) {
    const its = ownLines.get(index);
    const isBehindFailure = mayGoOn.has(check) && (!its || hasFailed(its));
    const isInDoubt = script || unseen.has(check) || (again && saysItBroke(text));
    if (!isRestGood || isInDoubt || isBehindFailure) out.goesOn.add(index);
  }
  const limits =
    checks[only]?.method === 'test' ? missedLimits(text, checks[only]?.check ?? '') : [];
  // What a check behind a pipe prints as an error comes out before its results.
  const isInOrder = group.length === 1 || group.every((index) => checks[index]?.shown === 'all');
  // The sum of several is the number of none.
  const { counts: _, ...plain } = summary ?? {
    runner: checks[only]?.runner ?? '',
    rule: 'coverage',
  };
  if (limits.length > 0 && !(isEach && isInOrder)) {
    out.shared.push({ checks: [...group], summary: { ...plain, outcome: 'fail' } });
    return ownLines;
  }
  const notAlone =
    summary?.outcome === 'fail' && scripts.length > 0 && hasFailureBeside(summary, text);
  if (summary && group.length === 1)
    out.results.set(only, {
      ...summary,
      ...(notAlone ? { notAlone } : {}),
      ...(summaries.length > 1 ? { sum: summaries.length } : {}),
    });
  else if (summary && isEach)
    for (const [i, index] of group.entries()) out.results.set(index, summaries[i] ?? summary);
  else if (summary) {
    const [bad, another] = summaries.filter(({ outcome }) => outcome === 'fail');
    out.shared.push({
      checks: [...group],
      summary: bad && !another ? bad : { ...plain, outcome: summary.outcome },
    });
    for (const [i, index] of group.entries()) {
      const likely = summaries.length === 1 ? summary : isOneEach ? summaries[i] : undefined;
      if (likely) showAt(out, checks, index, likely);
    }
  }

  for (const index of group) {
    const check = checks[index];
    const { outcome, byWords, stopped } = out.results.get(index) ?? {};
    const isBad = (outcome === 'fail' && !byWords) || (stopped && can[index]?.fail);
    if (isBad) out.said.set(index, { end: 'bad' });
    const saysAll = check?.shown === 'all' && below === text && limits.length === 0;
    if (outcome === 'pass' && isWhole && saysAll && isDirect(check) && !out.broken.has(index))
      out.said.set(index, { end: 'ok' });
  }
  // A limit for the coverage that was missed belongs to the run printed before it, or after it.
  const isAbove = saysAbove(summaries[0]?.runner);
  let before = 0;
  for (const [i, at] of (group.length === 1 ? limits.slice(0, 1) : limits).entries()) {
    before += [...summariesIn(text.slice(limits[i - 1] ?? 0, at)).values()].flat().length;
    const index =
      group.length === 1 ? only : isEach ? group[isAbove ? before : before - 1] : undefined;
    // When the exit code shows that it passed, a test printed these words.
    if (index !== undefined && can[index]?.fail) out.said.set(index, { end: 'bad' });
  }
  return ownLines;
}

/**
 * What counts of the results of a script that started several runners. Where one of them failed, the
 * others say nothing about the script. But where it ended well, that was no failure of it, or a test
 * printed the words.
 */
function ofScript(byRunner: ByRunner, all: readonly number[], can: readonly Open[]): ByRunner {
  if (byRunner.size < 2 || all.length > 1) return byRunner;
  const failed = [...byRunner].filter(([, its]) => its.some(({ outcome }) => outcome === 'fail'));
  const { fail, isMasked } = can[all[0] ?? -1] ?? {};
  const [one] = fail && !isMasked && failed.length > 0 ? failed : byRunner;
  return new Map(one ? [one] : []);
}

/** From below the result of the check before down to its own. */
function linesOfEach(
  group: readonly number[],
  runner: string,
  text: string,
): ReadonlyMap<number, readonly string[]> {
  const lines = text.split('\n');
  const ends = endsOfResults([runner], lines, RUNNER_METHOD[runner] ?? '');
  return new Map(
    group.flatMap((index, i) => {
      const [end, last = { line: -1 }] = [ends[i], ends[i - 1]];
      return end ? [[index, lines.slice(last.line + 1, end.line + 1)] as const] : [];
    }),
  );
}

/** A result with numbers whose run ended well for sure. A line of trouble alone is none then. */
const asProven = (one: RunnerSummary): RunnerSummary[] =>
  one.byWords && !one.counts ? [] : [withoutWords(one)];

/**
 * The result of a check that ran again until it passed is that of its last run. After a failure one
 * may have come that printed nothing, or nothing that is shown.
 */
function lastOf(
  summaries: readonly RunnerSummary[],
  check: PlannedCheck | undefined,
  { pass, fail }: Open,
): RunnerSummary[] {
  const last = summaries.at(-1);
  if (!last) return [];
  const isShown = fail && check?.shown === 'all' && ALWAYS_SAYS.test(last.runner);
  return last.outcome === 'fail' && pass && !isShown ? [] : [last];
}

/**
 * Whether these results, which the order gives to the checks, are theirs for sure although another
 * step may have printed some too. One that passed would have said so, and one that broke would have
 * said that. Whether a failure would have come through is asked for each check by itself.
 */
function isOwn(
  mine: readonly RunnerSummary[],
  others: Others,
  hasResult: Reads,
  {
    checks,
    can,
    group,
    text,
    summaries,
  }: {
    checks: readonly PlannedCheck[];
    can: readonly Open[];
    group: readonly number[];
    text: string;
    summaries: readonly RunnerSummary[];
  },
  { lines }: Ending,
  { hasText, hasRecord, onlyCode, mayRunTests }: Around,
): boolean {
  const [{ runner } = { runner: '' }] = mine;
  const scripts = group.filter((index) => !isDirect(checks[index] as PlannedCheck));
  // A script may check in its own way and print no result at all, and then this is another one's.
  const isIts = (index: number) => {
    const check = checks[index] as PlannedCheck;
    const said = whatItSays(check, runner, lines, others);
    if (said === 'no' || !hasRecord) return said !== 'no';
    return said === 'yes' || (said === 'cut away' && isWithin(check, runner, text, others));
  };
  if (!scripts.every(isIts)) return false;
  // One run of a runner prints one result. A script may have printed the others too.
  if (scripts.length > 0 && summaries.some((one) => one.outcome === 'fail' && !mine.includes(one)))
    return false;
  // A step that shows a file prints something. Where nothing stands below the only results, they are
  // the old ones of that file, and a run that was killed printed none.
  if (others === 'after' && hasRecord && summaries.length === mine.length) {
    const below = behindLast(text, hasResult).split('\n');
    if (below.every((line) => !/\S/.test(line) || closes(line))) return false;
  }
  // The same above the check, unless it passed for sure. Then it printed a result itself.
  // The header of a script shows that too, and was asked for above.
  const mayBeSilent = scripts.length === 0 && group.some((i) => can[i]?.fail || can[i]?.skip);
  if (others === 'before' && hasRecord && summaries.length === mine.length && mayBeSilent)
    return false;
  const isShared = mayRunTests?.(runner) === true;
  const shownLines = text.split('\n');
  const first = shownLines.slice(0, endOfFirst(shownLines, hasResult));
  // Of the first step the last lines stand on top. So a result in them is its own, and one below
  // would have those above it.
  const [end] = endsOfResults([runner], shownLines, RUNNER_METHOD[runner] ?? '');
  const top = shownLines.slice(0, end ? end.line + 1 : 0);
  const isTop = (check: PlannedCheck) =>
    others === 'after' &&
    group.length === 1 &&
    (isDirect(check)
      ? !check.muted && top.length > 0 && top.every(closes)
      : whatItSays(check, runner, lines, others) === 'cut away' &&
        isWithin(check, runner, text, others));
  // One that was killed may have printed nothing. Then the last lines are those of the step before it,
  // and a file of code does not end with a result.
  const isBottom = (check: PlannedCheck) =>
    others === 'before' &&
    onlyCode &&
    group.length === 1 &&
    isLastSaid(check, runner, text, hasResult);
  const asked = others === 'before' && group.length === 1 ? 'last pass' : 'pass';
  const isPassShown = group.every((index) => {
    const check = checks[index];
    return (
      check &&
      (isSureToShow(check, runner, lines, undefined, asked) || isTop(check) || isBottom(check))
    );
  });
  // Where a pass may have been cut away, the result may be of another step. But a failure seldom
  // stands in a file of code or in what Git shows, and never where the filter of the check ends.
  const isFailedBesideCode =
    onlyCode &&
    !isShared &&
    mine.every(({ outcome }) => outcome === 'fail') &&
    (others !== 'after' || group.every((index) => mayComeThrough(checks[index]?.through, first)));
  if (!isPassShown && !isFailedBesideCode) return false;
  // The line with which npm begins a script shows that it ran. `headersOf` in recordedLines.ts cannot
  // take it as a proof for the walk, because a step before it may have printed the same line. But one
  // that did so and then failed is not to be expected.
  const mayBeLeftOut = (index: number) =>
    can[index]?.skip && !scriptTextOf(checks[index]?.check ?? '', lines)?.begins.length;
  if ((hasText || isShared) && group.some(mayBeLeftOut)) return false;
  if (isShared && scripts.length > 0 && !isOnTop(text, others, group, checks, hasResult))
    return false;
  // The words of a failure are explained by one that failed, or that says why it ended so.
  if (mine.some(({ outcome, stopped }) => outcome === 'fail' || stopped)) return true;
  return !saysItBroke(whereItWouldSay(text, others, hasResult));
}

/**
 * Whether the lines that npm prints before a script show that a result of this runner is the one of
 * the script. All that it prints stands below them.
 */
function whatItSays(
  { check }: PlannedCheck,
  runner: string,
  lines: readonly string[],
  others: Others,
): 'yes' | 'no' | 'maybe' | 'cut away' {
  const { isSilent, texts, begins } = scriptTextOf(check, lines) ?? NO_TEXT;
  const [first] = begins;
  if (first === undefined) return isSilent ? 'maybe' : 'cut away';
  if (summariesOf(runner, lines.slice(first).join('\n')).length === 0) return 'no';
  const isAlone = others === 'before';
  return isAlone || texts.some((text) => startsItself(text, runner)) ? 'yes' : 'maybe';
}
const NO_TEXT: ScriptText = { isSilent: true, texts: [], begins: [] };

/**
 * Whether one of two scripts may have printed the results of both, and the other one none. It is
 * believed that each printed its own where npm says what they run, or where it is one script twice.
 */
function mayPrintBoth(
  checks: readonly PlannedCheck[],
  printed: ReadonlyArray<{ runner: string }>,
  lines: readonly string[],
): boolean {
  const scripts = checks.flatMap((check, i) =>
    isDirect(check) ? [] : { check: check.check, runner: printed[i]?.runner ?? '' },
  );
  const names = new Set(scripts.map(({ check }) => check.replace(/^(?:\w+=\S* )+/, '')));
  const saysSo = ({ check, runner }: (typeof scripts)[number]) =>
    scriptTextOf(check, lines)?.texts.some((text) => startsItself(text, runner)) === true;
  return names.size > 1 && !scripts.every(saysSo);
}

/** Whether the text of one of these scripts is shown and starts several runners. It printed more. */
const startsSeveral = (checks: readonly PlannedCheck[], lines: readonly string[]) =>
  [...new Set(checks.flatMap((one) => (isDirect(one) ? [] : one.check)))].some((words) =>
    scriptTextOf(words, lines)?.texts.some((text) => {
      const { checks } = planCommand(text, undefined, []);
      return checks.filter(({ runner }) => ALWAYS_SAYS.test(runner)).length > 1;
    }),
  );

const startsItself = (script: string, runner: string) =>
  planCommand(script, undefined, []).checks.some(
    (check) => hasOwnForm(check) && check.runner === runner,
  );

/** Whether a result stands in the lines that a `tail` shows of a check, of which more was cut away. */
function isWithin(
  { through }: PlannedCheck,
  runner: string,
  text: string,
  others: Others,
): boolean {
  const kept = linesLeft(through);
  if (!Number.isFinite(kept) || (others !== 'before' && others !== 'after')) return false;
  const lines = text.split('\n');
  // Fewer than that, and it was not a `tail` that took the line away.
  if (lines.length < kept) return false;
  const its = others === 'before' ? lines.slice(-kept) : lines.slice(0, kept);
  return summariesOf(runner, its.join('\n')).length > 0;
}

/**
 * Whether the last lines that a check printed are shown, and the output ends with a result in them.
 * Had it broken, its own words would stand below that.
 */
function isLastSaid(check: PlannedCheck, runner: string, text: string, hasResult: Reads): boolean {
  const { through = [], muted } = check;
  const kept = linesLeft(through);
  if (!isDirect(check) || muted || !Number.isFinite(kept)) return false;
  if (!through.every(({ program }) => /^(?:tail|tee)$/.test(program))) return false;
  const its = text.split('\n').slice(-kept).join('\n');
  if (summariesOf(runner, its).length === 0) return false;
  const below = behindLast(text, hasResult).split('\n');
  return below.every((line) => !/\S/.test(line) || closes(line));
}

/**
 * Whether the first check, of which the last lines are shown, printed nothing but this result. When
 * it broke, or prints no result that is known here, its own words would stand above.
 */
function isOnTop(
  text: string,
  others: Others,
  [only = 0, another]: readonly number[],
  checks: readonly PlannedCheck[],
  hasResult: Reads,
): boolean {
  const { shown, through = [] } = checks[only] ?? {};
  const isLast = shown === 'all' || through.every(({ program }) => program === 'tail');
  if (others !== 'after' || another !== undefined || !isLast) return false;
  const lines = text.split('\n');
  const first = lines.findIndex((line) => /\w/.test(line));
  return !hasResult(lines.slice(first + 1, endOfFirst(lines, hasResult)).join('\n'));
}

/**
 * The results of so many checks by their number and their order. Where there are fewer of them, one
 * of the checks printed each, and nobody knows which.
 */
function byOrder(
  summaries: readonly RunnerSummary[],
  checks: number,
  isOneRunner: boolean,
  others: Others,
): readonly RunnerSummary[] | undefined {
  const isSaid = isOneRunner && ALWAYS_SAYS.test(summaries[0]?.runner ?? '');
  if (!isSaid || others === 'loop') return undefined;
  if (summaries.length <= checks) return summaries;
  if (others === 'any') return undefined;
  if (
    others === 'before' &&
    summaries
      .slice(0, -checks)
      .some((one) => one.runner === 'node-test' && (one.outcome !== 'pass' || !one.allTold))
  )
    return undefined;
  return others === 'after' ? summaries.slice(0, checks) : summaries.slice(-checks);
}

/** What stands where a check that broke would say so: before its result, behind it, or anywhere. */
const whereItWouldSay = (text: string, others: Others, hasResult: Reads) =>
  others === 'after'
    ? aboveFirst(text, hasResult)
    : others === 'before'
      ? behindLast(text, hasResult)
      : text;

/** Shows numbers at one of several checks, where they can be those of a run of it. */
function showAt(
  out: Printed,
  checks: readonly PlannedCheck[],
  index: number,
  summary: RunnerSummary,
): void {
  if (mayPrint(checks[index], summary) && isOfOneRun(summary)) out.perhaps.set(index, summary);
}

/**
 * Notes results that these checks printed, or another step. Numbers stand at a check only where they
 * can be its own: the only ones, those of all rounds, or the ones that the order gives to it.
 */
function leaveOpen(
  out: Printed,
  checks: readonly PlannedCheck[],
  group: readonly number[],
  summaries: readonly RunnerSummary[],
  mine: readonly RunnerSummary[] | undefined,
  text: string,
  others: Others,
  { hasText, scripts }: Around,
): void {
  const [one = 0, another] = group;
  const only = summaries.length === 1 ? summaries[0] : undefined;
  if (another !== undefined)
    for (const [i, index] of group.entries()) {
      const likely = only ?? mine?.[i];
      if (likely) showAt(out, checks, index, likely);
    }
  const own = only ?? (others === 'loop' ? addSummaries(summaries) : mine?.[0]);
  if (another === undefined && own) out.perhaps.set(one, own);
  else {
    const { runner = '' } = summaries[0] ?? {};
    out.shared.push({
      checks: [...group],
      summary: { runner, rule: 'others', outcome: 'unknown' },
    });
  }
  // What fails now, fails in this command, whoever ran it.
  const hasFailed =
    !hasText &&
    (summaries.some(({ outcome }) => outcome === 'fail') || missedCoverage(text).length > 0);
  if (hasFailed) out.unowned.push({ checks: [...group], ...(scripts ? { scripts } : {}) });
}

/**
 * Whether the record would show it for sure when this check had failed, or only when it had passed.
 * `own`: the lines that it printed itself for sure.
 */
export function isSureToShow(
  check: PlannedCheck,
  runner: string,
  printed: readonly string[],
  own: readonly string[] | undefined,
  of: Asked = 'any',
): boolean {
  const { shown, through = [], muted } = check;
  if (shown === 'all') return true;
  if (shown !== 'cut' || through.length === 0) return false;
  if (!showsEnd(runner, check, printed, own, of)) return false;
  return of !== 'any' || !(muted || mayHideLimit(runner, check.check, printed));
}

/** Whether the later parts of a script, below its first results, all went well as far as they say. */
function restEndsWell(text: string, others: boolean): boolean {
  let rest = text;
  for (let round = 0; round < 5; round += 1) {
    const [one, ...more] = summariesOf('npm-script', rest, 'test');
    if (!one) return endsWell(rest, others);
    const isGood = (found: RunnerSummary) => found.outcome === 'pass' || isRestOfList(found);
    if (![one, ...more].every(isGood) || hasFailures(rest)) return false;
    const { runner } = one;
    rest = behindLast(rest, (part) => summariesOf(runner, part, 'test').length > 0);
  }
  return false;
}

/** What stands below the last result. */
function behindLast(text: string, hasResult: Reads): string {
  const lines = text.split('\n');
  let [yes, no] = [0, lines.length];
  while (no - yes > 1) {
    const middle = (no + yes) >> 1;
    if (hasResult(lines.slice(middle).join('\n'))) yes = middle;
    else no = middle;
  }
  const last = lines.slice(yes);
  return last.slice(endOfFirst(last, hasResult)).join('\n');
}

/** What stands above the first result. */
function aboveFirst(text: string, hasResult: Reads): string {
  const lines = text.split('\n');
  return lines.slice(0, endOfFirst(lines, hasResult) - 1).join('\n');
}

/** How many lines there are up to the one that ends the first result, with that line. */
function endOfFirst(lines: readonly string[], hasResult: Reads): number {
  const isIn = (n: number) => hasResult(lines.slice(0, n).join('\n'));
  let [no, yes] = [0, lines.length];
  while (yes - no > 1) {
    const middle = (no + yes) >> 1;
    if (isIn(middle)) yes = middle;
    else no = middle;
  }
  return yes;
}
