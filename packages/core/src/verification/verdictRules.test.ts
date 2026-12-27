import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { explainRun } from '../state/verificationReducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { recordText } from '../testing/recordText.ts';
import { openFailures } from './judgeRuns.ts';

/** The rules of the verdict, one row each. A step edits a file or runs a command with its output. */
type Step =
  | { edit: string }
  | { run: string; prints?: string; exit?: number; at?: string; cut?: true; background?: true };

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)\n';
const TS_ERROR = "src/pay.ts(3,1): error TS2322: Type 'string' is not assignable.\n";
const edit = (file: string): Step => ({ edit: `${ROOT}/${file}` });

function session(steps: readonly Step[]) {
  const b = new EventBuilder('claude-code:rules');
  const state = createInitialState({
    sessionId: 'claude-code:rules',
    provider: 'claude-code',
    providerSessionId: 'rules',
    cwd: ROOT,
  });
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if ('edit' in step) events.push(...b.edit(id, step.edit, 3, 1));
    else {
      events.push(
        b.toolCalled(id, 'Bash', {
          kind: 'command',
          command: step.run,
          ...(step.at ? { cwd: step.at } : {}),
          ...(step.background ? { background: true } : {}),
        }),
      );
      if (step.cut) events.push(b.toolFailed(id, 'Bash', step.prints ?? 'Cancelled'));
      else if (step.exit) events.push(b.toolFailed(id, 'Bash', step.prints ?? '', step.exit));
      else
        events.push(
          b.toolCompleted(id, 'Bash', {
            kind: 'command',
            exit: { observation: step.background ? 'unknown' : 'inferred-success' },
            outputExcerpt: step.prints ?? '',
            outputChars: (step.prints ?? '').length,
            truncated: false,
          }),
        );
    }
  });
  events.push(b.turnEnded('Done.'));
  for (const event of events) applyEvent(state, event);
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  const view = projectSession(state, now);
  return { state, view, trust: summarizeSession(state, now).trust };
}

