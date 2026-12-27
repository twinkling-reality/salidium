import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { composeCanvasSpec } from '../canvas/composeCanvasSpec.ts';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { recordText } from '../testing/recordText.ts';
import { plannedChecks } from './classifyCommand.ts';

/** Checks that said nothing about the code, however their command ended. `records` is what Claude Code lists. */
type Step =
  | string
  | { run: string; prints?: string; exit?: number; records?: string[]; background?: true };

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)\n';
const PAY = 'src/pay.ts';
const TESTS: Step = { run: 'npx vitest run', prints: PASS };

const whole = (name: string) => (name.startsWith('/') ? name : `${ROOT}/${name}`);

function result(b: EventBuilder, id: string, prints: string, records?: string[]): StoredEvent {
  return b.toolCompleted(id, 'Bash', {
    kind: 'command',
    exit: { observation: 'inferred-success' },
    outputExcerpt: prints,
    outputChars: prints.length,
    truncated: false,
    ...(records
      ? {
          changed: {
            files: records.map((name) => ({
              path: whole(name),
              change: 'update' as const,
              linesAdded: 1,
              linesRemoved: 1,
              applied: true,
            })),
            complete: true as const,
          },
        }
      : {}),
  });
}

function fold(events: readonly StoredEvent[]) {
  const state = createInitialState({
    sessionId: 'claude-code:shop',
    provider: 'claude-code',
    providerSessionId: 'shop',
    cwd: ROOT,
  });
  events.forEach((event, seq) => {
    applyEvent(state, { ...event, seq });
  });
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  const view = projectSession(state, now);
  return {
    view,
    record: recordText(state, events),
    summary: summarizeSession(state, now),
    trust: summarizeSession(state, now).trust?.state,
  };
}

function session(...steps: Step[]) {
  const b = new EventBuilder('claude-code:shop');
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if (typeof step === 'string') {
      events.push(...b.edit(id, whole(step), 3, 1));
      return;
    }
    const { run: command, background } = step;
    events.push(
      b.toolCalled(id, 'Bash', {
        kind: 'command',
        command,
        ...(background ? { background } : {}),
      }),
    );
    const prints = step.prints ?? '';
    events.push(
      step.exit ? b.toolFailed(id, 'Bash', prints, step.exit) : result(b, id, prints, step.records),
    );
  });
  events.push(b.turnEnded('Done.'));
  return fold(events);
}

describe('what stands behind a check that fails', () => {
  /** Read with bash and zsh: each of these commands ends with an error when `npm test` does. */
  it.each([
    'npm test || exit 1; echo done',
    'npm test || { tail log; exit 1; }; echo done',
    'npm test || {\n  cat log\n  exit 1\n}\necho done',
    'npm test || (echo bad && exit 1)',
    'npm test || { echo bad && exit 1; }; echo done',
    'npm test || (exit 1) || exit 1; echo done',
    '(npm test || exit 1) && echo done',
    'npm test && { git add -A; git commit -m x; }',
    'set -e; npm test || (exit 1); echo done',
    'set -euo pipefail\nnpm test | tee log\necho done',
    'set -e; { npm test; echo ok; }',
    'set -eo pipefail; { npm test; npm run build; } 2>&1 | tail -20',
    'npm test || (tail log; exit 1)',
  ])('does not hide it: %s', (run) => {
    expect(plannedChecks(run)[0]).toBeDefined();
    expect(plannedChecks(run)[0]?.hiddenBy).toBeUndefined();
  });

  /** And these can end without one. */
  it.each([
    'npm test || (exit 1); git status',
    'npm test || { tail log; false; }; git diff --stat',
    'npm test || (exit 1) | cat',
    '(npm test || exit 1); echo done',
    'npm test; set -e; echo done',
    'set -e; set +e; npm test; echo done',
    'set -e; { npm test > t.log 2>&1; echo OK; } | tail -1',
    'set -e; { npm test; npm run build; } 2>&1 | tail -20',
    'set -e; { npm test; echo ok; } || echo failed',
    'set -e; (npm test; echo ok) && echo done',
    'set -e\nfor p in a b; do\n  npm test\n  echo $p\ndone | tail -3',
    'set -e\nif\n  npm test\n  echo ok\nthen echo done; fi',
    '{ npm test || exit 1; echo ok; } | tail -1',
    'npm test || { exit 0; exit 2; }',
    'npm test || { if [ -f x ]; then exit 0; fi; exit 1; }',
  ])('hides it: %s', (run) => {
    expect(plannedChecks(run)[0]?.hiddenBy).toBeDefined();
    expect(session(PAY, { run, prints: 'done\n' }).trust).toBe('unchecked');
    const failedBefore = session(PAY, { run: 'npm test', exit: 1 }, { run, prints: 'done\n' });
    expect(failedBefore.trust).toBe('failed');
  });
});

