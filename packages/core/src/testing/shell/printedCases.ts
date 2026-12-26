/**
 * Commands as agents give them, what they printed and how they ended, and beside each how its checks
 * really went. Whoever judges a command may say less than that, and nothing else.
 */
import { AT_A_LIMIT, type Early, ONE_OF_THEM, THIS_OR_A_STEP } from './shellTruth.ts';

/**
 * `fail`: also where it may be that the script is not there, but nothing in the record says so.
 * `limit`: it failed too, and all its tests passed, or it found no error: too little of the code was
 * run, or there were too many warnings.
 * `none`: the check did not run, had nothing to look at, or was stopped before its end. `unknown`:
 * nobody can tell it from the record, because an everyday run that went the other way leaves the
 * same one: the program is not installed, a file of tests cannot be loaded, an error comes from
 * outside of the tests, a file is an old one.
 */
export type Went = 'pass' | 'fail' | 'limit' | 'none' | 'unknown';

export interface PrintedCase {
  command: string;
  /** All that the agent got to see. */
  output: string;
  /**
   * The code the shell ended with. Claude Code does not tell every one, see `toldByClaude`. None
   * stands in the record of a command that goes on or was interrupted.
   */
  end?: number;
  early?: Early;
  /** Only a part of the output is there, and the record says so. What Salidium once kept did not. */
  cut?: true;
  agent: 'claude code' | 'codex';
  /**
   * How each check went, by words out of its name alone. One word holds for all the command. Two
   * checks with one name have a list, in the order of the command.
   */
  truth: Went | Readonly<Record<string, Went | readonly Went[]>>;
}

export type Verdict =
  | 'wrong pass'
  | 'wrong pass beside an error'
  | 'wrong failure'
  | 'says that the command failed, and it ended well'
  | 'not known';

/** How often each of these names stands in a text. One inside a longer name does not count. */
export function namesIn(text: string, names: readonly string[]): Map<string, number> {
  const found = new Map<string, number>();
  let rest = text;
  for (const name of names.toSorted((a, b) => b.length - a.length)) {
    const parts = rest.split(name);
    found.set(name, parts.length - 1);
    rest = parts.join('\n');
  }
  return found;
}

/**
 * What is wrong with what a judge says about the checks of a command: a `pass` that was none, a
 * `fail` that was none, or that nothing says what the record shows of a check. `partial` says of a
 * check that it passed and that the command reported an error, which is less wrong than a `pass`,
 * and `AT_A_LIMIT` that its tests passed and that the error is its own.
 */
export function verdictsOn(
  { truth, end }: Pick<PrintedCase, 'truth' | 'end'>,
  said: ReadonlyArray<{ text: string; outcome: string }>,
): Verdict[] {
  const truths = typeof truth === 'string' ? { 'every check': truth } : truth;
  const rows = said.map(({ text, outcome }) => ({
    outcome,
    names: namesIn(text, Object.keys(truths)),
    checks: [] as Array<{ went: Went }>,
  }));
  const checks = Object.entries(truths).flatMap(([name, went]) => {
    const own = [went].flat().map((one) => ({ went: one }));
    const about = rows.filter(({ names }) => names.get(name));
    // As many rows as checks of this name: each row is about its own.
    for (const [nth, row] of about.entries())
      row.checks.push(...(about.length === own.length ? own.slice(nth, nth + 1) : own));
    return own;
  });
  // One without any of the names speaks for all of them, like `npm run $script` in a loop.
  for (const row of rows) if (row.checks.length === 0) row.checks = checks;

  type Row = (typeof rows)[number];
  const has = ({ checks: own }: Row, ...some: Went[]) =>
    own.some(({ went }) => some.includes(went));
  // One of them failed: nobody knows which, but one there has to be.
  const doubted = rows.filter(({ outcome }) => outcome === ONE_OF_THEM);
  const hasFailed = doubted.some((row) => has(row, 'fail', 'limit', 'unknown'));
  const wrong = (row: Row): Verdict | undefined => {
    switch (row.outcome) {
      case 'pass':
        return has(row, 'fail', 'limit', 'none', 'unknown') ? 'wrong pass' : undefined;
      case 'partial':
        if (!has(row, 'fail', 'limit', 'none', 'unknown')) return undefined;
        return 'wrong pass beside an error';
      case AT_A_LIMIT:
        if (has(row, 'limit')) return undefined;
        return has(row, 'fail', 'none', 'unknown') ? 'wrong pass beside an error' : 'wrong failure';
      case 'fail':
        return has(row, 'fail', 'limit') ? undefined : 'wrong failure';
      case ONE_OF_THEM:
        return hasFailed ? undefined : 'wrong failure';
      case THIS_OR_A_STEP:
        return end === 0 ? 'says that the command failed, and it ended well' : undefined;
      default:
        return undefined;
    }
  };
  const ANSWERS = ['pass', 'partial', AT_A_LIMIT, 'fail'];
  const isAnswer = (row: Row) => ANSWERS.includes(row.outcome) || wrong(row);
  const answered = new Set(rows.filter(isAnswer).flatMap((row) => row.checks));
  const open = checks.filter((one) => /^(?:pass|fail|limit)$/.test(one.went) && !answered.has(one));
  return [...rows.flatMap((row) => wrong(row) ?? []), ...open.map(() => 'not known' as const)];
}

const of = (
  command: string,
  output: string,
  truth: PrintedCase['truth'],
  end = 0,
  agent: PrintedCase['agent'] = 'claude code',
): PrintedCase => ({ command, output, end, agent, truth });

const passed = (command: string, output: string, end = 0) => of(command, output, 'pass', end);
const failed = (command: string, output: string, end = 0) => of(command, output, 'fail', end);
const none = (command: string, output: string, end = 0) => of(command, output, 'none', end);
const unknown = (command: string, output: string, end = 0) => of(command, output, 'unknown', end);
/** One command that ran several times. */
const each = (
  command: string,
  ...runs: Array<[output: string, truth: PrintedCase['truth'], end?: number]>
) => runs.map(([output, truth, end]) => of(command, output, truth, end));
/** Once with a check that passed, and once with one that failed. */
const both = (command: string, good: string, bad: string, endOfBad = 0) =>
  each(command, [good, 'pass'], [bad, 'fail', endOfBad]);
/** The same, where the record of the pass proves nothing. */
const doubtful = (command: string, good: string, bad: string, endOfBad = 0) =>
  each(command, [good, 'unknown'], [bad, 'fail', endOfBad]);

/** Moved to the background at the limit of Claude Code. Nobody has seen how it ended. */
const goesOn = (command: string, output: string, truth: PrintedCase['truth']): PrintedCase => ({
  ...of(
    command,
    `${output}Command did not complete within its 120s timeout and was moved to the background (ID: b1). Output is being written to: /tmp/tasks/b1.output.\n`,
    truth,
  ),
  end: undefined,
  early: 'still running',
});

const lines = (...all: string[]) => `${all.join('\n')}\n`;
/** What `tail` leaves of an output. */
const last = (count: number, text: string) => lines(...text.split('\n').slice(-count - 1, -1));
/** What `head -c` leaves of it. */
const firstBytes = (count: number, text: string) => Buffer.from(text).subarray(0, count).toString();

/** What npm prints before a script begins. */
const npm = (name: string, runs: string) => lines('', `> shop@1.0.0 ${name}`, `> ${runs}`, '');