const A = edit('src/pay.ts');
/** What npm prints above a script. */
const HEAD = (script: string, runs: string) => `\n> shop@1.0.0 ${script}\n> ${runs}\n\n`;
type Trust = 'verified' | 'failed' | 'unchecked';
const rows: Array<[rule: string, what: string, steps: Step[], trust: Trust, says?: string]> = [
  ['1', 'a last command that succeeds', [A, { run: 'npm test' }], 'verified', 'Tests passed'],
  ['1', 'only && after the check', [A, { run: 'npm test && git status' }], 'verified'],
  [
    '2',
    'a pipe with nothing printed',
    [A, { run: 'npx tsc | head' }],
    'unchecked',
    'The output shows no result of tsc that can be read, and the pipe hid its exit code.',
  ],
  [
    '2',
    'a pipe with a build failure in it',
    [A, { run: 'mvn test | tail', prints: 'BUILD FAILURE' }],
    'unchecked',
  ],
  [
    '2',
    'a pipe with a printed pass',
    [A, { run: 'npx vitest run | tail -5', prints: PASS }],
    'verified',
  ],
  [
    '2',
    'a pipe with a printed failure',
    [A, { run: 'npx vitest run | tail -5', prints: FAIL }],
    'failed',
  ],
  ['2', 'a pipe with pipefail', [A, { run: 'set -o pipefail; npx tsc | head' }], 'verified'],
  ['2', '|| true', [A, { run: 'mypy . || true' }], 'unchecked'],
  [
    '2',
    '|| true after a printed failure',
    [A, { run: 'mypy . || true', prints: 'Found 2 errors in 1 file' }],
    'failed',
  ],
  ['2', '|| exit 1 hides nothing', [A, { run: 'npm test || exit 1' }], 'verified'],
  ['2', 'a later command', [A, { run: 'npm test > out.txt; git status' }], 'unchecked'],
  [
    '2',
    'a later command that prints the exit code',
    [A, { run: 'npm test > out.txt; echo code=$?', prints: 'code=1' }],
    'failed',
  ],
  ['2', 'a later line', [A, { run: 'npm test\necho done' }], 'unchecked'],
  // Claude Code starts zsh in a way that makes `set -e` do nothing.
  ['2', 'a later line after set -e', [A, { run: 'set -e\nnpm test\necho done' }], 'unchecked'],
  [
    '2',
    'a failed command after a hidden check',
    [A, { run: 'npm test | grep Tests', exit: 1 }],
    'unchecked',
  ],
  [
    '3',
    'two suites, the first fails',
    [A, { run: 'npm test; npm run test:e2e', prints: FAIL + PASS }],
    'failed',
    '2 of 12 tests failed',
  ],
  [
    '3',
    'two suites pass, and whether they are all is not known',
    [A, { run: 'npm run test:unit && npm run test:e2e', prints: PASS + PASS }],
    'unchecked',
  ],
  ['3', 'one suite per package', [A, { run: 'pnpm -r test', prints: FAIL + PASS }], 'failed'],
  [
    '3',
    'typecheck, then failing tests',
    [A, { run: 'npx tsc && npx vitest run', prints: FAIL, exit: 1 }],
    'failed',
    '2 of 12 tests failed',
  ],
  [
    '4',
    'tests pass and the command fails',
    [A, { run: 'npx vitest run', prints: PASS, exit: 1 }],
    'failed',
    'Tests passed but command failed',
  ],
  [
    '4',
    'tests pass and the build fails',
    [A, { run: 'npx vitest run && npm run build', prints: PASS, exit: 1 }],
    'failed',
    'Build failed',
  ],
  [
    '4',
    'a build that fails after checks without a printed result',
    [
      A,
      {
        run: 'npm run lint && npx tsc && npm test && npm run build',
        prints: `${HEAD('lint', 'eslint .')}${HEAD('test', 'vitest run')}${PASS}${HEAD('build', 'node a.mjs')}`,
        exit: 1,
      },
    ],
    'failed',
    'Build failed',
  ],
  [
    '4',
    'tests that pass last after a lint that prints nothing, and the command fails',
    [A, { run: 'npm run lint && npx vitest run', prints: PASS, exit: 1 }],
    'failed',
    'Tests passed but command failed',
  ],
  [
    '4',
    'a build that fails after tests whose failure a pipe hid',
    [
      A,
      { run: 'npx vitest run | tail; npm run build', prints: FAIL, exit: 1 },
      { run: 'npx vitest run', prints: PASS },
    ],
    'failed',
    'Build failed',
  ],
  ['5', 'timeout', [A, { run: 'npm test' }, { run: 'timeout 120 pnpm test', exit: 1 }], 'failed'],
  [
    '5',
    'a package filter',
    [A, { run: 'pnpm test' }, { run: 'pnpm --filter api test', exit: 1 }],
    'failed',
  ],
  ['5', 'behind ||, which leaves it out', [A, { run: 'npm run lint || npm test' }], 'unchecked'],
  ['5', 'in a group behind ||', [A, { run: 'test -f x || (cd . && npm test)' }], 'unchecked'],
  ['5', 'behind || and failed', [A, { run: 'npm run lint || npm test', exit: 1 }], 'failed'],
  ['5', 'after a group behind ||', [A, { run: 'test -f x || (cd .) && npm test' }], 'verified'],
  ['5', 'turned around by !', [A, { run: '! npm test' }], 'failed'],
  ['6', 'make clean', [A, { run: 'make clean' }], 'unchecked'],
  ['6', '--version', [A, { run: 'npx vitest --version' }], 'unchecked'],
  [
    '6',
    'no test files',
    [A, { run: 'npx vitest run', prints: 'No test files found, exiting with code 0' }],
    'unchecked',
    'vitest found no tests to run.',
  ],
  [
    '6',
    'no tests in cargo',
    [A, { run: 'cargo test', prints: 'test result: ok. 0 passed; 0 failed; 0 ignored' }],
    'unchecked',
  ],
  ['6', 'watch mode', [A, { run: 'npx vitest --watch' }], 'unchecked'],
  [
    '7',
    'in the background',
    [A, { run: 'npm test', background: true }],
    'unchecked',
    'The result of the background run was not observed.',
  ],
  [
    '8',
    'cancelled after a pass',
    [A, { run: 'npm test' }, { run: 'npm test', cut: true }],
    'verified',
  ],
  [
    '8',
    'refused by a hook',
    [A, { run: 'npm test', cut: true, prints: 'PreToolUse:Bash hook error: Use npm' }],
    'unchecked',
  ],
  [
    '8',
    'cut off after a printed failure',
    [A, { run: 'npx vitest run', cut: true, prints: FAIL }],
    'failed',
  ],
  [
    '9',
    'xcodebuild test',
    [
      A,
      {
        run: 'xcodebuild test -scheme Shop',
        prints: 'Executed 9 tests, with 0 failures (0 unexpected)\n** TEST SUCCEEDED **',
      },
    ],
    'verified',
    '9/9 tests passed',
  ],
  [
    '9',
    'a check after a long text',
    [A, { run: `cat > notes.md <<'X'\n${'words '.repeat(400)}\nX\nnpm test`, exit: 1 }],
    'failed',
  ],
  ['11', 'lint covers nothing', [A, { run: 'npm run lint' }], 'unchecked'],
  [
    '11',
    'a typecheck names its kind',
    [A, { run: 'npx tsc --noEmit' }],
    'verified',
    'Types checked after the last edit, no test run was seen.',
  ],
  [
    '12',
    'a file behind a script',
    [A, { run: 'npm test -- src/a.test.ts', prints: PASS }],
    'unchecked',
    '12/12 tests passed (vitest) [subset] in a run of only a part.',
  ],
  ['12', 'a name filter', [A, { run: 'npx vitest run auth', prints: PASS }], 'unchecked'],
  [
    '12',
    'one project of a runner',
    [A, { run: 'npx vitest run --project ui', prints: PASS }],
    'unchecked',
  ],
  [
    '12',
    'all Go packages',
    [A, { run: 'go test ./...', prints: 'ok  \tshop/pay\t0.2s' }],
    'verified',
  ],
  [
    '12',
    'values of options are no filter',
    [A, { run: 'npx vitest run --reporter verbose --config vitest.ci.ts' }],
    'verified',
  ],
  [
    '13',
    'a pass in another folder',
    [edit('api/pay.ts'), { run: 'cd web && npm test' }],
    'unchecked',
    'The last passing check ran in another folder',
  ],
  [
    '13',
    'a pass in its own folder',
    [edit('api/pay.ts'), { run: 'cd api && npm test' }],
    'verified',
  ],
  ['13', 'a pass above', [edit('api/pay.ts'), { run: 'npm test' }], 'verified'],
  ['13', '--prefix', [edit('api/pay.ts'), { run: 'npm --prefix web test' }], 'unchecked'],
  [
    '13',
    'the folder of the call',
    [edit('api/pay.ts'), { run: 'npm test', at: `${ROOT}/web` }],
    'unchecked',
  ],
  ['13', 'a folder nobody can read', [A, { run: 'cd "$PKG" && npm test' }], 'unchecked'],
  [
    '13',
    'another checkout below',
    [edit('.claude/worktrees/x/pay.ts'), { run: 'npm test' }],
    'unchecked',
  ],
  [
    '13',
    'a note outside the project',
    [{ edit: '/private/tmp/notes.md' }, A, { run: 'npm test' }],
    'verified',
  ],
  [
    '14',
    'an edit after the pass',
    [A, { run: 'npm test' }, A],
    'unchecked',
    '1 file changed after the last passing check began',
  ],
  [
    '16',
    'a full pass after the failure',
    [A, { run: 'npm test', exit: 1 }, A, { run: 'npm test' }],
    'verified',
  ],
  [
    '16',
    'a pass elsewhere',
    [A, { run: 'cd api && npm test', exit: 1 }, { run: 'cd web && npm test' }],
    'failed',
  ],
  [
    '16',
    'a pass above the failure',
    [A, { run: 'cd api && npm test', exit: 1 }, { run: 'npm test' }],
    'verified',
  ],
  [
    '16',
    'a subset after a full failure',
    [
      A,
      { run: 'npx vitest run', prints: FAIL, exit: 1 },
      A,
      { run: 'npx vitest run src/pay.test.ts', prints: PASS },
    ],
    'failed',
    'A subset passed since. No full run was observed.',
  ],
  [
    '16',
    'the same subset again',
    [
      A,
      { run: 'npx vitest run src/pay.test.ts', exit: 1 },
      A,
      { run: 'npx vitest run src/pay.test.ts' },
      { run: 'npm test' },
    ],
    'verified',
  ],
  [
    '16',
    'a build that printed type errors',
    [A, { run: 'npm run build', prints: TS_ERROR, exit: 1 }, A, { run: 'npm run build' }],
    'verified',
  ],
  [
    '16',
    'unit tests after browser tests',
    [
      A,
      { run: 'npx playwright test', prints: '  1 failed\n  4 passed (3s)', exit: 1 },
      { run: 'npx vitest run', prints: PASS },
    ],
    'failed',
    '1 of 5 tests failed (playwright)',
  ],
  [
    '17',
    'an unseen run after the failure',
    [A, { run: 'npm test', exit: 1 }, { run: 'npm test | cat' }],
    'failed',
  ],
  [
    '17',
    'a later run that may have failed',
    [A, { run: 'npm test' }, { run: 'npm test && node deploy.mjs', exit: 1 }],
    'unchecked',
    'A check passed, and a later run of it may have failed. The command failed, and its output does not say which of its steps did.',
  ],
  [
    '17',
    'one of several that may have failed',
    [A, { run: 'npm test' }, { run: 'npm run lint && npm test && node deploy.mjs', exit: 1 }],
    'unchecked',
  ],
  [
    '17',
    'a later run that may have failed, and a pass after it',
    [A, { run: 'npm test' }, { run: 'npm test && node deploy.mjs', exit: 1 }, { run: 'npm test' }],
    'verified',
  ],
  [
    '17',
    'types that may have failed after the tests passed',
    [A, { run: 'npm test' }, { run: 'npx tsc && node deploy.mjs', exit: 1 }],
    'unchecked',
    'The command failed, and its output does not say which of its steps did.',
  ],
  [
    '17',
    'a later run beside a failure of nobody',
    [A, { run: 'npx vitest run' }, { run: 'npx vitest run | tail -9; cat a.log', prints: FAIL }],
    'unchecked',
    'may have failed',
  ],
  [
    '17',
    'an edit after the failure',
    [A, { run: 'npm test', exit: 1 }, A],
    'failed',
    '1 file changed after this check, so it may be out of date.',
  ],
];