describe('a line that `echo` prints only when the check before it ended one way', () => {
  it.each([
    // What the failure would have printed is not there.
    ['npm test || (echo bad; exit 1); echo done', 'verified'],
    ['npm test || { [ -f x ] && exit 1; echo go on; }; echo done', 'verified'],
    [
      'npm test || {\n  if [ -f x ]; then\n    exit 1\n  fi\n  echo go on\n}\necho done',
      'verified',
    ],
    ['npm test || { tail log || exit 1; echo go on; }; echo done', 'verified'],
    ['npm test || { (exit 1); echo go on; }; echo done', 'verified'],
    ['npm test || (echo bad; exit 1) || true; echo done', 'verified'],
    ['( (npm test || exit 1) || echo x ); echo done', 'verified'],
    // What the pass would have printed is not there.
    ['(cd web && npm test || exit 1; echo x); echo done', 'failed'],
    ['npm test && echo ok; echo done', 'failed'],
  ])('tells how it ended: %s', (run, trust) => {
    expect(plannedChecks(run)[0]?.hiddenBy).toBeDefined();
    expect(session(PAY, { run, prints: 'done\n' }).trust).toBe(trust);
  });
});

describe('gradle told to leave the tests out', () => {
  const prints = 'BUILD SUCCESSFUL in 1s\n';
  it.each([
    './gradlew check -x test',
    './gradlew -x test check',
    './gradlew check --exclude-task test',
    './gradlew check -x :app:test',
  ])('did not test: %s', (run) => {
    const failed: Step = { run: './gradlew test', exit: 1 };
    expect(session(PAY, { run, prints }).trust).toBe('unchecked');
    expect(session(PAY, failed, { run, prints }).trust).toBe('failed');
  });
  it.each([
    'mvn verify "-DskipTests"',
    "mvn install '-DskipTests=true'",
    "./gradlew check -x 'test'",
    'turbo run test --dry=json',
  ])('did not test in another way of writing it either: %s', (run) => {
    expect(session(PAY, { run, prints }).view.verdict.headline).not.toMatch(/^Tests passed/);
  });

  it('tested where it leaves out something else', () => {
    expect(plannedChecks('./gradlew test -x lint')).toMatchObject([{ method: 'test' }]);
    expect(plannedChecks('./gradlew build -x test')).toMatchObject([{ method: 'build' }]);
  });
});