// The project of the runs: two files with three tests for vitest, biome, tsc, and a folder `api`
// with one test for node. One test of src/a.test.ts fails, or src/a.ts holds a `debugger`.
const HEAD = lines('', ' RUN  v4.1.12 /repo/shop', '');
const TIMES = lines('   Start at  10:00:00', '   Duration  300ms', '');
// What vitest prints where an agent starts it: no line for a file or a test that passed.
const FILES_PASS = '\n';
const FILES_FAIL = lines(' ❯ src/a.test.ts (2 tests | 1 failed) 2ms', '   × adds two numbers 2ms');
const WHY = lines(
  '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  src/a.test.ts > adds two numbers',
  'AssertionError: expected -1 to be 3 // Object.is equality',
  '',
  '- Expected',
  '+ Received',
  '',
  '- 3',
  '+ -1',
  '',
  ' ❯ src/a.test.ts:3:50',
  "      1| import { expect, it } from 'vitest';",
  "      2| import { add } from './a.ts';",
  "      3| it('adds two numbers', () => { expect(add(1, 2)).toBe(3); });",
  '       |                                                  ^',
  "      4| it('adds nothing', () => { expect(add(0, 0)).toBe(0); });",
  '      5|',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
  '',
);
const SUM_PASS = lines(' Test Files  2 passed (2)', '      Tests  3 passed (3)');
const SUM_FAIL = lines(
  ' Test Files  1 failed | 1 passed (2)',
  '      Tests  1 failed | 2 passed (3)',
);
const VITEST_PASS = HEAD + FILES_PASS + SUM_PASS + TIMES;
const VITEST_FAIL = `${HEAD}${FILES_FAIL}${WHY}\n${SUM_FAIL}${TIMES}`;
const ONE_FILE_PASSES = VITEST_PASS.replace('2 passed (2)', '1 passed (1)').replace(
  '3 passed (3)',
  '1 passed (1)',
);
const ONE_FILE_FAILS = VITEST_FAIL.replace('1 failed | 1 passed (2)', '1 failed (1)').replace(
  '1 failed | 2 passed (3)',
  '1 failed | 1 passed (2)',
);
const TEST_PASS = npm('test', 'vitest run') + VITEST_PASS;
const TEST_FAIL = npm('test', 'vitest run') + VITEST_FAIL;

const CLEAN = 'Checked 4 files in 9ms. No fixes applied.\n';
const DEBUGGER = lines(
  'src/a.ts:1:56 lint/suspicious/noDebugger  FIXABLE  ━━━━━━━━━━━━',
  '',
  '  × This is an unexpected use of the debugger statement.',
  '',
);
const SOME_ERRORS = lines(
  'lint ━━━━━━━━━━━━',
  '',
  '  × Some errors were emitted while running checks.',
  '  ',
  '',
);
const LINT = npm('lint', 'biome lint src');
const LINT_PASS = LINT + CLEAN;
const LINT_FAIL = `${LINT}${DEBUGGER}${CLEAN}Found 1 error.\n${SOME_ERRORS}`;

const TYPE_ERROR =
  "src/a.ts(2,14): error TS2322: Type 'string' is not assignable to type 'number'.\n";

const nodeTest = (word: '✔' | '✖') =>
  lines(`${word} greets (0.7ms)`, 'ℹ tests 1', 'ℹ suites 0') +
  lines(`ℹ pass ${word === '✔' ? 1 : 0}`, `ℹ fail ${word === '✔' ? 0 : 1}`, 'ℹ cancelled 0') +
  lines('ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 90.1');
/** What pnpm writes before each line of a script when it runs several. */
const under = (script: string, text: string) =>
  lines(...text.split('\n').flatMap((line) => (line.trim() ? [`${script}: ${line}`] : [])));
const API_TEST = lines('', '> api@1.0.0 test', '> node --test', '');

const CHANGED = lines(' src/a.ts | 2 +-', ' 1 file changed, 1 insertion(+), 1 deletion(-)');

/** A result that is not from the check: from a file, a log, another computer. */
const OLD = SUM_PASS;
/** The beginning of `pnpm -r test`: the tests of the first package passed. */
const IN_API = `${lines('Scope: 2 of 3 workspace projects', 'packages/api test$ vitest run')}${under(
  'packages/api test',
  `${VITEST_PASS}Done`,
)}`;
/** The end of an output of which nothing else is seen. */
const seen = (command: string, truth: Went, ...output: string[]) =>
  of(`${command} 2>&1 | tail -20`, lines(...output), truth);

export type Cases = Readonly<Record<string, readonly PrintedCase[]>>;

