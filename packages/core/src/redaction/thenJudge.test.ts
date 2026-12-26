import type { CanonicalEvent, ExitStatus } from '@salidium/protocol';
import { expect, it } from 'vitest';
import type { Verification } from '../state/runState.ts';
import { resultReader } from './facts.ts';

/**
 * What the judge said on 25 December 2026, right or wrong: a command with its exit code or one of
 * `ENDS`, what it printed, and a line for each result that redaction keeps readable for it. When one
 * of these lines changes, other words of an output stay readable than before, and one of them can be
 * a secret.
 */
const SAID = `
$ npx tsc -b && sh scripts/test.sh [ok]
 Test Files  1 passed (1)
      Tests  12 passed (12)
= pass inferred: tsc -b (typecheck tsc, full), no-summary-parsed, exit-inferred
= pass inferred: sh scripts/test.sh (test vitest, partial), passed 12, total 12, scope-unknown

$ npm run lint && npm test && npm run build [1]
npm error Lifecycle script \`build\` failed with error:
= fail observed: npm run lint (lint npm-script, unknown), or npm test (test npm-script, unknown), or npm run build (build npm-script, unknown), no-summary-parsed, failure-not-attributed

$ pytest [1]
======= 1 failed, 10 passed, 2 skipped, 1 error in 0.31s =======
= fail observed: pytest (test pytest, full), failed 2, passed 10, skipped 2, total 14

$ make test [2]
/bin/sh: vitest: not found
make: *** [test] Error 127
= unknown inferred: make test (test make, full), no-summary-parsed, program-absent

$ npm test [254]
npm error enoent Could not read package.json: Error: ENOENT: no such file or directory, open '/x/package.json'
npm error enoent
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, not-started

$ npx tsc --noEmit; npx tsc -p api [0]
Found 0 errors. Watching for file changes.
Found 3 errors in 2 files.
= pass inferred: tsc --noEmit (typecheck tsc, full), failed 0
= fail observed: tsc -p api (typecheck tsc, full), failed 3, exit-masked

$ go test -v ./pay [1]
--- PASS: TestA (0.00s)
--- SKIP: TestB (0.00s)
    --- FAIL: TestC (0.00s)
FAIL
FAIL\tshop/pay\t0.4s
= fail observed: go test -v ./pay (test go, partial), passed 1, failed 1, skipped 1, total 3, scope-partial

$ pnpm -r test [0]
packages/api test: Tests:       3 passed, 3 total
packages/web test: Tests:       1 passed, 1 total
= pass observed: pnpm -r test (test jest, unknown), passed 4, total 4

$ npm run lint && npm test 2>&1 | tail [ok]
 ELIFECYCLE  Test failed. See above for more details.
= fail observed: npm run lint (lint npm-script, unknown), or npm test (test npm-script, unknown), no-summary-parsed, failure-printed
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, exit-hidden, hidden-by-pipe

$ sh scripts/test.sh [1]
Ran 12 tests in 0.101s

FAILED (errors=1)
= fail observed: sh scripts/test.sh (test unittest, partial), passed 11, failed 1, total 12, scope-unknown

$ swift test [1]
Test run with 3 tests in 1 suite failed after 0.1 seconds with 2 issues.
= fail observed: swift test (test swift, full), total 3, failed 2, passed 1

$ npx vitest run src/other.test.ts; sh scripts/check.sh [0]
 Test Files  1 passed (1)
      Tests  12 passed (12)
= pass observed: vitest run src/other.test.ts + sh scripts/check.sh (test vitest, partial), passed 12, total 12, scope-unknown

$ ./gradlew test [1]
Task 'test' not found in root project 'shop'.
= unknown inferred: gradlew test (test gradle, full), no-summary-parsed, not-started

$ npx vitest run [1]
 Test Files  1 passed (1)
      Tests  12 passed | 1 skipped | 1 todo | 1 expected fail (15)
     Errors  1 error
= fail observed: vitest run (test vitest, full), passed 12, skipped 3, total 15

$ npx playwright test [1]
  1 error was not a part of any test, see above for details
  1 failed
    [chromium] a.spec.ts:3:1 a
  2 skipped
  4 passed (5.1s)
= fail observed: playwright test (test playwright, full), passed 4, failed 1, skipped 2, total 7

$ npm test | tail -5 [ok]
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 512.1
= unknown inferred: npm test (test node-test, unknown), passed 0, failed 0, total 0, no-tests-ran

$ npx vitest run --coverage [1]
 Test Files  1 passed (1)
      Tests  12 passed (12)
ERROR: Coverage for lines (71.4%) does not meet global threshold (90%)
= partial observed: vitest run --coverage (test vitest, full), passed 12, total 12, exit-summary-mismatch

$ cargo test [ok]
test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
= pass inferred: cargo test (test cargo, full), passed 15, failed 0, skipped 1, total 16

$ mvn test [1]
[ERROR] Tests run: 12, Failures: 1, Errors: 1, Skipped: 1
= fail observed: mvn test (test maven, full), total 12, failed 2, skipped 1, passed 9

$ sh scripts/test.sh; echo "exit $?" [ok]
exit 0

$ pytest tests/a_test.py [0]
======= 10 passed, 1 deselected, 1 xfailed, 1 xpassed, 3 warnings in 0.31s =======
= pass observed: pytest tests/a_test.py (test pytest, partial), passed 11, skipped 2, total 13, scope-partial

$ cat notes.txt; npm test 2>&1 | tail -30 [0]
Run of yesterday
 Test Files  1 failed (1)
      Tests  1 failed (1)

> shop@1.0.0 test
> vitest run

 Test Files  2 passed (2)
      Tests  5 passed (5)
   Duration  1.00s
= fail inferred: npm test (test vitest, unknown), failed 1, total 6, passed 5, exit-masked

$ npm test | tail -20 [cut]
 Test Files  1 passed (1)
      Tests  12 passed (12)
= unknown inferred: npm test (test vitest, unknown), passed 12, total 12, output-truncated, exit-hidden, hidden-by-pipe

$ npm test [unseen]
Command running in background with ID: b1
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, background

$ npx mocha [1]
  12 passing (31ms)
  1 pending
  1 failing
= fail observed: mocha (test mocha, full), passed 12, failed 1, skipped 1, total 14

$ npm run lint && npm test [1]
npm error Missing script: "test"
= unknown inferred: npm run lint (lint npm-script, unknown), no-summary-parsed, program-absent

$ xcodebuild build -scheme App [0]
** BUILD SUCCEEDED **
= pass observed: xcodebuild build -scheme App (build xcodebuild, full)

$ swift build [1]
Compiling App main.swift
/work/project/main.swift:3:1: error: cannot find 'x' in scope
= fail observed: swift build (test swift, full)

$ node --test [1]
# tests 3
# pass 2
# fail 1
= fail observed: node --test (test node-test, full), passed 2, failed 1, total 3

$ ./gradlew :api:test [0]
> Task :api:test SKIPPED

BUILD SUCCESSFUL in 1s
= unknown inferred: gradlew :api:test (test gradle, partial), scope-partial, no-tests-ran

$ ./gradlew test [0]
> Task [contents suppressed] NO-SOURCE

BUILD SUCCESSFUL in 1s
= unknown inferred: gradlew test (test gradle, full), no-tests-ran

$ npx vitest run; npx tsc --noEmit; echo "tsc $?" [0]
 Test Files  1 passed (1)
      Tests  12 passed (12)
src/a.ts(3,1): error TS2322: Not a number.
tsc 2
= pass inferred: vitest run (test vitest, full), passed 12, total 12
= fail inferred: tsc --noEmit (typecheck tsc, full), failed 1, exit-masked

$ npx vitest run --coverage 2>&1 | tail [ok]
 Test Files  1 passed (1)
      Tests  12 passed (12)
ERROR: Coverage for lines (71.4%) does not meet global threshold (90%)
= partial observed: vitest run --coverage (test vitest, full), passed 12, total 12, exit-summary-mismatch

$ swift test [1]
Executed 12 tests, with 1 failure (0 unexpected) in 0.1 (0.1) seconds
Test run with 3 tests passed after 0.1 seconds.
= fail observed: swift test (test swift, full), total 15, failed 1, skipped 0, passed 14

$ npx playwright test [1]
  2 errors were not a part of any test, see above for details
  4 passed (5.1s)
= fail observed: playwright test (test playwright, full), passed 4, failed 0, skipped 0, total 4

$ npm run lint && npx eslint . [1]
✖ 3 problems (1 error, 2 warnings)
= fail observed: npm run lint + eslint . (lint eslint, full), failed 1

$ vendor/bin/phpunit [1]
Tests: 12, Assertions: 30, Failures: 1, Errors: 1.
= fail observed: phpunit (test phpunit, full), total 12, failed 2, passed 10

$ npm run build [ok]
Result (12 files):\u0020
- 0 errors
- 0 warnings
- 0 hints

[build] Complete!
= pass inferred: npm run build (build astro, unknown), failed 0

$ vendor/bin/phpunit [127]
zsh:1: no such file or directory: vendor/bin/phpunit
= unknown inferred: phpunit (test phpunit, full), no-summary-parsed, not-started

$ npx jest [1]
Test Suites: 1 failed, 1 passed, 2 total
Tests:       1 todo, 1 pending, 10 passed, 12 total
= fail observed: jest (test jest, full), skipped 2, passed 10, total 12

$ dotnet test --filter Name=x [0]
No test matches the given testcase filter \`Name=x\` in /work/project/a.dll
= unknown inferred: dotnet test --filter Name=x (test dotnet, partial), scope-partial, no-tests-ran

$ mvn verify [0]
[INFO] No tests to run.
[INFO] BUILD SUCCESS
= unknown inferred: mvn verify (test maven, full), no-tests-ran

$ npx mocha 2>&1 | tail [0]
npm error code ELIFECYCLE
npm error errno 1
= fail observed: mocha (test mocha, full), no-summary-parsed, failure-printed

$ cargo test 2>&1 | tail [0]
error: test failed, to rerun pass \`--lib\`
= fail inferred: cargo test (test cargo, full), exit-masked

$ cargo clippy 2>&1 | tail -5 [0]
error: could not compile \`shop\` (lib) due to 1 previous error
= fail inferred: cargo clippy (test cargo, full), exit-masked

$ cargo build 2>&1 | tail -5 [0]
error: could not compile \`shop\` (lib) due to 1 previous error
= fail inferred: cargo build (test cargo, full), exit-masked

$ go vet ./... 2>&1 | tail -5 [0]
FAIL\tshop/pay [build failed]
= fail inferred: go vet ./... (test go, full), exit-masked

$ npx vitest run [1]
npm error code E404
= unknown inferred: vitest run (test vitest, full), no-summary-parsed, program-absent

$ npx vitest [unseen]
= unknown inferred: vitest (test vitest, full), no-summary-parsed, not-finished

$ for f in Makefile README.md; do echo "=== $f"; cat "$f"; done; make test 2>&1 | tail -30 [0]
=== Makefile
cat: Makefile: No such file or directory
=== README.md
shop
Ran 12 tests in 0.101s

OK
= pass inferred: make test (test unittest, full), passed 12, total 12

$ pnpm lint && pnpm typecheck && pnpm test && pnpm build [1]
 Test Files  1 passed (1)
      Tests  12 passed (12)
= pass inferred: pnpm lint (lint npm-script, unknown), no-summary-parsed
= pass inferred: pnpm typecheck (typecheck npm-script, unknown), no-summary-parsed
= pass observed: pnpm test (test vitest, unknown), passed 12, total 12
= fail observed: pnpm build (build npm-script, unknown), no-summary-parsed, failure-not-attributed

$ go test ./... 2>&1 | tail -2 [ok]
ok  \tshop/pay\t0.4s
FAIL
= pass inferred: go test ./... (test go, full)

$ npx playwright test [ok]
  1 flaky
    [chromium] a.spec.ts:3:1 a
  1 skipped
  4 passed (5.1s)
= pass inferred: playwright test (test playwright, full), passed 4, failed 0, skipped 2, total 6

$ npm run lint || npm run typecheck [ok]
= unknown inferred: npm run lint (lint npm-script, unknown), no-summary-parsed, exit-hidden, hidden-by-fallback
= unknown inferred: npm run typecheck (typecheck npm-script, unknown), no-summary-parsed, maybe-skipped

$ xcodebuild test -scheme App [65]
Executed 12 tests, with 2 tests skipped and 1 failure (0 unexpected) in 0.1 (0.1) seconds
** TEST FAILED **
= fail observed: xcodebuild test -scheme App (test xcodebuild, full), total 12, skipped 2, failed 1, passed 9

$ dotnet test [1]
Failed!  - Failed:     1, Passed:    11, Skipped:     1, Total:    13, Duration: 90 ms
= fail observed: dotnet test (test dotnet, full), failed 1, passed 11, skipped 1, total 13

$ bundle exec rspec [1]
12 examples, 0 failures, 1 pending, 1 error occurred outside of examples
= fail observed: rspec (test rspec, full), total 12, failed 0, skipped 1, passed 11

$ npx biome check . [1]
Checked 12 files in 5ms. No fixes applied.
Found 2 errors.
= fail observed: biome check . (lint biome, full), failed 2

$ npm test 2>&1 | tail -5; cat notes.txt [0]
   Duration  1.00s
yesterday: Tests  12 passed (12)
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, exit-hidden, hidden-by-pipe

$ npx vitest run && sh scripts/e2e.sh [0]
 Test Files  1 passed (1)
      Tests  12 passed (12)
= pass observed: vitest run (test vitest, full), passed 12, total 12

$ vendor/bin/phpunit [0]
OK (12 tests, 30 assertions)
= pass observed: phpunit (test phpunit, full), total 12, passed 12, failed 0

$ npx vitest run [1]
No test files found, exiting with code 1
= unknown inferred: vitest run (test vitest, full), no-tests-ran

$ npx jest --passWithNoTests [ok]
No tests found, exiting with code 0
= unknown inferred: jest --passWithNoTests (test jest, full), no-tests-ran

$ python -m unittest [0]
Ran 0 tests in 0.000s

NO TESTS RAN
= unknown inferred: unittest (test unittest, full), no-tests-ran

$ mvn test [0]
[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s -- in shop.PayTest
[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0
= pass observed: mvn test (test maven, full), total 3, failed 0, skipped 0, passed 3

$ npx eslint . [0]
✖ 2 problems (0 errors, 2 warnings)
= pass observed: eslint . (lint eslint, full), failed 0

$ npx biome check . [0]
Checked 12 files in 5ms. No fixes applied.
= pass observed: biome check . (lint biome, full)

$ pnpm -r test [0]
packages/api test: === 3 passed in 0.1s ===
packages/web test: === 1 passed in 0.1s ===
= pass observed: pnpm -r test (test pytest, unknown), passed 4, total 4

$ yarn vitest run [1]
error Command "vitest" not found.
info Visit https://yarnpkg.com/en/docs/cli/run for documentation about this command.
= unknown inferred: vitest run (test vitest, full), no-summary-parsed, not-started

$ npm test [1]

> shop@1.0.0 test
> vitest run

sh: vitest: command not found
npm error Lifecycle script \`test\` failed with error:
npm error code 127
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, program-absent

$ npm test [1]
sh: line 1: vitest: command not found
 ELIFECYCLE  Command failed with exit code 127.
 WARN  Local package.json exists, but node_modules missing
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, program-absent

$ npm test [interrupted]
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, interrupted

$ npm test [timed out]
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, timed-out

$ mix test [2]
12 tests, 1 failure
= fail observed: mix test (test mix, full), total 12, failed 1, passed 11

$ npm test 2>&1 | tail -5; npm run lint [1]
= unknown inferred: npm test (test npm-script, unknown), no-summary-parsed, exit-hidden, hidden-by-pipe
= fail observed: npm run lint (lint npm-script, unknown), no-summary-parsed, failure-not-attributed

$ npx vitest run src/a.test.ts 2>&1 | tail; npx playwright test 2>&1 | tail [0]
 Test Files  1 passed (1)
      Tests  12 passed (12)
error Command failed with exit code 1.
= partial observed: vitest run src/a.test.ts + playwright test (test vitest, partial), passed 12, total 12, scope-partial, exit-summary-mismatch

$ npx vitest run src/a.test.ts; sh scripts/e2e.sh [1]
 Test Files  1 failed (1)
      Tests  1 failed (1)
= fail inferred: vitest run src/a.test.ts (test vitest, partial), failed 1, total 1, scope-partial

$ npx vitest run [ok]
\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m2 passed\u001b[39m\u001b[22m (2)
\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m12 passed\u001b[39m\u001b[22m (12)
= pass inferred: vitest run (test vitest, full), passed 12, total 12
`;