describe('a script of the project that prints results of tests', () => {
  const said = 'scripts/check.sh ran them, and what it covers is not known.';

  it.each([
    ['sh scripts/check.sh', PASS],
    ['CI=1 LEVEL=2 sh scripts/check.sh', PASS],
    ['./scripts/check.sh; echo "exit $?"', `${PASS}exit 0\n`],
  ])('has run them, and what it covers is not known: %s', (run, prints) => {
    const { trust, view } = session(PAY, { run, prints });
    expect(trust).toBe('unchecked');
    expect(view.verdict.because).toContain(said);
    expect(view.verdict.because).not.toContain('part');
    expect(view.verified.runs.at(-1)?.note).not.toContain('part');
  });

  it('may have failed after them when something hides its end', () => {
    for (const run of [
      'bash -e ./scripts/check.sh 2>&1 | tail -30',
      './scripts/check.sh || true',
    ]) {
      const { trust, view } = session(PAY, { run, prints: PASS });
      expect(trust).toBe('unchecked');
      expect(view.verdict.because).toMatch(
        /^The records do not show how the script ended after its tests/,
      );
    }
  });

  it('is read whatever ran in it', () => {
    const go = '?   \tshop/cmd\t[no test files]\nok  \tshop/pay\t0.4s\n';
    const { view } = session(PAY, { run: 'sh scripts/check.sh', prints: go });
    expect(view.verdict.because).toBe(`Tests passed (go). ${said}`);
  });

  it('shows a failure, which only the same script answers', () => {
    const run = './scripts/check.sh || true';
    expect(session(PAY, TESTS, { run, prints: FAIL }).trust).toBe('failed');
    // Behind `|| true` nobody sees how it ended.
    expect(session(PAY, { run, prints: FAIL }, { run, prints: PASS }).trust).toBe('failed');
    const seen = { run: './scripts/check.sh', prints: PASS };
    expect(session(PAY, { run, prints: FAIL }, seen).trust).toBe('unchecked');
    // What `-q` means is written in the script.
    const quick = { run: './scripts/check.sh -q || true', prints: PASS };
    expect(session(PAY, { run, prints: FAIL }, quick).trust).toBe('failed');
  });

  it.each<[string, string, string, 'verified' | 'failed']>([
    [
      'a whole run of the program that failed in it',
      'scripts/test.sh',
      'npx vitest run',
      'verified',
    ],
    ['the script of the package that runs it', 'sh scripts/check.sh', 'npm test', 'verified'],
    ['a part of it', 'scripts/test.sh', 'npx vitest run src/a.test.ts', 'failed'],
    ['itself with other words', 'scripts/test.sh', 'scripts/test.sh --unit', 'failed'],
    ['itself with another setting', 'scripts/test.sh', 'LEVEL=2 scripts/test.sh', 'failed'],
    ['a run with settings of its own', 'scripts/test.sh', 'npx vitest run -c e2e.ts', 'failed'],
    ['another program', 'scripts/test.sh', 'npx jest', 'failed'],
    ['another script', 'scripts/test.sh', 'scripts/check.sh', 'failed'],
    ['what may leave its own tests out', 'scripts/e2e-tests.sh', 'npx vitest run', 'failed'],
  ])('is answered or not by %s', (_, script, run, trust) => {
    const passed = { run, prints: PASS };
    expect(session(PAY, { run: script, prints: FAIL, exit: 1 }, passed).trust).toBe(trust);
  });

  it.each<[string, string, 'verified' | 'failed']>([
    ['npm test', 'npx vitest run', 'failed'],
    ['npm test', 'npm test', 'verified'],
    ['npm test', 'pnpm run test', 'verified'],
    ['scripts/test.sh', 'npx vitest run', 'failed'],
    ['scripts/test.sh', 'npm test', 'failed'],
    ['npx vitest run --coverage', 'npx vitest run --coverage', 'verified'],
  ])('is not answered by the tests that passed in it: %s, then %s', (run, next, trust) => {
    const ended = { run, prints: PASS, exit: 1 };
    const later = { run: next, prints: PASS };
    expect(session(PAY, ended, later).trust).toBe(trust);
    // A failure of the tests before it changes nothing about that.
    const failed = { run, prints: FAIL, exit: 1 };
    expect(session(PAY, failed, ended, later).trust).toBe(trust);
  });

  it.each(['./scripts/check.sh', 'bash scripts/check.sh', 'zsh -e "./scripts/check.sh"'])(
    'is the same however it is started: %s',
    (run) => {
      const failed = { run: 'sh scripts/check.sh', prints: FAIL, exit: 1 };
      expect(session(PAY, failed, { run, prints: PASS }).trust).toBe('unchecked');
    },
  );

  it('takes nothing from a run of all tests beside it', () => {
    const { trust, view } = session(PAY, { run: 'npm test && sh scripts/check.sh', prints: PASS });
    expect(trust).toBe('verified');
    expect(view.verified.runs.map(({ check, outcome }) => [check, outcome])).toEqual([
      ['sh scripts/check.sh', 'unknown'],
      ['npm test', 'pass'],
    ]);
  });

  it('checked nobody knows what when it printed no result, and to print it is no check', () => {
    const [run] = session(PAY, { run: 'sh scripts/check.sh' }).view.verified.runs;
    expect([run?.outcome, run?.note]).toEqual([
      'unknown',
      'The script ended without an error, and the records do not show what it checked.',
    ]);
    expect(session(PAY, { run: 'cat scripts/check.sh', prints: PASS }).view.verified.runs).toEqual(
      [],
    );
    expect(
      session(PAY, { run: 'python3 scripts/report.py', prints: PASS }).view.verified.runs,
    ).toEqual([]);
  });
});

describe('a pattern for the names of the tests', () => {
  // `node --test` ran 3 tests in a project where `test/*.test.js` was one of them.
  it.each([
    'node --test tests/*.test.mjs',
    'node --test "src/**/*.spec.ts"',
    'node --test tests/unit/*.test.mjs',
    'node --test tests/pay*.test.mjs',
    'mocha test/**/*.js',
    'mocha lib/*.js',
    'pytest tests/test_*.py',
    'npx jest *.spec.js',
    "npx vitest run '**/*.spec.ts'",
  ])('is a part: %s', (run) => {
    const { trust, view } = session(PAY, { run, prints: PASS });
    expect(trust).toBe('unchecked');
    expect(view.verdict.because).toContain('only a part');
  });
  it.each([
    ['node --test', 'node --test test/*.test.js'],
    ['npm test', 'npx vitest run "src/**/*.test.ts"'],
    ['pytest', 'pytest tests/test_*.py'],
  ])('answers no failure of all tests: %s, then %s', (all, run) => {
    const { trust, view } = session(
      PAY,
      { run: all, prints: FAIL, exit: 1 },
      { run, prints: PASS },
    );
    expect(trust).toBe('failed');
    expect(view.verdict.because).toContain('No full run was observed');
  });
});

