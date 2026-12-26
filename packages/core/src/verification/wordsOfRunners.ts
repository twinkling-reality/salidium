import type { PlannedCheck } from './checkTable.ts';

/*
 * What runners say at their end besides their numbers.
 *
 * A run fails although all its tests passed when too little of the code was run, a project could not
 * be built, an error came from outside of the tests, or there were too many warnings. Each runner
 * says so in a line of its own, and the numbers beside it look like those of a run that passed.
 */

/** They say it above their result. All others say it below. */
const SAYS_ABOVE = /^(?:jest|pytest)$/;
/** Whether a line of this runner about its run belongs to the result that comes next. */
export const saysAbove = (runner = ''): boolean => SAYS_ABOVE.test(runner);

/** The last line of what they print of the coverage, before a limit that was missed. */
const COVERAGE_ENDS = /^-+\||^TOTAL\s|^Required test coverage of .* reached/;
/**
 * Whether a run was asked for its coverage, may have missed a limit for it, and nothing of what it
 * said about that stands in these lines. Such a run fails, and its result looks good.
 */
export const mayHideLimit = (runner: string, check: string, lines: readonly string[]): boolean =>
  saysAbove(runner) &&
  /\bcov(?:erage)?\b/.test(check) &&
  !lines.some((line) => COVERAGE_ENDS.test(line));

/** So many lines at least stand between the numbers of a runner and its end, these among them. */
const LINES_FROM_RESULT: Readonly<Record<string, number>> = {
  'node-test': 5,
  jest: 3,
  vitest: 3,
  unittest: 3,
};
/** So many lines come through at most, where a `tail` stands behind it. */
export const linesLeft = (through: PlannedCheck['through'] = []): number =>
  Math.min(
    ...through.map(({ program, words }) => {
      const kept = /^(?:-|-n ?|--lines[= ])(\d+)$/.exec(words.join(' '))?.[1];
      return program === 'tail' && kept !== undefined ? +kept : Number.POSITIVE_INFINITY;
    }),
  );

/** Whether a `tail` of few lines cuts the result of this runner away. Behind a `grep` nobody knows. */
export const cutsAway = (runner: string, through: PlannedCheck['through'] = []): boolean => {
  const filter = through.findIndex(({ program }) => !/^(?:tail|tee|cat)$/.test(program));
  const last = filter < 0 ? through : through.slice(0, filter);
  return linesLeft(last) < (LINES_FROM_RESULT[runner] ?? 0);
};

const either = (...forms: readonly RegExp[]) => forms.map(({ source }) => source).join('|');

/**
 * Too little of the code was run, by a limit that the person set. The tests did pass, so such a run
 * is told as one that passed them and then broke.
 */
const COVERAGE_MISSED = `^\\s*(?:${either(
  // Vitest, nyc and c8.
  /ERROR: Coverage for \w+ \([\d.]+%\) does not meet/,
  /ERROR: Uncovered \w+ \(\d+\) exceed/,
  /Jest: .*coverage threshold for .* not met/,
  /Jest: Uncovered count for \w+ \(\d+\) exceeds/,
  /Jest: Coverage data for .+ was not found/,
  /FAIL Required test coverage of /,
  /ERROR: Coverage failure: total of /,
  /(?:ℹ|#) Error: [\d.]+% \w+ coverage does not meet threshold/,
)})`;

/** Where an output says that too little of the code was run. */
export const missedCoverage = (output: string): number[] =>
  [...output.matchAll(new RegExp(COVERAGE_MISSED, 'gm'))].map(({ index }) => index);

/** Where a run says that it missed a limit which the person set. The words of a check ask for one. */
export const missedLimits = (output: string, check: string): number[] => [
  ...missedCoverage(output),
  ...(/ --fail-on-flaky-tests\b/.test(check)
    ? [...output.matchAll(/^ +[1-9]\d* flaky$/gm)].map(({ index }) => index)
    : []),
];

