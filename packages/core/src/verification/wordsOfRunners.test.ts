import { describe, expect, it } from 'vitest';
import { parseRunnerSummaries, type RunnerSummary } from './parseRunnerOutput.ts';
import { missedCoverage, saysAbove } from './wordsOfRunners.ts';

/*
 * For each runner every line by which a run fails although its tests passed, with the numbers that
 * stand beside it. The outcome has to be a failure, or the line has to be known as a missed limit.
 */

const VITEST = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const JEST = 'Test Suites: 2 passed, 2 total\nTests:       12 passed, 12 total\n';
const PYTEST = '============ 12 passed in 0.31s ============\n';
const NODE = 'ℹ tests 12\nℹ pass 12\nℹ fail 0\nℹ cancelled 0\n';
const DOTNET = 'Passed!  - Failed:     0, Passed:    12, Skipped:     0, Total:    12\n';
const RSPEC = '12 examples, 0 failures\n';
const MAVEN = '[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0\n';
const CARGO = 'test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n';

const LIMITS: ReadonlyArray<readonly [runner: string, passed: string, line: string]> = [
  ['vitest', VITEST, 'ERROR: Coverage for lines (71.4%) does not meet global threshold (90%)'],
  ['vitest', VITEST, 'ERROR: Coverage for lines (71.4%) does not meet "src/**" threshold (90%)'],
  ['vitest', VITEST, 'ERROR: Uncovered lines (12) exceed global threshold (5)'],
  [
    'mocha',
    '  12 passing (31ms)\n',
    'ERROR: Coverage for lines (71.42%) does not meet global threshold (90%)',
  ],
  ['jest', JEST, 'Jest: "global" coverage threshold for lines (90%) not met: 71.4%'],
  ['jest', JEST, 'Jest: Uncovered count for lines (12) exceeds "global" threshold (5)'],
  ['jest', JEST, 'Jest: Coverage data for ./src/pay.js was not found.'],
  ['pytest', PYTEST, 'FAIL Required test coverage of 90% not reached. Total coverage: 71.43%'],
  ['pytest', PYTEST, 'ERROR: Coverage failure: total of 71 is less than fail-under=90'],
  ['node-test', NODE, 'ℹ Error: 71.20% line coverage does not meet threshold of 80%.'],
];

const FAILURES: ReadonlyArray<readonly [runner: string, passed: string, line: string]> = [
  ['vitest', VITEST, '     Errors  1 error'],
  ['vitest', VITEST, 'Type Errors  2 failed'],
  ['vitest', VITEST, '⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯'],
  ['vitest', VITEST, '⎯⎯⎯⎯⎯⎯⎯ Startup Error ⎯⎯⎯⎯⎯⎯⎯⎯'],
  ['jest', JEST, 'Error: Jest: Got error running globalTeardown - /repo/shop/end.js, reason: x'],
  [
    'playwright',
    '  12 passed (3.1s)\n',
    '  1 error was not a part of any test, see above for details',
  ],
  ['dotnet', DOTNET, '/repo/shop/A.cs(3,9): error CS1002: ; expected [/repo/shop/Web.csproj]'],
  ['dotnet', DOTNET, 'MSBUILD : error MSB1009: Project file does not exist.'],
  [
    'dotnet',
    DOTNET,
    'coverlet.msbuild.targets(72,5): error : The total line coverage is below the specified 80',
  ],
  ['dotnet', DOTNET, 'Build FAILED.'],
  ['dotnet', DOTNET, 'Test Run Aborted.'],
  ['dotnet', DOTNET, 'The active test run was aborted. Reason: Test host process crashed'],
  ['rspec', RSPEC, 'SimpleCov failed with exit 2 due to a coverage related error'],
  ['rspec', RSPEC, 'Line coverage (71.40%) is below the expected minimum coverage (90.00%).'],
  ['mix', '12 tests, 0 failures\n', 'Coverage test failed, threshold not met:'],
  ['maven', MAVEN, '[INFO] BUILD FAILURE'],
  [
    'maven',
    MAVEN,
    '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-checkstyle-plugin:3.3.1:check',
  ],
  [
    'eslint',
    '✖ 3 problems (0 errors, 3 warnings)\n',
    'ESLint found too many warnings (maximum: 0).',
  ],
  [
    'biome',
    'Checked 12 files in 5ms. No fixes applied.\n',
    '  × Some warnings were emitted while running checks.',
  ],
  ['cargo', CARGO, 'error: test failed, to rerun pass `-p shop --test pay`'],
  ['cargo', CARGO, 'error[E0425]: cannot find value `x` in this scope'],
  [
    'xcodebuild',
    'Executed 3 tests, with 0 failures (0 unexpected) in 1.0 (1.1) seconds\n** TEST SUCCEEDED **\n',
    'error: could not write the report',
  ],
  ['swift', 'Test run with 3 tests passed after 0.5 seconds.\n', 'error: Exited with signal 11'],
  ['deno', 'ok | 12 passed | 0 failed (30ms)\n', 'error: Leaks detected'],
  ['go', 'ok  \tshop/pay\t0.31s\n', 'FAIL'],
  ['go', 'ok  \tshop/pay\t0.31s\n', 'FAIL\tshop/web [build failed]'],
  ['go', 'ok  \tshop/pay\t0.31s\n', 'FAIL\tshop/web [setup failed]'],
];