describe('a script that runs some of the tests', () => {
  it.each(['npm run test:unit', 'pnpm test:changed', 'yarn test:unit:ci', 'deno task test:unit'])(
    'is a part: %s',
    (run) => {
      const { trust, view } = session(PAY, { run, prints: PASS });
      expect(trust).toBe('unchecked');
      expect(view.verdict.because).toContain('only a part');
      expect(session(PAY, TESTS, { run, exit: 1 }).trust).toBe('failed');
      expect(session(PAY, { run, exit: 1 }, { run, prints: PASS }).trust).toBe('unchecked');
    },
  );
  it.each([
    'npm run test:watch',
    'pnpm test:unit:watch',
    'yarn test:watch',
    'deno task test:watch',
  ])('is no check while it watches: %s', (run) => {
    expect(session(PAY, { run, prints: PASS }).view.verified.runs).toEqual([]);
    expect(session(PAY, TESTS, { run, exit: 1 }).trust).toBe('verified');
  });
  it.each(['npm test', 'npm run test:ci', 'pnpm test:run', 'yarn test:coverage', 'deno task test'])(
    'is the whole by custom: %s',
    (run) => expect(session(PAY, { run, prints: PASS }).trust).toBe('verified'),
  );
});

describe('a run without a single test', () => {
  const quiet = (run: string, prints: string) => session(PAY, { run, prints }).trust;
  it.each([
    ['npx jest --passWithNoTests', 'No tests found, exiting with code 0\n'],
    ['npx playwright test', '\n  12 skipped\n'],
    ['mvn test', '[INFO] Tests are skipped.\n[INFO] BUILD SUCCESS\n'],
    ['mvn test', '[INFO] No tests to run.\n[INFO] BUILD SUCCESS\n'],
    ['./gradlew test', '> Task :test NO-SOURCE\n\nBUILD SUCCESSFUL in 1s\n'],
    ['dotnet test', 'No test is available in shop.dll.\n'],
  ])('is no pass: %s', (run, prints) => {
    expect(quiet(run, prints)).toBe('unchecked');
  });

  it.each([
    ['./gradlew test', '> Task :api:test NO-SOURCE\n> Task :web:test\n\nBUILD SUCCESSFUL in 1s\n'],
    ['./gradlew test', '> Task :test UP-TO-DATE\n\nBUILD SUCCESSFUL in 1s\n'],
    ['./gradlew build', '> Task :test NO-SOURCE\n\nBUILD SUCCESSFUL in 1s\n'],
    ['mvn test', '[INFO] No tests to run.\n[INFO] Tests run: 4, Failures: 0, Errors: 0\n'],
  ])('is a pass where another task tested, or where it built: %s', (run, prints) => {
    expect(quiet(run, prints)).toBe('verified');
  });
});

describe('a command whose result is read before its call', () => {
  it('changed its files when it ended, after the tests', () => {
    const b = new EventBuilder('claude-code:shop');
    const before = [
      b.sessionStarted(ROOT),
      b.turnStarted('Work'),
      ...b.edit('e', whole(PAY), 3, 1),
    ];
    const call = b.toolCalled('g', 'Bash', { kind: 'command', command: 'python3 gen.py' });
    const tests = [
      b.toolCalled('t', 'Bash', { kind: 'command', command: 'npx vitest run' }),
      result(b, 't', PASS),
    ];
    const changed = result(b, 'g', '', [PAY]);
    const end = b.turnEnded('Done.');
    expect(fold([...before, call, ...tests, changed, end]).trust).toBe('unchecked');
    expect(fold([...before, ...tests, changed, call, end]).trust).toBe('unchecked');
  });
});

describe('files that different checks cover', () => {
  const TYPES: Step = { run: 'npx tsc --noEmit' };
  const said = (...steps: Step[]) => {
    const { view, summary } = session(...steps);
    const moves = composeCanvasSpec(view).brief?.moves ?? [];
    const brief = moves
      .filter((move) => move.kind === 'epistemic-verification')
      .flatMap((move) => move.segments)
      .map((segment) => ('text' in segment ? segment.text : segment.label))
      .join('');
    return { because: view.verdict.because, by: summary.trust?.checkedBy, brief };
  };

  it('are not all covered by the tests, when one changed after them', () => {
    const { because, by } = said(PAY, TESTS, 'src/cart.ts', TYPES);
    expect(because).toBe('No test covers the last change of cart.ts, only a type check.');
    expect(by).toBe('typecheck');
  });

  it('say what holds for a file that only its types were checked again', () => {
    const { because } = said(PAY, TESTS, PAY, TYPES);
    expect(because).toBe('Types checked after the last edit, no full test run covers it.');
    expect(said(PAY, TYPES).because).toBe(
      'Types checked after the last edit, no test run was seen.',
    );
  });

  it('are counted for the run that is named, and the rest for the others', () => {
    const inside = (folder: string): Step => ({
      run: `cd ${folder} && npx vitest run`,
      prints: PASS,
    });
    const { because, brief } = said('api/a.ts', 'web/b.ts', inside('api'), inside('web'));
    expect(because).toBe('It covers 1 of 2 files changed, other checks the rest.');
    expect(brief).toContain('covering 1 of 2 modified files');
    expect(brief).toContain('Other checks cover 1 more.');
  });

  it('do not make a build that wrote files part of the tests before it', () => {
    const build = { run: 'npm run build', records: ['src/gen/api.ts'] };
    expect(said(PAY, TESTS, build).because).toBe(
      'No test covers the last change of api.ts, only a build.',
    );
  });
});