describe('a failure that the output names and a pipe hides', () => {
  const SUITES = 'Test Suites: 1 failed, 3 passed, 4 total\nTests:       9 passed, 9 total\n';
  it.each<[string, string, string]>([
    [
      'a test file that did not load',
      ' Test Files  1 failed | 3 passed (4)\n      Tests  9 passed (9)\n',
      'Tests failed',
    ],
    ['an error outside the tests', `${PASS}     Errors  1 error\n`, 'Tests failed'],
    ['a jest suite that did not run', SUITES, 'Tests failed'],
    ['the same in a package', SUITES.replace(/^/gm, 'packages/api test: '), 'Tests failed'],
    [
      'an error of no browser test',
      '  1 error was not a part of any test, see above\n  9 passed (3s)\n',
      'Tests failed',
    ],
    [
      'a script that failed',
      `${PASS} ELIFECYCLE  Test failed. See above for more details.\n`,
      'the run failed',
    ],
    ['npm', `${PASS}npm error Lifecycle script \`test\` failed with error:\n`, 'the run failed'],
    [
      'too little coverage',
      `${PASS}ERROR: Coverage for lines (50%) does not meet global threshold (80%)\n`,
      'the run failed',
    ],
    [
      'a script that printed no counts',
      ' ELIFECYCLE  Command failed with exit code 2.\n',
      'Tests failed',
    ],
  ])('is a failure: %s', (_, prints, says) => {
    const { view, trust } = session([A, { run: 'npm test 2>&1 | tail -20', prints }]);
    expect(trust?.state).toBe('failed');
    expect(view.verdict.headline).toContain(says);
  });

  it('belongs to the step after the last that passed', () => {
    const prints = `${PASS}src/a.ts(1,1): bad\n ELIFECYCLE  Command failed with exit code 1.\n`;
    const { view } = session([A, { run: 'npm test && npm run build 2>&1 | tail', prints }]);
    expect(view.verified.runs.map((run) => [run.method, run.outcome])).toEqual(
      expect.arrayContaining([
        ['test', 'pass'],
        ['build', 'fail'],
      ]),
    );
  });
});

