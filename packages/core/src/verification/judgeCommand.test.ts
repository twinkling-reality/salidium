import type { ExitStatus } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import type { Activity } from '../state/runState.ts';
import { mayCheck } from './checkTable.ts';
import { type CheckedRun, judgeCommand, REASONS } from './judgeCommand.ts';

/*
 * A rule of the judge, its smallest command, and the neighbour that it must leave alone. A command
 * here is only text that is judged. What shells do with one stands in concludeChecks.test.ts.
 */

/** What was recorded of a command beside its words and its end. */
interface Recorded {
  output?: string;
  codex?: true;
  /** What Claude Code says of an end that is an answer: 1 it was one, 0 it was none. */
  answer?: 0 | 1;
  /** Of the output only a part was recorded. */
  cut?: true;
  interrupted?: true;
  running?: true;
  background?: true;
  /** It came back to the agent while it ran. */
  letGo?: true;
  byPerson?: true;
}

function judge(command: string, end: number | undefined, record: Recorded = {}) {
  const { output = '' } = record;
  const exit: ExitStatus =
    end === undefined
      ? { observation: 'unknown' }
      : record.codex || end > 0
        ? { observation: 'explicit', code: end }
        : {
            observation: 'inferred-success',
            ...(record.answer === undefined ? {} : { answer: record.answer }),
          };
  const activity: Activity = {
    callId: 'one',
    toolName: 'Bash',
    kind: 'command',
    title: '',
    input: {
      kind: 'command',
      command,
      cwd: '/repo/shop',
      ...(record.background ? { background: true } : {}),
    },
    startedAt: '2026-12-25T10:00:00.000Z',
    status: record.running ? 'running' : 'completed',
    isError: false,
    seqCalled: 1,
    eventIds: [],
    ...(record.byPerson ? { byPerson: true as const } : {}),
    ...(record.running
      ? {}
      : {
          exit,
          result: {
            kind: 'command',
            exit,
            outputExcerpt: output,
            outputChars: output.length,
            truncated: record.cut ?? false,
            ...(record.interrupted ? { interrupted: true } : {}),
            ...(record.letGo ? { background: true } : {}),
          },
        }),
  };
  return judgeCommand(activity, '/repo/shop', record.codex ? 'codex' : 'claude-code');
}

/** A row in words: its checks, how they went, the reason, the numbers, and what else is told. */
function inWords({ checks, end, caveats, summary, sum, step, broke }: CheckedRun): string {
  const { passed, failed } = summary?.counts ?? {};
  const reasons = caveats.filter((one) => !one.startsWith('hidden-by-'));
  return [
    `${checks.map(({ check }) => check).join(' or ')}: ${end}`,
    reasons.length > 0 && `(${reasons.join(', ')})`,
    summary?.counts && `${passed ?? 0}/${failed ?? 0}`,
    sum && `in ${sum} runs`,
    step && 'or a step',
    broke && `broke by ${broke}`,
  ]
    .filter(Boolean)
    .join(' ');
}

const saysOf = (command: string, end: number | undefined, record?: Recorded) =>
  judge(command, end, record).runs.map(inWords);

const vitest = (passed: number, failed = 0) =>
  [
    ` Test Files  ${failed ? '1 failed' : '1 passed'} (1)`,
    `      Tests  ${failed ? `${failed} failed | ` : ''}${passed} passed (${passed + failed})`,
    '   Start at  10:00:00',
    '   Duration  300ms',
    '',
  ].join('\n');
const TSC = "src/a.ts(3,1): error TS2322: Type 'x' is not a 'y'.";
const lines = (...all: string[]) => all.join('\n');
/** What Git prints when a stash would write over a file that changed. */
const NOT_BACK = [
  'error: Your local changes to the following files would be overwritten by merge:',
  '\tsrc/a.ts',
  'Please commit your changes or stash them before you merge.',
  'Aborting',
  'The stash entry is kept in case you need it again.',
];
const CUT = '… [9000 chars omitted by Salidium] …';
const PAGE = 'a line of a page\n'.repeat(12);
const jest = (passed: number) =>
  lines(
    'Test Suites: 2 passed, 2 total',
    `Tests:       ${passed} passed, ${passed} total`,
    'Snapshots:   0 total',
    'Time:        1.2 s',
    '',
  );
/** What npm prints before the script of this name. */
const script = (text: string, name = 'test') => `\n> shop@1.0.0 ${name}\n> ${text}\n\n`;
/** The end of what `node --test` prints. */
const node = (passed: number, failed = 0) =>
  lines(
    ...[`ℹ tests ${passed + failed}`, 'ℹ suites 0', `ℹ pass ${passed}`, `ℹ fail ${failed}`],
    ...['ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 804.73'],
  );
const FINISHED = '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.4s';
const RUST = lines(
  'error[E0425]: cannot find value `x` in this scope',
  ' --> src/main.rs:3:5',
  'error: could not compile `shop` (bin "shop") due to 1 previous error',
);
const LIMIT = 'Jest: "global" coverage threshold for lines (90%) not met: 71.4%';
const MAVEN = '[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0\n';
const CARGO = 'test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out';
const PHPUNIT = lines('OK, but there were issues!', 'Tests: 12, Assertions: 30, Warnings: 1.');
const IGNORED = lines(
  '/repo/shop/dist/a.js',
  '  0:0  warning  File ignored because of a matching ignore pattern. Use "--no-ignore"',
  '',
  '✖ 1 problem (0 errors, 1 warning)',
);

/** What clippy, or a build, prints below the tests that ran before it. */
const UNUSED = lines(
  '    Checking shop v0.1.0 (/repo/shop)',
  'error: unused variable: `x`',
  'error: could not compile `shop` (lib) due to 1 previous error',
);
const CARGO_BAD = 'test result: FAILED. 10 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out';
const XCTEST = ' Executed 9 tests, with 0 failures (0 unexpected) in 0.002 (0.003) seconds';
const DOTNET = 'Passed!  - Failed:     0, Passed:     9, Skipped:     0, Total:     9';
const NO_SCRIPT = lines('npm error Missing script: "test"', 'npm error', 'npm error   npm run');
const NO_TESTS = '\n RUN  v3.2.4 /repo/shop\n\nNo test files found, exiting with code 1\n';

const PLAYWRIGHT_BAD = lines(
  '  4 failed',
  '    [chromium] › pay.spec.ts:3:1 › pays',
  '  31 passed (3.1s)',
);
const PYTEST = '38 passed in 0.12s';
const PYTEST_BAD = lines('FAILED tests/test_pay.py::test_a', '2 failed, 17 passed in 0.12s');
const RUFF = lines('src/pay.py:3:8: F401 [*] `os` imported but unused', 'Found 1 error.');
const [LINT_BROKE, TEST_BROKE] = ['make: *** [lint] Error 1', 'make: *** [test] Error 1'];

const OVER = 'command timed out after 120000 milliseconds\n';

const NO_COPY = 'cp: dist/app.js: No such file or directory';

type Row = readonly [command: string, end: number | undefined, record: Recorded, ...says: string[]];