describe('a check of Go in one folder', () => {
  it('says nothing about the folders below', () => {
    const run = { run: 'go test .', prints: 'ok  \tshop\t0.1s\n' };
    expect(session('pay.go', run).trust).toBe('verified');
    expect(session('api/pay.go', run).trust).toBe('unchecked');
    expect(session('api/pay.go', { ...run, run: 'cd api && go test .' }).trust).toBe('verified');
    expect(session('api/pay.go', { ...run, run: 'go test ./...' }).trust).toBe('verified');
  });
});

describe('a check that is not there', () => {
  const NO_PACKAGE = [
    'npm error code ENOENT',
    'npm error syscall open',
    'npm error path /x/package.json',
    'npm error errno -2',
    "npm error enoent Could not read package.json: Error: ENOENT: no such file or directory, open '/x/package.json'",
    'npm error enoent This is related to npm not being able to find a file.',
    'npm error enoent',
    'npm error A complete log of this run can be found in: /x/a.log\n',
  ].join('\n');
  const BEGAN = '\n> shop@1.0.0 test\n> sh test.sh\n\n';

  /** What npm, pnpm, make, deno, cargo, uv, Python and the shells print; yarn, bun and gradle by their sources. */
  it.each<[string, string, number]>([
    ['npm run check', 'npm error Missing script: "check"\nnpm error\nnpm error   npm run\n', 1],
    [
      'pnpm run check',
      ' ERR_PNPM_NO_SCRIPT  Missing script: check\n\nCommand "check" not found.\n',
      1,
    ],
    [
      'pnpm check',
      'undefined\n ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "check" not found\n',
      254,
    ],
    ['yarn check', 'error Command "check" not found.\n', 1],
    ['bun run check', 'error: Script not found "check"\n', 1],
    ['npm run typecheck', 'npm ERR! Missing script: "typecheck"\n', 1],
    ['npm test', NO_PACKAGE, 254],
    ['make test', "make: *** No rule to make target `test'.  Stop.\n", 2],
    ['./gradlew check', "FAILURE: Build failed\nTask 'check' not found in root project 'x'.\n", 1],
    ['python3 -m pytest', '/opt/homebrew/bin/python3.15: No module named pytest\n', 1],
    [
      'uv run pytest',
      'error: Failed to spawn: `pytest`\n  Caused by: No such file (os error 2)\n',
      2,
    ],
    ['mvn clean test', '(eval):1: command not found: mvn\n', 127],
    ['./gradlew clean test', 'bash: line 1: ./gradlew: No such file or directory\n', 127],
    ['./gradlew clean test', 'zsh: permission denied: ./gradlew\n', 126],
  ])('did not fail, and leaves the session as it was: %s', (run, prints, exit) => {
    const { trust, view } = session(PAY, TESTS, { run, prints, exit });
    expect(trust).toBe('verified');
    expect(view.changes.files).toMatchObject([{ verifiedAfter: true }]);
    expect(session(PAY, { run, prints, exit }).trust).toBe('unchecked');
  });

  it('says that nothing ran, or that a program was missing on the way', () => {
    const missing = session(PAY, {
      run: 'npm run typecheck',
      prints: 'npm error Missing script: "typecheck"',
      exit: 1,
    });
    expect(JSON.stringify(missing.view.verified.runs)).toContain(
      'there is no such script or program',
    );
    const nowhere = session(PAY, { run: 'cd web && npm test', prints: NO_PACKAGE, exit: 254 });
    expect(JSON.stringify(nowhere.view.verified.runs)).toContain(
      'there is no such script or program',
    );
    const inside = session(PAY, {
      run: 'pnpm test',
      prints:
        ' ELIFECYCLE  Test failed.\n WARN   node_modules missing\nsh: vitest: command not found\n',
      exit: 1,
    });
    expect(inside.trust).toBe('unchecked');
    const another = session(PAY, { run: 'npm test', prints: BEGAN + NO_PACKAGE, exit: 254 });
    for (const { view } of [inside, another])
      expect(JSON.stringify(view.verified.runs)).toContain(
        'A program of the command was not found',
      );
  });

  it.each<[string, string, number]>([
    ['npm test', 'sh: gsed: command not found\n1 failing\n  AssertionError: 1 is not 2\n', 1],
    ['npm test', 'cat: notes.txt: No such file or directory\n', 1],
    ['npx vitest run', 'sh: x: command not found\n Tests  2 failed | 10 passed (12)\n', 127],
    ['npm test', `${BEGAN}${NO_PACKAGE}not ok 1 - packs\n`, 1],
  ])('failed where the words are about something else: %s', (run, prints, exit) => {
    expect(session(PAY, TESTS, { run, prints, exit }).trust).toBe('failed');
  });
});