describe('which pass closes which failure', () => {
  const failing = (run: string) => ({ run, exit: 1 });
  it.each([
    ['npm run test:e2e', 'npm run test:unit'],
    ['npm test', 'npm run test:unit'],
    ['npm run test:unit', 'npm test'],
    ['cargo test', 'npm test'],
    ['go vet ./...', 'go build ./...'],
    ['pnpm --filter api test', 'pnpm --filter web test'],
    ['npm test -w api', 'npm test --workspace=web'],
    ['yarn workspace api test', 'yarn workspace web test'],
    ['pnpm -r test', 'pnpm test'],
    ['./gradlew :api:test', './gradlew :web:test'],
    ['npx vitest run --config e2e.config.ts', 'npx vitest run'],
    ['npx tsc -p tsconfig.app.json', 'npx tsc --noEmit'],
    ['xcodebuild test -scheme Shop', 'xcodebuild test -scheme Admin'],
    ['npx vitest run a.test.ts && npx jest b', 'npx vitest run'],
    ['make test', 'npm test'],
    ['go test -race ./...', 'go test ./...'],
    ['go test -tags=integration ./...', 'go test ./...'],
    ['cargo test --all-features', 'cargo test'],
    ['cargo test -- --ignored', 'cargo test'],
    ['npm test -- --coverage', 'npm test'],
    ['npx vitest run --coverage', 'npm test'],
    ['npx eslint . --max-warnings 0', 'npx eslint .'],
    ['npx tsc --build', 'npx tsc --noEmit'],
    ['E2E=1 npm test', 'npm test'],
    ['npm test', 'SUITE=unit npm test'],
    ['npm test', 'npm test -- --some-option'],
    ['go test ./...', 'go test .'],
    ['go test ./...', 'go test'],
    ['go vet ./...', 'go vet .'],
    ['npx jest', 'npx jest -o'],
    ['npx jest', 'npx jest -f'],
    ['npm test', 'npm test -- --project ui'],
    ['go test -tags api,db ./...', 'go test -tags api,web ./...'],
    ['cargo test --features api,db', 'cargo test --features api,web'],
    ['npx eslint . --ext .ts,.tsx', 'npx eslint . --ext .js'],
    ['npx eslint . --max-warnings 0', 'npx eslint . --max-warnings 50'],
    ['npx vitest run --project ui', 'npx vitest run --project api'],
    ['npx vitest run a.test.ts', 'npx vitest run b.test.ts --reporter=verbose'],
    ['go test -run TestPay ./...', 'go test -run TestCart -v ./...'],
  ])('%s is not answered by %s', (failed, passed) => {
    expect(session([A, failing(failed), { run: passed }]).trust?.state).toBe('failed');
  });

  it.each([
    ['npm test', 'npm run test'],
    ['npm test -- a.test.ts', 'npm test'],
    ['npx vitest run a.test.ts', 'npm test'],
    ['npx vitest run a.test.ts', 'npx vitest run --reporter=dot'],
    ['cargo test pay', 'cargo test'],
    ['cargo check', 'cargo build'],
    ['mvn test', 'mvn -q verify'],
    ['./gradlew :api:test', './gradlew test'],
    ['npx tsc --noEmit', 'npm run typecheck'],
    ['npx tsc -p tsconfig.app.json', 'npx tsc --build'],
    ['pnpm --filter api test', 'pnpm --filter api test'],
    ['pnpm -F api test', 'pnpm -r test'],
    ['npx eslint .', 'npm run lint && npm test'],
    ['npx eslint .', 'npx eslint . --max-warnings 0 --fix'],
    ['npm test', 'CI=1 npm test -- --coverage --reporter dot'],
    ['go test ./...', 'go test -race -count=1 -v ./...'],
    ['go test -race -run TestPay ./...', 'go test ./... -race'],
    ['npx jest -i pay', 'npx jest --maxWorkers 2 --silent'],
    ['pytest -x -k pay', 'pytest -q --cov=shop'],
    ['make test', 'make -j4 test'],
    ['npx vitest run --project ui', 'npx vitest run'],
    ['npx playwright test --project=chromium', 'npx playwright test'],
    ['npx eslint . --max-warnings 50', 'npx eslint . --max-warnings 0'],
    ['npx vitest run', 'NODE_OPTIONS=--max-old-space-size=4096 npx vitest run'],
    ['pytest', 'PYTHONPATH=. pytest --no-header'],
    ['npx jest', 'npx jest --forceExit'],
    ['go test ./...', 'go test -coverprofile=c.out ./...'],
    ['go test .', 'go test ./...'],
    ['cargo test', 'cargo test -- --test-threads=1'],
    ['npx vitest run a.test.ts', 'npx vitest run a.test.ts --reporter=verbose'],
    ['pytest -k pay', 'pytest -k pay -x --tb short'],
  ])('%s is answered by %s', (failed, passed) => {
    expect(session([A, failing(failed), { run: passed }]).trust?.state).not.toBe('failed');
  });

  it('waits for every step that may have failed when none of them said so', () => {
    const steps = [
      A,
      failing('npm run lint && npx tsc && npm test'),
      { run: 'npm run lint' },
      { run: 'npx tsc' },
    ];
    expect(session(steps).trust?.state).toBe('failed');
    const { state, trust } = session([...steps, { run: 'npm test' }]);
    expect(trust?.state).toBe('verified');
    expect(state.issues.every((issue) => issue.resolvedSeq !== undefined)).toBe(true);
  });

  it('judges hundreds of open failures without holding everything else up', () => {
    const steps = Array.from({ length: 300 }, (_, i) =>
      i % 2 ? failing(`npm run test:s${i}`) : { run: 'npx vitest run' },
    );
    const start = performance.now();
    const { state } = session([A, ...steps]);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(openFailures(state.verifications)).toHaveLength(150);
  });

  it('reads both scripts that fail as two failures, and one that fails twice as one', () => {
    const { state } = session([
      A,
      failing('npm run test:e2e'),
      failing('npm run test:unit'),
      failing('npm run test:unit'),
    ]);
    expect(openFailures(state.verifications).map((run) => run.check)).toEqual([
      'npm run test:unit',
      'npm run test:e2e',
    ]);
  });
});

