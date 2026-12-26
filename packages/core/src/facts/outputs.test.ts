import { describe, expect, it } from 'vitest';
import { sessionFrom } from '../testing/examplePagesBuilder.ts';
import { copiedFailure } from './copied.ts';
import { wordsIn } from './words.ts';

const say = wordsIn('UTC');
/** More than the state keeps of the end of an output. */
const FILE = [
  'import { total } from "./total.js";',
  '',
  ...Array.from({ length: 60 }, (_, n) => `  const line${n} = total(${n}); // 1 failed`),
  '',
].join('\n');

/** A command with its output, and the failed runs of it on the page. */
function runsOf(command: string, output: string, exitCode = 0) {
  const { page } = sessionFrom((b) => [
    b.turnStarted('Do it'),
    b.command('c1', command, output, { exitCode }),
    b.turnEnded('Done.'),
  ]);
  return { page, runs: page.facts.runs };
}

function printedBy(command: string, output: string, exitCode = 0) {
  const { page, runs } = runsOf(command, output, exitCode);
  const [run] = runs;
  if (!run) throw new Error(`no check in ${command}`);
  return { page, run, printed: run.printed };
}

/** What each program prints when a test fails, as it stands in a terminal without colours. */
const programs: Array<[check: string, output: string]> = [
  [
    'python3 -m unittest discover -s tests',
    `ss..F....
======
FAIL: test_next (test_holidays.HolidaysTest)
------
Traceback (most recent call last):
  File "tests/test_holidays.py", line 15, in test_next
AssertionError: unexpectedly None

------
Ran 20 tests in 0.002s

FAILED (failures=1, skipped=2)
`,
  ],
  [
    'npx vitest run',
    ` FAIL  src/a.test.ts > total
AssertionError: expected 3 to be 4

 Test Files  1 failed (1)
      Tests  1 failed | 10 passed (11)
     Errors  1 error
   Start at  10:31:02
   Duration  1.20s

`,
  ],
  [
    'npx jest',
    `FAIL src/a.test.js
  ● total

    Expected: 4
    Received: 3

Test Suites: 1 failed, 1 total
Tests:       1 failed, 2 passed, 3 total
Snapshots:   0 total
Time:        1.2 s
Ran all test suites.
`,
  ],
  [
    'pytest',
    `F..
=== FAILURES ===
    def test_total():
>       assert total() == 4
E       assert 3 == 4
=== short test summary info ===
FAILED tests/test_a.py::test_total - assert 3 == 4
=== 1 failed, 2 passed in 0.10s ===
`,
  ],
  [
    'go test ./...',
    `--- FAIL: TestTotal (0.00s)
    total_test.go:9: got 3, want 4
FAIL
FAIL\texample.com/app\t0.012s
ok  \texample.com/app/other\t0.010s
FAIL
`,
  ],
  [
    'cargo test',
    `running 2 tests
test total ... FAILED

---- total stdout ----
assertion failed: 3 == 4

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`--lib\`
`,
  ],
  [
    'node --test',
    `✖ total (1.1ms)
ℹ tests 2
ℹ suites 0
ℹ pass 1
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 45.2

✖ failing tests:

test at test/total.test.js:3:1
✖ total (1.1ms)
  AssertionError [ERR_ASSERTION]: 3 !== 4
      at TestContext.<anonymous> (test/total.test.js:4:10)
`,
  ],
  [
    'npx mocha',
    `
  total
    ✓ adds
    1) rounds


  1 passing (5ms)
  1 failing

  1) total
       rounds:
     AssertionError: expected 3 to equal 4
      at Context.<anonymous> (test/total.js:8:14)

`,
  ],
  [
    'npx playwright test',
    `  1) [chromium] › tests/a.spec.ts:3:5 › total ───

    Error: expect(received).toBe(expected)

  1 failed
    [chromium] › tests/a.spec.ts:3:5 › total ───
  2 passed (3.1s)

To open last HTML report run:

  npx playwright show-report

`,
  ],
  [
    'bundle exec rspec',
    `  1) total adds
     Failure/Error: expect(total).to eq(4)

Finished in 0.002 seconds (files took 0.1 seconds to load)
3 examples, 1 failure

Failed examples:

rspec ./spec/total_spec.rb:4 # total adds
`,
  ],
  [
    'mix test',
    `  1) test total (TotalTest)
     test/total_test.exs:5

Finished in 0.03 seconds
3 tests, 1 failure

Randomized with seed 1234
`,
  ],
  // With a test that was left out, which not every parser counts.
  [
    'node --test test/total.test.js',
    `✖ adds the tax (1.2ms)
  AssertionError [ERR_ASSERTION]: 11.36 !== 12.08
ℹ tests 5
ℹ suites 0
ℹ pass 3
ℹ fail 1
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 50.1
`,
  ],
  [
    'mix test test/total_test.exs',
    `  1) test total (TotalTest)
     test/total_test.exs:5

Finished in 0.03 seconds
4 tests, 1 failure, 1 skipped

Randomized with seed 1234
`,
  ],
  [
    'vendor/bin/phpunit',
    `1) TotalTest::testAdds
Failed asserting that 3 is identical to 4.

FAILURES!
Tests: 4, Assertions: 3, Failures: 1, Skipped: 1.
`,
  ],
  [
    'mvn test',
    `[ERROR] TotalTest.adds:8 expected: <4> but was: <3>
[INFO]
[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0
[INFO]
[INFO] BUILD FAILURE
[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.2.5:test
`,
  ],
  [
    'npm test',
    `
> app@1.0.0 test
> vitest run

 Test Files  1 failed (1)
      Tests  1 failed | 10 passed (11)
   Start at  10:31:02
   Duration  1.20s

npm error Lifecycle script \`test\` failed with error:
npm error code 1
npm error path /repo/app
`,
  ],
  [
    'pnpm -r test',
    `packages/api test:  Test Files  1 failed (1)
packages/api test:       Tests  1 failed | 10 passed (11)
packages/api test:    Start at  10:31:02
packages/api test:    Duration  1.20s
packages/api test: Failed
/repo/app/packages/api:
 ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  api@1.0.0 test: \`vitest run\`
`,
  ],
  [
    'npx tsc --noEmit',
    `src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.
src/b.ts(9,1): error TS2345: Argument of type 'A' is not assignable to parameter of type 'B'.
  Types of property 'x' are incompatible.
`,
  ],
  [
    'npx tsc --noEmit --pretty',
    `src/a.ts:3:5 - error TS2322: Type 'string' is not assignable to type 'number'.

3     x = 'a';
      ~


Found 1 error in src/a.ts:3

`,
  ],
  [
    'npx eslint .',
    `/repo/app/src/a.js
  3:7  error  'x' is assigned a value but never used  no-unused-vars

✖ 1 problem (1 error, 0 warnings)
  1 error and 0 warnings potentially fixable with the \`--fix\` option.

`,
  ],
  [
    'npx biome check',
    `src/a.ts:3:7 lint/correctness/noUnusedVariables ━━━━━━━━━━

  × This variable is unused.

Checked 1 file in 3ms. No fixes applied.
Found 1 error.
check ━━━━━━━━━━

  × Some errors were emitted while running checks.

`,
  ],
];