describe('the mark of a file after a part of the tests failed', () => {
  const checked = (run: string) =>
    session(PAY, TESTS, { run, exit: 1 }).view.changes.files.map((file) => file.verifiedAfter);
  it.each([
    'npx vitest run src/pay',
    'cd web && npx jest ../src',
    "npx jest 'src/**/*.test.ts'",
    'npx jest "{src,lib}"/pay',
  ])('is gone when that part may hold its tests: %s', (run) => {
    expect(checked(run)).toEqual([false]);
  });
  it.each(['npx vitest run src/cart', 'npx vitest run src/cart.test.ts', "npx jest 'lib/*.ts'"])(
    'stays when it does not: %s',
    (run) => expect(checked(run)).toEqual([true]),
  );
});

it('does not say that a check ran after itself because it writes files', () => {
  for (const run of [
    'npm run build',
    'make',
    'npx vite build && npm run build',
    'CI=1 npm run build',
  ])
    expect(session(PAY, { run }).view.verdict.because).toBe(
      'Built after the last edit, no test run was seen.',
    );
  const { view } = session(PAY, TESTS, { run: 'npm run build' });
  expect(view.verdict.because).toContain('npm run build ran after this check');
});

describe('maven', () => {
  const lines = (failures: number) =>
    `[ERROR] Tests run: 3, Failures: ${failures}, Errors: 0, Skipped: 0, Time elapsed: 0.1 s\n` +
    `[INFO] Results:\n[ERROR] Tests run: 5, Failures: ${failures}, Errors: 0, Skipped: 1\n[INFO] BUILD SUCCESS\n`;
  it('is read by what it prints, also when it was told to go on after a failure', () => {
    const run = 'mvn verify -Dmaven.test.failure.ignore=true';
    expect(session(PAY, { run, prints: lines(2) }).trust).toBe('failed');
    const passed = session(PAY, { run: 'mvn verify', prints: lines(0) });
    expect(passed.view.verdict.headline).toBe('4/5 tests passed, 1 skipped (maven)');
  });
});

describe('a number of files', () => {
  const list: Step = { run: 'python3 gen.py', records: ['src/cart.ts'] };
  const headline = (...steps: Step[]) => session(PAY, ...steps).view.verdict.headline;

  it.each<Step & object>([
    { run: 'npm run codegen', background: true },
    { run: 'python3 other.py &' },
    { run: 'cd ../other && python3 gen.py' },
  ])('is a floor when the list of its tool cannot hold the work: $run', (step) => {
    expect(headline(list, step)).toContain('At least');
  });
  it.each(['python3 other.py', 'cd src && python3 gen.py', 'cd /work/shop && python3 gen.py 2>&1'])(
    'is the whole when the tool listed nothing: %s',
    (run) => expect(headline(list, { run })).toBe('2 files changed, unverified'),
  );
  it.each([
    'uv run gen.py',
    'uv run --with rich scripts/gen.py',
    'python3 -m scripts.gen',
    'yarn workspace a run codegen',
    'pnpm --filter api run codegen',
    'npm -w api run codegen',
    'alembic revision -m x',
    'docker compose run --rm web python gen.py',
  ])('is a floor after a program of the project: %s', (run) => {
    expect(headline({ run })).toContain('At least');
  });
  it.each([
    'uv run pytest',
    'python3 -m http.server',
    'yarn workspace a test',
    'docker run -p 80:80 nginx',
  ])('is the whole after one that looks or runs: %s', (run) =>
    expect(headline({ run })).not.toContain('t least'),
  );

  it('is a floor in the list of sessions too', () => {
    expect(session(PAY, { run: 'python3 gen.py' }).summary.counts.filesAtLeast).toBe(true);
    expect(session(PAY).summary.counts.filesAtLeast).toBeUndefined();
  });
});