describe('a result that hides beside other words', () => {
  it.each([
    ['npm run lint ||\n  npm test', ''],
    ['npm run lint || ((npm run fix) && npm test)', ''],
    ['node --test | tail -9', '# pass 9\n# fail 0\n# cancelled 1\n'],
    [
      'bundle exec rspec | tail -3',
      '10 examples, 0 failures, 1 error occurred outside of examples\n',
    ],
    [
      'cargo test 2>&1 | tail -4',
      'test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\nerror: test failed, to rerun pass `--test api`\n',
    ],
    [
      'pytest --cov 2>&1 | tail -3',
      'FAIL Required test coverage of 80% not reached. Total coverage: 61.00%\n===== 10 passed in 1.20s =====\n',
    ],
  ])('is not taken for a pass: %s', (run, prints) => {
    expect(session([A, { run, prints }]).trust?.state).not.toBe('verified');
  });

  it('is one when the group after "||" has ended', () => {
    const run = 'npm run lint || (npm run fix); npm test';
    expect(session([A, { run, prints: PASS }]).trust?.state).toBe('verified');
  });
});

describe('verdict rules', () => {
  it.each(rows)('rule %s: %s', (_rule, _what, steps, trust, says) => {
    const { view, trust: listed } = session(steps);
    expect(listed?.state).toBe(trust);
    // The report and the list are one judgment.
    const tone = { verified: 'pass', failed: 'fail', unchecked: 'attention' }[trust];
    expect(view.verdict.tone).toBe(tone);
    expect(view.changes.files.every((f) => f.verifiedAfter)).toBe(
      trust === 'verified' ||
        (view.verified.unverifiedFiles.length === 0 &&
          (trust === 'failed' ||
            (trust === 'unchecked' && /result not known/.test(view.verdict.headline)))),
    );
    if (says) expect(`${view.verdict.headline}\n${view.verdict.because ?? ''}`).toContain(says);
  });

  it('rule 14: a run that began before the edit did not see it', () => {
    const b = new EventBuilder('claude-code:rules');
    const state = createInitialState({
      sessionId: 'claude-code:rules',
      provider: 'claude-code',
      providerSessionId: 'rules',
      cwd: ROOT,
    });
    const [call, result] = b.command('t', 'npm test', PASS);
    const events = [b.sessionStarted(ROOT), b.turnStarted('Go')];
    if (!call || !result) throw new Error('no run');
    const edits = b.edit('e', `${ROOT}/src/pay.ts`, 1, 0);
    // The check starts, the edit happens, the check ends.
    const late = { ...result, ts: '2026-08-16T11:00:00.000Z' };
    for (const [seq, event] of [...events, call, ...edits, late].entries())
      applyEvent(state, { ...event, seq });
    expect(summarizeSession(state).trust?.state).toBe('unchecked');
  });

  it('rule 18: names the newest failure with its own count, in every place', () => {
    const FIVE = '      Tests  5 failed | 7 passed (12)\n';
    const { view } = session([
      A,
      { run: 'npx vitest run', prints: FIVE, exit: 1 },
      A,
      { run: 'npx vitest run', prints: '      Tests  1 failed | 11 passed (12)\n', exit: 1 },
    ]);
    expect(view.verdict.headline).toContain('1 of 12 tests failed');
    expect(
      view.review.items.filter((r) => r.rule === 'verification-failed').map((r) => r.label),
    ).toEqual(['1 test failing (vitest)']);
    expect(view.left.items.filter((i) => i.status === 'failing').map((i) => i.text)).toEqual([
      '1 of 12 tests failed (vitest)',
    ]);
  });

  it('counts one error as one error', () => {
    const titles = (prints: string) =>
      session([A, { run: 'npx tsc --noEmit', prints, exit: 2 }])
        .view.review.items.filter((r) => r.rule === 'verification-failed')
        .map((r) => r.label);
    const error = (line: number) => `src/pay.ts(${line},1): error TS2322: Type is wrong.\n`;
    expect(titles(error(1))).toEqual(['Typecheck failing (tsc) (1 error)']);
    expect(titles(error(1) + error(2))).toEqual(['Typecheck failing (tsc) (2 errors)']);
  });
});