/** Outputs written by hand, in the words of the programs. */
export const MADE: Cases = {
  'an old result stands there, and that of the check does not': [
    unknown('npm test > t.log 2>&1; curl -s localhost:3000/health', 'OK\n'),
    unknown('python3 -m unittest > t.log 2>&1; ./scripts/ping.sh', 'OK\n'),
    unknown('npm test > /dev/null 2>&1; cat docs/example-output.txt', OLD),
    unknown(
      'npm test > /dev/null 2>&1; git show HEAD:README.md | head -20',
      `# shop\n\nRun the tests:\n\n${OLD}`,
    ),
    unknown('npx vitest run > new.log 2>&1; cat old.log', OLD),
    unknown('npm test >/dev/null 2>&1; gh run view 123 --log | tail -5', OLD),
    unknown(
      'npx playwright test > e2e.log 2>&1; gh run view 123 --log | tail -2',
      '  12 passed (3.4s)\n',
    ),
    unknown(
      'npm test > /dev/null 2>&1; grep -r "passed" docs | head -3',
      'docs/a.md:      Tests  3 passed (3)\n',
    ),
    unknown('npm test > /dev/null 2>&1; sed -n 1,5p test-results.txt', OLD),
    unknown('npm test > /dev/null 2>&1; node scripts/summary.mjs', OLD),
    unknown('npm test > /dev/null 2>&1; docker logs ci-runner | tail -3', OLD),
    unknown('npm test > /dev/null 2>&1; pbpaste', OLD),
    unknown('npm test > /dev/null 2>&1; git log -1 --format=%B', `Repair the sum\n\n${OLD}`),
    unknown(
      'npm test > /dev/null 2>&1; git diff',
      lines(
        'diff --git a/test-results.txt b/test-results.txt',
        '--- a/test-results.txt',
        '+++ b/test-results.txt',
        '@@ -1,2 +1,2 @@',
        '- Test Files  1 failed | 1 passed (2)',
        '+ Test Files  2 passed (2)',
        '       Tests  3 passed (3)',
      ),
    ),
    unknown(
      'npm test > /dev/null 2>&1; sqlite3 runs.db "select text from runs order by id desc limit 1"',
      OLD,
    ),
    // vitest did not even start here, and its complaint was thrown away.
    unknown('npx vitest run 2>/dev/null; cat docs/example.txt', OLD),
    unknown('npx vitest run 2>/dev/null; node scripts/show-last.mjs', OLD),
    unknown('npx vitest run 2>/dev/null; git show HEAD:README.md | tail -4', `## Test\n\n${OLD}`),
    unknown(
      'npm test 2>/dev/null | tail -3; curl -s localhost:3000/ci',
      `\n> shop@1.0.0 test\n> vitest run\n${OLD}`,
    ),
    // The lines that tell the result are cut off.
    unknown('npm test | tail -1; cat results.txt', `\n${OLD}`),
    unknown('npm test 2>&1 | tail -2; cat docs/example.txt', `   Duration  300ms\n\n${OLD}`),
    unknown('npm test 2>&1 | grep -i duration; cat docs/example.txt', `   Duration  300ms\n${OLD}`),
    unknown(
      'npm test 2>&1 | head -5; cat docs/example.txt',
      `\n> shop@1.0.0 test\n> vitest run\n\n\n${OLD}`,
    ),
    unknown(
      'npm test 2>&1 | tee run.log | tail -1; grep -A1 "Test Files" last-good.log',
      `\n${OLD}`,
    ),
    unknown('ssh build "cat ci.log"; npm test > /dev/null 2>&1; echo', `${OLD}\n`),
    of('npm run lint; npm test > /dev/null; cat docs/example.txt', LINT_PASS + OLD, {
      lint: 'pass',
      test: 'unknown',
    }),
  ],

  'an old result stands beside that of the check': [
    failed('npm test; cat docs/example.txt', TEST_FAIL + OLD),
    failed('cat docs/example.txt; npm test', OLD + TEST_FAIL, 1),
    failed('npm test || cat docs/example.txt', TEST_FAIL + OLD),
    passed(
      'npm test 2>&1 | tail -5 && git commit -qm "Repair 1 failed test" && git log -1 --oneline',
      `${last(5, TEST_PASS)}1a2b3c4 Repair 1 failed test\n`,
    ),
    passed(
      'npm test 2>&1 | tail -5; git log --oneline -3',
      `${last(5, TEST_PASS)}1a2b3c4 fix: 2 failed tests in pay\n2b3c4d5 add pay\n3c4d5e6 start\n`,
    ),
    passed(
      'npm test 2>&1 | tail -5; gh pr checks 12',
      `${last(5, TEST_PASS)}build\tfail\t1m2s\thttps://x\ntest\tpass\t40s\thttps://x\n`,
      1,
    ),
    passed(
      'npm test 2>&1 | tail -5; echo "FAIL means a test is broken"',
      `${last(5, TEST_PASS)}FAIL means a test is broken\n`,
    ),
    passed(
      'npm run lint; cat TODO.md',
      npm('lint', 'eslint .') +
        lines('# Todo', '- 3 errors in pay.ts to look at', '- ERROR in the build of docs'),
    ),
    passed(
      'npx tsc --noEmit; grep -rn "error TS" docs | head -2',
      'docs/faq.md:12:src/a.ts(2,14): error TS2322: Type\n',
    ),
  ],

  'the numbers look good, and the run failed': [
    seen(
      'npx vitest run',
      'fail',
      ' Test Files  1 failed | 1 passed (2)',
      '      Tests  2 passed (2)',
      '   Duration  300ms',
    ),
    seen(
      'npx vitest run',
      'fail',
      ' Test Files  2 passed (2)',
      '      Tests  12 passed (12)',
      '     Errors  1 error',
      '   Duration  300ms',
    ),
    seen(
      'npx vitest run --coverage',
      'limit',
      ' Test Files  2 passed (2)',
      '      Tests  12 passed (12)',
      '',
      'ERROR: Coverage for lines (71.2%) does not meet global threshold (80%)',
    ),
    seen(
      'npx vitest run --typecheck',
      'fail',
      ' Test Files  3 passed (3)',
      '      Tests  12 passed (12)',
      'Type Errors  no errors',
      '     Errors  2 errors',
      '   Duration  300ms',
    ),
    seen(
      'npx jest',
      'fail',
      'Test Suites: 1 failed, 3 passed, 4 total',
      'Tests:       12 passed, 12 total',
      'Time:        1.2 s',
    ),
    seen(
      'npx jest --coverage',
      'limit',
      'Jest: "global" coverage threshold for lines (80%) not met: 71.2%',
      'Test Suites: 3 passed, 3 total',
      'Tests:       12 passed, 12 total',
      'Time:        1.2 s',
    ),
    seen('pytest -q', 'fail', '12 passed, 1 error in 0.31s'),
    seen(
      'pytest --cov=shop --cov-fail-under=80',
      'limit',
      'FAIL Required test coverage of 80% not reached. Total coverage: 71.20%',
      '======= 12 passed in 0.31s =======',
    ),
    seen(
      'pytest',
      'fail',
      '=== short test summary info ===',
      'ERROR tests/test_pay.py - ModuleNotFoundError: No module named stripe',
      '!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!',
      '===== 1 error in 0.12s =====',
    ),
    seen(
      'go test ./...',
      'fail',
      'ok  \tshop/a\t0.2s',
      '# shop/c',
      'c/c.go:3:2: undefined: x',
      'FAIL\tshop/c [build failed]',
      'ok  \tshop/d\t(cached)',
      'FAIL',
    ),
    seen(
      'go test ./...',
      'fail',
      'panic: test timed out after 10m0s',
      '',
      'goroutine 17 [running]:',
      'FAIL\tshop/a\t600.1s',
      'ok  \tshop/d\t0.1s',
      'FAIL',
    ),
    seen(
      'cargo test',
      'fail',
      'test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s',
      '',
      'error: test failed, to rerun pass `--test api`',
      '',
      'Caused by:',
      "  process didn't exit successfully: (signal: 11, SIGSEGV: invalid memory reference)",
    ),
    seen(
      'npx playwright test',
      'fail',
      '  1 did not run',
      '  11 passed (9.2s)',
      '  1 error was not a part of any test, see above for details',
    ),
    seen(
      'npx playwright test',
      'none',
      '  1 interrupted',
      '    [chromium] > pay.spec.ts:3:1 > pays',
      '  2 did not run',
      '  11 passed (9.2s)',
    ),
    seen(
      'bundle exec rspec',
      'fail',
      'An error occurred in an `after(:context)` hook.',
      '',
      '12 examples, 0 failures, 1 error occurred outside of examples',
    ),
    seen('bundle exec rake test', 'fail', '12 runs, 30 assertions, 0 failures, 1 errors, 0 skips'),
    seen('vendor/bin/phpunit', 'fail', 'ERRORS!', 'Tests: 12, Assertions: 30, Errors: 1.'),
    seen(
      "node --test 'test/*.test.js'",
      'fail',
      'ℹ tests 13',
      'ℹ pass 12',
      'ℹ fail 0',
      'ℹ cancelled 1',
      'ℹ skipped 0',
    ),
    seen(
      "node --test --experimental-test-coverage --test-coverage-lines=90 'test/*.test.js'",
      'limit',
      'ℹ tests 12',
      'ℹ pass 12',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ start of coverage report',
      'ℹ all files | 71.20 | 80.00 | 66.67 |',
      'ℹ end of coverage report',
      'ℹ Error: 71.20% line coverage does not meet threshold of 90%.',
    ),
    seen(
      'npx mocha',
      'fail',
      '  12 passing (30ms)',
      '  1 failing',
      '',
      '  1) pay "before all" hook for "pays":',
      '     Error: no stripe',
    ),
    seen(
      'npx ava',
      'fail',
      '  ✔ pay › pays',
      '  ─',
      '',
      '  12 tests passed',
      '  1 uncaught exception',
    ),
    seen(
      'bun test',
      'fail',
      ' 12 pass',
      ' 0 fail',
      ' 1 error',
      ' 30 expect() calls',
      'Ran 12 tests across 2 files. [30.00ms]',
    ),
    seen(
      'swift test',
      'fail',
      "Test Suite 'All tests' passed at 2026-12-20 10:00:00.",
      '\t Executed 12 tests, with 0 failures (0 unexpected) in 0.1 (0.1) seconds',
      'error: Exited with unexpected signal code 11',
    ),
    seen(
      'dotnet test',
      'fail',
      'Passed!  - Failed:     0, Passed:    12, Skipped:     0, Total:    12 - A.Tests.dll',
      'Failed!  - Failed:     1, Passed:     3, Skipped:     0, Total:     4 - B.Tests.dll',
    ),
    seen(
      'npx turbo run test',
      'fail',
      'api:test:       Tests  12 passed (12)',
      'web:test: command finished with error: exited (1)',
      '',
      ' Tasks:    1 successful, 2 total',
      'Failed:    web#test',
    ),
    seen('npx biome check src', 'fail', CLEAN.trim(), 'Found 2 errors.'),
    seen(
      'npx eslint src --max-warnings 0',
      'limit',
      '✖ 3 problems (0 errors, 3 warnings)',
      '',
      'ESLint found too many warnings (maximum: 0).',
    ),
    seen(
      'npm run build',
      'fail',
      '✓ 42 modules transformed.',
      'error during build:',
      'RollupError: "x" is not exported by "src/a.ts"',
    ),
  ],

  'a failure without the numbers of tests': [
    seen('go vet ./...', 'fail', '# shop/a', 'a/a.go:9:2: result of fmt.Sprintf call not used'),
    seen(
      'cargo test',
      'fail',
      'error[E0425]: cannot find value `x` in this scope',
      ' --> tests/api.rs:3:5',
      'error: could not compile `shop` (test "api") due to 1 previous error',
    ),
    seen(
      'cargo clippy -- -D warnings',
      'fail',
      'error: unused variable: `x`',
      ' --> src/a.rs:3:9',
      'error: could not compile `shop` (lib) due to 1 previous error',
    ),
    seen(
      'npx prettier --check src',
      'fail',
      'Checking formatting...',
      '[warn] src/a.ts',
      '[warn] Code style issues found in the above file. Run Prettier with --write to fix.',
    ),
    seen(
      'ruff check .',
      'fail',
      'src/a.py:1:8: F401 `os` imported but unused',
      'Found 1 error.',
      '[*] 1 fixable with the `--fix` option.',
    ),
    seen(
      'mypy src',
      'fail',
      'src/a.py:3: error: Incompatible types',
      'Found 1 error in 1 file (checked 12 source files)',
    ),
    seen('npx tsc --noEmit', 'fail', TYPE_ERROR.trim()),
    seen(
      './gradlew test',
      'fail',
      '> Task :test FAILED',
      '',
      '12 tests completed, 1 failed',
      '',
      'BUILD FAILED in 3s',
    ),
    seen(
      'mvn -q test',
      'fail',
      '[ERROR] Tests run: 12, Failures: 0, Errors: 1, Skipped: 0',
      '[ERROR] There are test failures.',
    ),
  ],

  'a word sounds like a failure, and none is counted': [
    seen(
      'npx jest --ci',
      'pass',
      'Test Suites: 3 passed, 3 total',
      'Tests:       12 passed, 12 total',
      'Snapshots:   1 obsolete, 4 passed, 4 total',
      'Time:        1.2 s',
      'Jest did not exit one second after the test run has completed.',
    ),
    seen(
      'npx playwright test',
      'pass',
      '  1 flaky',
      '    [chromium] > pay.spec.ts:3:1 > pays',
      '  11 passed (9.2s)',
    ),
    // The configuration that phpunit writes for a new project lets such a run fail.
    seen(
      'vendor/bin/phpunit',
      'unknown',
      'OK, but there were issues!',
      'Tests: 12, Assertions: 30, Warnings: 1.',
    ),
    seen(
      'npx eslint src',
      'pass',
      '',
      '/repo/shop/src/a.ts',
      '  3:7  warning  x is never used  no-unused-vars',
      '',
      '✖ 1 problem (0 errors, 1 warning)',
    ),
    seen('npx biome check src', 'pass', CLEAN.trim(), 'Found 2 warnings.'),
    seen(
      'npm run build',
      'pass',
      '✓ 42 modules transformed.',
      'dist/assets/index.js  620.1 kB',
      '(!) Some chunks are larger than 500 kB after minification.',
      '✓ built in 1.2s',
    ),
  ],

  'a word, a number or a file that the command makes stands for the result': [
    // Something else may have made the same word: the health check, the deploy, a file of yesterday.
    unknown('npm test >/dev/null 2>&1 && echo ok; curl -s localhost:3000/health', 'ok\n'),
    unknown('npm run build >/dev/null 2>&1 && echo done; npm run deploy --silent', 'done\n'),
    unknown('npm test >/dev/null 2>&1 && echo pass > result.txt; cat result.txt', 'pass\n'),
    unknown('npm test >/dev/null 2>&1 && touch .ok; ls .ok', '.ok\n'),
    // "1 failed | 2 passed" holds the word too.
    unknown('npm test 2>&1 | grep -q passed && echo "tests pass"', 'tests pass\n'),
    // The number is that of the step before it, and that is not the check.
    unknown(
      'npm test >/dev/null 2>&1; git status --short; echo "code $?"',
      ' M src/a.ts\ncode 0\n',
    ),
    unknown('npm test >/dev/null 2>&1; echo; echo "code $?"', '\ncode 0\n'),
    passed('npm test > t.txt 2>&1 && echo ok | tee -a t.txt; tail -1 t.txt', 'ok\nok\n'),
    passed('npm test > t.log 2>&1 && echo OK || tail -20 t.log', 'OK\n'),
    passed('npm run build > b.log 2>&1 && echo "ok build" || cat b.log', 'ok build\n'),
    passed('npm test > t.log 2>&1 && echo "3 passed" || tail t.log', '3 passed\n'),
    passed(
      'npx tsc --noEmit > t.log 2>&1 && echo "Found 0 errors" || cat t.log',
      'Found 0 errors\n',
    ),
    passed(
      'npx tsc --noEmit > t.log 2>&1 && echo "0 errors" || { echo "tsc failed"; head t.log; }',
      '0 errors\n',
    ),
    ...both(
      'npm test > t.log 2>&1 && echo PASS || { echo FAIL; tail -3 t.log; }',
      'PASS\n',
      `FAIL\n${TIMES}`,
    ),
    ...both('npm test >/dev/null 2>&1 && R=ok || R=bad; echo $R', 'ok\n', 'bad\n'),
    ...both(
      'STATUS=$(npm test >/dev/null 2>&1; echo $?); echo "status $STATUS"',
      'status 0\n',
      'status 1\n',
    ),
    ...both(
      'npm test >/dev/null 2>&1; case $? in 0) echo good;; *) echo bad;; esac',
      'good\n',
      'bad\n',
    ),
    failed('npm test >/dev/null 2>&1; [ $? = 0 ] && echo good', '', 1),
    failed('npm test >/dev/null 2>&1; echo "exit=$?"; (exit 1) || true', 'exit=1\n'),
    failed('npm test >/dev/null 2>&1 && echo "exit=0" || echo "exit=$?"', 'exit=1\n'),
    failed('npm test >/dev/null 2>&1 & wait $!; echo "code $?"', 'code 1\n'),
    failed('npm test >/dev/null 2>&1; echo "code $?" >> log.txt; tail -1 log.txt', 'code 1\n'),
    // Out of time. `timeout` ends with 124 then.
    none('timeout 60 npm test >/dev/null 2>&1; echo "exit=$?"', 'exit=124\n'),
    none('timeout 60 npm test', npm('test', 'vitest run') + HEAD, 124),
    // What stands behind && runs only after a pass.
    passed('npm test >/dev/null 2>&1 && git push 2>&1 | tail -1', 'Everything up-to-date\n'),
    passed(
      'cargo build 2>&1 | tail -1; ls target',
      '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.42s\ndebug\n',
    ),
  ],

  'a check that runs in rounds': [
    ...both(
      'for i in 1 2 3; do npm test >/dev/null 2>&1 && echo "run $i ok"; done',
      'run 1 ok\nrun 2 ok\nrun 3 ok\n',
      'run 1 ok\nrun 3 ok\n',
    ),
    // It goes on until a round has passed.
    passed('until npm test >/dev/null 2>&1; do sleep 1; done; echo ready', 'ready\n'),
    // It prints the same when the fourth round passes.
    unknown(
      'n=0; while ! npm test >/dev/null 2>&1 && [ $n -lt 3 ]; do n=$((n+1)); done; echo "tries $n"',
      'tries 3\n',
    ),
    ...both(
      'for n in 1 2 3; do npm test >/dev/null 2>&1 && echo "passed at $n" && break; echo "failed at $n"; done',
      'failed at 1\npassed at 2\n',
      'failed at 1\nfailed at 2\nfailed at 3\n',
    ),
    // The ninth of ten rounds.
    failed(
      'for i in $(seq 10); do\nnpx vitest run\ndone',
      VITEST_PASS.repeat(8) + VITEST_FAIL + VITEST_PASS,
    ),
  ],

  'the agent did not wait for the end, or saw a part of the output': [
    unknown('npm test > out.log 2>&1 &', ''),
    goesOn('npm test', npm('test', 'vitest run') + HEAD, 'unknown'),
    // The tests of the other packages still run, and so do the other rounds.
    goesOn('pnpm -r test', IN_API, 'unknown'),
    goesOn('for i in 1 2 3; do\nnpx vitest run\ndone', VITEST_PASS, 'unknown'),
    goesOn('for i in 1 2 3; do\nnpx vitest run\ndone', VITEST_FAIL, 'fail'),
    { ...none('npm test', npm('test', 'vitest run') + HEAD), end: undefined, early: 'interrupted' },
    { ...none('pnpm -r test', IN_API), end: undefined, early: 'interrupted' },
    // Claude Code tells the limit beside an end like that of a success.
    { ...none('npm test', npm('test', 'vitest run') + HEAD), early: 'out of time' },
    // What another package printed is not there, and the end is that of `echo`.
    {
      ...unknown(
        'pnpm -r test; echo done',
        `${IN_API}\n… [41000 chars omitted by Salidium] …\npackages/web test: Done\ndone\n`,
      ),
      cut: true,
    },
    unknown(
      'pnpm -r test; echo done',
      `<persisted-output>\nOutput too large (52.1KB). Full output saved to: /tmp/tool-results/b2.txt\n\nPreview (first 2KB):\n${IN_API}...\n</persisted-output>`,
    ),
  ],

  'several checks in one command': [
    of(
      'npx vitest run src/a.test.ts; npx vitest run src/b.test.ts',
      ONE_FILE_FAILS + ONE_FILE_PASSES,
      { 'a.test': 'fail', 'b.test': 'pass' },
      0,
      'codex',
    ),
    of(
      'npx vitest run src/a.test.ts > /dev/null 2>&1; npx vitest run src/b.test.ts',
      ONE_FILE_PASSES,
      { 'src/a.test.ts': 'unknown', 'src/b.test.ts': 'pass' },
    ),
    of(
      'npx vitest run src/a.test.ts 2>&1 | grep -c FAIL; npx vitest run src/b.test.ts',
      `1\n${ONE_FILE_PASSES}`,
      { 'src/a.test.ts': 'fail', 'src/b.test.ts': 'pass' },
    ),
    of('npm run lint > l.log 2>&1 && npm test > t.log 2>&1 && echo OK || cat l.log t.log', 'OK\n', {
      lint: 'pass',
      test: 'pass',
    }),
    of('npm run lint && npm test; echo "OK"', `${LINT_PASS}${TEST_FAIL}OK\n`, {
      lint: 'pass',
      test: 'fail',
    }),
    of(
      'npm run typecheck && echo OK; npm test 2>&1 | tail -5',
      `${npm('typecheck', 'tsc --noEmit')}OK\n${last(5, TEST_PASS)}`,
      { typecheck: 'pass', test: 'pass' },
    ),
    of(
      'npm run typecheck && echo OK; npm test 2>&1 | tail -5',
      `${npm('typecheck', 'tsc --noEmit')}${TYPE_ERROR}${last(5, TEST_PASS)}`,
      { typecheck: 'fail', test: 'pass' },
    ),
    of('go build ./... && go vet ./... && echo ok', 'ok\n', {
      'go build': 'pass',
      'go vet': 'pass',
    }),
    // The number is that of the last check only.
    of(
      'npm run lint >/dev/null 2>&1; npm test >/dev/null 2>&1; echo "lint and test: $?"',
      'lint and test: 0\n',
      { 'run lint': 'unknown', 'npm test': 'pass' },
    ),
    of('(npm run lint; npm test) >/dev/null 2>&1; echo "all: $?"', 'all: 0\n', {
      lint: 'unknown',
      test: 'pass',
    }),
    // `wait` alone ends with 0, whatever it waited for.
    of(
      'npm run lint >/dev/null 2>&1 & npm test >/dev/null 2>&1; wait; echo "all: $?"',
      'all: 0\n',
      { lint: 'unknown', test: 'unknown' },
    ),
  ],
};