describe('what is said of a file that no check covered', () => {
  type Kind = 'document' | 'shared' | 'words' | 'scratch';
  const NAMES = { document: 'README.md', shared: 'other.ts', words: 'named.ts', scratch: 'try.ts' };
  const CLAIMS = /covering all|Verified after|Ran after the last (?:of|change that)/;
  /** What the page says below a check of what came later. The script that was removed left no file. */
  const LATER = {
    document: 'Changed after this run: README.md',
    shared:
      'Changed later, while another command or session was also at work. Which of them changed it is not recorded: src/other.ts',
    words: 'Referenced by a later command. Whether it was changed is not recorded: src/named.ts',
    scratch: '',
  };
  const NO_CHECK =
    /^(?:No commands are recorded\.|Salidium recognizes none of the recorded commands)/m;

  /** The page of a session that changed such a file, alone or beside a code file. */
  function page(kind: Kind, check: 'never' | 'before' | 'after', beside: boolean) {
    const b = new EventBuilder('claude-code:shop');
    const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
    const run = (id: string, command: string, prints = '', records?: string[]) =>
      events.push(
        b.toolCalled(id, 'Bash', { kind: 'command', command }),
        result(b, id, prints, records),
      );
    const tests = (id: string) => run(id, 'npx vitest run', PASS);
    if (beside) events.push(...b.edit('p', whole(PAY), 3, 1));
    if (check === 'before') tests('t');
    if (kind === 'document') events.push(...b.edit('k', whole('README.md'), 3, 1));
    if (kind === 'words') run('k', "sed -i '' s/a/b/ src/named.ts");
    if (kind === 'scratch') {
      run('k', "cat > try.ts <<'EOF'\nx\nEOF\nnode try.ts; rm try.ts");
    }
    if (kind === 'shared') {
      run('k', 'make deploy', '', ['src/other.ts']);
      events.push({
        ...b.turnEnded(''),
        kind: 'file.located',
        files: [],
        shared: { callId: 'k', paths: [whole('src/other.ts')] },
      } as unknown as StoredEvent);
    }
    if (check === 'after') tests('t');
    events.push(b.turnEnded('Done.'));
    const { view, trust, record } = fold(events);
    const said = {
      verdict: `${view.verdict.headline}. ${view.verdict.because ?? ''}`,
      brief: (composeCanvasSpec(view).brief?.moves ?? [])
        .filter((move) => move.kind === 'epistemic-verification')
        .flatMap((move) => move.segments)
        .map((segment) => ('text' in segment ? segment.text : segment.label))
        .join(''),
    };
    const row = view.changes.files.find((file) => file.path.endsWith(NAMES[kind]));
    return { ...said, record, trust, row, all: Object.values(said) };
  }

  const KINDS: Kind[] = ['document', 'shared', 'words', 'scratch'];

  it.each(KINDS)('claims no check when none ran, for one alone: %s', (kind) => {
    const { all, record, trust, row } = page(kind, 'never', false);
    expect(row?.verifiedAfter ?? false).toBe(false);
    expect(trust).not.toBe('verified');
    for (const sentence of all) expect(sentence).not.toMatch(CLAIMS);
    expect(record).toMatch(NO_CHECK);
  });

  it.each(KINDS)('claims no check of one that changed after it, alone: %s', (kind) => {
    const { all, record, trust, row } = page(kind, 'before', false);
    expect(row?.verifiedAfter ?? false).toBe(false);
    expect(trust).not.toBe('verified');
    for (const sentence of all) expect(sentence).not.toMatch(CLAIMS);
    expect(record).toContain(LATER[kind]);
  });

  it.each(KINDS)('counts it when the check came after it, alone: %s', (kind) => {
    const { row, trust, brief, record } = page(kind, 'after', false);
    expect(record).not.toMatch(
      /^(?:Changed|Deleted) after this run|Referenced by a later command|May have modified files|Executed later/m,
    );
    // What was made and removed again is no file of the session.
    if (kind === 'scratch') expect([row, trust]).toEqual([undefined, 'read-only']);
    else {
      expect([row?.verifiedAfter, trust]).toEqual([true, 'verified']);
      expect(brief).toMatch(/covering all 1 (?:known )?modified file /);
    }
  });

  it.each(KINDS)('speaks of the code only, beside a file without a check: %s', (kind) => {
    const none = page(kind, 'never', true);
    expect(none.trust).toBe('unchecked');
    for (const sentence of none.all) expect(sentence).not.toMatch(CLAIMS);
    expect(none.record).toMatch(NO_CHECK);
    const { brief, record, trust, row } = page(kind, 'before', true);
    expect(trust).toBe('verified');
    expect(row?.verifiedAfter ?? false).toBe(false);
    if (kind === 'scratch') {
      expect(brief).toContain('covering all 1 modified file ');
      return;
    }
    expect(brief).toMatch(/covering 1 of 2 (?:known )?modified files/);
    expect(brief).toContain(NAMES[kind]);
    expect(record).toContain(`12 passed\n${LATER[kind]}\n`);
  });

  it('says of files that all changed beside another session that they did', () => {
    const { verdict } = page('shared', 'never', false);
    expect(verdict).toContain('The file changed while another session worked in the same folder.');
    expect(verdict).not.toContain('named by commands');
  });
});