/** The two in the order in which this runner prints them. */
const inOrder = (runner: string, passed: string, line: string) =>
  saysAbove(runner) ? `${line}\n${passed}` : `${passed}${line}\n`;

const outcomes = (all: readonly RunnerSummary[]) => all.map(({ outcome }) => outcome);

describe('a run whose tests passed and that failed', () => {
  it.each(LIMITS)('missed a limit for the coverage: %s, %s%s', (runner, passed, line) => {
    const output = inOrder(runner, passed, line);
    expect(missedCoverage(output)).toEqual([output.indexOf(line)]);
    expect(missedCoverage(passed)).toEqual([]);
    // The tests did pass, and the judge says beside it that the run broke.
    expect(outcomes(parseRunnerSummaries(runner, output))).toEqual(['pass']);
  });

  it.each(FAILURES)('says so in a line of its own: %s, %s%s', (runner, passed, line) => {
    expect(outcomes(parseRunnerSummaries(runner, `${passed}${line}\n`))).toEqual(['fail']);
    expect(outcomes(parseRunnerSummaries(runner, passed))).toEqual(['pass']);
  });

  it('is told apart from one that passed, by the result at which the line stands', () => {
    const failed =
      '✖ 3 problems (0 errors, 3 warnings)\n\nESLint found too many warnings (maximum: 0).\n';
    const passed = '✖ 1 problem (0 errors, 1 warning)\n';
    expect(outcomes(parseRunnerSummaries('eslint', failed + passed))).toEqual(['fail', 'pass']);
    expect(outcomes(parseRunnerSummaries('eslint', passed + failed))).toEqual(['pass', 'fail']);
  });

  it('is only said to be one where a test may have printed the words', () => {
    const [aloud] = parseRunnerSummaries('cargo', `error: no such account\n${CARGO}`);
    expect(aloud).toMatchObject({ outcome: 'fail', byWords: true });
    const [failed] = parseRunnerSummaries(
      'cargo',
      `${CARGO}error: test failed, to rerun pass \`--lib\`\n`,
    );
    expect(failed).not.toHaveProperty('byWords');
  });
});

it('are not lines about a limit that was kept', () => {
  expect(missedCoverage('Required test coverage of 90% reached. Total coverage: 97.12%\n')).toEqual(
    [],
  );
  expect(missedCoverage('All files |   71.4 |      50 |     100 |   71.4 |\n')).toEqual([]);
});