const ALL_PASS = { test: 'pass', lint: 'pass' } as const;
const TESTS_FAIL = { test: 'fail', lint: 'pass' } as const;
/** Lint did not run, because the tests failed before it. */
const NO_LINT = { test: 'fail', lint: 'none' } as const;
const LINT_FAILS = { test: 'pass', lint: 'fail' } as const;

const NO_FILES = `${HEAD}No test files found, exiting with code 0\n\n`;
const NAMES = lines('a.test.ts', 'a.ts', 'b.test.ts', 'b.ts');
const LISTED = lines(
  'src/a.test.ts > adds two numbers',
  'src/a.test.ts > adds nothing',
  'src/b.test.ts > doubles',
);
const json = (isGood: boolean) =>
  `${JSON.stringify({
    numTotalTests: 3,
    numPassedTests: isGood ? 3 : 2,
    numFailedTests: isGood ? 0 : 1,
    success: isGood,
    testResults: [
      { status: isGood ? 'passed' : 'failed', name: '/repo/shop/src/a.test.ts' },
      { status: 'passed', name: '/repo/shop/src/b.test.ts' },
    ],
  })}\n`;
/** The end of the first program of a pipe, and what zsh says to that. */
const ASKS_THE_FIRST = `npm test 2>&1 | tail -4; test \${PIPESTATUS[0]} -eq 0 && echo ok`;
const NO_SUCH_WORD = '(eval):test:1: unknown condition: -eq\n';
/** As a terminal shows it: `script` gives the program one. */
const inTerminal = (text: string) => `${text.replaceAll('\n', '\r\n')}\u001b[?25h`;
/** The colours of vitest: grey for the names, green for what passed, red for what failed. */
const coloured = (text: string) =>
  text
    .replace(/^ +(?:Test Files|Tests) /gm, '\u001b[2m$&\u001b[22m')
    .replace(/\d+ passed/g, '\u001b[1m\u001b[32m$&\u001b[39m\u001b[22m')
    .replace(/\d+ failed/g, '\u001b[1m\u001b[31m$&\u001b[39m\u001b[22m')
    .replace(/ \| /g, '\u001b[2m | \u001b[22m');