describe('what the page says of a document that no check has to cover', () => {
  const words = (...steps: Step[]) => {
    const { view, record } = session(...steps);
    const brief = (composeCanvasSpec(view).brief?.moves ?? [])
      .flatMap((move) => move.segments)
      .map((segment) => ('text' in segment ? segment.text : segment.label))
      .join('');
    return { brief, record };
  };

  it('does not count it as covered when it changed after the tests', () => {
    const { brief, record } = words(PAY, TESTS, 'README.md');
    expect(brief).toContain('covering 1 of 2 modified files');
    expect(brief).toContain('README.md changed later.');
    expect(record).toContain('Changed after this run: README.md\n');
  });

  it('claims no check for a session that changed nothing else', () => {
    const only = words('README.md');
    expect(only.brief).toContain('Only documents changed, and no check has to cover them.');
    expect(only.brief).not.toContain('so no recorded check covers');
    expect(only.record).toContain('No commands are recorded.\n');
    const later = words(TESTS, 'README.md');
    expect(later.brief).not.toMatch(/covering|Verified after/);
    expect(later.brief).toContain('README.md changed later.');
    expect(later.record).toContain('Changed after this run: README.md\n');
  });

  /** Of a session whose commands may have changed code, nothing may say that no check is needed. */
  it.each([
    ['npm run codegen', 'npm run codegen'],
    ['npx prettier --write .', 'prettier --write'],
  ])('is not sure that only documents changed after %s', (run, named) => {
    const known = `Only documents are known to have changed. A command may have changed more files: ${named}.`;
    const { view, summary } = session('README.md', { run });
    expect(view.verdict).toMatchObject({
      headline: 'At least 1 file changed',
      tone: 'neutral',
      because: known,
    });
    expect(view.review.items).toEqual([]);
    expect(summary).toMatchObject({
      trust: { state: 'read-only' },
      counts: { filesAtLeast: true },
    });
    expect(words('README.md', { run })).toMatchObject({
      brief: expect.stringContaining(known),
      record: expect.stringContaining('1 command may have modified more files.'),
    });
  });

  it('names such a command also beside a pass, before it or after it', () => {
    const codegen = { run: 'npm run codegen' };
    const more = 'A command may have changed more files: npm run codegen.';
    for (const steps of [
      [codegen, TESTS, 'README.md'],
      [TESTS, 'README.md', codegen],
    ] satisfies Step[][]) {
      const { brief, record } = words(...steps);
      expect(brief).toContain(`README.md changed later. ${more}`);
      expect(record).toContain('Changed after this run: README.md\n');
      expect(record).toContain('1 command may have modified more files.');
    }
    const because = (...steps: Step[]) => session(...steps).view.verdict.because;
    expect(because(codegen, TESTS, 'README.md')).toBe(
      'No code change is known. README.md changed later.',
    );
    expect(because(TESTS, 'README.md', codegen)).toContain('npm run codegen ran after this check');
    expect(because('README.md', codegen, TESTS)).toContain(
      'Ran after the last change that is known.',
    );
  });

  it('names a document that only the words of a command say was changed', () => {
    const { brief, record } = words('README.md', { run: "sed -i '' s/a/b/ docs/start.md" });
    const known =
      'Only documents are known to have changed. start.md: named by a command, and no recorded check covers it.';
    expect(brief).toContain(known);
    expect(record).toContain('Changes: 1 file, possibly 1 more, ');
  });

  it('calls no session read-only whose commands may have changed files', () => {
    const { brief } = words({ run: 'npm run build' });
    expect(brief).toContain('Worked across 1 turn without a recorded edit');
    expect(brief).not.toMatch(/Read-only|0 file edits/);
    expect(words({ run: 'cat a.ts' }).brief).toContain('Read-only investigation across 1 turn');
  });

  it('stays without a warning in the list when it is committed', () => {
    const commit = {
      run: 'git add -A && git commit -m docs',
      prints: '[main 1a2b3c4] docs\n 1 file changed, 3 insertions(+), 1 deletion(-)\n',
    };
    const { trust, view } = session('README.md', commit);
    expect(view.verdict.because).toContain('Only documents changed');
    expect(view.strip.commits).toBe(1);
    expect(trust).toBe('read-only');
    // What else such a commit holds is not known where the session has no record of an edit.
    expect(session(commit).trust).toBe('unchecked');
    expect(session(PAY, 'README.md', commit).trust).toBe('unchecked');
  });

  it('counts it when it changed before the tests', () => {
    expect(words(PAY, 'README.md', TESTS).brief).toContain('covering all 2 modified files');
  });
});