/** The rules of the plan, with the letters that they have there. */
const RULES: ReadonlyArray<readonly [rule: string, ...rows: Row[]]> = [
  [
    'A1: an end of 1 that Claude Code tells like a success is not known',
    ['npx tsc --noEmit && grep -q x a.ts', 0, {}, 'tsc --noEmit: unknown (exit-hidden)'],
    ['npx tsc --noEmit && grep -q x a.ts', 0, { codex: true }, 'tsc --noEmit: pass'],
    ['npx tsc --noEmit && ls', 0, {}, 'tsc --noEmit: pass'],
    ['npx tsc --noEmit && git -C api diff', 0, {}, 'tsc --noEmit: unknown (exit-hidden)'],
    ['npx tsc --noEmit && git status', 0, {}, 'tsc --noEmit: pass'],
  ],
  [
    'A1: it is known where Claude Code said whether that end was an answer',
    ['npx tsc --noEmit && grep -q x a.ts', 0, { answer: 0 }, 'tsc --noEmit: pass'],
    ['npx vitest run > /dev/null && git diff --stat', 0, { answer: 0 }, 'vitest run: pass'],
    // The 1 can be that of the check, and nobody says that the command failed.
    ['npx tsc --noEmit && grep -q x a.ts', 0, { answer: 1 }, 'tsc --noEmit: unknown (exit-hidden)'],
    [
      'npm test && grep -q x a.ts',
      0,
      { answer: 1, output: vitest(3) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    // It is that of the check for sure: `git diff` alone never ends so, and nothing asked `grep`.
    ['npx tsc --noEmit && git diff', 0, { answer: 1 }, 'tsc --noEmit: fail'],
    [
      'npm test && git diff',
      0,
      { answer: 1, output: vitest(3) },
      'npm test: partial (exit-summary-mismatch) 3/0 broke by check',
    ],
    ['npx tsc --noEmit || grep -q x a.ts', 0, { answer: 1 }, 'tsc --noEmit: fail'],
    [
      'npm test && npm run lint || grep -q x a.ts',
      0,
      { answer: 1 },
      'npm test: unknown (exit-hidden)',
      'npm run lint: unknown (exit-hidden)',
    ],
  ],
  [
    'A2: what was stopped, ran out of time or did not start did not fail',
    ['npx vitest run', 130, {}, 'vitest run: unknown (interrupted)'],
    ['npx vitest run', 143, { output: vitest(3) }, 'vitest run: unknown (interrupted) 3/0'],
    ['npx vitest run', undefined, { interrupted: true }, 'vitest run: unknown (interrupted)'],
    ['timeout 60 npx vitest run', 124, {}, 'vitest run: unknown (timed-out)'],
    ['npx vitest run', 124, {}, 'vitest run: fail'],
    [
      'eslint .',
      127,
      { output: 'zsh: command not found: eslint' },
      'eslint .: unknown (not-started)',
    ],
    ['eslint .', 2, { output: 'Oops! Something went wrong!' }, 'eslint .: fail (failure-printed)'],
    [
      'npx vitest run && timeout 5 ./serve.sh',
      124,
      { output: vitest(3) },
      'vitest run: pass 3/0 broke by command',
    ],
    ['npx tsc --noEmit && timeout 5 ./serve.sh', 124, {}, 'tsc --noEmit: unknown (timed-out)'],
    [
      'npm test && npm run lint',
      137,
      {},
      'npm test: unknown (interrupted)',
      'npm run lint: unknown (interrupted)',
    ],
    ['npx vitest run', 137, { output: vitest(3, 1) }, 'vitest run: fail 3/1'],
  ],
  [
    'A2: Codex ends a command at its time limit with the number of `timeout`, and its first line says so',
    ['npx vitest run', 124, { codex: true, output: OVER }, 'vitest run: unknown (timed-out)'],
    [
      'npx vitest run',
      124,
      { codex: true, output: `${OVER}${vitest(3)}` },
      'vitest run: unknown (timed-out) 3/0',
    ],
    [
      'npx vitest run',
      124,
      { codex: true, output: `${OVER}${vitest(3, 1)}` },
      'vitest run: unknown (timed-out) 3/1',
    ],
    // Without that line another program ended so, and nobody knows of a limit.
    [
      'npx vitest run',
      124,
      { codex: true, output: vitest(3) },
      'vitest run: partial (exit-summary-mismatch) 3/0 broke by check',
    ],
    // A test can print the words, or a server that it calls.
    ['npx vitest run', 1, { codex: true, output: OVER }, 'vitest run: fail'],
    // Codex can print a header, CRLF, trailing spaces, or flush the timeout line after output.
    [
      'npm test',
      124,
      { codex: true, output: `> shop@1.0.0 test\n${OVER}` },
      'npm test: unknown (timed-out)',
    ],
    [
      'npx vitest run',
      124,
      { codex: true, output: 'command timed out after 120000 milliseconds\r\n' },
      'vitest run: unknown (timed-out)',
    ],
    [
      'npx vitest run',
      124,
      { codex: true, output: 'command timed out after 120000 milliseconds \n' },
      'vitest run: unknown (timed-out)',
    ],
    [
      'npx vitest run',
      124,
      { codex: true, output: `\n${OVER}` },
      'vitest run: unknown (timed-out)',
    ],
    [
      'npx vitest run',
      124,
      { codex: true, output: `${vitest(12)}${OVER}` },
      'vitest run: unknown (timed-out) 12/0',
    ],
    [
      'npx vitest run',
      124,
      { codex: true, output: ` Test Files  3 passed (3)\n${OVER}      Tests  12 passed (12)\n` },
      'vitest run: unknown (timed-out) 12/0',
    ],
    // Outside Codex, exit 124 with that text stays a failure.
    ['npx vitest run', 124, { output: OVER }, 'vitest run: fail'],
  ],
  [
    'A2: the same holds for a number that the command prints itself',
    [
      'timeout 60 npm test > /dev/null 2>&1; echo "exit=$?"',
      0,
      { output: 'exit=124' },
      'npm test: unknown (timed-out)',
    ],
    ['npm test > /dev/null 2>&1; echo "exit=$?"', 0, { output: 'exit=124' }, 'npm test: fail'],
    ['npm test > /dev/null 2>&1; echo "exit=$?"', 0, { output: 'exit=1' }, 'npm test: fail'],
    [
      'npm test > /dev/null 2>&1; code=$?; ls; echo "exit=$code"',
      0,
      { output: lines('src', 'exit=143') },
      'npm test: unknown (interrupted)',
    ],
    [
      'timeout 60 npx vitest run; echo "exit=$?"',
      0,
      { output: `${vitest(3)}exit=124` },
      'vitest run: unknown (timed-out) 3/0',
    ],
    [
      'timeout 3 npm test; echo "code $?"',
      0,
      { output: lines('zsh:1: command not found: timeout', 'code 127') },
      'npm test: unknown (not-started)',
    ],
    [
      'npm test; echo "code $?"',
      0,
      { output: lines('sh: vitest: command not found', 'code 127') },
      'npm test: unknown (program-absent)',
    ],
    [
      'npm test; timeout 3 ./serve.sh; echo "code $?"',
      0,
      { output: lines('zsh:1: command not found: timeout', 'code 127') },
      'npm test: unknown (exit-hidden)',
    ],
  ],
  [
    'A7: make says so when something in it failed, so where it says nothing it ended well',
    ['make lint; git status --short', 0, { output: 'eslint .' }, 'make lint: pass'],
    ['make lint 2>&1 | cat', 0, { output: 'eslint .' }, 'make lint: pass'],
    ['make lint && ./deploy.sh', 1, { output: 'eslint .' }, 'make lint: pass broke by command'],
    [
      'make lint; git status --short',
      0,
      { output: 'make: *** [lint] Error 1' },
      'make lint: fail (failure-printed)',
    ],
    // It names what failed, and says it once for each time that it was started.
    [
      'make test 2>&1 | tail -15; make docs; git status --short',
      0,
      { output: 'make: *** [test] Error 1' },
      'make test: fail (failure-printed)',
    ],
    [
      'make lint; make test; git status --short',
      0,
      { output: 'make: *** [Makefile:7: lint] Error 1' },
      'make lint: fail (failure-printed)',
      'make test: pass',
    ],
    [
      'make lint; make test; git status --short',
      0,
      { output: lines('make: *** [lint] Error 1', 'make: *** [lint] Error 1') },
      'make lint: fail (failure-printed)',
      'make test: fail (failure-printed)',
    ],
    // It may have failed in what the other one needs too.
    [
      'make lint; make test; git status --short',
      0,
      { output: 'make: *** [api] Error 1' },
      'make lint: unknown (failure-shared)',
      'make test: unknown (failure-shared)',
    ],
    // What it says is not shown, or a part of the output is missing.
    [
      'make lint 2>/dev/null; git status --short',
      0,
      { output: 'eslint .' },
      'make lint: unknown (exit-hidden)',
    ],
    [
      'make lint; git status --short',
      0,
      { output: 'eslint .', cut: true },
      'make lint: unknown (exit-hidden)',
    ],
    [
      'make lint; git status --short',
      0,
      { output: 'zsh:1: command not found: make' },
      'make lint: unknown (exit-hidden)',
    ],
    [
      'make lint; git status --short',
      0,
      { output: "make: *** No rule to make target `lint'.  Stop." },
      'make lint: unknown (exit-hidden)',
    ],
    ['npm run lint; git status --short', 0, {}, 'npm run lint: unknown (exit-hidden)'],
  ],
  [
    'B9: a script named after a check failed when it ended with an error, and else only its lines tell',
    ['tests/run.sh', 1, { output: 'case 3: expected 4, got 5' }, 'tests/run.sh: fail'],
    ['sh scripts/test.sh', 0, { output: 'all good' }, 'sh scripts/test.sh: unknown (script)'],
    ['sh scripts/test.sh; ls', 0, {}, 'sh scripts/test.sh: unknown (exit-hidden)'],
    ['sh scripts/test.sh', 0, { output: vitest(3) }, 'sh scripts/test.sh: pass 3/0'],
    [
      'sh scripts/test.sh && npx tsc --noEmit',
      1,
      { output: TSC },
      'sh scripts/test.sh or tsc --noEmit: fail (failure-not-attributed)',
    ],
    // A script of another name is no check.
    ['sh scripts/pack.sh', 1, {}],
  ],
  [
    'B12: make goes on behind an error that it was told to ignore, and the check failed all the same',
    ['make lint', 0, { output: 'make: [lint] Error 1 (ignored)' }, 'make lint: fail (exit-masked)'],
    [
      'make lint',
      0,
      { output: 'make: [Makefile:7: lint] Error 1 (ignored)' },
      'make lint: fail (exit-masked)',
    ],
    // Something that it needs, as `-rm old.log`.
    ['make lint', 0, { output: 'make: [clean] Error 1 (ignored)' }, 'make lint: pass'],
  ],
  [
    'B5: beside a program that nobody knows only the closing form of a runner is the result of a check',
    [
      'npm run build && docker build .',
      1,
      { output: lines('#12 1.2 src/a.ts(1,21): error TS2307: Cannot find module', '#12 ERROR: x') },
      'npm run build: unknown (failure-not-attributed) or a step',
    ],
    [
      'npm test && npm run deploy',
      1,
      { output: 'Smoke checks: 1 failed' },
      'npm test: unknown (failure-not-attributed) or a step',
    ],
    [
      'npm test --silent && npm run deploy --silent',
      1,
      { output: 'Smoke checks: 1 failed, 4 passed' },
      'npm test --silent: unknown (failure-not-attributed) or a step',
    ],
    [
      'npm test --silent && npm run deploy --silent',
      1,
      { output: '1 failed, 4 passed in 0.31s' },
      'npm test --silent: fail 4/1',
    ],
    [
      'npx playwright test && ./smoke.sh',
      1,
      { output: '  12 passed' },
      'playwright test: unknown (failure-not-attributed) or a step',
    ],
    [
      'npx playwright test && ./smoke.sh',
      1,
      { output: '  12 passed (3.1s)' },
      'playwright test: pass 12/0 broke by command',
    ],
  ],
  [
    'B6: the errors of a compiler name one of its checks only where a line tells who got past it',
    ['cargo build && cargo test', 101, { output: RUST }, 'cargo build: fail (failure-printed)'],
    [
      'cargo build && cargo test',
      101,
      { output: lines(FINISHED, RUST) },
      'cargo build: pass',
      'cargo test: fail (failure-printed)',
    ],
    [
      'cargo clippy && cargo build && cargo test',
      101,
      { output: lines(FINISHED, RUST) },
      'cargo clippy: pass',
      'cargo build: fail (failure-printed)',
    ],
    // Told to be quiet, they do not say that they got past it. The words `lib test` tell it then.
    [
      'cargo build -q && cargo test -q',
      101,
      { output: RUST },
      'cargo build -q or cargo test -q: fail (failure-not-attributed)',
    ],
    [
      'cargo build -q && cargo test -q',
      101,
      { output: RUST.replace('bin "shop"', 'lib test') },
      'cargo build -q: pass',
      'cargo test -q: fail (failure-printed)',
    ],
    ['cargo build', 101, { output: RUST }, 'cargo build: fail'],
    [
      'swift build && swift test',
      1,
      { output: lines('Build complete! (0.4s)', "error: cannot find 'x' in scope") },
      'swift build: pass',
      'swift test: fail (failure-printed)',
    ],
    [
      'swift build && swift test',
      1,
      { output: "error: cannot find 'x' in scope" },
      'swift build: fail (failure-printed)',
    ],
    // `go build` says nothing when it is done, and `go test` says FAIL below such an error.
    [
      'go build ./... && go test ./...',
      1,
      { output: lines('pay/a_test.go:3:2: undefined: x', 'FAIL\tshop/pay [build failed]') },
      'go build ./...: pass',
      'go test ./...: fail',
    ],
    [
      'go build ./... && go test ./...',
      1,
      { output: 'pay/a.go:3:2: undefined: x' },
      'go build ./...: fail',
    ],
  ],
  [
    'B12: the text of a script that npm prints tells whether it checks anything, and hides its end',
    ['npm test', 0, { output: script('echo no tests yet') }, 'npm test: unknown (no-tests-ran)'],
    [
      'npm test',
      1,
      { output: script('echo "Error: no test specified" && exit 1') },
      'npm test: unknown (no-tests-ran)',
    ],
    [
      'npm test && npm run build',
      1,
      { output: script('echo "Error: no test specified" && exit 1') },
      'npm test: unknown (no-tests-ran)',
    ],
    ['npm test', 0, { output: script('vitest run || true') }, 'npm test: unknown (exit-hidden)'],
    ['npm test', 0, { output: script('vitest run; echo done') }, 'npm test: unknown (exit-hidden)'],
    ['npm test', 0, { output: script('vitest run && echo done') }, 'npm test: pass'],
    ['npm test', 1, { output: script('vitest run || true') }, 'npm test: fail'],
    [
      'npm test',
      0,
      { output: script('vitest run || true') + vitest(3) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    [
      'npm test',
      0,
      { output: `${script('pytest -q || true')}1 failed, 2 passed in 0.31s` },
      'npm test: fail (exit-masked) 2/1',
    ],
    // It is the text of another script.
    [
      'npm run gen && npm run lint',
      0,
      { output: `${script('node gen.mjs || true', 'gen')}${script('eslint .', 'lint')}` },
      'npm run lint: pass',
    ],
  ],
  [
    'only tests can have passed in a check that ended with an error: a build or a linter failed',
    [
      'npm run build',
      1,
      { output: `${script('vite build && node after.js', 'build')}✓ built in 1.20s` },
      'npm run build: fail',
    ],
    [
      'npx vite build',
      1,
      { output: '✓ built in 1.20s' },
      'vite build: fail (exit-summary-mismatch)',
    ],
    ['make lint', 1, { output: 'All checks passed!' }, 'make lint: fail'],
    [
      'npx eslint .',
      1,
      { output: '✖ 2 problems (0 errors, 2 warnings)' },
      'eslint .: fail (exit-summary-mismatch) 0/0',
    ],
    [
      'npm run check',
      1,
      { output: `${script('vitest run && eslint .', 'check')}${vitest(3)}` },
      'npm run check: partial (exit-summary-mismatch) 3/0 broke by check',
    ],
  ],
  [
    'C4: a run fails although its tests passed, when a line of its runner says so',
    [
      'npx jest --coverage 2>&1 | tail -20',
      0,
      { output: lines(LIMIT, jest(12)) },
      'jest --coverage: partial (exit-summary-mismatch) 12/0 broke by check',
    ],
    [
      'npx jest a --coverage; npx jest b --coverage',
      1,
      { output: lines(jest(3), LIMIT, jest(4)) },
      'jest a --coverage: pass (exit-hidden) 3/0',
      'jest b --coverage: partial (exit-summary-mismatch) 4/0 broke by check',
    ],
    [
      'mvn verify | tail -5',
      0,
      { output: `${MAVEN}[INFO] BUILD FAILURE` },
      'mvn verify: fail 12/0',
    ],
    [
      'mvn verify | tail -5',
      0,
      { output: `${MAVEN}[INFO] BUILD SUCCESS` },
      'mvn verify: pass (exit-hidden) 12/0',
    ],
  ],
  [
    'C1: the lines in which a failure would stand count only as those of this check',
    [
      'npx vitest run a; npx vitest run b 2>&1 | tail -4',
      0,
      { output: lines(vitest(3), '      Tests  4 passed (4)', '', '', '') },
      'vitest run a: pass 3/0',
      'vitest run b: unknown (part-hidden) 4/0',
    ],
    [
      'npx vitest run a; npx vitest run b 2>&1 | tail -8',
      0,
      { output: vitest(3) + vitest(4) },
      'vitest run a: pass 3/0',
      'vitest run b: pass (exit-hidden) 4/0',
    ],
    [
      'npx eslint .; npx vitest run b 2>&1 | tail -5',
      0,
      { output: vitest(4) },
      'eslint .: unknown (exit-hidden)',
      'vitest run b: pass (exit-hidden) 4/0',
    ],
  ],
  [
    'C4: jest and pytest say above their result that they missed a limit, so a tail can cut it away',
    [
      'npx jest --coverage 2>&1 | tail -6',
      0,
      { output: jest(12) },
      'jest --coverage: unknown (part-hidden) 12/0',
    ],
    ['npx jest 2>&1 | tail -6', 0, { output: jest(12) }, 'jest: pass (exit-hidden) 12/0'],
    [
      'npx jest --coverage 2>&1 | tail -12',
      0,
      { output: lines(' a.js |  97 |  90 |', '------|-----|-----|', jest(12)) },
      'jest --coverage: pass (exit-hidden) 12/0',
    ],
    [
      'pytest --cov=app 2>&1 | tail -1',
      0,
      { output: '12 passed in 0.31s' },
      'pytest --cov=app: unknown (part-hidden) 12/0',
    ],
    [
      'pytest --cov=app 2>&1 | tail -4',
      0,
      { output: lines('TOTAL     120     3    97%', '', '12 passed in 0.31s') },
      'pytest --cov=app: pass (exit-hidden) 12/0',
    ],
  ],
  [
    'C4: what the warnings of phpunit mean is told by its end alone',
    ['vendor/bin/phpunit | tail -3', 0, { output: PHPUNIT }, 'phpunit: unknown (exit-hidden) 12/0'],
    ['vendor/bin/phpunit', 0, { output: PHPUNIT }, 'phpunit: pass 12/0'],
    [
      'vendor/bin/phpunit',
      1,
      { output: PHPUNIT },
      'phpunit: partial (exit-summary-mismatch) 12/0 broke by check',
    ],
  ],
  [
    'C5: words of a failure that a test may have printed count for nothing against a good end',
    ['cargo test', 0, { output: lines('error: no such account', CARGO) }, 'cargo test: pass 12/0'],
    ['cargo build', 0, { output: 'error: said by a script' }, 'cargo build: pass'],
    [
      'cargo test | tail -20',
      0,
      { output: lines('error: no such account', CARGO) },
      'cargo test: unknown (exit-hidden) 12/0',
    ],
    [
      'cargo test | tail -20',
      0,
      { output: lines(CARGO, 'error: could not compile `shop` (test "pay")') },
      'cargo test: fail 12/0',
    ],
    ['cargo test', 101, { output: lines(CARGO, 'error: x') }, 'cargo test: fail 12/0'],
  ],
  [
    'D: a check that found nothing to do did not pass',
    [
      'npx biome check src/gone',
      0,
      { output: 'Checked 0 files in 900µs. No fixes applied.' },
      'biome check src/gone: unknown (no-tests-ran)',
    ],
    [
      'npx eslint dist/a.js',
      0,
      { output: IGNORED },
      'eslint dist/a.js: unknown (no-tests-ran) 0/0',
    ],
    [
      'npx eslint dist/a.js src/b.js',
      0,
      { output: IGNORED },
      'eslint dist/a.js src/b.js: pass 0/0',
    ],
    // A folder of this name is enough for that.
    [
      'make test',
      0,
      { output: "make: `test' is up to date." },
      'make test: unknown (no-tests-ran)',
    ],
    [
      'make test',
      0,
      { output: "make: Nothing to be done for 'test'." },
      'make test: unknown (no-tests-ran)',
    ],
    ['make build', 0, { output: "make: 'build' is up to date." }, 'make build: pass'],
    ['make test', 0, { output: "make: 'dist' is up to date." }, 'make test: pass'],
    ['npm run lint --if-present', 0, {}, 'npm run lint --if-present: unknown (no-tests-ran)'],
    [
      'npm run lint --if-present',
      0,
      { output: lines('', '> shop@1.0.0 lint', '> tsc --noEmit', '') },
      'npm run lint --if-present: pass',
    ],
    [
      'npm run gen && npm run lint --if-present',
      0,
      { output: lines('', '> shop@1.0.0 gen', '> node gen.mjs', '') },
      'npm run lint --if-present: unknown (no-tests-ran)',
    ],
    // Nothing of what it printed is shown, or it was told to print no header.
    [
      'npm run lint --if-present > /dev/null',
      0,
      {},
      'npm run lint --if-present: unknown (maybe-skipped)',
    ],
    [
      'npm run lint --if-present --silent',
      0,
      {},
      'npm run lint --if-present --silent: unknown (maybe-skipped)',
    ],
    ['pnpm -r --if-present run lint', 0, {}, 'pnpm -r run lint: unknown (no-tests-ran)'],
    [
      'pnpm -r --if-present run lint',
      0,
      { output: 'packages/a lint$ tsc --noEmit\npackages/a lint: Done' },
      'pnpm -r run lint: pass',
    ],
    [
      'pnpm --filter gone test',
      0,
      { output: 'No projects matched the filters in "/repo/shop"' },
      'pnpm --filter gone test: unknown (no-tests-ran)',
    ],
  ],
  [
    'D: a linter that was told to end well all the same did not pass',
    [
      'ruff check --exit-zero .',
      0,
      { output: lines('app.py:3:8: F401 `os` imported but unused', 'Found 1 error.') },
      'ruff check --exit-zero .: fail (exit-masked) 0/1',
    ],
  ],
  [
    'E: a run that found no test, or could not begin, did not fail',
    [
      'npx jest',
      1,
      { output: 'No tests found, exiting with code 1' },
      'jest: unknown (no-tests-ran)',
    ],
    // It says itself that it ended with an error, so nothing behind it ran.
    [
      'npx jest && npm run lint',
      1,
      { output: 'No tests found, exiting with code 1' },
      'jest: unknown (no-tests-ran)',
    ],
    [
      'deno test',
      1,
      { output: 'error: No test modules found' },
      'deno test: unknown (no-tests-ran)',
    ],
    [
      'npx playwright test',
      1,
      { output: 'Error: http://localhost:3000 is already used, make sure that nothing is running' },
      'playwright test: unknown (not-started, port-in-use)',
    ],
    [
      'npx tsc --noEmit',
      1,
      { output: '     This is not the tsc command you are looking for     ' },
      'tsc --noEmit: unknown (program-absent)',
    ],
    [
      'npx tsc',
      1,
      { output: 'npm error npx canceled due to missing packages and no YES option: ["tsc@2.0.4"]' },
      'tsc: unknown (program-absent)',
    ],
    [
      'mvn verify',
      1,
      { output: lines('[INFO] No tests to run.', '[ERROR] COMPILATION ERROR :') },
      'mvn verify: fail',
    ],
  ],
  [
    'I: where no result came through, and words of a failure did, those are told',
    // The file can hold such errors too.
    [
      'npx tsc --noEmit; cat notes.md',
      0,
      { output: lines(TSC, 'Some notes') },
      'tsc --noEmit: unknown (failure-shared)',
    ],
    ['npx tsc --noEmit; cat notes.md', 0, {}, 'tsc --noEmit: unknown (exit-hidden)'],
    [
      'npm run test:a --silent | tail -2; npm run test:b --silent | tail -2',
      0,
      { output: '1 failed, 3 passed' },
      'npm run test:a --silent: unknown (failure-shared)',
      'npm run test:b --silent: unknown (failure-shared)',
    ],
    [
      'npm run test:a --silent | tail -2; npm run test:b --silent | tail -2',
      0,
      { output: '3 checks done' },
      'npm run test:a --silent: unknown (exit-hidden)',
      'npm run test:b --silent: unknown (exit-hidden)',
    ],
  ],
  [
    'A3: a result that no step can have printed shows that the end was not understood',
    [
      'npx vitest run 2>&1 | tail -20 || npx eslint .',
      0,
      { output: `${vitest(2, 1)}✖ 3 problems (0 errors, 3 warnings)` },
      'vitest run: fail 2/1',
      'eslint .: pass 0/0',
    ],
    [
      'npx vitest run 2>&1 | tail -20 || npx eslint .',
      1,
      { output: `${vitest(2, 1)}✖ 3 problems (0 errors, 3 warnings)` },
      'vitest run: fail 2/1',
      'eslint .: fail (exit-summary-mismatch) 0/0',
    ],
    [
      'npx vitest run 2>&1 | tail -20',
      1,
      { output: vitest(3) },
      'vitest run: pass (exit-hidden) 3/0 broke by command',
    ],
    [
      'npx vitest run 2>&1 | tail -20; npx eslint .',
      0,
      { output: `${vitest(2, 1)}✖ 3 problems (0 errors, 3 warnings)` },
      'vitest run: fail 2/1',
      'eslint .: pass 0/0',
    ],
  ],
  [
    'A4: a check that printed its pass is never named, and tells of the error that no row explains',
    [
      'npx vitest run --coverage',
      1,
      {
        output: `${vitest(3)}ERROR: Coverage for lines (71%) does not meet global threshold (80%)`,
      },
      'vitest run --coverage: partial (exit-summary-mismatch) 3/0 broke by check',
    ],
    [
      'npx vitest run; node scripts/pack.mjs',
      1,
      { output: vitest(3) },
      'vitest run: pass 3/0 broke by command',
    ],
    [
      'npm test && npm run lint',
      1,
      { output: vitest(3) },
      'npm test: pass (exit-hidden) 3/0',
      'npm run lint: unknown (failure-not-attributed) or a step',
    ],
    ['npm test && npm run lint', 1, {}, 'npm test or npm run lint: fail (failure-not-attributed)'],
    // Whichever of both failed, the linter behind them did not run.
    [
      'npx vitest run src/cart.test.ts && npx vitest run && npx eslint .',
      1,
      { output: vitest(9, 1) },
      'vitest run src/cart.test.ts or vitest run: fail (failure-not-attributed) 9/1',
    ],
    // Between both it passed, or did not run.
    [
      '(cd web && npx vitest run) && npm run build && npx vitest run a.test.ts && npx eslint .',
      1,
      { output: vitest(9, 1) },
      'npm run build: unknown (maybe-skipped)',
      'vitest run or vitest run a.test.ts: fail (failure-not-attributed) 9/1',
    ],
    [
      'npx tsc --noEmit && npx vitest run && npm run build',
      1,
      { output: TSC },
      'vitest run: unknown (maybe-skipped)',
      'tsc --noEmit or npm run build: fail (failure-not-attributed)',
    ],
    // And before both it passed.
    [
      'npm run build && npx vitest run && (cd web && npx vitest run)',
      1,
      { output: `${script('vite build', 'build')}✓ built in 1.20s\n${vitest(9, 1)}` },
      'npm run build: pass',
      'vitest run or vitest run: fail (failure-not-attributed) 9/1',
    ],
    [
      'npx vitest run src/cart.test.ts; npx vitest run && npx eslint .',
      1,
      { output: vitest(9, 1) },
      'vitest run src/cart.test.ts or vitest run: fail (failure-not-attributed) 9/1',
      'eslint .: unknown (failure-not-attributed) or a step',
    ],
    [
      'npx vitest run && npx tsc --noEmit',
      1,
      { output: lines(vitest(3), TSC) },
      'vitest run: pass 3/0',
      'tsc --noEmit: fail 0/1',
    ],
  ],
  [
    'A6: where a check runs again only until it passes, its last run is the result',
    [
      'until npx vitest run; do sleep 1; done',
      0,
      { output: vitest(23, 1) + vitest(24) },
      'vitest run: pass 24/0',
    ],
    [
      'for i in 1 2 3; do npx vitest run && break; done',
      0,
      { output: vitest(23, 1) + vitest(24) },
      'vitest run: pass 24/0',
    ],
    [
      'for i in 1 2 3; do npx vitest run && break; done',
      1,
      { output: vitest(23, 1) + vitest(22, 2) },
      'vitest run: fail 22/2',
    ],
    [
      'while true; do if npx vitest run; then break; fi; sleep 5; done',
      0,
      { output: vitest(23, 1) + vitest(24) },
      'vitest run: pass 24/0',
    ],
    [
      'while ! npx vitest run; do sleep 5; done',
      0,
      { output: vitest(23, 1) + vitest(24) },
      'vitest run: pass 24/0',
    ],
    ['until npx tsc --noEmit; do sleep 1; done', 0, { output: TSC }, 'tsc --noEmit: pass'],
    // Here it runs again after a pass, once for each of the words.
    [
      'for p in api web; do npx vitest run $p; done',
      0,
      { output: vitest(23, 1) + vitest(24) },
      'vitest run $p: fail 47/1 in 2 runs',
    ],
    [
      'for p in api web; do npx vitest run $p || break; done',
      1,
      { output: vitest(24) + vitest(23, 1) },
      'vitest run $p: fail 47/1 in 2 runs',
    ],
  ],
  [
    'B1: a step that shows a text or runs a program may have printed a result, ls and wc may not',
    [
      '[ -d api ] && npm test; cat last-run.log',
      0,
      { output: vitest(3) },
      'npm test: unknown (result-shared) 3/0',
    ],
    [
      '[ -d api ] && npm test; ls -la',
      0,
      { output: vitest(3) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    [
      'node scripts/other.mjs; npx vitest run | tail -4',
      0,
      {
        output: lines(
          '      Tests  3 passed (3)',
          '   Start at  10:00:00',
          '   Duration  300ms',
          '',
        ),
      },
      'vitest run: unknown (part-hidden) 3/0',
    ],
    [
      'wc -l src/a.ts; npx vitest run | tail -4',
      0,
      {
        output: lines(
          '      Tests  3 passed (3)',
          '   Start at  10:00:00',
          '   Duration  300ms',
          '',
        ),
      },
      'vitest run: unknown (part-hidden) 3/0',
    ],
  ],
  [
    'B2: as many results as checks belong to them in order',
    [
      'npx vitest run a.test.ts; npx vitest run b.test.ts',
      0,
      { output: vitest(1, 1) + vitest(3) },
      'vitest run a.test.ts: fail 1/1',
      'vitest run b.test.ts: pass 3/0',
    ],
    [
      'npx vitest run; node scripts/other.mjs',
      0,
      { output: vitest(1, 1) + vitest(3) },
      'vitest run: fail 1/1',
    ],
    [
      'node scripts/other.mjs; npx vitest run',
      0,
      { output: vitest(1, 1) + vitest(3) },
      'vitest run: pass 3/0',
    ],
    [
      'node a.mjs; npx vitest run | tail -20; node b.mjs',
      0,
      { output: vitest(1, 1) + vitest(3) },
      'vitest run: unknown (failure-shared) or a step',
    ],
  ],
  [
    'B3: a step can have printed a result only where it ran, between the lines around it',
    [
      'for i in 1 2; do npx vitest run $i | tail -20; done; echo "== old"; cat old.log',
      0,
      { output: `${vitest(3)}${vitest(2, 1)}== old\n${vitest(4)}` },
      'vitest run $i: fail 5/1 in 2 runs',
    ],
    [
      'for i in 1 2; do npx vitest run $i | tail -20; done; cat old.log',
      0,
      { output: vitest(3) + vitest(2, 1) + vitest(4) },
      'vitest run $i: unknown (result-shared) 9/1',
    ],
    // It goes on beside what follows.
    [
      'node serve.mjs & echo "== tests"; for i in 1 2; do npx vitest run $i | tail -20; done; ls',
      0,
      { output: `== tests\n${vitest(3)}${vitest(2, 1)}` },
      'vitest run $i: unknown (failure-shared) 5/1 or a step',
    ],
    // Where the first one ran is not known for sure, but for sure not behind that line.
    [
      'for c in x y; do echo "## $c"; done; npx vitest run a | tail -20; node show.mjs; echo "== after"; npx vitest run b | tail -20; cat notes.md',
      0,
      {
        output: `## x\n## y\n${vitest(3)}== after\n${vitest(4)}## Notes\nerror: it was down\n`,
      },
      'vitest run a: pass (exit-hidden) 3/0',
      'vitest run b: pass (exit-hidden) 4/0',
    ],
    // The same where a line of its own would tell a failure, and another run printed one like it.
    [
      'npx vitest run a | tail -5; echo "== b"; npx vitest run b | tail -4',
      0,
      { output: `${vitest(3)}== b\n${vitest(4).split('\n').slice(1).join('\n')}` },
      'vitest run a: pass (exit-hidden) 3/0',
      'vitest run b: unknown (part-hidden) 4/0',
    ],
    [
      'npx vitest run a | tail -5; npx vitest run b | tail -4',
      0,
      { output: vitest(3) + vitest(4).split('\n').slice(1).join('\n') },
      'vitest run a: pass (exit-hidden) 3/0',
      'vitest run b: unknown (part-hidden) 4/0',
    ],
  ],
  [
    'B3: a script may check in its own way, so a result beside a log is its own only with a proof',
    [
      'npm test; cat last-run.log',
      0,
      { output: script('node check.js') + vitest(3) },
      'npm test: unknown (result-shared) 3/0',
    ],
    [
      'npm test; cat last-run.log',
      0,
      { output: script('node check.js') + vitest(2, 1) },
      'npm test: unknown (result-shared) 2/1',
    ],
    // What a run printed does not stand in a file of code.
    [
      'npm test; cat src/a.ts',
      0,
      { output: script('node check.js') + vitest(3) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    // Make would have said that it failed. Whose numbers these are is not known.
    ['make test; cat src/a.ts', 0, { output: vitest(3) }, 'make test: pass 3/0'],
    [
      'make test; cat last-run.log',
      0,
      { output: vitest(3) },
      'make test: pass (result-shared) 3/0',
    ],
    // Npm says that it runs this runner.
    [
      'npm test; cat last-run.log',
      0,
      { output: lines(script('vitest run'), vitest(3), 'served 3 requests') },
      'npm test: pass (exit-hidden) 3/0',
    ],
    // What stands above the line with which npm begins is not of the script, and what stands below is.
    [
      'cat last-run.log; npm test 2>&1 | tail -8',
      0,
      { output: vitest(3) + script('node check.js') },
      'npm test: unknown (result-shared) 3/0',
    ],
    [
      'cat last-run.log; npm test 2>&1 | tail -9',
      0,
      { output: vitest(3) + script('node check.js') + vitest(4) },
      'npm test: pass (exit-hidden) 4/0',
    ],
    // That line is not there, so the script printed more than these sixteen.
    [
      'npm test 2>&1 | tail -16; cat last-run.log',
      0,
      { output: PAGE + vitest(3) + vitest(2) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    [
      'npm test --silent 2>&1 | tail -16; cat last-run.log',
      0,
      { output: PAGE + vitest(3) },
      'npm test --silent: unknown (result-shared) 3/0',
    ],
  ],
  [
    'B3: a script may have printed each of the results, so a failure above its last one is a doubt',
    [
      'cat notes.md; npm test 2>&1 | tail -40; ls',
      0,
      { output: vitest(2, 1) + vitest(4) },
      'npm test: unknown (result-shared) 4/0',
    ],
    // One run of a runner prints one.
    [
      'cat notes.md; npx vitest run 2>&1 | tail -40; ls',
      0,
      { output: vitest(2, 1) + vitest(4) },
      'vitest run: pass (exit-hidden) 4/0',
    ],
  ],
  [
    'B3: what stands last in the output is of the last check when only a tail stands behind it',
    [
      'cat src/a.ts; npx vitest run 2>&1 | tail -6',
      0,
      { output: `export const a = 1;\n\n\n${vitest(8)}` },
      'vitest run: pass (exit-hidden) 8/0',
    ],
    [
      'cat src/a.ts; npx vitest run 2>&1 | tail -6',
      0,
      { output: `export const a = 1;\n${vitest(8)}Error: EPIPE: broken pipe, write\n` },
      'vitest run: unknown (result-shared) 8/0',
    ],
    // Those two lines are the end of a run, and its result stands above them in the page.
    [
      'cat docs/page.txt; npx vitest run 2>&1 | tail -2',
      0,
      { output: `${vitest(3)}   Start at  10:00:00\n   Duration  300ms\n` },
      'vitest run: unknown (exit-hidden)',
    ],
    // One that broke may have printed nothing that the filter lets through.
    [
      'cat src/a.ts; npx vitest run 2>&1 | grep -E "Tests|Duration" | tail -3',
      0,
      { output: `export const a = 1;\n${vitest(8)}` },
      'vitest run: unknown (result-shared) 8/0',
    ],
    [
      'cat src/a.ts; npx vitest run 2> /dev/null | tail -6',
      0,
      { output: `export const a = 1;\n${vitest(8)}` },
      'vitest run: unknown (part-hidden) 8/0',
    ],
    // One that was killed may have printed nothing, and an old run ends like this one.
    [
      'cat last-run.log; npx vitest run 2>&1 | tail -6',
      0,
      { output: `served 3 requests\n${vitest(8)}` },
      'vitest run: unknown (result-shared) 8/0',
    ],
  ],
  [
    'B4: a result that another step may have printed keeps its numbers, and only where it can stand',
    [
      'npm test | tail -30; npx vitest run | tail -30; node scripts/other.mjs',
      0,
      { output: vitest(3) },
      'npm test: unknown (result-shared) 3/0',
      'vitest run: unknown (result-shared) 3/0',
    ],
    [
      'npm test | tail -30; python3 -m pytest | tail -30; node scripts/other.mjs',
      0,
      { output: vitest(3) },
      'npm test: unknown (result-shared) 3/0',
      'pytest: unknown (result-shared)',
    ],
    [
      'go test ./a | tail -30; go test ./b | tail -30; node scripts/other.mjs',
      0,
      {
        output: lines(
          '--- PASS: TestA (0.00s)',
          'ok  \tapp/a\t0.3s',
          '--- PASS: TestB (0.00s)',
          'ok  \tapp/b\t0.3s',
        ),
      },
      'go test ./a: unknown (result-shared)',
      'go test ./b: unknown (result-shared)',
    ],
  ],
  [
    'B4: a script named after a check may run the tests too, but only where it can have printed this',
    [
      // Below the numbers of `node --test` stand more lines than these.
      'npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)"; npm run check 2>&1 | tail -2',
      0,
      { output: lines('ℹ tests 31', 'ℹ pass 31', 'ℹ fail 0', '', 'all in step') },
      'npm test: unknown (tests-only) 31/0',
      'npm run check: unknown (exit-hidden)',
    ],
    [
      'npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)"; npm run check 2>&1 | tail -20',
      0,
      { output: lines('ℹ tests 31', 'ℹ pass 31', 'ℹ fail 0', '', 'all in step') },
      'npm test: unknown (result-shared) 31/0',
      'npm run check: unknown (exit-hidden)',
    ],
    [
      'npm test 2>&1 | tail -8; npm run test:tz 2>&1 | tail -3',
      0,
      { output: lines(node(31), "  operator: 'strictEqual',", "  diff: 'simple'", '}') },
      'npm test: pass (exit-hidden) 31/0',
      'npm run test:tz: unknown (exit-hidden)',
    ],
    [
      // Above the line with which npm begins it.
      'npm test 2>&1 | tail -9; npm run check; git diff',
      0,
      { output: lines('a day stays', node(31), script('node check.js', 'check')) },
      'npm test: pass (exit-hidden) 31/0',
      'npm run check: unknown (exit-hidden)',
    ],
    [
      // The script of the tests may have run the other one, and that printed this.
      'npm test 2>&1 | tail -20; test -f a.js && npm run check; ls',
      0,
      { output: lines(script('node check.js', 'check'), node(31)) },
      'npm test: unknown (result-shared) 31/0',
      'npm run check: unknown (exit-hidden)',
    ],
    [
      // Nothing stands above it, and a run that broke would have said something.
      'make test 2>&1 | tail -4; bin/check.sh 2026-12',
      0,
      { output: lines('-'.repeat(70), 'Ran 12 tests in 0.011s', '', 'OK', 'nothing odd') },
      'make test: pass 12/0',
      'bin/check.sh 2026-12: unknown (script)',
    ],
    [
      'make test 2>&1 | tail -4; bin/check.sh 2026-12',
      0,
      { output: lines('no such month', '', 'Ran 12 tests in 0.011s', '', 'OK') },
      'make test: pass (result-shared) 12/0',
      'bin/check.sh 2026-12: unknown (script)',
    ],
  ],
  [
    'B7: the rounds of one check are added up, two checks never are',
    [
      'for p in a b; do npx vitest run $p; done',
      0,
      { output: vitest(3) + vitest(4) },
      'vitest run $p: pass 7/0 in 2 runs',
    ],
    [
      'npx vitest run a; npx vitest run b | tail -20',
      0,
      { output: vitest(3) + vitest(4) },
      'vitest run a: pass 3/0',
      'vitest run b: pass (exit-hidden) 4/0',
    ],
  ],
  [
    'B8: what went to /dev/null was not printed here, but jest prints beside it',
    [
      'npx vitest run > /dev/null || true',
      0,
      { output: vitest(3) },
      'vitest run: unknown (exit-hidden, output-hidden)',
    ],
    [
      'npx jest > /dev/null || true',
      0,
      { output: lines('Test Suites: 1 passed, 1 total', 'Tests:       3 passed, 3 total') },
      'jest: pass 3/0',
    ],
  ],
  [
    'B11: the tests of a script passed, and something in it goes on behind them',
    [
      'npm test | tail -40',
      0,
      { output: `${vitest(3)}bundling 12 files` },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    ['npm test | tail -40', 0, { output: vitest(3) }, 'npm test: pass (exit-hidden) 3/0'],
  ],
  [
    'C: a pass behind a filter counts only when a failure would have come through',
    [
      'npx vitest run | tail -4',
      0,
      { output: vitest(3).split('\n').slice(1).join('\n') },
      'vitest run: unknown (part-hidden) 3/0',
    ],
    ['npx vitest run | tail -6', 0, { output: vitest(3) }, 'vitest run: pass (exit-hidden) 3/0'],
    [
      'npx vitest run | grep "Tests"',
      0,
      { output: '      Tests  3 passed (3)' },
      'vitest run: unknown (part-hidden) 3/0',
    ],
    ['npx vitest run', 0, { output: vitest(3), cut: true }, 'vitest run: pass 3/0'],
    [
      'npx vitest run || true',
      0,
      { output: vitest(3), cut: true },
      'vitest run: unknown (part-hidden) 3/0',
    ],
    [
      'node --test | grep -E "^ℹ (pass|fail)"',
      0,
      { output: lines('ℹ pass 2', 'ℹ fail 0') },
      'node --test: unknown (part-hidden) 2/0',
    ],
    [
      'node --test | grep -E "^ℹ (tests|pass|fail)"',
      0,
      { output: lines('ℹ tests 2', 'ℹ pass 2', 'ℹ fail 0') },
      'node --test: unknown (tests-only) 2/0',
    ],
    // The line of those that failed is not needed: nothing is left over.
    [
      'node --test | grep -E "^ℹ (tests|pass|skipped)"',
      0,
      { output: lines('ℹ tests 3', 'ℹ pass 2', 'ℹ skipped 1') },
      'node --test: unknown (tests-only) 2/0',
    ],
    // One was skipped, or it has no end.
    [
      'node --test | grep -E "^ℹ (tests|pass|fail)"',
      0,
      { output: lines('ℹ tests 3', 'ℹ pass 2', 'ℹ fail 0') },
      'node --test: unknown (part-hidden) 2/0',
    ],
    // Each run of a script counts its own tests.
    [
      'npm test | grep -E "^ℹ (tests|pass|fail)"',
      0,
      {
        output: lines(
          ...['ℹ tests 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ tests 2', 'ℹ pass 2', 'ℹ fail 0'],
        ),
      },
      'npm test: unknown (tests-only) 3/0 in 2 runs',
    ],
    [
      'npm test | grep -E "^ℹ (tests|pass|fail)"',
      0,
      {
        output: lines(
          ...['ℹ tests 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ tests 3', 'ℹ pass 2', 'ℹ fail 0'],
        ),
      },
      'npm test: unknown (part-hidden) 3/0 in 2 runs',
    ],
    // The numbers of another run may have been cut away.
    [
      'npm test | grep -E "^ℹ (tests|pass|fail)" | tail -3',
      0,
      { output: lines('ℹ tests 2', 'ℹ pass 2', 'ℹ fail 0') },
      'npm test: unknown (part-hidden) 2/0',
    ],
    [
      'for i in 1 2 3; do node --test | grep -E "^ℹ (tests|pass|fail)"; done | tail -3',
      0,
      { output: lines('ℹ tests 2', 'ℹ pass 2', 'ℹ fail 0') },
      'node --test: unknown (part-hidden) 2/0',
    ],
    // One that failed is in the numbers, and its line may be hidden.
    [
      'node --test | grep -E "^ℹ (tests|pass)"',
      0,
      { output: lines('ℹ tests 3', 'ℹ pass 2') },
      'node --test: unknown (part-hidden) 2/0',
    ],
  ],
  [
    'D: a runner says itself that it found no test',
    [
      'go test ./... -run NONE',
      0,
      { output: 'ok  \tapp/pay\t0.3s [no tests to run]' },
      'go test ./... -run NONE: unknown (no-tests-ran)',
    ],
    ['npx vitest run', 0, { output: 'No test files found' }, 'vitest run: unknown (no-tests-ran)'],
  ],
  [
    'E: what never ran did not fail',
    [
      'cd nowhere && npx vitest run',
      1,
      { output: '(eval):cd:1: no such file or directory: nowhere' },
      'vitest run: unknown (not-started, not-reached)',
    ],
    [
      'npx tsc --noEmit && ls dist && npx vitest run; echo "exit $?"',
      0,
      { output: lines('ls: dist: No such file or directory', 'exit 1') },
      'tsc --noEmit: pass',
      'vitest run: unknown (not-started, not-reached)',
    ],
    // What stands behind `||`, in `if` or in a loop is not always meant to run.
    ['ls dist || npx vitest run', 0, { output: 'a.js' }],
    ['ls dist || npx vitest run; exit 1', 1, { output: 'a.js' }],
    ['if [ -f a ]; then npx vitest run; fi', 0, {}, 'vitest run: unknown (maybe-skipped)'],
    [
      'npm test',
      254,
      {
        output:
          'npm error code ENOENT\nnpm error enoent Could not read package.json: Error: ENOENT',
      },
      'npm test: unknown (not-started)',
    ],
    [
      'npm run typecheck',
      1,
      { output: 'npm error Missing script: "typecheck"' },
      'npm run typecheck: unknown (not-started)',
    ],
    [
      'npm test',
      127,
      { output: lines('> shop@1.0.0 test', '> vitest run', '', 'sh: vitest: command not found') },
      'npm test: unknown (program-absent)',
    ],
  ],
  [
    'F: what redaction took out may be any number of lines, and a failure that nobody can place is a doubt',
    [
      'npx vitest run | tail -9; cat .env',
      0,
      { output: SUPPRESSED },
      'vitest run: unknown (withheld)',
    ],
    [
      'cat .env notes.txt; npx vitest run',
      0,
      { output: lines(SUPPRESSED, vitest(2, 1)) },
      'vitest run: unknown (failure-shared) 2/1',
    ],
    ['cat .env; npx vitest run', 0, { output: SUPPRESSED }, 'vitest run: pass'],
    // Neither a file of secrets nor a step that was taken out holds the result of a run.
    ...['cat .env', SUPPRESSED].map(
      (step): Row => [
        `${step} && npx vitest run`,
        undefined,
        { codex: true, output: lines(SUPPRESSED, vitest(2, 1)) },
        'vitest run: fail 2/1',
      ],
    ),
    // What the shell said of the words of that file was taken out as well.
    [
      'export $(cat .env | xargs) && npm test',
      1,
      { output: SUPPRESSED },
      'npm test: unknown (failure-not-attributed) or a step',
    ],
  ],
  [
    'a shell cannot export a word that is no name, and says so',
    ...[
      '(eval):export:1: not valid in this context: a.b',
      "bash: line 1: export: `a.b': not a valid identifier",
    ].map(
      (output): Row => [
        'export $(cat .env | xargs) && npm test',
        1,
        { output },
        'npm test: unknown (not-started, not-reached)',
      ],
    ),
    ['export $(cat .env | xargs) && npm test', 1, {}, 'npm test: fail'],
    ['export A=$(cat a.txt) && npm test', 1, { output: SUPPRESSED }, 'npm test: fail'],
  ],
  [
    'a script that began has run, although it complains as a step before it would',
    [
      'mkdir dist && npm run build',
      1,
      { output: 'mkdir: dist: File exists' },
      'npm run build: unknown (not-started, not-reached)',
    ],
    [
      'mkdir dist && npm run build',
      1,
      {
        output: lines('> shop@1.0.0 build', '> mkdir dist && tsc', '', 'mkdir: dist: File exists'),
      },
      'npm run build: unknown (failure-not-attributed) or a step',
    ],
    [
      'rm a.txt && npm test --silent',
      1,
      { output: lines('rm: a.txt: No such file or directory', vitest(2, 1)) },
      'npm test --silent: fail 2/1',
    ],
  ],
  [
    'C4: cargo says itself that it could not compile, but any test can print an error',
    [
      'cargo test 2>&1 | tail -20',
      0,
      {
        output: lines(
          'error[E0425]: cannot find value `x` in this scope',
          'error: could not compile `shop` (test "api") due to 1 previous error',
        ),
      },
      'cargo test: fail',
    ],
    [
      'cargo clippy -- -D warnings 2>&1 | tail -20',
      0,
      { output: lines('error: unused variable: `x`', 'error: could not compile `shop` (lib)') },
      'cargo clippy -- -D warnings: fail',
    ],
    [
      'cargo test 2>&1 | tail -20',
      0,
      { output: lines('error: no such account', 'test pays ... ok') },
      'cargo test: unknown (exit-hidden)',
    ],
  ],
  [
    'F: below a cut in the middle nothing is missing, but for the line that was cut in two',
    [
      'cat docs/*.md; npm test 2>&1 | tail -12',
      0,
      { output: lines('# Pay', CUT, 'he end', PAGE, vitest(4)), cut: true },
      'npm test: pass (exit-hidden) 4/0',
    ],
    [
      'cat docs/*.md; npm test 2>&1 | tail -12',
      0,
      { output: lines('# Pay', CUT, 'he end', PAGE, vitest(2, 1)), cut: true },
      'npm test: fail 2/1',
    ],
    // The script may have printed more above, and that one failed.
    [
      'cat docs/*.md; npm test 2>&1 | tail -60',
      0,
      { output: lines('# Pay', CUT, 'he end', 'of a page', '', vitest(4)), cut: true },
      'npm test: unknown (result-shared) 4/0',
    ],
    [
      'cat docs/*.md; python3 -m pytest -q | tail -3',
      0,
      { output: lines('# Pay', CUT, '19 passed in 0.31s'), cut: true },
      'pytest -q: unknown (result-shared) 19/0',
    ],
    [
      'cat docs/*.md; echo "== a"; npx vitest run a | tail -20; echo "== b"; npx vitest run b | tail -20; ls',
      0,
      { output: lines('# Pay', CUT, 'he end', '== a', vitest(2, 1), '== b', vitest(4)), cut: true },
      'vitest run a: fail 2/1',
      'vitest run b: pass (exit-hidden) 4/0',
    ],
    // Nothing says where it was cut.
    [
      'cat docs/*.md; npx vitest run | tail -6',
      0,
      { output: lines('# Pay', vitest(4)), cut: true },
      'vitest run: unknown (result-shared) 4/0',
    ],
  ],
  [
    'G: a pass is proven by the end, by a result of its own, or by a line that only a pass prints',
    ['npx tsc --noEmit', 0, {}, 'tsc --noEmit: pass'],
    ['npx tsc --noEmit; ls', 0, {}, 'tsc --noEmit: unknown (exit-hidden)'],
    ['npx tsc --noEmit && echo OK; ls', 0, { output: 'OK' }, 'tsc --noEmit: pass'],
    ['npx tsc --noEmit && echo OK; ls', 0, {}, 'tsc --noEmit: fail'],
    ['npx vitest run; ls', 0, { output: vitest(3) }, 'vitest run: pass 3/0'],
    ['npm test; ls', 0, { output: vitest(3) }, 'npm test: pass (exit-hidden) 3/0'],
  ],
  [
    'B8: where the complaints of a check were thrown away, its words alone prove no pass',
    ['make check 2>/dev/null | tail -20', 0, {}, 'make check: unknown (exit-hidden)'],
    ['make check 2>&1 | tail -20', 0, {}, 'make check: pass'],
    ['make check > a.log 2>/dev/null; tail a.log', 0, {}, 'make check: unknown (exit-hidden)'],
    ['make check > a.log 2>&1; tail a.log', 0, {}, 'make check: pass'],
    [
      'npx vitest run --coverage 2>/dev/null | tail -40',
      0,
      { output: vitest(3) },
      'vitest run --coverage: unknown (part-hidden) 3/0',
    ],
    [
      'npx vitest run 2>errors.log | tail -40',
      0,
      { output: vitest(3) },
      'vitest run: unknown (part-hidden) 3/0',
    ],
    ['npx jest 2>&1 >/dev/null | tail -40', 0, { output: jest(3) }, 'jest: pass (exit-hidden) 3/0'],
  ],
  [
    'B7: a round that broke may have printed no result, so the rounds are counted',
    [
      'for i in 1 2 3; do npx vitest run; done',
      0,
      { output: lines(vitest(2), 'Error: the port is taken', vitest(2)) },
      'vitest run: unknown (part-hidden) 4/0 in 2 runs',
    ],
    // The end of a loop is the end of its last round.
    [
      'for i in 1 2 3; do npx vitest run; done',
      1,
      { output: lines(vitest(2), vitest(2), 'Error: the port is taken') },
      'vitest run: partial (exit-summary-mismatch) 4/0 in 2 runs broke by check',
    ],
    [
      'for i in 1 2 3; do npx vitest run || exit 1; done',
      0,
      { output: vitest(2) + vitest(2) + vitest(2) },
      'vitest run: pass 6/0 in 3 runs',
    ],
    // Nobody knows how many files there are.
    [
      'for f in test/*.js; do npx vitest run $f; done',
      0,
      { output: vitest(2) + vitest(2) },
      'vitest run $f: unknown (part-hidden) 4/0 in 2 runs',
    ],
    ...['{1..4}', '$(seq 4)', '$(seq 1 4)', 'a b; do for j in c d'].map(
      (words): Row => [
        `for i in ${words}; do npx vitest run; done${words.includes('do ') ? '; done' : ''}`,
        0,
        { output: vitest(1).repeat(4) },
        'vitest run: pass 4/0 in 4 runs',
      ],
    ),
    [
      'for i in 1 2; do npm test; done',
      0,
      { output: vitest(2) + vitest(2) },
      'npm test: pass (exit-hidden) 4/0 in 2 runs',
    ],
    [
      'for i in 1 2; do npm test; done',
      0,
      { output: lines(vitest(2), 'Error: the bundle is too big', vitest(2)) },
      'npm test: unknown (script-goes-on) 4/0 in 2 runs',
    ],
  ],
  [
    'C4: the words of trouble below a result belong to that run and not to the next one',
    [
      'for i in 1 2; do npx vitest run; done',
      0,
      { output: `${vitest(3)}      Tests  3 passed (3)\n     Errors  1 error\n` },
      'vitest run: fail 6/0 in 2 runs',
    ],
    [
      'npx mocha a; npx mocha b',
      1,
      { output: '  3 passing (31ms)\n  2 passing (31ms)\n  1 failing\n' },
      'mocha a: pass 3/0',
      'mocha b: fail 2/1',
    ],
    [
      'mypy a; mypy b',
      1,
      { output: 'Success: no issues found in 3 source files\nFound 2 errors in 1 file' },
      'mypy a: pass 0/0',
      'mypy b: fail 0/2',
    ],
  ],
  [
    'G: a run that broke behind its result ended with an error, although the result is good',
    [
      'npx vitest run; git status --short',
      0,
      { output: `${vitest(3)}\n⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯\nError: the dashboard does not answer\n` },
      'vitest run: fail 3/0',
    ],
    // Its own words say it, or any that stand directly below what the runner prints at its end.
    [
      'npx jest; git status --short',
      0,
      { output: `${jest(3)}Ran all test suites.\nError: the database is still open\n` },
      'jest: unknown (exit-hidden) 3/0',
    ],
    [
      'npx vitest run; git status --short',
      0,
      { output: `${vitest(3)}\nfile:///repo/shop/vitest.config.js:4\n  throw new Error('late')\n` },
      'vitest run: unknown (exit-hidden) 3/0',
    ],
    ['pytest -q', 0, { output: '3 passed in 0.31s\nFatal: nothing' }, 'pytest -q: pass 3/0'],
    // What the next step shows may hold any words.
    [
      'npx vitest run; cat notes.md',
      0,
      { output: `${vitest(3)}# Notes\nerror: it was down\n` },
      'vitest run: pass 3/0',
    ],
    [
      'pytest -q a; pytest -q b; git status --short',
      0,
      { output: '3 passed in 0.31s\nFatal Python error: Segmentation fault\n4 passed in 0.3s\n' },
      'pytest -q a: unknown (exit-hidden) 3/0',
      'pytest -q b: pass 4/0',
    ],
    // It may have broken before it had a result, and then both are in the file.
    [
      'cat last-run.log; pytest -q; git status --short',
      0,
      { output: '4 passed in 0.3s\n3 passed in 0.31s\nFatal Python error: Segmentation fault\n' },
      'pytest -q: unknown (result-shared) 3/0',
    ],
    [
      'pytest -q; cat last-run.log',
      0,
      { output: '3 passed in 0.31s\nFatal Python error: Segmentation fault\n4 passed in 0.3s\n' },
      'pytest -q: unknown (exit-hidden) 3/0',
    ],
  ],
  [
    'C1: each way in which a run can fail has to come through a filter',
    [
      'npx vitest run 2>&1 | grep -E "Tests|Test Files|FAIL|ERROR"',
      0,
      { output: ' Test Files  2 passed (2)\n      Tests  4 passed (4)' },
      'vitest run: unknown (part-hidden) 4/0',
    ],
    [
      'npx vitest run 2>&1 | grep -E "Tests|Errors|ERROR"',
      0,
      { output: '      Tests  4 passed (4)' },
      'vitest run: unknown (part-hidden) 4/0',
    ],
    [
      'npx vitest run 2>&1 | grep -E "Test|Errors|ERROR"',
      0,
      { output: ' Test Files  2 passed (2)\n      Tests  4 passed (4)' },
      'vitest run: pass (exit-hidden) 4/0',
    ],
    [
      "npm test 2>&1 | grep -E '✖|^ℹ (pass|fail)'",
      0,
      { output: 'ℹ pass 24\nℹ fail 0' },
      'npm test: pass (exit-hidden) 24/0',
    ],
    [
      'npm run lint 2>&1 | grep "✖"',
      0,
      { output: '✖ 3 problems (0 errors, 3 warnings)' },
      'npm run lint: unknown (part-hidden) 0/0',
    ],
  ],
  [
    'C1: the last lines of a runner are enough where a failure would stand among them',
    [
      'cargo test 2>&1 | tail -2',
      0,
      { output: `${CARGO}\n` },
      'cargo test: pass (exit-hidden) 12/0',
    ],
    // The list of the tests that failed says nothing of itself.
    [
      'cargo test 2>&1 | tail -2',
      0,
      { output: '    pay::adds\n' },
      'cargo test: unknown (exit-hidden)',
    ],
    [
      'npx playwright test 2>&1 | tail -2',
      0,
      { output: '\n  2 passed (1.1s)' },
      'playwright test: pass (exit-hidden) 2/0',
    ],
    [
      'npx playwright test 2>&1 | tail -3',
      0,
      { output: '\n  1 skipped\n  2 passed (1.1s)' },
      'playwright test: pass (exit-hidden) 2/0',
    ],
    [
      'npx playwright test 2>&1 | tail -2',
      0,
      { output: '    a.spec.ts:2:47 › the price is right\n  2 passed (1.1s)' },
      'playwright test: unknown (part-hidden) 2/0',
    ],
    [
      'npx playwright test 2>&1 | tail -1',
      0,
      { output: '  2 passed (1.1s)' },
      'playwright test: unknown (part-hidden) 2/0',
    ],
  ],
  [
    'F: a result below a cut says nothing where its runner tells a failure above it',
    [
      'npx playwright test; git status --short',
      0,
      { output: lines(CUT, 'half', '    a.spec.ts:2:47 › the price is right', '  2 passed (3s)') },
      'playwright test: unknown (part-hidden) 2/0',
    ],
    [
      'npx playwright test; git status --short',
      0,
      { output: lines(CUT, 'half', '  ✓  2 a.spec.ts:2:47 › the price', '', '  2 passed (3s)') },
      'playwright test: pass (exit-hidden) 2/0',
    ],
    [
      'npx jest --coverage; git status --short',
      0,
      { output: lines(CUT, 'half', '', jest(12)) },
      'jest --coverage: unknown (part-hidden) 12/0',
    ],
    [
      'npx jest; git status --short',
      0,
      { output: lines(CUT, 'half', '', jest(12)) },
      'jest: pass (exit-hidden) 12/0',
    ],
  ],
  [
    'B6: a build prints the errors of TypeScript too, so beside one they name no type check',
    ['npx tsc --noEmit', 2, { output: TSC }, 'tsc --noEmit: fail 0/1'],
    [
      'npx tsc --noEmit && node build.mjs',
      2,
      { output: TSC },
      'tsc --noEmit: unknown (failure-not-attributed) or a step',
    ],
    [
      'npx tsc --noEmit && npm run -s build',
      2,
      { output: TSC },
      'tsc --noEmit or npm run build: fail (failure-not-attributed)',
    ],
    // The line with which npm begins the build shows that the type check ended well.
    [
      'npx tsc --noEmit && npm run build',
      2,
      { output: lines(script('tsc -p .', 'build'), TSC) },
      'tsc --noEmit: pass',
      'npm run build: fail (failure-printed)',
    ],
    [
      'npx tsc --noEmit; npm run build',
      0,
      { output: lines(TSC, script('vite build', 'build')) },
      'tsc --noEmit: fail (failure-printed)',
      'npm run build: pass',
    ],
    // So does the line with which make names the target that failed.
    [
      'npx tsc --noEmit && make dist',
      2,
      { output: lines(TSC, 'make: *** [dist] Error 2') },
      'tsc --noEmit: pass broke by command',
    ],
    ['npx tsc --noEmit && make dist', 2, { output: TSC }, 'tsc --noEmit: fail 0/1'],
    [
      'npm test && make dist',
      2,
      { output: 'make: *** [fixtures] Error 2' },
      'npm test: unknown (failure-not-attributed) or a step',
    ],
  ],
  [
    'E: the text of a script shows whether something runs behind its tests that can fail unseen',
    [
      'npm test; git status --short',
      0,
      { output: lines(script('vitest run'), '', vitest(3)) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    [
      'npm test; git status --short',
      0,
      { output: lines(script('vitest run && node check.js'), '', vitest(3)) },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    [
      'npm test 2>&1 | tail -20',
      0,
      { output: lines(script('vitest run && node check.js'), '', vitest(3), 'Not sorted') },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    // These say so when they fail.
    [
      'npm test; git status --short',
      0,
      { output: lines(script('vitest run && tsc -p . && rm -r tmp'), '', vitest(3)) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    [
      'npm test; git status --short',
      0,
      { output: lines(script('vitest run && tsc -p . > types.log'), '', vitest(3)) },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    // What stands in front of the tests ended well, or they had not run.
    [
      'npm test; git status --short',
      0,
      { output: lines(script('node build.js && vitest run'), '', vitest(3)) },
      'npm test: pass (exit-hidden) 3/0',
    ],
    [
      'npm test; git status --short',
      0,
      {
        output: lines(
          script('npm run unit && npm run types'),
          script('vitest run', 'unit'),
          vitest(3),
          script('tsc -p . > types.log', 'types'),
        ),
      },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    [
      'npm test; git status --short',
      0,
      {
        output: lines(script('vitest run'), vitest(3), script('test -f dist/index.js', 'posttest')),
      },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    [
      'npm test',
      0,
      { output: lines(script('vitest run && node check.js'), '', vitest(3)) },
      'npm test: pass 3/0',
    ],
  ],
  [
    'B1: a missing line proves nothing where the record would not have shown it',
    [
      'npx tsc --noEmit > t.log || echo wrong; echo done',
      0,
      { output: 'done' },
      'tsc --noEmit: pass',
    ],
    [
      'npx tsc --noEmit > t.log || echo wrong >&2; echo done',
      0,
      { output: 'done' },
      'tsc --noEmit: pass',
    ],
    [
      '(npx tsc --noEmit > t.log || echo wrong >&2) 2>/dev/null; echo done',
      0,
      { output: 'done' },
      'tsc --noEmit: unknown (exit-hidden, output-hidden)',
    ],
    [
      'exec 2>/dev/null; npx tsc --noEmit > t.log || echo wrong >&2; echo done',
      0,
      { output: 'done' },
      'tsc --noEmit: unknown (exit-hidden, output-hidden)',
    ],
    [
      'exec > run.log; npx tsc --noEmit || echo wrong',
      0,
      { output: '' },
      'tsc --noEmit: unknown (exit-hidden, output-hidden)',
    ],
    // It stops at the sign, and in bash it takes the dash for an option.
    [
      'npx tsc --noEmit > t.log || printf "100% wrong\\n"; echo done',
      0,
      { output: '100done' },
      'tsc --noEmit: unknown (exit-hidden, output-hidden)',
    ],
    [
      'npx tsc --noEmit > t.log || printf "100%% wrong\\n"; echo done',
      0,
      { output: 'done' },
      'tsc --noEmit: pass',
    ],
    [
      'npx tsc --noEmit > t.log || printf -- "--- wrong\\n"; echo done',
      0,
      { output: 'done' },
      'tsc --noEmit: unknown (exit-hidden, output-hidden)',
    ],
    [
      'npx tsc --noEmit > t.log || printf "--- wrong\\n"; echo done',
      0,
      { output: 'done' },
      'tsc --noEmit: unknown (exit-hidden, output-hidden)',
    ],
    [
      'npx tsc --noEmit > t.log || printf "--- wrong\\n"; echo done',
      0,
      { output: '--- wrong\ndone' },
      'tsc --noEmit: fail',
    ],
  ],
  [
    'B1: a line is that of a step only where it can stand behind all that ran before',
    [
      'npm run lint --silent && echo OK; echo end',
      0,
      { output: 'src/a.js\nOK\nsrc/b.js\nOK\nend' },
      'npm run lint --silent: pass',
    ],
    [
      'npm run lint --silent && echo OK; echo end',
      0,
      { output: 'src/a.js\nOK\nsrc/b.js\n1 wrong\nend' },
      'npm run lint --silent: unknown (exit-hidden)',
    ],
    [
      'make lint && echo OK; echo end',
      0,
      { output: 'OK\nsrc/b.js\nmake: *** [lint] Error 1\nend' },
      'make lint: fail (failure-printed)',
    ],
    // Behind the shell a check goes on printing.
    [
      'npx tsc --noEmit > t.log && echo OK & npm test; wait; echo end',
      0,
      { output: 'OK\nx\nend' },
      'tsc --noEmit: unknown (background)',
      'npm test: unknown (exit-hidden)',
    ],
    [
      'npx tsc --noEmit > t.log && echo OK',
      0,
      { output: 'OK\nShell cwd was reset to /work' },
      'tsc --noEmit: pass',
    ],
    [
      'npm run lint --silent; echo "exit $?"',
      0,
      { output: 'exit 0\n1 wrong\nexit 1' },
      'npm run lint --silent: fail',
    ],
  ],
  [
    'E: the last lines of a run in several packages are those of the last one',
    [
      'npm test --workspaces 2>&1 | tail -9',
      0,
      { output: lines('✔ b (0.5ms)', node(2)) },
      'npm -r test: unknown (part-hidden) 2/0',
    ],
    [
      'npm run test -w a -w b | tail -9',
      0,
      { output: lines('✔ b (0.5ms)', node(2)) },
      'npm -w a -w b run test: unknown (part-hidden) 2/0',
    ],
    ['npm test -w a | tail -8', 0, { output: node(2) }, 'npm -w a test: pass (exit-hidden) 2/0'],
    [
      'npm test --workspaces 2>&1 | tail -90',
      0,
      { output: lines(script('node --test'), node(2), script('node --test'), node(3)) },
      'npm -r test: pass (exit-hidden) 5/0 in 2 runs',
    ],
    // It stops at the first package that failed, and says so at the end.
    [
      'pnpm -r test 2>&1 | tail -8',
      0,
      { output: node(2).replaceAll(/^/gm, 'packages/b test: ') },
      'pnpm -r test: pass (exit-hidden) 2/0',
    ],
    [
      'npm test 2>&1 | tail -12',
      0,
      { output: lines('npm error command failed', 'npm error command sh -c x', '', node(2)) },
      'npm test: partial (exit-summary-mismatch) 2/0 broke by check',
    ],
  ],
  [
    'C1: a limit that the command asks for stands in a line of its own',
    [
      'node --test --test-coverage-lines=95 | grep -E "^✖|^ℹ (tests|pass|fail|cancelled)"',
      0,
      { output: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ cancelled 0' },
      'node --test --test-coverage-lines=95: unknown (tests-only) 2/0',
    ],
    [
      'node --test --test-coverage-lines=95 | grep -E "^✖|^ℹ (tests|pass|fail|cancelled|Error)"',
      0,
      { output: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ cancelled 0' },
      'node --test --test-coverage-lines=95: pass (exit-hidden) 2/0',
    ],
  ],
  [
    'B2: an old result in a file is not that of a run that printed none',
    [
      'npx vitest run; cat last-run.log',
      0,
      { output: vitest(3) },
      'vitest run: unknown (result-shared) 3/0',
    ],
    [
      'npx vitest run; cat last-run.log',
      0,
      { output: lines(vitest(3), 'served 3 requests') },
      'vitest run: pass 3/0',
    ],
    [
      'npx vitest run >> run.log 2>&1; tail -20 run.log',
      0,
      { output: vitest(3) },
      'vitest run: unknown (result-shared) 3/0',
    ],
    [
      'npx vitest run >> run.log 2>&1; tail -20 run.log',
      0,
      { output: vitest(3) + vitest(4) },
      'vitest run: unknown (result-shared)',
    ],
    [
      'npx vitest run | tee -a run.log > /dev/null; tail -20 run.log',
      0,
      { output: vitest(3) },
      'vitest run: unknown (result-shared) 3/0',
    ],
    // Here the file was new.
    [
      'rm -f run.log; npx vitest run >> run.log 2>&1; tail -20 run.log',
      0,
      { output: vitest(3) },
      'vitest run: pass (exit-hidden) 3/0',
    ],
    [
      'date > run.log; npx vitest run >> run.log 2>&1; tail -20 run.log',
      0,
      { output: vitest(3) },
      'vitest run: pass (exit-hidden) 3/0',
    ],
    [
      'set -o noclobber; npx vitest run > run.log 2>&1; cat run.log',
      0,
      { output: `(eval):1: file exists: run.log\n${vitest(3)}` },
    ],
  ],
  [
    'B2: one of two scripts that follow each other may have printed both results',
    [
      'npm run -s test:unit 2>&1 | tail -30; npm run -s test:e2e 2>&1 | tail -30',
      0,
      { output: lines(node(1), node(2)) },
      'npm run test:unit: unknown (result-shared) 1/0',
      'npm run test:e2e: unknown (result-shared) 2/0',
    ],
    // Npm says what each of them runs.
    [
      'npm run test:unit; npm run test:e2e; echo done',
      0,
      {
        output: lines(
          script('node --test a', 'test:unit') + node(1),
          script('node --test b', 'test:e2e') + node(2),
          'done',
        ),
      },
      'npm run test:unit: pass (exit-hidden) 1/0',
      'npm run test:e2e: pass (exit-hidden) 2/0',
    ],
    // One script, so each time it prints as many.
    [
      'npm test 2>&1 | tail -30; CI=1 npm test 2>&1 | tail -30',
      0,
      { output: lines(node(1), node(2)) },
      'npm test: pass (exit-hidden) 1/0',
      'npm test: pass (exit-hidden) 2/0',
    ],
    // What the step between them prints tells the two apart.
    [
      'npm run -s test:unit | tail -30; npm run size | tail -2; npm run -s test:tz | tail -30',
      0,
      { output: lines(node(1), 'packed 3,768 of 3,800 bytes', node(2)) },
      'npm run test:unit: pass (exit-hidden) 1/0',
      'npm run test:tz: pass (exit-hidden) 2/0',
    ],
  ],
  [
    'D: a run that says it left everything out checked nothing',
    [
      'pnpm -r lint',
      0,
      { output: 'Scope: 3 of 4 projects\nNone of the selected packages has a "lint" script' },
      'pnpm -r lint: unknown (no-tests-ran)',
    ],
    [
      'python3 -m unittest; git status --short',
      0,
      { output: 'ss\n-----\nRan 2 tests in 0.000s\n\nOK (skipped=2)' },
      'unittest: unknown (no-tests-ran) 0/0',
    ],
    [
      'python3 -m unittest',
      0,
      { output: 'ss\n-----\nRan 2 tests in 0.000s\n\nOK (skipped=1)' },
      'unittest: pass 1/0',
    ],
    // Playwright says nothing then.
    [
      'npx playwright test --pass-with-no-tests',
      0,
      { output: '' },
      'playwright test --pass-with-no-tests: unknown (no-tests-ran)',
    ],
    [
      'npx playwright test --pass-with-no-tests',
      0,
      { output: '\n  2 passed (1.1s)' },
      'playwright test --pass-with-no-tests: pass 2/0',
    ],
  ],
  [
    'C4: a flaky test breaks a run that was told not to take one',
    [
      'npx playwright test --retries=1 --fail-on-flaky-tests; git status --short',
      0,
      { output: '\n  1 flaky\n    a.spec.ts:2:47 › the price\n  2 passed (1.1s)' },
      'playwright test --retries=1 --fail-on-flaky-tests: partial (exit-summary-mismatch) 2/0 broke by check',
    ],
    [
      'npx playwright test --retries=1; git status --short',
      0,
      { output: '\n  1 flaky\n    a.spec.ts:2:47 › the price\n  2 passed (1.1s)' },
      'playwright test --retries=1: pass 2/0',
    ],
  ],
  [
    'B2: a run ends with its own result, and a test of it may have printed another one above',
    ['npx vitest run', 0, { output: vitest(11, 1) + vitest(3) }, 'vitest run: pass 3/0'],
    [
      'npx vitest run; git status --short',
      0,
      { output: vitest(11, 1) + vitest(3) },
      'vitest run: pass 3/0',
    ],
    ['npx vitest run', 1, { output: vitest(11) + vitest(3, 1) }, 'vitest run: fail 3/1'],
    ['node --test', 0, { output: lines(node(1, 1), node(2)) }, 'node --test: pass 2/0'],
    // In a loop each round has one, and a script may start its runner twice.
    [
      'for i in 1 2; do npx vitest run; done',
      0,
      { output: vitest(11, 1) + vitest(3) },
      'vitest run: fail 14/1 in 2 runs',
    ],
    ['npm test', 1, { output: vitest(11, 1) + vitest(3) }, 'npm test: fail 14/1 in 2 runs'],
  ],
  [
    'B3: the words of a failure are those of the check that printed one',
    [
      'npx vitest run a; node x.mjs; npx vitest run b',
      0,
      { output: lines('AssertionError: expected -1 to be 3', vitest(1, 1), 'x', vitest(2)) },
      'vitest run a: fail 1/1',
      'vitest run b: pass 2/0',
    ],
    [
      'npx vitest run a; npx vitest run b; node x.mjs',
      0,
      { output: lines(vitest(2), ' FAIL  b > adds', 'AssertionError: no', vitest(1, 1), 'x') },
      'vitest run a: pass 2/0',
      'vitest run b: fail 1/1',
    ],
    // Without one they may be those of a check that broke, and then a result is not its own.
    [
      'npx vitest run a; node x.mjs; npx vitest run b',
      0,
      { output: lines('AssertionError: expected -1 to be 3', vitest(1), 'x', vitest(2)) },
      'vitest run a: unknown (result-shared) 1/0',
      'vitest run b: pass (result-shared) 2/0',
    ],
  ],
  [
    'B2: checks that printed their results with different runners have one each, in their order',
    [
      'npm test; npx playwright test',
      0,
      { output: lines(script('node --test'), node(4, 3), '', '  5 passed (1.7s)') },
      'npm test: fail 4/3',
      'playwright test: pass 5/0',
    ],
    [
      'npm test; npx vitest run',
      0,
      { output: lines(node(4, 3), vitest(5)) },
      'npm test: fail 4/3',
      'vitest run: pass 5/0',
    ],
    [
      '(cd api && npm test) && (cd web && npm test)',
      1,
      { output: lines(script('node --test'), node(4), script('vitest run'), vitest(2, 1)) },
      'npm test: pass 4/0',
      'npm test: fail 2/1',
    ],
    // What stands behind the first result stands before the line with which npm begins the next one.
    [
      '(cd api && npm test); (cd web && npm test)',
      0,
      {
        output: lines(
          script('node --test && node check.js') + node(4),
          'Not sorted',
          script('vitest run'),
          vitest(2),
        ),
      },
      'npm test: unknown (script-goes-on) 4/0',
      'npm test: pass 2/0',
    ],
    // One script may have started both runners, and the other one none.
    [
      'npm run -s test:unit; npm run -s test:e2e; echo done',
      0,
      { output: lines(node(4), '', '  5 passed (1.7s)', 'done') },
      'npm run test:unit: unknown (result-shared) 5/0',
      'npm run test:e2e: unknown (result-shared) 5/0',
    ],
    // Its text says that it started both.
    [
      'npm test; npx vitest run; git status --short',
      0,
      { output: lines(script('node --test && vitest run'), node(4), vitest(2)) },
      'npm test: unknown (result-shared) 2/0',
      'vitest run: unknown (result-shared) 2/0',
    ],
    [
      'npm test; npx vitest run; git status --short',
      0,
      { output: lines(script('vitest run a && vitest run b'), vitest(4), vitest(2)) },
      'npm test: unknown (result-shared)',
      'vitest run: unknown (result-shared)',
    ],
    // As many results as checks, or nobody knows whose they are.
    [
      'npm test; npm test --prefix web',
      0,
      { output: lines(node(4), vitest(2), '', '  5 passed (1.7s)') },
      'npm test: unknown (result-shared) 2/0',
      'npm test: pass (result-shared) 2/0',
    ],
    [
      'npm test; npx playwright test; git status --short',
      0,
      { output: lines(node(4), vitest(2), '', '  5 passed (1.7s)') },
      'npm test: unknown (result-shared)',
      'playwright test: unknown (result-shared)',
    ],
  ],
  [
    'B3: the line with which npm begins a script shows that the step before it ended well',
    [
      'docker compose up -d && npm test',
      1,
      { output: script('node --test') + node(23, 1) },
      'npm test: fail 23/1',
    ],
    [
      'docker logs web && npm test --silent',
      1,
      { output: node(23, 1) },
      'npm test --silent: unknown (failure-not-attributed) 23/1 or a step',
    ],
    [
      'node edit.mjs && npm test 2>&1 | tail -60; git diff src/a.js',
      0,
      { output: `${script('node --test')}${node(1)}\ndiff --git a/src/a.js b/src/a.js\n+a` },
      'npm test: pass (exit-hidden) 1/0',
    ],
  ],
  [
    'B2: a check whose filter hides every result printed none of those that stand there',
    [
      'pytest -q 2>&1 | tail -3; pytest -q 2>&1 | grep "^FAILED"',
      0,
      { output: '37 passed in 0.31s' },
      'pytest -q: pass (exit-hidden) 37/0',
      'pytest -q: unknown (exit-hidden)',
    ],
    [
      "npm run test:tz | grep '✖'; npm test | grep -E '^ℹ (tests|pass|fail)'",
      0,
      { output: '✖ a day (1ms)\nℹ tests 36\nℹ pass 36\nℹ fail 0' },
      'npm run test:tz: unknown (exit-hidden)',
      'npm test: unknown (tests-only) 36/0',
    ],
    // The lines around those that fit may be the result, and so may a line with this number.
    [
      'pytest -q 2>&1 | tail -3; pytest -q 2>&1 | grep -A 3 "^FAILED"',
      0,
      { output: '37 passed in 0.31s' },
      'pytest -q: unknown (result-shared) 37/0',
      'pytest -q: unknown (result-shared) 37/0',
    ],
    [
      'pytest -q 2>&1 | tail -3; pytest -q 2>&1 | grep "37 "',
      0,
      { output: '37 passed in 0.31s' },
      'pytest -q: unknown (result-shared) 37/0',
      'pytest -q: unknown (result-shared) 37/0',
    ],
  ],
  [
    'B3: a printed failure beside a file of code is that of the check, also where a pass may be cut',
    [
      'python3 -m unittest 2>&1 | head -5; cat a.py',
      0,
      { output: '.F.\nRan 3 tests in 0.1s\n\nFAILED (failures=1)\nimport json' },
      'unittest: fail 2/1',
    ],
    [
      'npx vitest run 2>&1 | grep -A9 FAIL; git diff',
      0,
      { output: lines(' FAIL  a > b', 'AssertionError: no', vitest(2, 1), 'diff --git a/a.ts') },
      'vitest run: fail 2/1',
    ],
    [
      'python3 -m unittest 2>&1 | head -5; cat last-run.log',
      0,
      { output: '...\nRan 3 tests in 0.1s\n\nFAILED (failures=1)\nserved' },
      'unittest: unknown (result-shared) 2/1',
    ],
    // A sample in a file stands below what the filter lets through.
    [
      'python3 -m unittest 2>&1 | head -2; cat README.md',
      0,
      { output: '...\n-----\n# When it fails\nRan 3 tests in 0.1s\n\nFAILED (failures=1)' },
      'unittest: unknown (result-shared) 2/1',
    ],
    [
      'npx vitest run 2>&1 | grep -A9 FAIL; cat README.md',
      0,
      { output: `# When it does not pass\n${vitest(2, 1)}` },
      'vitest run: unknown (result-shared) 2/1',
    ],
    [
      'python3 -m unittest 2>&1 | head -5; sh check.sh; cat a.py',
      0,
      { output: '...\nRan 3 tests in 0.1s\n\nFAILED (failures=1)\nimport json' },
      'unittest: unknown (result-shared) 2/1',
      'sh check.sh: unknown (exit-hidden)',
    ],
    [
      'python3 -m unittest 2>&1 | head -5; cat a.py',
      0,
      { output: '...\nRan 3 tests in 0.1s\n\nOK\nimport json' },
      'unittest: unknown (result-shared) 3/0',
    ],
  ],
  [
    'B4: a sed that only takes the colours out of the lines leaves every line there',
    [
      "npx vitest run 2>&1 | sed -E 's/\\x1b\\[[0-9;]*m//g' | tail -20",
      0,
      { output: vitest(3) },
      'vitest run: pass (exit-hidden) 3/0',
    ],
    [
      "npx vitest run 2>&1 | sed -E 's/failed/passed/g' | tail -20",
      0,
      { output: vitest(3) },
      'vitest run: unknown (part-hidden) 3/0',
    ],
  ],
  [
    'B3: the message of a commit is no word of a check',
    [
      'npm test 2>&1 | tail -5; git log --oneline -3',
      0,
      { output: lines(node(3), '1a2b3c4 Repair 2 failed tests', '9f8e7d6 (HEAD) Fix error') },
      'npm test: pass (exit-hidden) 3/0',
    ],
    [
      'npm test 2>&1 | tail -5; git log --oneline -3',
      0,
      { output: lines(node(3), 'Repair 2 failed tests') },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    // Without Git in the command such a line is one of the script.
    [
      'npm test 2>&1 | tail -5; date',
      0,
      { output: lines(node(3), '1a2b3c4 Repair 2 failed tests') },
      'npm test: unknown (script-goes-on) 3/0',
    ],
  ],
  [
    'B6: what stands directly below a result of one line, or below that of a second runner, counts',
    [
      'npm test; echo done',
      0,
      {
        output: lines(
          script('vitest run && tsc -p .'),
          '      Tests  3 passed (3)',
          "src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.",
          'done',
        ),
      },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    [
      'cat last-run.log; npx playwright test',
      1,
      { output: 'served on 3000\n  3 passed (1.7s)\nError: Test server closed' },
      'playwright test: fail',
    ],
    [
      'npm test; echo done',
      0,
      { output: lines(vitest(3), 'no tests ran in 0.01s', 'done') },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    [
      'npm test; echo done',
      0,
      { output: lines(vitest(3), 'FAILED a.py::b - assert 1 == 2', '9 passed in 0.31s', 'done') },
      'npm test: unknown (script-goes-on) 3/0',
    ],
    [
      'npm test; echo done',
      0,
      { output: lines(vitest(3), '9 passed in 0.31s', 'done') },
      'npm test: pass (exit-hidden) 3/0',
    ],
  ],
  [
    'B3: a check that may have been left out gets no result that a file or another check may show',
    [
      'test -f x && npx vitest run; cat last-run.log',
      0,
      { output: lines(vitest(3), 'served on 3000') },
      'vitest run: unknown (result-shared) 3/0',
    ],
    [
      'test -f x && npx vitest run; sh check.sh',
      0,
      { output: vitest(3) },
      'vitest run: unknown (result-shared) 3/0',
      'sh check.sh: unknown (script)',
    ],
    // A program that no table knows, and a file of code that is named after a check, print none.
    ['test -f x && npx vitest run; node b.mjs', 0, { output: vitest(3) }, 'vitest run: pass 3/0'],
    [
      'npm test; node scripts/check.js',
      0,
      { output: lines('all good', vitest(3)) },
      'npm test: pass (exit-hidden) 3/0',
      'node scripts/check.js: unknown (script)',
    ],
  ],
  [
    'C4: a limit that was missed is that of nobody where several checks may have missed it',
    [
      'pytest --cov=a --cov-fail-under=80 | tail -5; pytest --cov=b --cov-fail-under=80 | tail -5',
      0,
      {
        output: lines(
          'FAIL Required test coverage of 80% not reached. Total coverage: 71.20%',
          '12 passed in 0.31s',
          'Required test coverage of 80% reached. Total coverage: 91.20%',
          '10 passed in 0.31s',
        ),
      },
      'pytest --cov=a --cov-fail-under=80: unknown (failure-shared)',
      'pytest --cov=b --cov-fail-under=80: unknown (failure-shared)',
    ],
    [
      'pytest -q 2>&1 | grep -E "passed|failed"',
      0,
      { output: '12 passed in 0.31s' },
      'pytest -q: unknown (part-hidden) 12/0',
    ],
  ],
  [
    'G: a make that was killed says nothing itself, and bash says it instead',
    [
      'make test; echo done',
      0,
      { output: 'working\nbash: line 1: 71345 Killed: 9               make test\ndone' },
      'make test: unknown (interrupted)',
    ],
    // That of a program in a recipe is told by make, or make was told to go on.
    [
      'make test; echo done',
      0,
      { output: 'run.sh: line 2: 71345 Killed: 9               node serve.mjs\ndone' },
      'make test: pass',
    ],
  ],
  [
    'a result that went into a file stands where the step ran that shows it',
    [
      'npx vitest run a > a.log 2>&1; npx vitest run b; cat a.log',
      0,
      { output: vitest(11, 1) + vitest(12) },
      'vitest run a: pass (exit-hidden) 12/0',
      'vitest run b: fail 11/1',
    ],
    [
      'A=$(npx vitest run a 2>&1); npx vitest run b; echo "$A"',
      0,
      { output: vitest(11, 1) + vitest(12) },
      'vitest run a: pass (exit-hidden) 12/0',
      'vitest run b: fail 11/1',
    ],
    [
      'npx vitest run a > a.log 2>&1; npx vitest run b > b.log 2>&1; cat b.log a.log',
      0,
      { output: vitest(11, 1) + vitest(12) },
      'vitest run a: pass (exit-hidden) 12/0',
      'vitest run b: fail 11/1',
    ],
    [
      'LOG=out.log; npm test > "$LOG" 2>&1; tail -20 "$LOG"; rm "$LOG"; npx vitest run b',
      0,
      { output: script('vitest run') + vitest(11, 1) + vitest(12) },
      'npm test: fail 11/1',
      'vitest run b: pass 12/0',
    ],
    // That line is the place where `cat` ran, and the first check ran before all others.
    [
      'npx vitest run a > a.log 2>&1; echo ===; npx eslint . && npx vitest run b; cat a.log',
      0,
      { output: `===\n${vitest(11, 1)}${vitest(12)}` },
      'vitest run a: pass (exit-hidden) 12/0',
      'eslint .: pass',
      'vitest run b: fail 11/1',
    ],
    // Where it ran it showed nothing.
    [
      'npx vitest run a > a.log 2>&1; npx vitest run b; echo ===; cat a.log',
      0,
      { output: `${vitest(12)}===\n` },
      'vitest run a: unknown (exit-hidden)',
      'vitest run b: pass 12/0',
    ],
    // What the first one printed is gone.
    [
      'A=$(npx vitest run a 2>&1); A=$(npx vitest run b 2>&1); echo "$A"',
      0,
      { output: vitest(12) },
      'vitest run a: unknown (result-shared) 12/0',
      'vitest run b: unknown (result-shared) 12/0',
    ],
  ],
  [
    'a file of a check that may not have run holds the result of an earlier run',
    [
      'npm run typecheck > /dev/null 2>&1 && npm test > a.log 2>&1; tail -5 a.log',
      0,
      { output: vitest(2) },
      'npm run typecheck: unknown (exit-hidden, output-hidden)',
      'npm test: unknown (result-shared) 2/0',
    ],
    [
      'test -d web && npx vitest run > a.log 2>&1; cat a.log',
      0,
      { output: vitest(2) },
      'vitest run: unknown (result-shared) 2/0',
    ],
    [
      'cd web && npx vitest run > a.log 2>&1; cat a.log',
      0,
      { output: `(eval):cd:1: no such file or directory: web\n${vitest(2)}` },
      'vitest run: unknown (not-started, not-reached)',
    ],
    [
      'cd web && npx vitest run > a.log 2>&1; cat a.log',
      0,
      { output: vitest(2) },
      'vitest run: pass (exit-hidden) 2/0',
    ],
  ],
  [
    'of a check that ran again only until it passed the last run counts',
    [
      'for i in 1 2 3; do npm test && break; echo "attempt $i failed"; done',
      0,
      {
        output: lines(
          script('vitest run') + vitest(11, 1),
          'attempt 1 failed',
          script('vitest run') + vitest(12),
        ),
      },
      'npm test: pass (exit-hidden) 12/0',
    ],
    [
      'for i in 1 2; do npm test && break; echo "attempt $i failed"; done',
      0,
      {
        output: lines(
          ...[script('vitest run') + vitest(11, 1), 'attempt 1 failed'],
          ...[script('vitest run') + vitest(11, 1), 'attempt 2 failed'],
        ),
      },
      'npm test: fail 11/1',
    ],
    // Here each round counts.
    [
      'for i in 1 2; do npm test || echo "round $i failed"; done',
      0,
      {
        output: lines(
          ...[script('vitest run') + vitest(11, 1), 'round 1 failed'],
          script('vitest run') + vitest(12),
        ),
      },
      'npm test: fail 23/1 in 2 runs',
    ],
  ],
  [
    'words of a failure that two checks print say nothing of either',
    [
      'npx tsc --noEmit > types.log 2>&1; npm run build; cat types.log',
      0,
      { output: lines(script('node build.js', 'build'), 'wrote dist/x', TSC) },
      'tsc --noEmit: unknown (failure-shared)',
      'npm run build: unknown (failure-shared)',
    ],
    [
      'npx tsc --noEmit; go vet ./... && git status --short',
      128,
      { output: lines(TSC, 'fatal: not a git repository: .git') },
      'tsc --noEmit: fail 0/1',
      'go vet ./...: unknown (failure-not-attributed) or a step',
    ],
    [
      'npx tsc --noEmit; npm run build && cp dist/x out',
      1,
      {
        output: lines(
          TSC,
          script('node build.js', 'build'),
          'cp: dist/x: No such file or directory',
        ),
      },
      'tsc --noEmit: fail (failure-printed)',
      'npm run build: pass',
    ],
  ],
  [
    'a run that had nothing to check is no failure and no pass',
    [
      'pytest',
      5,
      { output: lines('collected 0 items', '', '=========== no tests ran in 0.00s ===========') },
      'pytest: unknown (no-tests-ran)',
    ],
    // One that was ended from outside is told so, whatever it printed.
    [
      'go test ./...',
      137,
      { output: '?   \tshop/end\t[no test files]' },
      'go test ./...: unknown (interrupted)',
    ],
    [
      'npm test && cat a.txt',
      0,
      { output: lines(script('vitest run'), '      Tests  1 skipped (1)', 'hello') },
      'npm test: unknown (no-tests-ran) 0/0',
    ],
    [
      'ruff check . --fix; git diff --stat',
      0,
      {
        output: lines(
          'warning: No Python files found under the given path(s)',
          'All checks passed!',
        ),
      },
      'ruff check . --fix: unknown (no-tests-ran)',
    ],
  ],
  [
    'the sum of Biome is not that of tsc',
    [
      'npx biome check src && npx tsc --noEmit',
      1,
      { output: lines('Checked 1 file in 5ms. No fixes applied.', 'Found 2 errors.') },
      'biome check src: fail 0/2',
    ],
    [
      'npm run lint 2>&1 | tail -5; npm run typecheck 2>&1 | tail -5',
      0,
      { output: 'Found 1 error in src/a.ts:1' },
      'npm run lint: unknown (exit-hidden)',
      'npm run typecheck: fail 0/1',
    ],
  ],
  [
    'a script that hides the end of its checks ends well whatever became of them',
    [
      'npm run ci',
      0,
      {
        output: lines(
          script('npm run lint; npm test', 'ci') + script('eslint .', 'lint'),
          '✖ 1 problem (1 error, 0 warnings)',
          script('vitest run') + vitest(2),
        ),
      },
      'npm run ci: unknown (exit-hidden) 2/0',
    ],
    [
      'npm test',
      0,
      { output: script('vitest run --coverage || true') + vitest(2) + LIMIT },
      'npm test: partial (exit-summary-mismatch) 2/0 broke by check',
    ],
    // The script that it runs hides it.
    [
      'npm run ci',
      0,
      {
        output:
          script('npm test', 'ci') +
          script('vitest run --coverage | tee a.log') +
          vitest(2) +
          LIMIT,
      },
      'npm run ci: unknown (script-goes-on) 2/0',
    ],
    // And so may a recipe, which make prints before it runs it.
    [
      'make test',
      0,
      {
        output: lines(
          'cargo build; pytest -q',
          'error[E0425]: cannot find value `x` in this scope',
          'error: could not compile `shop` (lib) due to 1 previous error',
          '2 passed in 0.01s',
        ),
      },
      'make test: unknown (exit-hidden) 2/0',
    ],
    [
      'make lint',
      0,
      { output: lines('ruff check . || true', 'Found 1 error.') },
      'make lint: fail (exit-masked) 0/1',
    ],
    // Make was told not to print it, and then only the words of the failure are there.
    [
      'make test',
      0,
      { output: lines('✖ 1 problem (1 error, 0 warnings)', '2 passed in 0.01s') },
      'make test: unknown (exit-hidden) 2/0',
    ],
    [
      'make typecheck 2>&1 | tail -5',
      0,
      { output: lines('mypy src || true', 'Found 1 error in 1 file (checked 3 source files)') },
      'make typecheck: fail 0/1',
    ],
    [
      'make test',
      0,
      {
        output: lines(
          'FAIL Required test coverage of 80% not reached. Total coverage: 70.00%',
          '2 passed in 0.02s',
          'make: [test] Error 1 (ignored)',
        ),
      },
      'make test: partial (exit-summary-mismatch) 2/0 broke by check',
    ],
    [
      'make test',
      0,
      { output: lines('2 passed in 0.02s', 'make: [test] Error 1 (ignored)') },
      'make test: partial (exit-summary-mismatch) 2/0 broke by check',
    ],
  ],
  [
    'a later step of a script can break in words of its own',
    ...(
      [
        ['eslint .', 'Oops! Something went wrong! :('],
        ['golangci-lint run', '1 issues:'],
        // Biome says at its end what it looked at.
        ['biome check src', '  × Biome exited because the configuration resulted in errors.'],
      ] as const
    ).map(
      ([step, words]): Row => [
        'npm test; git status --short',
        0,
        { output: lines(script(`vitest run && ${step}`) + vitest(2), words) },
        'npm test: unknown (script-goes-on) 2/0',
      ],
    ),
    [
      'npm test; git status --short',
      0,
      {
        output: lines(
          script('vitest run && biome check src') + vitest(2),
          'Checked 3 files in 5ms. No fixes applied.',
        ),
      },
      'npm test: pass (exit-hidden) 2/0',
    ],
    // With nothing behind it all that stands there is its own.
    [
      'npm test 2>&1 | cat',
      0,
      { output: script('vitest run && golangci-lint run') + vitest(2) },
      'npm test: pass (exit-hidden) 2/0',
    ],
  ],
  [
    'a check that was ended from outside did not fail, and the output may say so without a number',
    [
      'npm test && echo "ok" || echo "tests failed"',
      0,
      { output: lines(script('vitest run'), 'Killed: 9', 'tests failed') },
      'npm test: unknown (interrupted)',
    ],
    [
      '{ npm test; echo "status $?"; } 2>&1 | tail -12',
      0,
      { output: lines(script('vitest run'), 'Killed: 9', 'status 137') },
      'npm test: unknown (interrupted)',
    ],
    [
      'npm test; git status --short',
      0,
      {
        output: lines(
          script('vitest run && eslint .') + vitest(2),
          'sh: line 1: 59240 Killed: 9               eslint .',
        ),
      },
      'npm test: unknown (interrupted) 2/0',
    ],
    [
      'npm test || true',
      0,
      { output: lines(script('vitest run'), 'npm error signal SIGTERM') },
      'npm test: unknown (interrupted)',
    ],
    ['make test', 2, { output: 'make: *** [test] Killed: 9' }, 'make test: unknown (interrupted)'],
    [
      'timeout 60 make test; echo done',
      0,
      { output: lines('make: *** [test] Terminated: 15', 'done') },
      'make test: unknown (timed-out)',
    ],
    // A test of the project may print that word. Its run came to its result.
    [
      'npx vitest run 2>&1 | tail -20; git status --short',
      0,
      { output: lines('Killed: 9', vitest(2)) },
      'vitest run: pass (exit-hidden) 2/0',
    ],
    // That was the server.
    [
      'node server.js & npm test; kill $!; wait',
      0,
      {
        output: lines(
          script('vitest run') + vitest(2),
          '/bin/bash: line 1: 1234 Terminated: 15          node server.js',
        ),
      },
      'npm test: pass (exit-hidden) 2/0',
    ],
  ],
  [
    'pytest says above its numbers that it did not come to its end',
    ...[
      '!!!!!!!!!!!!!!!!!! _pytest.outcomes.Exit: the database is gone !!!!!!!!!!!!!!!!!!',
      '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! KeyboardInterrupt !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
      'INTERNALERROR> KeyError: 1',
    ].map(
      (line): Row => [
        'pytest -q 2>&1 | tail -3; git status --short',
        0,
        { output: lines('', line, '2 passed in 0.01s') },
        'pytest -q: unknown (exit-hidden) 2/0',
      ],
    ),
    // Of two runs it is the one below.
    [
      'pytest a 2>&1 | tail -3; pytest b 2>&1 | tail -3',
      0,
      { output: lines('2 passed in 0.01s', 'INTERNALERROR> KeyError: 1', '', '3 passed in 0.01s') },
      'pytest a: pass (exit-hidden) 2/0',
      'pytest b: unknown (exit-hidden) 3/0',
    ],
  ],
  [
    'cargo compiles all tests before it runs one, so an error above its result is of another run',
    [
      'cargo clippy -- -D warnings 2>&1 | tail -3; cargo test 2>&1 | tail -4',
      0,
      {
        output: lines(
          'error: could not compile `shop` (lib) due to 1 previous error',
          'running 0 tests',
          '',
          'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
        ),
      },
      'cargo clippy -- -D warnings: fail (failure-printed)',
      'cargo test: unknown (no-tests-ran) 0/0',
    ],
    // A program that crashed left no result, and the next one still ran.
    [
      'cargo test --no-fail-fast 2>&1 | tail -20',
      0,
      { output: lines('error: test failed, to rerun pass `--lib`', CARGO) },
      'cargo test --no-fail-fast: fail 12/0',
    ],
    [
      'cargo clippy; cargo test --no-fail-fast 2>&1 | tail -20',
      0,
      { output: lines('error: test failed, to rerun pass `--lib`', CARGO) },
      'cargo clippy: unknown (exit-hidden)',
      'cargo test --no-fail-fast: fail 12/0',
    ],
    [
      'cargo clippy 2>&1 | tail -1; cargo test 2>&1 | tail -20',
      0,
      {
        output: lines(
          'error: could not compile `shop` (lib) due to 1 previous error',
          CARGO,
          'error: test failed, to rerun pass `--lib`',
        ),
      },
      'cargo clippy: fail (failure-printed)',
      'cargo test: fail 12/0',
    ],
    // Here it is an earlier round of the same check.
    [
      'for i in 1 2; do cargo test; done',
      0,
      { output: lines('error: could not compile `shop` (lib) due to 1 previous error', CARGO) },
      'cargo test: fail 12/0',
    ],
  ],
  [
    'a hook that failed is in none of the numbers of node:test, which names it below them',
    [
      "node --test 'test/*.test.js' 2>&1 | tail -40",
      0,
      {
        output: lines(
          '✖ shop (0.7ms)',
          node(2),
          '✖ failing tests:',
          '',
          'test at test/a.test.js:2:1',
          '✖ shop (0.7ms)',
        ),
      },
      "node --test 'test/*.test.js': fail 2/0",
    ],
    // One that is still to do is listed there too, and the run ends well.
    [
      'node --test',
      0,
      {
        output: lines(
          node(1),
          '✖ failing tests:',
          '',
          'test at a.test.js:2:1',
          '⚠ adds (0.5ms) # TODO',
        ),
      },
      'node --test: pass 1/0',
    ],
    [
      'node --test --test-reporter=tap 2>&1 | tail -60',
      0,
      {
        output: lines(
          'not ok 1 - shop',
          "  failureType: 'hookFailed'",
          '# tests 1',
          '# pass 1',
          '# fail 0',
          '# cancelled 0',
        ),
      },
      'node --test --test-reporter=tap: fail 1/0',
    ],
    [
      'node --test 2>/dev/null; git status --short',
      0,
      { output: node(2) },
      'node --test: pass 2/0',
    ],
    [
      'node --test 2>/dev/null | tail -8',
      0,
      { output: node(2) },
      'node --test: pass (exit-hidden) 2/0',
    ],
  ],
  [
    'the lines of one run tell its result also where others ran behind it',
    [
      'npx vitest run 2>&1 | tail -5 && git add -A && git commit -m "Change the price"',
      0,
      { output: lines(vitest(2), '[main 1ccc95b] Change the price') },
      'vitest run: pass (exit-hidden) 2/0',
    ],
    [
      'npx vitest run 2>&1 | tail -5 && git add -A && git commit -m "Change the price"',
      0,
      { output: lines(vitest(1, 1), '[main 1ccc95b] Change the price') },
      'vitest run: fail 1/1',
    ],
    [
      'npm test 2>&1 | tail -5; git push',
      0,
      { output: lines(vitest(2), 'To github.com:shop/shop.git') },
      'npm test: pass (exit-hidden) 2/0',
    ],
    // A run that broke has other lines on top, and what stands below is that of a hook.
    [
      'npx vitest run 2>&1 | tail -5 && git commit -m "Change the price"',
      0,
      { output: lines('  at async file:///shop/cli.js:7:1', vitest(2)) },
      'vitest run: unknown (result-shared) 2/0',
    ],
    [
      'npm test 2>&1 | tail -5; git push',
      0,
      { output: lines(...['the', 'work', 'of', 'another', 'script'], vitest(2)) },
      'npm test: unknown (result-shared) 2/0',
    ],
    [
      'npx vitest run 2>/dev/null | tail -5 && git commit -m "Change the price"',
      0,
      { output: vitest(2) },
      'vitest run: unknown (result-shared) 2/0',
    ],
    [
      'npx jest a 2>&1 | tail -6; npx jest b 2>&1 | tail -6',
      0,
      { output: jest(2) + jest(3) },
      'jest a: pass (exit-hidden) 2/0',
      'jest b: pass (exit-hidden) 3/0',
    ],
    // The line about the files of the first one was cut away.
    [
      'npx vitest run a 2>&1 | tail -4; npx vitest run b 2>&1 | tail -5',
      0,
      { output: vitest(2).split('\n').slice(1).join('\n') + vitest(3) },
      'vitest run a: unknown (part-hidden) 2/0',
      'vitest run b: pass (exit-hidden) 3/0',
    ],
    [
      'cargo test 2>&1 | tail -3 && git commit -m "Change the price"',
      0,
      { output: lines('running 12 tests', '', CARGO) },
      'cargo test: unknown (result-shared) 12/0',
    ],
    [
      'npx eslint src 2>&1 | tail -5',
      0,
      {
        output: lines(
          '/repo/shop/src/a.ts',
          "  3:7  warning  'x' is never used",
          '',
          '✖ 1 problem (0 errors, 1 warning)',
          '',
        ),
      },
      'eslint src: pass (exit-hidden) 0/0',
    ],
  ],
  [
    'small rules, each of which decides an answer',
    // Of several rounds one may have been cut away.
    [
      'for i in 1 2 3; do npx jest 2>&1 | tail -5; done',
      0,
      { output: jest(2) + jest(2) + jest(2) },
      'jest: unknown (part-hidden) 6/0 in 3 runs',
    ],
    // What a script runs in a script of a script may fail unseen.
    [
      'npm test; git status --short',
      0,
      {
        output:
          script('npm run a') +
          script('npm run b', 'a') +
          script('vitest run && node check.js', 'b') +
          vitest(2),
      },
      'npm test: unknown (script-goes-on) 2/0',
    ],
    // Its complaints were thrown away there.
    [
      'npm test; git status --short',
      0,
      { output: script('vitest run && eslint . 2>/dev/null') + vitest(2) },
      'npm test: unknown (script-goes-on) 2/0',
    ],
    // Two that run at the same time print in any order.
    [
      'npx vitest run a & npx vitest run b & wait',
      0,
      { output: vitest(2) + vitest(3) },
      'vitest run a: unknown (result-shared)',
      'vitest run b: unknown (result-shared)',
    ],
    // Jest prints its result where others complain, so nothing of it is missing.
    [
      'npx jest 2>a.log; tail -20 a.log; ls',
      0,
      { output: `${lines(...Array.from({ length: 20 }, () => 'PASS a.test.js'))}\n${jest(2)}` },
      'jest: pass (exit-hidden) 2/0',
    ],
    [
      'npm test > /dev/null 2>a.log; tail -20 a.log; ls',
      0,
      { output: `${lines(...Array.from({ length: 20 }, () => 'PASS a.test.js'))}\n${jest(2)}` },
      'npm test: pass (exit-hidden) 2/0',
    ],
    // Claude Code adds a line below all that the command printed.
    [
      'cd /tmp/shop && npm test; echo "exit $?"',
      0,
      { output: lines(vitest(2), 'exit 1', 'Shell cwd was reset to /repo/shop') },
      'npm test: partial (exit-summary-mismatch) 2/0 broke by check',
    ],
    // The last step prints its line before the one that still runs beside it.
    [
      'npm test & npm run lint; echo "lint ended with $?"',
      0,
      { output: lines('lint ended with 1', vitest(2)) },
      'npm test: pass (exit-hidden) 2/0',
      'npm run lint: fail',
    ],
    // And in a loop before the next round.
    [
      'for p in a b; do npm run lint || echo "bad"; done',
      0,
      { output: lines('bad', 'some words') },
      'npm run lint: fail',
    ],
  ],
  [
    'what a script file holds is not printed, so it may go on unseen behind good numbers',
    [
      'sh scripts/check.sh 2>&1 | tail -30',
      0,
      { output: lines(vitest(3), 'Checked 4 files in 9ms. No fixes applied.') },
      'sh scripts/check.sh: unknown (script-goes-on) 3/0',
    ],
    ['sh scripts/check.sh', 0, { output: vitest(3) }, 'sh scripts/check.sh: pass 3/0'],
    ['npm test 2>&1 | tail -5', 0, { output: vitest(3) }, 'npm test: pass (exit-hidden) 3/0'],
    // The number that is printed last is its own, although a file above holds the same words.
    [
      'cat lib.sh; sh scripts/check.sh; echo "exit $?"',
      0,
      { output: lines('die() {', '  exit 1', '}', vitest(3), 'exit 0') },
      'sh scripts/check.sh: pass 3/0',
    ],
    // This one may not have been printed at all.
    [
      'cat lib.sh; sh scripts/check.sh && echo "exit $?"; true',
      0,
      { output: lines('die() {', '  exit 1', '}', vitest(3)) },
      'sh scripts/check.sh: unknown (script-goes-on) 3/0',
    ],
  ],
  [
    'one that says that it had nothing to check, or did not begin, did not fail',
    [
      'npx eslint src',
      2,
      {
        output: lines(
          'Oops! Something went wrong! :(',
          "No files matching the pattern 'src' were found.",
          'Please check for typing mistakes in the pattern.',
        ),
      },
      'eslint src: unknown (no-tests-ran)',
    ],
    [
      'npx eslint dist',
      2,
      {
        output:
          'You are linting "dist", but all of the files matching the glob pattern "dist" are ignored.',
      },
      'eslint dist: unknown (no-tests-ran)',
    ],
    [
      'npx eslint src',
      2,
      { output: 'Oops! Something went wrong! :(\nTypeError: x is not a function' },
      'eslint src: fail (failure-printed)',
    ],
    [
      'npx biome check src/empty',
      1,
      {
        output: lines(
          'Checked 0 files in 9ms. No fixes applied.',
          '  × No files were processed in the specified paths.',
        ),
      },
      'biome check src/empty: unknown (no-tests-ran)',
    ],
    [
      'npx biome check src/empty',
      1,
      { output: 'Checked 0 files in 9ms. No fixes applied.\nsomething else broke' },
      'biome check src/empty: fail',
    ],
    [
      'npx tsc --noEmit -p tsconfig.gone.json; npx eslint src',
      0,
      {
        output: "error TS5058: The specified path does not exist: '/repo/shop/tsconfig.gone.json'.",
      },
      'tsc --noEmit -p tsconfig.gone.json: fail 0/1',
      'eslint src: pass',
    ],
    [
      'npx tsc --noEmit -p tsconfig.gone.json',
      1,
      {
        output: "error TS5058: The specified path does not exist: '/repo/shop/tsconfig.gone.json'.",
      },
      'tsc --noEmit -p tsconfig.gone.json: unknown (not-started)',
    ],
    [
      'npx tsc --noEmit',
      1,
      { output: "tsconfig.json(3,5): error TS5023: Unknown compiler option 'x'." },
      'tsc --noEmit: fail 0/1',
    ],
    // The script is there, and it is wrong.
    [
      'npm run typecheck',
      1,
      {
        output:
          script('tsc -p gone.json', 'typecheck') +
          "error TS5058: The specified path does not exist: '/repo/shop/gone.json'.",
      },
      'npm run typecheck: fail 0/1',
    ],
    [
      'cargo test',
      101,
      { output: 'error: could not find `Cargo.toml` in `/repo/shop` or any parent directory' },
      'cargo test: unknown (not-started)',
    ],
    [
      'cargo test --offline',
      101,
      {
        output:
          'error: no matching package named `serde` found\nlocation searched: crates.io index',
      },
      'cargo test --offline: unknown (not-started)',
    ],
    // One of the two says so, and it is the one that ended the command.
    [
      '(cd api && cargo build); cargo test',
      101,
      { output: 'error: could not find `Cargo.toml` in `/repo/shop` or any parent directory' },
      'cargo build: unknown (exit-hidden)',
      'cargo test: unknown (not-started)',
    ],
    [
      'cargo build && cargo test',
      101,
      { output: 'error: could not find `Cargo.toml` in `/repo/shop` or any parent directory' },
      'cargo build: unknown (not-started)',
    ],
    [
      'go test ./...',
      1,
      {
        output: lines(
          '# ./...',
          'pattern ./...: directory prefix . does not contain main module or its selected dependencies',
          'FAIL\t./... [setup failed]',
          'FAIL',
        ),
      },
      'go test ./...: unknown (not-started)',
    ],
    [
      'go test ./...',
      1,
      {
        output: lines(
          '# shop/pay',
          'pay/pay.go:4:2: no required module provides package example.invalid/x',
          'FAIL\tshop/pay [setup failed]',
          'FAIL',
        ),
      },
      'go test ./...: fail',
    ],
    [
      'dotnet test',
      0,
      {
        output: '  Determining projects to restore...\n  All projects are up-to-date for restore.',
      },
      'dotnet test: unknown (no-tests-ran)',
    ],
    [
      'set -o pipefail; dotnet test 2>&1 | tail -2',
      0,
      {
        output: '  Determining projects to restore...\n  All projects are up-to-date for restore.',
      },
      'dotnet test: pass',
    ],
    [
      'dotnet test',
      0,
      {
        output: lines(
          '  All projects are up-to-date for restore.',
          '  shop.tests -> /repo/shop/bin/Debug/net9.0/shop.tests.dll',
        ),
      },
      'dotnet test: pass',
    ],
    // Somebody stopped it. It says the same of a run that took too long, and that one failed.
    [
      'npx playwright test 2>&1 | tail -20',
      0,
      {
        output: lines(
          '  1 interrupted',
          '    a.spec.ts:3:1 › pays',
          '  2 did not run',
          '  11 passed (9.2s)',
        ),
      },
      'playwright test: unknown (interrupted) 11/0',
    ],
    [
      'npx playwright test 2>&1 | tail -20',
      0,
      {
        output: lines(
          'Timed out waiting 60s for the test suite to run',
          '  1 interrupted',
          '    a.spec.ts:3:1 › pays',
          '  2 did not run',
          '  11 passed (9.2s)',
        ),
      },
      'playwright test: fail 11/0',
    ],
    [
      'npx playwright test 2>&1 | tail -20',
      0,
      {
        output: lines(
          '  1 failed',
          '    a.spec.ts:3:1 › pays',
          '  1 interrupted',
          '  11 passed (9.2s)',
        ),
      },
      'playwright test: fail 11/1',
    ],
  ],
  [
    'below the numbers of a run that passed a hook of Git prints its own failure',
    [
      'npm test && git commit -am "Repair it"',
      1,
      {
        output:
          script('vitest run src/b.test.ts') +
          lines(vitest(1), ' ❯ src/a.test.ts (2 tests | 1 failed) 2ms', vitest(1, 1)),
      },
      'npm test: unknown (failure-not-attributed) 1/0 or a step',
    ],
    [
      'npm test && git commit -am "Repair it"',
      1,
      { output: lines(script('node check.js'), 'checks: 1 failed') },
      'npm test: fail (failure-printed)',
    ],
  ],
  [
    'tools without numbers say when they are done',
    ...(
      [
        ['npx vite build', '✓ built in 512ms'],
        ['npm run build', '✓ built in 512ms'],
        ['./gradlew build', 'BUILD SUCCESSFUL in 3s\n3 actionable tasks: 3 executed'],
        [
          './gradlew test',
          '> Task :test\n\nBUILD SUCCESSFUL in 3s\n3 actionable tasks: 3 executed',
        ],
        ['cargo build', FINISHED],
        ['cargo clippy', FINISHED],
        ['golangci-lint run', '0 issues.', ' 0/0'],
      ] as const
    ).map(
      ([command, output, numbers = '']): Row => [
        `${command} 2>&1 | tail -5`,
        0,
        { output },
        `${command.replace(/^(?:npx |\.\/)/, '')}: pass (exit-hidden)${numbers}`,
      ],
    ),
    ...(
      [
        ['npx vite build', '✗ Build failed in 31ms\nerror during build:\nx'],
        ['npx vite build', 'error during build:\nx\n    at y (z.js:1:2)'],
        ['./gradlew test', '> Task :test FAILED\n\nBUILD FAILED in 3s'],
        ['golangci-lint run', '1 issues:\n* errcheck: 1', ' 0/1'],
      ] as const
    ).map(
      ([command, output, numbers = '']): Row => [
        `${command} 2>&1 | tail -5`,
        0,
        { output },
        `${command.replace(/^(?:npx |\.\/)/, '')}: fail${numbers}`,
      ],
    ),
    // Several of them, each by its own words.
    [
      'npx vite build 2>&1 | tail -1; cargo build 2>&1 | tail -1; golangci-lint run 2>&1 | tail -3; cargo clippy 2>&1 | tail -1',
      0,
      { output: lines('✓ built in 512ms', '0 issues.') },
      'vite build: pass (exit-hidden)',
      'cargo build: unknown (exit-hidden)',
      'golangci-lint run: pass (exit-hidden) 0/0',
      'cargo clippy: unknown (exit-hidden)',
    ],
    [
      './gradlew :a:build 2>&1 | tail -1; ./gradlew :b:build 2>&1 | tail -1',
      0,
      { output: 'BUILD FAILED in 3s\nBUILD SUCCESSFUL in 1s' },
      'gradlew :a:build: fail',
      'gradlew :b:build: pass (exit-hidden)',
    ],
    [
      'npx vite build 2>&1 | tail -2; npx vite build --ssr a.ts 2>&1 | tail -2',
      0,
      { output: '✓ built in 1.2s\n✗ Build failed in 31ms\nerror during build:' },
      'vite build: pass (exit-hidden)',
      'vite build --ssr a.ts: fail',
    ],
    [
      '(cd a && golangci-lint run 2>&1 | tail -3); (cd b && golangci-lint run 2>&1 | tail -3)',
      0,
      { output: '1 issues:\n* errcheck: 1\n0 issues.' },
      'golangci-lint run: fail 0/1',
      'golangci-lint run: pass (exit-hidden) 0/0',
    ],
    // A build is good without a test.
    [
      './gradlew build',
      0,
      { output: '> Task :test NO-SOURCE\n\nBUILD SUCCESSFUL in 3s' },
      'gradlew build: pass',
    ],
    // There may be no test, and Gradle says so above.
    [
      './gradlew test 2>&1 | tail -3',
      0,
      { output: 'BUILD SUCCESSFUL in 3s\n1 actionable task: 1 up-to-date' },
      'gradlew test: unknown (exit-hidden)',
    ],
    // The tests of cargo and a program that it runs print the same line.
    [
      'cargo clippy 2>&1 | tail -1; cargo test',
      0,
      { output: lines(FINISHED, FINISHED, CARGO) },
      'cargo clippy: unknown (exit-hidden)',
      'cargo test: pass 12/0',
    ],
    [
      'cargo build 2>&1 | tail -1; cargo run',
      0,
      { output: FINISHED },
      'cargo build: unknown (result-shared)',
    ],
    ['cargo build 2>&1 | tail -20', 0, { output: lines(FINISHED, RUST) }, 'cargo build: fail'],
    // Without numbers there is nothing that may be of another step.
    ['npx vite build && ./deploy.sh', 0, { output: '✓ built in 512ms\nsent' }, 'vite build: pass'],
  ],
  [
    'no end was seen',
    ['npx vitest run', undefined, { running: true }, 'vitest run: unknown (still-running)'],
    ['npx vitest run', undefined, { background: true }, 'vitest run: unknown (background)'],
    ['npx vitest run', undefined, {}, 'vitest run: unknown (not-finished)'],
    ['npx vitest run', undefined, { output: vitest(3) }, 'vitest run: unknown (not-finished) 3/0'],
    // Codex gives a command back without saying in the record that it still runs.
    [
      'cargo test',
      undefined,
      { codex: true, output: 'test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured' },
      'cargo test: unknown (not-finished) 3/0',
    ],
    // No record tells how a command ended that the person ran, and its output is whole.
    ['npx vitest run', undefined, { byPerson: true, output: vitest(3) }, 'vitest run: pass 3/0'],
    [
      'npx vitest run; npx tsc --noEmit',
      undefined,
      { byPerson: true, output: vitest(3) },
      'vitest run: pass 3/0',
      'tsc --noEmit: unknown (not-finished)',
    ],
    // It came back while it ran. What failed until then stays failed.
    [
      'npx vitest run',
      undefined,
      { letGo: true, output: vitest(3) },
      'vitest run: unknown (background) 3/0',
    ],
    ['npx vitest run', undefined, { letGo: true, output: vitest(2, 1) }, 'vitest run: fail 2/1'],
    // It waits for a pass, and nobody saw that it came.
    [
      'until npx vitest run; do sleep 1; done',
      undefined,
      { output: vitest(2, 1) },
      'vitest run: unknown (not-finished)',
    ],
  ],
  [
    'Git says that it could not bring the files back',
    [
      'npx vitest run; git stash pop',
      1,
      { output: lines(vitest(3), ...NOT_BACK) },
      'vitest run: pass 3/0 broke by command',
    ],
    [
      'git stash && npx vitest run; git stash pop',
      1,
      { output: lines('Saved working directory and index state', vitest(3), ...NOT_BACK) },
      'vitest run: pass 3/0 broke by command',
    ],
    [
      'npx vitest run; git switch topic',
      1,
      {
        output: lines(vitest(3), "error: pathspec 'topic' did not match any file(s) known to git"),
      },
      'vitest run: pass 3/0 broke by command',
    ],
    // An error above it can be one of the tests, and any other words those of anybody.
    [
      'npx vitest run; git stash pop',
      1,
      { output: lines(vitest(3), 'Error: Unhandled rejection', ...NOT_BACK) },
      'vitest run: unknown (exit-hidden) 3/0 broke by command',
    ],
    [
      'npx vitest run; git stash pop',
      1,
      { output: lines(vitest(3), 'error: the files would be overwritten') },
      'vitest run: unknown (exit-hidden) 3/0 broke by command',
    ],
  ],
  [
    'words of a failure below a result are of the next run of that program',
    [
      'cargo test && cargo clippy -- -D warnings',
      101,
      { output: lines(CARGO, UNUSED) },
      'cargo test: pass 12/0',
      'cargo clippy -- -D warnings: fail (failure-printed)',
    ],
    [
      'cargo test 2>&1 | tail -5; cargo build --release 2>&1 | tail -5',
      0,
      { output: lines(CARGO, UNUSED) },
      'cargo test: pass (exit-hidden) 12/0',
      'cargo build --release: fail (failure-printed)',
    ],
    [
      'swift test && swift build -c release',
      1,
      { output: lines(XCTEST, 'Pay.swift:3:7: error: cannot find x', 'error: emit-module failed') },
      'swift test: pass 9/0',
      'swift build -c release: fail (failure-printed)',
    ],
    [
      'dotnet test && dotnet build -c Release',
      1,
      { output: lines(DOTNET, 'Pay.cs(3,7): error CS0103: no x', '', 'Build FAILED.') },
      'dotnet test: pass 9/0 broke by command',
    ],
    [
      'mvn test && mvn deploy -DskipTests',
      1,
      { output: lines(`${MAVEN}[INFO] BUILD SUCCESS`, '[INFO] BUILD FAILURE') },
      'mvn test: pass 12/0 broke by command',
    ],
    // It says itself that it broke, and nothing ran behind it.
    [
      'cargo test 2>&1 | tail -5',
      0,
      { output: lines(CARGO, 'error: doctest failed, to rerun pass `--doc`') },
      'cargo test: fail 12/0',
    ],
    [
      'mvn test && ./deploy.sh',
      1,
      { output: `${MAVEN}[INFO] BUILD FAILURE` },
      'mvn test: fail 12/0',
    ],
    // What an earlier step could not compile is no failure of the tests.
    ['./build.sh; cargo test', 0, { output: lines(UNUSED, CARGO) }, 'cargo test: pass 12/0'],
  ],
  [
    'a check that printed its result ran, so what stands before it with && passed',
    [
      'cargo fmt --check && cargo clippy && cargo test',
      101,
      { output: lines(FINISHED, CARGO_BAD, 'error: test failed, to rerun pass `--lib`') },
      'cargo clippy: pass',
      'cargo test: fail 10/2',
    ],
    [
      './prepare.sh && npx tsc --noEmit && npx vitest run',
      1,
      { output: lines('ready', vitest(3, 1)) },
      'tsc --noEmit: pass',
      'vitest run: fail 3/1',
    ],
  ],
  [
    'Claude Code takes the empty lines off, so a few lines less than tail lets by may be all of them',
    ...['', ' | cat'].map(
      (more): Row => [
        `npx vitest run 2>&1 | tail -4${more}`,
        0,
        { output: vitest(17).split('\n').slice(1, -1).join('\n') },
        'vitest run: unknown (part-hidden) 17/0',
      ],
    ),
    [
      'npx vitest run 2>&1 | tail -5',
      0,
      { output: vitest(17).trimEnd() },
      'vitest run: pass (exit-hidden) 17/0',
    ],
    [
      'pytest -q 2>&1 | tail -4',
      0,
      { output: '5 passed in 0.12s' },
      'pytest -q: pass (exit-hidden) 5/0',
    ],
  ],
  [
    'tail cuts nothing of a result away that a grep before it has found',
    [
      'npm test 2>&1 | grep -E "failed|passed" | tail -2',
      0,
      { output: vitest(24, 3).split('\n').slice(0, 2).join('\n') },
      'npm test: fail 24/3',
    ],
    // The same without the tail: an error outside of the tests would not come through.
    [
      'npm test 2>&1 | grep -E "failed|passed" | tail -2',
      0,
      { output: vitest(24).split('\n').slice(0, 2).join('\n') },
      'npm test: unknown (part-hidden) 24/0',
    ],
  ],
  [
    'behind an install the last lines of a run are enough, and before a commit they are not',
    ...(['npm install && ', 'npm ci; ', 'npx prettier --write src/a.ts && '] as const).flatMap(
      (before): Row[] => [
        [
          `${before}npx vitest run 2>&1 | tail -5`,
          0,
          { output: lines('added 214 packages in 3s', vitest(31).trimEnd()) },
          'vitest run: pass (exit-hidden) 31/0',
        ],
        [
          `${before}npx vitest run 2>&1 | tail -5`,
          0,
          { output: lines('added 214 packages in 3s', vitest(24, 3).trimEnd()) },
          'vitest run: fail 24/3',
        ],
      ],
    ),
    // The table of the coverage may have pushed its numbers out, and then these are of the step before.
    [
      './gen && npx vitest run --coverage 2>&1 | tail -5',
      0,
      { output: lines('added 214 packages in 3s', vitest(31).trimEnd()) },
      'vitest run --coverage: unknown (result-shared) 31/0',
    ],
  ],
  [
    'a check that is not there did not fail, also where the command prints the end itself',
    ...(
      [
        ['npm test || echo FAILED', `${NO_SCRIPT}\nFAILED`],
        ['npm test; echo "exit: $?"', `${NO_SCRIPT}\nexit: 1`],
        ['if npm test; then echo ok; else echo bad; fi', `${NO_SCRIPT}\nbad`],
        ['npm test > a.log 2>&1; echo "exit $?"; tail -20 a.log', `exit 1\n${NO_SCRIPT}`],
        ['npm test || echo FAILED', 'zsh:1: command not found: npm\nFAILED'],
      ] as const
    ).map(([command, output]): Row => [command, 0, { output }, 'npm test: unknown (not-started)']),
    [
      'go test ./...; echo "exit $?"',
      0,
      { output: 'go: go.mod file not found in current directory or any parent directory\nexit 1' },
      'go test ./...: unknown (not-started)',
    ],
    [
      'npx tsc --noEmit || echo bad',
      0,
      { output: '    This is not the tsc command you are looking for    \n\nbad' },
      'tsc --noEmit: unknown (program-absent)',
    ],
    // Each by its own lines.
    [
      'npm run lint; echo "lint $?"; npm run typecheck; echo "types $?"; npm test; echo "test $?"',
      0,
      {
        output: lines(
          ...['npm error Missing script: "lint"', 'lint 1', 'src/a.ts is wrong', 'types 1'],
          ...[NO_SCRIPT, 'test 1'],
        ),
      },
      'npm run lint: unknown (not-started)',
      'npm run typecheck: fail',
      'npm test: unknown (not-started)',
    ],
    // A test printed the words, and the result stands below them.
    [
      'npm test; echo "exit $?"',
      0,
      { output: lines(NO_SCRIPT, vitest(3, 1), 'exit 1') },
      'npm test: fail 3/1',
    ],
    // The numbers are of the one that ran.
    [
      'npm run test:unit && npm run test:e2e',
      1,
      { output: lines(vitest(24), 'npm error Missing script: "test:e2e"') },
      'npm run test:unit: pass 24/0',
      'npm run test:e2e: unknown (not-started)',
    ],
  ],
  [
    'a run that finds no test says so, and did not fail',
    [
      'npx vitest run a && npx vitest run b',
      1,
      { output: NO_TESTS },
      'vitest run a or vitest run b: unknown (no-tests-ran)',
    ],
    [
      'npx vitest run a && npx vitest run b',
      1,
      { output: lines(vitest(3), NO_TESTS) },
      'vitest run a: pass 3/0',
      'vitest run b: unknown (no-tests-ran)',
    ],
    [
      'cat last-run.log; npx vitest run',
      1,
      { output: lines(vitest(88), NO_TESTS) },
      'vitest run: unknown (no-tests-ran)',
    ],
    [
      'node --test test/nowhere.test.mjs',
      1,
      { output: "Could not find '/repo/shop/test/nowhere.test.mjs'" },
      'node --test test/nowhere.test.mjs: unknown (no-tests-ran)',
    ],
  ],
  [
    'the only result in the output is of the old log that the command shows, unless the check passed',
    ['cat last-run.log; npx vitest run', 1, { output: vitest(88) }, 'vitest run: fail'],
    ['cat last-run.log; npx vitest run', 134, { output: vitest(88) }, 'vitest run: fail'],
    [
      'cat last-run.log; npx vitest run; echo "exit $?"',
      0,
      { output: `${vitest(88)}exit 1` },
      'vitest run: fail',
    ],
    [
      'cat last-run.log; npx vitest run 2>&1 | tail -20',
      0,
      { output: vitest(88) },
      'vitest run: unknown (result-shared) 88/0',
    ],
    ['cat last-run.log; npx vitest run', 0, { output: vitest(88) }, 'vitest run: pass 88/0'],
    [
      'cat last-run.log; npx vitest run',
      1,
      { output: vitest(88) + vitest(80, 8) },
      'vitest run: fail 80/8',
    ],
  ],
  [
    'a script that started several runners failed where one of them did',
    [
      'npm run test:all',
      1,
      { output: lines(vitest(24), PLAYWRIGHT_BAD) },
      'npm run test:all: fail 31/4',
    ],
    [
      'pnpm -r test',
      1,
      {
        output: lines(
          ...['packages/a test$ jest', 'packages/a test: Tests:       12 passed, 12 total'],
          ...['packages/b test$ node --test', 'packages/b test: ℹ pass 5'],
          'packages/b test: ℹ fail 4',
        ),
      },
      'pnpm -r test: fail 5/4',
    ],
    ['make -k check', 2, { output: lines(RUFF, LINT_BROKE, PYTEST) }, 'make -k check: fail 0/1'],
    // It ended well, so a test printed the words, or the script goes on behind it on purpose.
    [
      'npm run test:all',
      0,
      { output: lines(PYTEST_BAD, vitest(24)) },
      'npm run test:all: pass 24/0',
    ],
    [
      'sh scripts/test-all.sh',
      0,
      { output: lines(PYTEST_BAD, vitest(24)) },
      'sh scripts/test-all.sh: unknown (script-goes-on) 24/0',
    ],
    ...[
      'src/a.ts(3,7): error TS2322: Type',
      'scripts/ci.sh: line 2: 96906 Killed: 9               npx tsc --noEmit',
      '                This is not the tsc command you are looking for                ',
    ].map(
      (line): Row => [
        'bash scripts/ci.sh',
        0,
        { output: lines(line, vitest(24), 'done') },
        'bash scripts/ci.sh: unknown (script-goes-on) 24/0',
      ],
    ),
    // A server that it stopped itself.
    [
      'bash scripts/ci.sh',
      0,
      {
        output: lines(vitest(24), 'scripts/ci.sh: line 9: 906 Terminated: 15          node a.mjs'),
      },
      'bash scripts/ci.sh: pass 24/0',
    ],
    [
      'npm run verify',
      0,
      {
        output: lines(
          script('tsc --noEmit; eslint .; vitest run', 'verify'),
          '/bin/sh: line 1: 96906 Killed: 9               tsc --noEmit',
          vitest(38),
        ),
      },
      'npm run verify: unknown (exit-hidden) 38/0',
    ],
    // The lines with its text are cut away.
    [
      'npm run verify 2>&1 | tail -12',
      0,
      { output: lines('src/a.ts(3,7): error TS2322: Type', vitest(38)) },
      'npm run verify: unknown (script-goes-on) 38/0',
    ],
    [
      'npm run verify 2>&1 | tail -12',
      0,
      { output: lines(script('vitest run', 'verify'), '1 failed payment', vitest(38)) },
      'npm run verify: pass (exit-hidden) 38/0',
    ],
    // What another check of the command starts is of that one.
    [
      'npm test && npx eslint .',
      1,
      { output: lines(script('vitest run'), vitest(24), '✖ 1 problem (1 error, 0 warnings)') },
      'npm test: pass 24/0',
      'eslint .: fail 0/1',
    ],
    ...['npm run lint;', 'npm run lint && echo OK;', 'npm run lint &&'].map(
      (lint): Row => [
        `${lint} npm test 2>&1 | tail -8`,
        0,
        { output: lines('✖ 1 problem (1 error, 0 warnings)', vitest(24)) },
        `npm run lint: fail${lint.endsWith('&&') ? ' (exit-masked)' : ''} 0/1`,
        'npm test: pass (exit-hidden) 24/0',
      ],
    ),
    [
      'npm test 2>&1 | tail -8; ls; npm run test:e2e 2>&1 | tail -8',
      0,
      { output: lines(vitest(24), 'src', vitest(9, 2)) },
      'npm test: pass (exit-hidden) 24/0',
      'npm run test:e2e: fail 9/2',
    ],
    // But this one ended well, and it prints no failure then.
    [
      'npx eslint . && npm run check 2>&1 | tail -8',
      0,
      { output: lines('✖ 1 problem (1 error, 0 warnings)', vitest(24)) },
      'eslint .: pass',
      'npm run check: unknown (script-goes-on) 24/0',
    ],
  ],
  [
    'a script does not take the name of a runner that passed in it',
    [
      'make check 2>&1 | tail -5',
      0,
      {
        output: lines(
          ...['ruff check .', 'All checks passed!', 'mypy src'],
          "mypy: can't read file 'src/no.py': No such file or directory",
          'make: *** [types] Error 2',
        ),
      },
      'make check: fail',
    ],
  ],
  [
    'make -k says at its end that something failed',
    ...["`check'", "'check'"].map(
      (target): Row => [
        'make -k check 2>&1 | tail -3',
        0,
        { output: lines(PYTEST, `make: Target ${target} not remade because of errors.`) },
        'make -k check: partial (exit-summary-mismatch) 38/0 broke by check',
      ],
    ),
    [
      'make -k check 2>&1 | tail -3; make -k docs',
      0,
      { output: lines(PYTEST, "make: Target 'check' not remade because of errors.", 'done') },
      'make -k check: partial (exit-summary-mismatch) 38/0 broke by check',
    ],
  ],
  [
    'make ends with its stars, so a later run of it is none that failed',
    [
      'make test || make test',
      0,
      { output: lines(PYTEST_BAD, TEST_BROKE, PYTEST) },
      'make test: fail 17/2',
      'make test: pass 38/0',
    ],
    ...['until make test; do sleep 0; done', 'for i in 1 2 3; do make test && break; done'].map(
      (command): Row => [
        command,
        0,
        { output: lines(PYTEST_BAD, TEST_BROKE, PYTEST) },
        'make test: pass 38/0',
      ],
    ),
    [
      'make check || ruff check . --fix',
      0,
      { output: lines(RUFF, LINT_BROKE, 'All checks passed!') },
      'make check: fail (failure-printed)',
      'ruff check . --fix: pass',
    ],
    [
      'ruff check . || make check',
      0,
      { output: lines(RUFF, 'All checks passed!') },
      'ruff check .: fail 0/1',
      'make check: unknown (exit-hidden)',
    ],
  ],
  [
    'the errors of a compiler are of the check when no step beside it can have printed them',
    ...['npm ci', 'npx prettier --check .', 'npx prisma generate'].map(
      (before): Row => [
        `${before} && npx tsc --noEmit`,
        2,
        { output: lines('added 214 packages in 3s', TSC) },
        'tsc --noEmit: fail 0/1',
      ],
    ),
    [
      'npx eslint . && npx prettier --check . && npx tsc --noEmit',
      2,
      { output: TSC },
      'eslint .: pass',
      'tsc --noEmit: fail 0/1',
    ],
    ...(
      [
        // A script of the project that hangs on the install.
        ['npm ci', lines('> shop@1.0.0 prepare', '> tsc -p lib', TSC, 'npm error code 2')],
        ['./build.sh', TSC],
        ['npx nest build', TSC],
      ] as const
    ).map(
      ([before, output]): Row => [
        `${before} && npx tsc --noEmit`,
        2,
        { output },
        'tsc --noEmit: unknown (failure-not-attributed) or a step',
      ],
    ),
  ],
  [
    'what time says of each program is no word of the check',
    ...[
      lines(
        'npm test 2>&1  0.02s user 0.02s system 80% cpu 0.038 total',
        'tail -6  0.00s user 0.00s system 5% cpu 0.037 total',
      ),
      lines('', 'real\t0m1.512s', 'user\t0m2.101s', 'sys\t0m0.312s'),
    ].map(
      (time): Row => [
        'time npm test 2>&1 | tail -6',
        0,
        { output: lines(vitest(24), time) },
        'npm test: pass (exit-hidden) 24/0',
      ],
    ),
  ],
  [
    'the last lines of node --test do not say that there was a test',
    [
      'node --test 2>&1 | tail -5',
      0,
      { output: lines('ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 41') },
      'node --test: unknown (exit-hidden)',
    ],
  ],
  [
    'what goes through the programs of >( ) is shown',
    ...(['pass 24/0', 'fail 24/3'] as const).map(
      (says, i): Row => [
        'npm test > >(tee /tmp/o) 2>&1',
        i,
        { output: vitest(24, i * 3) },
        `npm test: ${says}`,
      ],
    ),
    [
      'cargo test > >(tail -5) 2>&1',
      0,
      {
        output:
          'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 0.00s',
      },
      'cargo test: unknown (no-tests-ran) 0/0',
    ],
  ],
  [
    'of fewer results than checks nobody knows whose they are, and they are of these checks',
    ...(
      [
        [
          'pytest tests/a.py && docker compose up -d && pytest tests/b.py',
          '1 failed, 2 passed in 0.12s',
        ],
        ['npx vitest run a && node gen.mjs && npx vitest run b', vitest(2, 1)],
        ['npx vitest run a && npx vitest run b && ./deploy.sh', vitest(2, 1)],
        ['npx vitest run a && git commit -qam x && npx vitest run b', vitest(2, 1)],
      ] as const
    ).map(([command, output]): Row => {
      const [a, b] = command.startsWith('pytest')
        ? ['pytest tests/a.py', 'pytest tests/b.py']
        : ['vitest run a', 'vitest run b'];
      return [command, 1, { output }, `${a} or ${b}: fail (failure-not-attributed) 2/1`];
    }),
    // What a container wrote before may be of another day, and these words may be of any compiler.
    [
      'npx vitest run a && docker logs web && npx vitest run b',
      1,
      { output: vitest(2, 1) },
      'vitest run a or vitest run b: unknown (failure-not-attributed) or a step',
    ],
    [
      'npx tsc -p a && node gen.mjs && npx tsc -p b',
      2,
      { output: TSC },
      'tsc -p a or tsc -p b: unknown (failure-not-attributed) or a step',
    ],
  ],
  [
    'a script may complain of the same file as the step behind it, and then that one never ran',
    ...(
      [
        [
          'npm run build',
          'npm error Lifecycle script `build` failed with error:\nnpm error code 1',
        ],
        ['pnpm run build', ' ELIFECYCLE  Command failed with exit code 1.'],
        ['yarn build', 'error Command failed with exit code 1.'],
        ['bun run build', 'error: script "build" exited with code 1'],
        ['make', 'make: *** [all] Error 1'],
      ] as const
    ).map(
      ([check, says]): Row => [
        `${check} && cp dist/app.js public/`,
        1,
        { output: lines(NO_COPY, says) },
        `${check}: fail (failure-printed)`,
      ],
    ),
    ...['sh deploy.sh', 'npm run deploy', 'make deploy', 'node deploy.mjs', 'cat last.log'].map(
      (next): Row => [
        `npm run build > build.log 2>&1 && cp dist/app.js public/; ${next}`,
        0,
        { output: NO_COPY },
        'npm run build: unknown (exit-hidden, output-hidden)',
      ],
    ),
    // Npm would say so if the script had failed, and a compiler copies nothing.
    ...['npm run build', 'npx tsc --noEmit'].map(
      (check): Row => [
        `${check} && cp dist/app.js public/`,
        1,
        { output: NO_COPY },
        `${check.replace('npx ', '')}: pass broke by command`,
      ],
    ),
  ],
  [
    'a command that failed says so beside the passes that were printed',
    ...(
      [
        ['npm test && git push', "error: failed to push some refs to 'origin'", 'script-goes-on'],
        ['npm test && npm publish', 'npm error code E403', 'script-goes-on'],
        ['npx vitest run; node sync.mjs', 'Error: no database', 'exit-hidden'],
      ] as const
    ).map(
      ([command, error, why]): Row => [
        command,
        1,
        { output: lines(vitest(9), error) },
        `${command.startsWith('npm test') ? 'npm test' : 'vitest run'}: unknown (${why}) 9/0 broke by command`,
      ],
    ),
    [
      'go test ./... && docker build .',
      1,
      { output: 'ok  \tshop/pay\t0.31s\nERROR: failed to solve: node:99: not found' },
      'go test ./...: unknown (failure-not-attributed) or a step',
    ],
    // It says itself why there is no result.
    [
      'npx vitest run; node sync.mjs',
      124,
      { output: vitest(9), interrupted: true },
      'vitest run: unknown (interrupted) 9/0',
    ],
  ],
  [
    'a check behind the place where the shell left without an error is no check that did not run',
    ['npx vitest run; exit 0; npx tsc --noEmit', 0, { output: vitest(9) }, 'vitest run: pass 9/0'],
  ],
];

describe('the rules of the judge', () => {
  for (const [rule, ...rows] of RULES)
    it(rule, () => {
      for (const [command, end, record, ...says] of rows)
        expect([command, end, ...saysOf(command, end, record)]).toEqual([command, end, ...says]);
    });
});

describe('each row', () => {
  const all = RULES.flatMap(([, ...rows]) =>
    rows.flatMap(([command, end = 0, record]) =>
      judge(command, end, record).runs.map((run) => ({ command, end, run })),
    ),
  );

  it('has one reason when its end is not known', () => {
    const reasons: ReadonlySet<string> = new Set([...REASONS, 'failure-not-attributed']);
    for (const { command, run } of all.filter(({ run: { end } }) => end === 'unknown'))
      expect([command, run.caveats.filter((one) => reasons.has(one)).length]).toEqual([command, 1]);
  });

  it('is of a command that the quick look finds', () => {
    for (const { command } of all) expect(mayCheck(command), command).toBe(true);
  });

  it('says that the command failed only when it did', () => {
    for (const { command, end, run } of all)
      if (run.broke === 'command' || run.caveats.includes('failure-not-attributed'))
        expect(end, command).toBeGreaterThan(0);
  });
});

it('names the programs behind a check that may have changed files, but for git', () => {
  const behind = (command: string) => judge(command, 0).runs.map((run) => run.behind);
  expect(behind('npx tsc --noEmit; node scripts/pack.mjs; ls; git push')).toEqual([['node']]);
  expect(behind('node scripts/pack.mjs; npx tsc --noEmit')).toEqual([undefined]);
  // The next round begins with what stands before the check.
  expect(behind('for p in a b; do node pack.mjs $p; npx tsc --noEmit; done')).toEqual([['node']]);
});

describe('a loop over names of scripts', () => {
  const TSC_FAILED = lines(TSC, ' ELIFECYCLE  Command failed with exit code 2.', '');
  const header = (name: string, text: string) => script(text, name);
  const ALL_WELL = lines(
    ...[header('typecheck', 'tsc --noEmit'), header('lint', 'eslint .')],
    header('test', 'vitest run') + vitest(12),
  );
  const ends: ReadonlyArray<[end: number, record: Recorded]> = [
    [0, { output: '' }],
    [0, { output: ALL_WELL }],
    [0, { output: vitest(12) }],
    [0, { output: lines(TSC_FAILED, vitest(12)) }],
    [0, { output: lines(TSC_FAILED, vitest(11, 1)) }],
    [1, { output: vitest(11, 1) }],
    [1, { output: '' }],
    [1, { output: 'npm error Missing script: "typecheck"\n' }],
    [0, { output: lines('== typecheck', TSC_FAILED, '== lint', '== test', vitest(12)) }],
    [0, { output: lines('== typecheck', '== lint', '== test', vitest(12)) }],
  ];

  it.each<[loop: string, written: string]>([
    [
      'for t in typecheck lint test; do pnpm $t 2>&1 | tail -4; done',
      'pnpm typecheck 2>&1 | tail -4; pnpm lint 2>&1 | tail -4; pnpm test 2>&1 | tail -4',
    ],
    [
      'for s in lint test; do npm run "$s"; done; git status --short',
      'npm run lint; npm run test; git status --short',
    ],
    [
      `for s in typecheck lint test; do echo "== $s"; npm run \${s} 2>&1 | tail -20; done`,
      'echo "== typecheck"; npm run typecheck 2>&1 | tail -20; echo "== lint"; npm run lint 2>&1 | tail -20; echo "== test"; npm run test 2>&1 | tail -20',
    ],
    [
      'for s in lint test; do npm run $s || exit 1; done && echo ok',
      '{ npm run lint || exit 1; npm run test || exit 1; } && echo ok',
    ],
    [
      'set -e; for s in lint test; do npm run $s > /tmp/$s.log; tail -5 /tmp/$s.log; done',
      'set -e; npm run lint > /tmp/lint.log; tail -5 /tmp/lint.log; npm run test > /tmp/test.log; tail -5 /tmp/test.log',
    ],
    [
      'for s in unit e2e; do (cd web && npm run test:$s); done | tail -30',
      '{ (cd web && npm run test:unit); (cd web && npm run test:e2e); } | tail -30',
    ],
    [
      'for s in test:unit test:e2e; do npm run $s || break; done',
      'for x in 1; do npm run test:unit || break; npm run test:e2e || break; done',
    ],
    ['for c in tsc eslint; do npx $c; done', 'npx tsc; npx eslint'],
    ['for t in lint test; do make $t; done', 'make lint; make test'],
    ['for s in lint test; do pnpm "$s"; done', 'pnpm lint; pnpm test'],
    [
      'for s in lint test; do echo "s=1"; npm run $s; done',
      'echo "s=1"; npm run lint; echo "s=1"; npm run test',
    ],
  ])('is judged as if each round were written out: %s', (loop, written) => {
    expect(mayCheck(loop)).toBe(true);
    for (const [end, record] of ends) {
      const says = saysOf(loop, end, record);
      expect([record, ...says]).toEqual([record, ...saysOf(written, end, record)]);
      // The words of a round stand nowhere in the command.
      for (const { checks } of judge(loop, end, record).runs)
        for (const { place, to } of checks) expect(to).toBe(place);
    }
    expect(saysOf(loop, 0, { output: vitest(12) })).not.toEqual([]);
  });

  it('recognizes quoted package script names and npm error code failures in loops', () => {
    expect(saysOf('pnpm "lint"', 0, { output: '' })).toEqual(['pnpm lint: pass']);
    for (const line of ['npm ERR! code 1', 'npm error code 1', 'npm ERR! code 2']) {
      const out = lines('> app@1.0.0 lint', '> eslint .', line, 'npm ERR! path /repo', vitest(28));
      expect(
        saysOf('for s in lint test; do npm run $s; done', 0, { output: out }),
        line,
      ).not.toContain('npm run lint: pass');
      expect(
        saysOf('for s in lint test; do npm run $s; done', 0, { output: `${line}\n` }),
        line,
      ).toEqual(['npm run lint: fail (failure-printed)', 'npm run test: pass']);
    }
  });

  it.each([
    // The words do not tell the names, or there are too many of them.
    'for s in $SCRIPTS; do npm run $s; done',
    'for s in test:*; do npm run $s; done',
    `for s in ${Array.from({ length: 13 }, (_, n) => `test:${n}`).join(' ')}; do npm run $s; done`,
    'for s in lint test; do s=$(next $s); npm run $s; done',
    'for s in lint test; do export s=test; npm run $s; done',
    'for s in lint test; do local s=test; npm run $s; done',
    'for s in lint test; do declare s=test; npm run $s; done',
    'for s in lint test; do declare -r s=test; npm run $s; done',
    'for s in lint test; do declare +r s=test; npm run $s; done',
    'for s in lint test; do declare -r +x s=test; npm run $s; done',
    'for s in lint test; do readonly s=test; npm run $s; done',
    'for s in lint test; do typeset s=test; npm run $s; done',
    'for s in lint test; do typeset +x s=test; npm run $s; done',
    'for s in lint test; do typeset +i -r s=test; npm run $s; done',
    'for s in lint test; do unset s; npm run $s; done',
    'for s in lint test; do npm run $s || continue; echo $s; done',
  ])('is not read where the words do not tell what ran: %s', (loop) => {
    expect(saysOf(loop, 0, { output: vitest(12) })).toEqual([]);
  });

  it('rejects partial go/node-test tails, hidden filter pipes, and multi-block filtered node failures', () => {
    expect(saysOf('go test ./... 2>&1 | tail -1', 0, { output: 'ok  \tshop/b\t0.08s\n' })).toEqual([
      'go test ./...: unknown (part-hidden)',
    ]);
    const suiteTail = lines(
      'ℹ tests 1',
      'ℹ suites 1',
      'ℹ pass 1',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ skipped 0',
      'ℹ todo 0',
      'ℹ duration_ms 119.755416',
    );
    expect(
      saysOf('node --test suite-hook.test.js 2>&1 | tail -6', 0, { output: suiteTail }),
    ).toEqual(['node --test suite-hook.test.js: unknown (tests-only) 1/0']);
    for (const cmd of [
      "npx tsc --noEmit 2>&1 | awk 'END{print NR}'",
      "npx tsc --noEmit 2>&1 | awk '/error/'",
      "npx tsc --noEmit 2>&1 | sed -n '$='",
      'npx tsc --noEmit 2>&1 | head -n 0',
      'npx tsc --noEmit 2>&1 | head -0',
      'npx tsc --noEmit 2>&1 | tail -n 0',
      'npx tsc --noEmit 2>&1 | cut -c1-0',
      'npx tsc --noEmit 2>&1 | python3 -c "import sys; print(len(list(sys.stdin)))"',
      'npm run typecheck | wc -l',
      'pnpm typecheck | wc -l',
      'npm test | wc -l',
      'npx vitest run 2>&1 | grep -o "12 passed"',
    ]) {
      const caveats = judge(cmd, 0, { output: '5\n' }).runs[0]?.caveats;
      expect(caveats, cmd).toContain('output-hidden');
    }
    for (const cmd of [
      "npx vitest run 2>&1 | awk '{print}'",
      'npx vitest run 2>&1 | python3 -c "import sys; print(sys.stdin.read())"',
    ]) {
      const run = judge(cmd, 0, { output: vitest(12) }).runs[0];
      expect(run?.summary?.counts, cmd).toEqual({ passed: 12, total: 12 });
      expect(run?.caveats, cmd).not.toContain('no-summary-parsed');
      expect(run?.caveats, cmd).not.toContain('output-hidden');
    }
    const twoBlocksFail = lines(
      'ℹ tests 5',
      'ℹ pass 4',
      'ℹ fail 1',
      'ℹ tests 5',
      'ℹ pass 5',
      'ℹ fail 0',
    );
    expect(
      saysOf('node --test 2>&1 | grep -E "^ℹ (tests|pass|fail)"', 0, { output: twoBlocksFail }),
    ).toEqual(['node --test: fail 9/1 in 2 runs']);
    const twoBlocksCancelled = lines(
      'ℹ tests 5',
      'ℹ pass 0',
      'ℹ fail 0',
      'ℹ tests 5',
      'ℹ pass 5',
      'ℹ fail 0',
    );
    const cancelCaveats = judge('node --test 2>&1 | grep -E "^ℹ (tests|pass|fail)"', 0, {
      output: twoBlocksCancelled,
    }).runs[0]?.caveats;
    expect(cancelCaveats).not.toContain('tests-only');
  });

  it('takes no longer where loops stand in loops', () => {
    const names = Array.from({ length: 12 }, (_, n) => `test:${n}`).join(' ');
    const nested = (depth: number): string =>
      depth === 0
        ? 'ls'
        : `for v${depth} in ${names}; do npm run $v${depth}; ${nested(depth - 1)}; done`;
    expect(judge(nested(8), 0, { output: '' }).runs.length).toBeLessThan(600);
  });
});