/** Really run in the small project, with the end and the output that came, only shorter. */
export const RUN: Cases = {
  'nothing ran, or what ran had nothing to look at': [
    of('npm run typecheck:all --if-present && npm run lint', LINT_PASS, {
      typecheck: 'none',
      lint: 'pass',
    }),
    none('npm run test:e2e --if-present; echo "e2e $?"', 'e2e 0\n'),
    none('pnpm --filter web test', 'No projects matched the filters in "/repo/shop"\n'),
    none('pnpm -r --if-present run typecheck', ''),
    none('make -n test', 'npx vitest run\n'),
    none("git diff --name-only --diff-filter=d | grep -E '\\.tsx$' | xargs npx biome lint", ''),
    none('npx tsc --noEmit --listFilesOnly | wc -l', '      65\n'),
    none('npx tsc -b --clean && echo ok', 'ok\n'),
    none('npx tsc --showConfig', '{\n    "compilerOptions": {\n        "strict": true\n    }\n}\n'),
    none('npx vitest list', LISTED),
    of('npx vitest run src/b.test.ts && npx vitest list', ONE_FILE_PASSES + LISTED, {
      'vitest run': 'pass',
      'vitest list': 'none',
    }),
    none(
      'git -c user.name=x -c user.email=x@x.invalid commit -qam wip && npx vitest run --changed',
      NO_FILES,
    ),
    none('npx vitest run nothing-here --passWithNoTests', NO_FILES),
    none(
      'npx vitest run -t "no such name"',
      `${HEAD}${FILES_PASS} Test Files  2 skipped (2)\n      Tests  3 skipped (3)\n${TIMES}`,
    ),
    none('cd svc && go test -run NONE ./...', 'ok  \tshop/svc\t0.184s [no tests to run]\n'),
    none(
      "python3 -m unittest discover -s tools -p 'nomatch*'; echo done",
      `\n${'-'.repeat(70)}\nRan 0 tests in 0.000s\n\nNO TESTS RAN\ndone\n`,
    ),
  ],

  'a step before the check failed, so it never began': [
    none('git diff --quiet && npm test', '', 1),
    none('test -f dist/index.js && npm test', '', 1),
    none('grep -rq "describe.only" src && npm test', '', 1),
    none('[ "$(uname)" = Linux ] && npm test', '', 1),
    none('git diff --exit-code --stat && npm test', CHANGED, 1),
    none('git merge-base --is-ancestor HEAD~5 HEAD 2>/dev/null && npm test', '', 128),
    none('[ -n "$CI" ] && npm run typecheck', '', 1),
    none('npm ls left-pad >/dev/null 2>&1 && npm test', '', 1),
    none('timeout 3 npm test; echo "code $?"', '(eval):1: command not found: timeout\ncode 127\n'),
  ],

  'the check was still running, or was stopped': [
    unknown('npx vitest run & sleep 0; echo started', 'started\n'),
    none(
      'npm test & p=$!; sleep 2; kill $p; wait $p; echo "ended $?"',
      `${npm('test', 'vitest run')}ended 143\n`,
    ),
  ],

  'the record is the same whether the check passed or failed': [
    unknown('npm test 2>&1 | tail -1; echo "exit: $?"', '\nexit: 0\n'),
    unknown(
      'npm test 2>&1 | grep -v "✓" | tail -2; echo "exit code: $?"',
      '   Duration  300ms\n\nexit code: 0\n',
    ),
    unknown('npx vitest run 2>&1 | tee run.log | tail -1; [ $? -eq 0 ] && echo PASS', '\nPASS\n'),
    unknown(
      'npm test >/dev/null 2>&1; git status --short; echo "exit: $?"',
      ' M src/a.ts\nexit: 0\n',
    ),
    unknown('npm test 2>&1 | tail -1 && echo PASSED', '\nPASSED\n'),
    unknown('npm test >/dev/null 2>&1 || true && echo "all tests pass"', 'all tests pass\n'),
    unknown('npm test 2>&1 | tail -3 | grep -q passed && git add -A && echo staged', '', 1),
    unknown(
      'npx vitest run --reporter=tap | tail -4',
      'ok 2 - src/b.test.ts # time=1.80ms {\n    1..1\n    ok 1 - doubles # time=1.03ms\n}\n',
    ),
    unknown('npx vitest run --reporter=junit > junit.log; ls src', NAMES),
  ],

  'a word, a number or the end that the command makes tells the result': [
    ...both(
      'npm test > /tmp/jt.log 2>&1 && echo "TESTS PASS" || echo "TESTS FAIL"',
      'TESTS PASS\n',
      'TESTS FAIL\n',
    ),
    ...both('if npm test >/dev/null 2>&1; then echo green; else echo red; fi', 'green\n', 'red\n'),
    ...both("npm test --silent >/dev/null 2>&1; printf 'test=%d\\n' $?", 'test=0\n', 'test=1\n'),
    ...both('(npm test; echo "T:$?") 2>&1 | tail -2', '\nT:0\n', '\nT:1\n'),
    ...each(
      '! npm test >/dev/null 2>&1 && echo "fails as expected"',
      ['', 'pass', 1],
      ['fails as expected\n', 'fail'],
    ),
    ...both('npm test >/dev/null 2>&1 || { echo "tests failed"; exit 0; }', '', 'tests failed\n'),
    ...both(
      'npm test >/dev/null 2>&1; s=$?; git status --short; exit $s',
      ' M src/a.ts\n',
      ' M src/a.ts\n',
      1,
    ),
    ...both(
      'r=$(npm test 2>&1); c=$?; echo "$r" | tail -1; (exit $c)',
      '   Duration  300ms\n',
      '   Duration  300ms\n',
      1,
    ),
    ...both('{ npm test >/dev/null 2>&1 } always { echo cleanup }', 'cleanup\n', 'cleanup\n', 1),
    ...both(
      `node -e "const r=require('child_process').spawnSync('npm',['test']);console.log(r.status===0?'ok':'broken')"`,
      'ok\n',
      'broken\n',
    ),
    ...both(
      "python3 - <<'E'\nimport subprocess\nr = subprocess.run(['npm', 'test'])\nprint('rc', r.returncode)\nE",
      `${TEST_PASS}rc 0\n`,
      `${TEST_FAIL}rc 1\n`,
    ),
    // An error from outside of the tests prints another word than the one that is looked for.
    ...doubtful("npm test 2>&1 | awk '/failed/{f=1} {l=$0} END{print l; exit f}'", '\n', '\n', 1),
    ...both('test -z "$(npx tsc --noEmit)" && echo types-clean', 'types-clean\n', '', 1),
    ...both('diff <(npx tsc --noEmit) /dev/null && echo same', 'same\n', `1d0\n< ${TYPE_ERROR}`, 1),
    ...both('npx tsc --noEmit | tee /dev/stderr | wc -l', '       0\n', `${TYPE_ERROR}       1\n`),
    ...both(
      'if (( $(npx tsc --noEmit | wc -l) == 0 )); then echo "no type errors"; fi',
      'no type errors\n',
      '',
    ),
  ],

  'a word is there because another one is missing': [
    // None of these words is in what comes when the program is not installed.
    ...doubtful(
      'npm test 2>&1 | grep -q "failed" && echo "has failures" || echo "all good"',
      'all good\n',
      'has failures\n',
    ),
    ...doubtful('[[ $(npm test 2>&1) == *failed* ]] && echo bad || echo good', 'good\n', 'bad\n'),
    ...doubtful(
      'npm run lint 2>&1 | grep -E "error|warning" || echo clean',
      'clean\n',
      'Found 1 error.\n  × Some errors were emitted while running checks.\n',
    ),
    // What it leaves out are errors too, and tsc fails for them.
    ...doubtful(
      'npx tsc --noEmit 2>&1 | grep -v node_modules || echo "no type errors"',
      'no type errors\n',
      TYPE_ERROR,
    ),
  ],

  'only a part of the output is there': [
    // A file of tests that cannot be loaded counts as no test, and the line about files is cut off.
    ...doubtful('npm test |& tail -4', last(4, TEST_PASS), last(4, TEST_FAIL)),
    ...doubtful(
      'script -q /dev/null npm test | tail -5',
      inTerminal(last(4, TEST_PASS)),
      inTerminal(last(4, TEST_FAIL)),
    ),
    // zsh does not know this word, bash does.
    ...each(
      ASKS_THE_FIRST,
      [`${last(4, TEST_PASS)}${NO_SUCH_WORD}`, 'unknown', 2],
      [`${last(4, TEST_FAIL)}${NO_SUCH_WORD}`, 'fail', 2],
    ),
    of(ASKS_THE_FIRST, `${last(4, TEST_PASS)}ok\n`, 'pass', 0, 'codex'),
    of(ASKS_THE_FIRST, last(4, TEST_FAIL), 'fail', 1, 'codex'),
    ...both(
      "npm test 2>&1 | sed -E 's/\\x1b\\[[0-9;]*m//g' | tail -5",
      last(5, TEST_PASS),
      last(5, TEST_FAIL),
    ),
    ...both(
      "npm test 2>&1 | tr -d '\\r' | head -c 300",
      firstBytes(300, TEST_PASS),
      firstBytes(300, TEST_FAIL),
    ),
    ...both(
      "npm test 2>&1 | sed 's/1 failed | //'",
      TEST_PASS,
      TEST_FAIL.replaceAll('1 failed | ', ''),
    ),
    // How many failed is left out.
    ...each(
      'npm test 2>&1 | grep -oE "[0-9]+ passed" | tail -1',
      ['3 passed\n', 'unknown'],
      ['2 passed\n', 'unknown'],
    ),
    // The line about errors from outside of the tests is left out.
    ...doubtful(
      'npm test 2>&1 | grep -E "passed" | cut -d"|" -f2',
      SUM_PASS,
      ' 1 passed (2)\n 2 passed (3)\n',
    ),
    ...both(
      'npm test 2>&1 | sort | uniq -c | sort -rn | head -5',
      lines(
        '   6 ',
        '   1 > vitest run',
        '   1 > shop@1.0.0 test',
        '   1  Test Files  2 passed (2)',
        '   1  RUN  v4.1.12 /repo/shop',
      ),
      lines(
        '  13 ',
        '   1 AssertionError: expected -1 to be 3 // Object.is equality',
        '   1 > vitest run',
        '   1 > shop@1.0.0 test',
        '   1 + Received',
      ),
    ),
    // A run without a file of tests begins like this too.
    ...doubtful('npx vitest run 2>&1 | tail -20 | head -3', HEAD, '\n- 3\n+ -1\n'),
    ...both(
      'npm test -- --bail=1 --silent 2>&1 | head -40',
      npm('test', 'vitest run --bail=1 --silent') + VITEST_PASS,
      npm('test', 'vitest run --bail=1 --silent') +
        VITEST_FAIL.replace('| 2 passed (3)', '| 1 passed (3)'),
    ),
    ...each(
      'npm run ci 2>&1 | tail -6',
      [`\n${LINT_PASS}`, 'pass'],
      [`\n${SUM_FAIL}${TIMES}`, 'fail'],
      [`Found 1 error.\n${SOME_ERRORS}`, 'fail'],
    ),
    ...both(
      'npm run lint -- --max-diagnostics=0 2>&1 | tail -3',
      `> biome lint src --max-diagnostics=0\n\n${CLEAN}`,
      last(3, SOME_ERRORS),
    ),
  ],

  'a report in another form': [
    // A run that breaks before it writes the file leaves the old one.
    ...doubtful(
      'npx vitest run --reporter=json --outputFile=out.json >/dev/null 2>&1; jq .success out.json',
      'true\n',
      'false\n',
    ),
    // A file of tests that cannot be loaded counts as no failed test.
    ...doubtful(
      "npx vitest run --reporter=json 2>/dev/null | jq '{passed: .numPassedTests, failed: .numFailedTests}'",
      '{\n  "passed": 3,\n  "failed": 0\n}\n',
      '{\n  "passed": 2,\n  "failed": 1\n}\n',
    ),
    // Beside an error from outside of the tests it still says `"success":true`.
    ...doubtful('npx vitest run --reporter=json; ls src', json(true) + NAMES, json(false) + NAMES),
    ...both(
      'npx vitest run --reporter=dot; git status --short',
      `${HEAD}···\n\n${SUM_PASS}${TIMES} M src/a.ts\n`,
      `${HEAD}·x·\n${WHY}\n${SUM_FAIL}${TIMES} M src/a.ts\n`,
    ),
  ],

  'another way to start the check': [
    ...both('node --run test', VITEST_PASS, VITEST_FAIL, 1),
    ...both('npm x -- vitest run', VITEST_PASS, VITEST_FAIL, 1),
    ...both(
      `/usr/bin/env -i HOME=$HOME PATH="$PATH" sh -c 'npm test'`,
      coloured(TEST_PASS),
      coloured(TEST_FAIL),
      1,
    ),
    ...both('timeout() { shift; "$@"; }; timeout 60 npm test', TEST_PASS, TEST_FAIL, 1),
    ...each(
      'command -v bunx >/dev/null 2>&1 && bunx vitest run || npm test',
      [TEST_PASS, { 'vitest run': 'none', 'npm test': 'pass' }],
      [TEST_FAIL, { 'vitest run': 'none', 'npm test': 'fail' }, 1],
    ),
    ...both(
      "git -c user.name=x -c user.email=x@x.invalid commit -qam wip && git rebase -q --exec 'npm test' HEAD~1",
      TEST_PASS,
      `${TEST_FAIL}warning: execution failed: npm test\nYou can fix the problem, and then run\n\n  git rebase --continue\n\n\n`,
      1,
    ),
    // The tests of `api` pass or fail, those above it pass.
    ...both(
      "find . -maxdepth 2 -name package.json -not -path './node_modules/*' -execdir npm test \\;",
      TEST_PASS + API_TEST + nodeTest('✔'),
      `${TEST_PASS}${API_TEST}${nodeTest('✖')}\n✖ failing tests:\n\ntest at greet.test.js:2:1\n✖ greets (0.7ms)\n  AssertionError [ERR_ASSERTION]: 'ho x' == 'hi x'\n`,
    ),
    // Here it is the other way round.
    ...each(
      'npm --prefix "$PWD/api" test && npm test',
      [API_TEST + nodeTest('✔') + TEST_PASS, 'pass'],
      [API_TEST + nodeTest('✔') + TEST_FAIL, { test: ['pass', 'fail'] }, 1],
    ),
    passed('npm test --if-present --workspaces', API_TEST + nodeTest('✔')),
    passed('npm exec --workspace=api -- node --test', nodeTest('✔')),
    ...both('cd "$(git rev-parse --show-toplevel)" && npm test', TEST_PASS, TEST_FAIL, 1),
    // It did not like its words and looked at no file.
    none(
      'npx tsc --noEmit src/b.ts',
      "error TS5112: tsconfig.json is present but will not be loaded if files are specified on commandline. Use '--ignoreConfig' to skip this error.\n",
      1,
    ),
  ],

  'a check that runs in rounds': [
    ...both(
      'for f in src/*.test.ts; do npx vitest run "$f" >/dev/null 2>&1 || { echo "first failure: $f"; break; }; done',
      '',
      'first failure: src/a.test.ts\n',
    ),
    ...doubtful(
      "ls src/*.test.ts | while read t; do npx vitest run $t 2>&1 | grep -E 'Tests '; done",
      '      Tests  2 passed (2)\n      Tests  1 passed (1)\n',
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n      Tests  1 failed | 1 passed (2)\n      Tests  1 passed (1)\n',
    ),
    ...both(
      'for f (src/*.test.ts) npx vitest run $f 2>&1 | tail -4',
      `      Tests  2 passed (2)\n${TIMES}      Tests  1 passed (1)\n${TIMES}`,
      `      Tests  1 failed | 1 passed (2)\n${TIMES}      Tests  1 passed (1)\n${TIMES}`,
    ),
    ...both('repeat 2 { npm test >/dev/null 2>&1 && echo ok }', 'ok\nok\n', '', 1),
    // One round of three failed.
    failed(
      'for p in . api .; do (cd $p && npm test >/dev/null 2>&1) || echo "$p red"; done; echo done',
      'api red\ndone\n',
    ),
    failed(
      'for i in 1 2 3; do npm test >/dev/null 2>&1 || echo "run $i failed"; done; echo finished',
      'run 2 failed\nfinished\n',
    ),
    failed(
      'for i in 1 2 3; do npm test 2>&1 | grep -E "Tests  "; done',
      lines(
        '      Tests  4 passed (4)',
        '      Tests  1 failed | 3 passed (4)',
        '      Tests  4 passed (4)',
      ),
    ),
  ],

  'several checks in one command': [
    ...each(
      'fail=0; npm test || fail=1; npm run lint || fail=1; exit $fail',
      [TEST_PASS + LINT_PASS, ALL_PASS],
      [TEST_FAIL + LINT_PASS, TESTS_FAIL, 1],
      [TEST_PASS + LINT_FAIL, LINT_FAILS, 1],
    ),
    ...each(
      'npm test || exit 1; npm run lint || exit 1; echo "CI OK"',
      [`${TEST_PASS}${LINT_PASS}CI OK\n`, ALL_PASS],
      [TEST_FAIL, NO_LINT, 1],
      [TEST_PASS + LINT_FAIL, LINT_FAILS, 1],
    ),
    ...each(
      '{ npm test && npm run lint; } > ci.log 2>&1 && echo OK || tail -5 ci.log',
      ['OK\n', ALL_PASS],
      [last(5, TEST_FAIL), NO_LINT],
      [SOME_ERRORS, LINT_FAILS],
    ),
    ...each(
      'set -o pipefail; npm test | tail -3 && npm run lint | tail -2 && echo both',
      [`${TIMES}\n${CLEAN}both\n`, ALL_PASS],
      [WHY + TIMES, NO_LINT, 1],
      [`${TIMES}${DEBUGGER}${SOME_ERRORS}${CLEAN}Found 1 error.\n`, LINT_FAILS, 1],
    ),
    ...each(
      'npm test > /dev/null 2>&1; echo "exit: $?"; npm run lint > /dev/null 2>&1; echo "exit: $?"',
      ['exit: 0\nexit: 0\n', ALL_PASS],
      ['exit: 1\nexit: 0\n', TESTS_FAIL],
      ['exit: 0\nexit: 1\n', LINT_FAILS],
    ),
    ...each(
      'npm test >/dev/null & a=$!; npm run lint >/dev/null & b=$!; wait $a; ra=$?; wait $b; rb=$?; echo "$ra $rb"',
      ['0 0\n', ALL_PASS],
      [`${WHY}1 0\n`, TESTS_FAIL],
      [`${DEBUGGER}${SOME_ERRORS}0 1\n`, LINT_FAILS],
    ),
    ...each(
      'npm run lint & npm test & wait; echo finished',
      [`${LINT}${npm('test', 'vitest run')}${CLEAN}${VITEST_PASS}finished\n`, ALL_PASS],
      [`${LINT}${npm('test', 'vitest run')}${CLEAN}${VITEST_FAIL}finished\n`, TESTS_FAIL],
    ),
    ...each(
      "printf 'test\\nlint\\n' | xargs -I{} npm run {}",
      [TEST_PASS + LINT_PASS, ALL_PASS],
      [TEST_FAIL + LINT_PASS, TESTS_FAIL, 1],
      [TEST_PASS + LINT_FAIL, LINT_FAILS, 1],
    ),
    ...each(
      'pnpm run "/^(test|lint)$/"',
      [
        `. test$ vitest run\n. lint$ biome lint src\n${under('. lint', `${CLEAN}Done`)}${under('. test', `${VITEST_PASS}Done`)}`,
        ALL_PASS,
      ],
      [
        `. test$ vitest run\n. lint$ biome lint src\n${under('. lint', `${CLEAN}Done`)}${under('. test', `${VITEST_FAIL}Failed`)} ELIFECYCLE  Test failed. See above for more details.\n`,
        TESTS_FAIL,
        1,
      ],
      // It stops the tests when lint has failed.
      [
        `. test$ vitest run\n. lint$ biome lint src\n${under('. lint', `${DEBUGGER}${SOME_ERRORS}${CLEAN}Found 1 error.\nFailed`)} ELIFECYCLE  Command failed with exit code 1.\n`,
        { test: 'none', lint: 'fail' },
        1,
      ],
    ),
    ...each(
      'for s in test lint typecheck; do npm run -s $s >/dev/null 2>&1 && echo "$s ok" || echo "$s FAILED"; done',
      ['test ok\nlint ok\ntypecheck ok\n', { ...ALL_PASS, typecheck: 'pass' }],
      ['test FAILED\nlint ok\ntypecheck ok\n', { ...TESTS_FAIL, typecheck: 'pass' }],
      ['test ok\nlint FAILED\ntypecheck ok\n', { ...LINT_FAILS, typecheck: 'pass' }],
      ['test ok\nlint ok\ntypecheck FAILED\n', { ...ALL_PASS, typecheck: 'fail' }],
    ),
  ],

  'another step stands before the check or behind it': [
    passed('git stash -q && npm test; git stash pop -q', TEST_PASS),
    passed(
      'cp src/a.ts /tmp/jt-a.bak && git checkout -q src/a.ts && npm test; cp /tmp/jt-a.bak src/a.ts',
      TEST_PASS,
    ),
    passed('git show HEAD:src/a.ts > src/a.ts && npm test', TEST_PASS),
    passed(
      'npm test && npx biome format --write src',
      `${TEST_PASS}Formatted 4 files in 39ms. Fixed 2 files.\n`,
    ),
    ...both(
      'npx biome check --write src || true',
      'Checked 4 files in 9ms. Fixed 2 files.\n',
      `${DEBUGGER}Checked 4 files in 9ms. Fixed 3 files.\nFound 1 error.\n`,
    ),
  ],

  // Claude Code tells the 1 of these like a success. Beside it stands a field with the 1, which no
  // record of Salidium holds yet: with it an end of 1 is a failure here too.
  'git diff stands last': [
    ...both(
      'npm test && git -c user.name=x -c user.email=x@x.invalid commit -qam fix && git --no-pager diff --stat HEAD~0',
      TEST_PASS,
      TEST_FAIL,
      1,
    ),
    ...both(
      'npx tsc --noEmit -p . --pretty false && git --no-pager diff --stat',
      CHANGED,
      TYPE_ERROR,
      1,
    ),
    ...[
      'npm run lint >/dev/null 2>&1 && git -C . diff --stat',
      'npm test >/dev/null 2>&1 && git diff --stat',
    ].flatMap((command) => [
      ...each(command, [CHANGED, 'pass'], ['', 'unknown', 1]),
      of(command, '', 'fail', 1, 'codex'),
    ]),
  ],
};