describe('what limits the result of a run', () => {
  it.each<[string, Step, string, string | undefined]>([
    ['nothing', { run: 'npx vitest run', prints: FAIL, exit: 1 }, 'fail', undefined],
    [
      'a pipe',
      { run: 'npx tsc --noEmit | head -5' },
      'unknown',
      'The output shows no result of tsc that can be read, and the pipe hid its exit code.',
    ],
    [
      'a background run',
      { run: 'npx vitest run', background: true },
      'unknown',
      'The result of the background run was not observed.',
    ],
    [
      'an end before the result',
      { run: 'npx vitest run', cut: true },
      'unknown',
      'vitest was refused, cancelled or cut off before it finished.',
    ],
    [
      'no exit code',
      { run: 'npx tsc --noEmit' },
      'pass',
      'Read from the output; the command reported no exit code.',
    ],
    [
      'printed results that passed and a command that did not',
      { run: 'npx vitest run', prints: PASS, exit: 1 },
      'partial',
      'The printed results passed, but the command ended with an error.',
    ],
    [
      'printed results that passed and another step that failed',
      { run: 'npx vitest run && git push', prints: `${PASS}! [rejected] main -> main`, exit: 1 },
      'pass',
      'Its results passed, and the command ended with an error.',
    ],
    [
      'a script that may go on, in a command that failed',
      { run: 'npm test && git push', prints: `${PASS}error: failed to push some refs`, exit: 1 },
      'unknown',
      'The printed results passed, the command ended with an error, and the records do not show which step failed.',
    ],
    [
      'a pipe behind printed results',
      { run: 'npx vitest run 2>&1 | tail -5', prints: PASS },
      'pass',
      'Read from the printed results; the pipe hid the exit code.',
    ],
    [
      'printed results with an error of anybody below them',
      { run: 'npx vitest run; ./sync.sh; echo done', prints: `${PASS}Error: no database\ndone\n` },
      'unknown',
      'The printed result may not be the last word of vitest, and a later step of the command hid its exit code.',
    ],
    [
      'a check that an earlier step may have kept from running',
      { run: 'if ./gen.sh; then npm test; fi', prints: 'ready\n' },
      'unknown',
      'The records do not show whether the check ran.',
    ],
    [
      'a word that the command prints when the check failed',
      { run: 'npm test > /dev/null 2>&1 && echo OK || echo FAILED', prints: 'FAILED\n' },
      'fail',
      'Read from how the command ended; the output showed no result that Salidium can read.',
    ],
  ])('says so for %s', (_, step, outcome, note) => {
    const { view } = session([step]);
    const [run] = view.verified.runs;
    expect([run?.outcome, run?.note]).toEqual([outcome, note]);
  });

  it('has words for a result that is not known, whatever the records hold', () => {
    expect(explainRun({ outcome: 'unknown' })).toBe('The records do not show how it ended.');
    expect(explainRun({ outcome: 'pass', caveats: ['a-code-of-a-later-version'] })).toBeUndefined();
  });

  it('speaks of a check in words, never with a code', () => {
    const { state, view } = session([{ run: 'npx tsc --noEmit | head -5' }]);
    expect(view.verified.runs[0]?.note).toContain('the pipe hid its exit code');
    const page = recordText(state);
    expect(page).toContain('The exit code of this check is not recorded');
    expect(`${JSON.stringify(view.verdict)}${page}`).not.toMatch(/exit-hidden|hidden-by/);
  });
});

it.each<[string, string, string]>([
  ['make test', '', 'Tests passed (make)'],
  [
    'python -m unittest',
    'Ran 7 tests in 0.010s\n\nOK (skipped=1)\n',
    '6/7 tests passed, 1 skipped (unittest)',
  ],
  [
    'python3 -m unittest discover -s tests',
    'Ran 7 tests in 0.010s\n\nFAILED (failures=1, errors=1)\n',
    '2 of 7 tests failed (unittest)',
  ],
  [
    'python -m unittest tests.test_pay',
    'Ran 2 tests in 0.010s\n\nOK\n',
    '2/2 tests passed (unittest) [subset]',
  ],
  ['python -m unittest', 'Ran 0 tests in 0.000s\n\nNO TESTS RAN\n', 'No tests ran (unittest)'],
  ['make test', 'Ran 7 tests in 0.010s\n\nOK\n', '7/7 tests passed (unittest)'],
])('%s is a test run', (run, prints, label) => {
  expect(
    session([{ edit: 'a.py' }, { run, prints }]).view.verified.runs.map((row) => row.label),
  ).toEqual([label.replace(' (make)', ' (make) (exit inferred)')]);
});