describe('the output of a failed run', () => {
  // These print nothing when all is well, and then the words of a failure may be those of the file.
  const QUIET = /tsc|eslint|biome/;
  const speaking = programs.filter(([check]) => !QUIET.test(check));
  it.each(speaking)('ends with the result, whatever was printed after it: %s', (check, output) => {
    const { run, printed } = printedBy(`${check}; cat src/total.js`, `${output}${FILE}`);
    expect(printed).toEqual({ text: output.trimEnd(), more: true, rest: true });
    expect(say.output(run)).toBe('Output up to this result');
  });

  it.each(programs)('is whole when nothing else was printed: %s', (check, output) => {
    const { run, printed } = printedBy(check, output, 1);
    expect(printed).toEqual({ text: output, more: false });
    expect(say.output(run)).toBe('Output of this run');
  });
});

const unittest = (name: string, more = '') =>
  `FAIL: ${name}\nAssertionError: 3 != 4\n${more}\nRan 3 tests in 0.001s\n\nFAILED (failures=1)\n`;

describe('the end of a result', () => {
  it('is not looked for when the judge reads none, and then the end of the command stands there', () => {
    const { run, printed } = printedBy('make test && cat src/total.js', `It broke.\n${FILE}`, 1);
    expect(printed).toMatchObject({ more: true, tail: true });
    expect(printed).not.toHaveProperty('rest');
    expect(FILE.endsWith(printed?.text ?? '-')).toBe(true);
    expect(say.output(run)).toBe('End of the output of the command');
  });

  it('is the words of a package manager when a pipe hid the exit code', () => {
    const words =
      '> node check.js\n\n3 is not 4\nnpm error Lifecycle script `test` failed\nnpm error code 1';
    const { printed } = printedBy(
      'npm test 2>&1 | tail -40; cat src/total.js',
      `${words}\n${FILE}`,
    );
    expect(printed).toMatchObject({ text: words, rest: true });
  });

  it('is told apart from the same numbers of another run', () => {
    const [a, b] = [unittest('test_a'), unittest('test_b')];
    const { runs } = runsOf(
      'python3 -m unittest tests.test_a; python3 -m unittest tests.test_b; cat total.py',
      a + b + FILE,
    );
    expect(runs.map((run) => [run.command, run.printed?.text.trimEnd().split('\n').at(0)])).toEqual(
      [
        ['python3 -m unittest tests.test_a', 'FAIL: test_a'],
        ['python3 -m unittest tests.test_b', 'FAIL: test_a'],
      ],
    );
    expect(runs.map(({ printed }) => printed?.text.includes('test_b'))).toEqual([false, true]);
  });

  it('stands below the last lines before it when much was printed', () => {
    const long = Array.from({ length: 40 }, (_, n) => `test number ${n} ... ok`).join('\n');
    const output = `${long}\n${unittest('test_a')}`;
    const { page, run, printed } = printedBy(
      'python3 -m unittest; cat total.py',
      `${output}${FILE}`,
    );
    expect(printed).toMatchObject({ tail: true, rest: true });
    expect(printed?.text.length).toBeLessThanOrEqual(800);
    expect(printed?.text).toMatch(/^test number \d+ \.\.\. ok\n[\s\S]*FAILED \(failures=1\)$/);
    expect(say.output(run)).toBe('Last lines of the output up to this result');
    expect(copiedFailure(say, page, run)).toContain(
      `Last lines of the output up to this result:\n${printed?.text}`,
    );
  });

  it('is found on both sides of a hole that the recorder cut', () => {
    const hole = '\n… [9000 chars omitted by Salidium] …\n';
    const before = printedBy(
      'python3 -m unittest && cat total.py',
      unittest('test_a') + FILE + hole + FILE,
      1,
    );
    expect(before.printed).toEqual({ text: unittest('test_a').trimEnd(), more: true, rest: true });
    const after = printedBy(
      'python3 -m unittest && cat total.py',
      FILE + hole + unittest('test_a') + FILE,
      1,
    );
    expect(after.printed).toEqual({
      text: unittest('test_a').trimEnd(),
      more: true,
      tail: true,
      rest: true,
    });
  });
});