const ENDS: Record<string, { exit: ExitStatus; [more: string]: unknown }> = {
  ok: { exit: { observation: 'inferred-success' } },
  unseen: { exit: { observation: 'unknown' } },
  cut: { exit: { observation: 'inferred-success' }, truncated: true },
  interrupted: { exit: { observation: 'unknown' }, interrupted: true },
  'timed out': { exit: { observation: 'unknown' }, timedOut: true },
};

const FOLDER = '/work/project';

type Run = NonNullable<Verification['others']>[number];
const named = ({ check, method, runner, scope, folder }: Run) =>
  `${check} (${method} ${runner}, ${scope})${folder === FOLDER ? '' : ` in ${folder}`}`;

function said(command: string, end: string, outputExcerpt: string): string {
  const event: Extract<CanonicalEvent, { kind: 'tool.completed' }> = {
    id: 'a',
    sessionId: 's',
    ts: '2026-12-25T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind: 'tool.completed',
    callId: 'c',
    toolName: 'Bash',
    isError: false,
    result: {
      kind: 'command',
      outputExcerpt,
      outputChars: outputExcerpt.length,
      truncated: false,
      ...(ENDS[end] ?? { exit: { observation: 'explicit', code: Number(end) } }),
    },
  };
  const facts = resultReader(command, FOLDER)(event).filter(({ is }) => is === 'result');
  return (facts as unknown as Verification[])
    .map(({ outcome, outcomeEpistemic, counts = {}, caveats, others = [], ...run }) =>
      [
        `= ${outcome} ${outcomeEpistemic}: ${named(run as Run)}`,
        ...others.map((other) => `or ${named(other)}`),
        ...Object.entries(counts).flatMap(([of, n]) => (n === undefined ? [] : `${of} ${n}`)),
        ...caveats,
      ].join(', '),
    )
    .join('\n');
}

const cases = SAID.split(/^\$ /m)
  .slice(1)
  .map((text) => {
    const found = /^(.*) \[(.+)\]\n((?:(?!= ).*\n)*)((?:= .*\n)*)\n?$/.exec(text);
    if (!found) throw new Error(`This case cannot be read: ${text}`);
    const [, command = '', end = '', output = '', results = ''] = found;
    return { command, end, output, results: results.trimEnd() };
  });

it.each(cases)('says of $command what it always said', ({ command, end, output, results }) => {
  expect(said(command, end, output)).toBe(results);
});