/**
 * How pytest says that it did not come to its end: it was stopped, or broke itself. The numbers below
 * it are those of the tests that ran until then.
 */
const STOPPED_ABOVE: Readonly<Record<string, RegExp>> = {
  pytest: /^!{3,} .+ !{3,}\s*$|^INTERNALERROR> /,
};
/** Whether a line above the result of this runner says that it broke. */
export const brokeAbove = (runner: string, line: string): boolean =>
  STOPPED_ABOVE[runner]?.test(line) === true;

/** Lines by which a run says that it failed although its tests passed. */
const FAILED_ANYWAY: Readonly<Record<string, RegExp>> = {
  cargo: /^error: (?:(?:doc)?test failed|\d+ targets? failed|could not compile |aborting due to )/m,
  vitest:
    /^\s*(?:Errors\s+[1-9]\d* errors?|Type Errors\s+[1-9]\d* (?:failed|errors?))\s*$|^⎯+ (?:Unhandled|Startup) (?:Error|Rejection) ⎯+\s*$/m,
  // A hook that failed is in none of its numbers. It names it below them, and TAP above. A test that
  // is still to do stands in that list as well, with another sign.
  'node-test': /^test at .*:\d+:\d+\r?\n✖ |^ *failureType: 'hookFailed'/m,
  jest: /\bJest: Got error running global(?:Setup|Teardown)\b/,
  playwright: /^\s+[1-9]\d* errors? (?:was|were) not a part of any test/m,
  dotnet:
    /: error (?:[A-Z]+\d+ ?)?: |^\s*Build FAILED\.|^Test Run (?:Failed|Aborted)\.|^The active test run was aborted\./m,
  rspec:
    /^SimpleCov failed with exit [1-9]|^(?:Line|Branch) coverage (?:by file )?\([\d.]+%\) is below the expected minimum/m,
  mix: /^Coverage test failed, threshold not met|^ERROR! Test suite aborted/m,
  maven: /^(?:\[\w+\]\s+)?BUILD FAILURE\s*$|^\[ERROR\] Failed to execute goal /m,
  eslint: /^ESLint found too many warnings \(maximum: \d+\)/m,
  biome: /^\s*× Some (?:errors|warnings) were emitted while running checks/m,
};

/** The same in words that a test may print too. */
const COMPLAINS: Readonly<Record<string, RegExp>> = {
  cargo: /^error(?:\[E\d+\])?: /m,
  xcodebuild: /^error: /m,
  swift: /^error: /m,
  deno: /^error: (?!No test modules found)/m,
};

/**
 * What a run says below its own result when it broke. All else that stands there is of a run behind
 * it: cargo compiles before it tests, and maven says once how it ended.
 */
const OWN_BELOW: Readonly<Record<string, RegExp>> = {
  cargo: /^error: (?:(?:doc)?test failed|\d+ targets? failed)/m,
  swift: /^error: (?:Exited with |fatalError)/m,
  dotnet: /^Test Run (?:Failed|Aborted)\.|^The active test run was aborted\./m,
  maven: /\bBUILD FAILURE\b|^\[ERROR\] Failed to execute goal /m,
};
/** Whether the trouble that stands below a result may be that of another run of the same program. */
export const mayBeOfNext = (runner: string, below: string): boolean =>
  OWN_BELOW[runner]?.test(
    runner === 'maven' ? (below.split('BUILD SUCCESS', 1)[0] ?? '') : below,
  ) === false;

/**
 * Whether a run failed although its tests passed. `words`: a test may have printed what says so, and
 * then it counts only as long as nothing proves that the run ended well.
 */
export const troubleOf = (runner: string, output: string): 'said' | 'words' | undefined =>
  FAILED_ANYWAY[runner]?.test(output)
    ? 'said'
    : COMPLAINS[runner]?.test(output)
      ? 'words'
      : undefined;
