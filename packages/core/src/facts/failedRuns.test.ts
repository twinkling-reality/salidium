import type { ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { LOOKED_AT, sessionFrom, type Tell } from '../testing/examplePagesBuilder.ts';
import { copiedForAgent } from './copied.ts';
import { rowGroup } from './rowOf.ts';
import { wordsIn } from './words.ts';

// Which check failed, and what the page and the list say of it. Each case is a short session with
// what it has to read. They ask no judge, so they hold whoever judges.

const say = wordsIn('UTC');
const RUN = 'npx vitest run';
const PASSED = ' Test Files  2 passed (2)\n      Tests  11 passed (11)\n';
const FAILED = ' Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 9 passed (11)\n';

type CommandResult = Extract<ToolResult, { kind: 'command' }>;
/** A command whose end is told in another way than with an exit code. */
const odd = (b: EventBuilder, id: string, command: string, more: Partial<CommandResult>) => [
  b.toolCalled(id, 'Bash', { kind: 'command', command }),
  b.toolCompleted(id, 'Bash', {
    kind: 'command',
    exit: { observation: 'unknown' },
    outputExcerpt: '',
    outputChars: more.outputExcerpt?.length ?? 0,
    truncated: false,
    ...more,
  }),
];
const edit = (b: EventBuilder, id: string) => b.edit(id, '/repo/app/src/a.ts', 1, 1);

/** What the list says of a session, and the runs with their steps. */
function told(tell: Tell) {
  const { page, row } = sessionFrom((b) => [
    b.turnStarted('Do it'),
    ...tell(b),
    b.turnEnded('It is done.'),
  ]);
  const plain = (text: string | undefined) => text?.replaceAll('\u00a0', ' ');
  return {
    group: rowGroup(row, page.last, LOOKED_AT),
    line: plain(say.fact(row, page.last ?? '')),
    runs: page.facts.runs.map((run) => [run.step, plain(say.result(run))]),
    page,
    row,
  };
}
/** One command with its output and an exit code. */
const ran = (command: string, output: string, exitCode = 1) =>
  told((b) => [b.command('c1', command, output, { exitCode })]);

const NOT_FINAL = 'so these numbers may not be the final result.';

describe('a run that printed failed tests and did not come to its end', () => {
  it.each<[string, Partial<CommandResult>, string]>([
    ['hit its time limit', { timedOut: true }, 'The command exceeded its time limit'],
    ['was interrupted', { interrupted: true }, 'The command was interrupted'],
  ])('is the last run when it %s, and not an older one that passed', (_, how, why) => {
    const { group, line, runs } = told((b) => [
      b.command('c1', RUN, PASSED, { exitCode: 0 }),
      edit(b, 'e1'),
      odd(b, 'c2', RUN, { ...how, outputExcerpt: FAILED }),
    ]);
    expect(group).toBe('red');
    expect(line).toBe(`9 passed, 2 failed. ${why}, ${NOT_FINAL}`);
    expect(runs).toEqual([['c2', '9 passed, 2 failed']]);
  });

  it('stands beside a check of the same command that may have failed too', () => {
    const { group, runs } = ran('npx vitest run a.test.ts; npx vitest run && npx eslint .', FAILED);
    expect(group).toBe('red');
    expect(runs).toEqual([
      ['c1', '9 passed, 2 failed'],
      ['c1', 'failed'],
    ]);
  });

  it('is red alone too, and behind another command of the same line', () => {
    const alone = told((b) => [odd(b, 'c1', RUN, { timedOut: true, outputExcerpt: FAILED })]);
    expect(alone.group).toBe('red');
    const two = told((b) => [
      b.command('c1', 'npm test', PASSED, { exitCode: 0 }),
      edit(b, 'e1'),
      odd(b, 'c2', 'npm test; npm run e2e', { timedOut: true, outputExcerpt: FAILED }),
    ]);
    expect(two.group).toBe('red');
    expect(two.runs[0]).toEqual(['c2', '9 passed, 2 failed']);
    expect(two.runs.map(([step]) => step)).not.toContain('c1');
  });

  it('comes before an earlier pass of a part of the tests', () => {
    const { group, runs } = told((b) => [
      b.command('c1', `${RUN} src/a.test.ts`, PASSED, { exitCode: 0 }),
      edit(b, 'e1'),
      odd(b, 'c2', RUN, { timedOut: true, outputExcerpt: FAILED }),
    ]);
    expect([group, runs]).toEqual(['red', [['c2', '9 passed, 2 failed']]]);
  });

  it('stays the last run when a later try gave nothing, or only passes before it broke off', () => {
    for (const [outputExcerpt, later] of [
      ['', 'A later run has no result.'],
      [PASSED, 'The result of a later run is uncertain.'],
    ] as const) {
      const { group, line, runs } = told((b) => [
        b.command('c1', RUN, PASSED, { exitCode: 0 }),
        odd(b, 'c2', RUN, { timedOut: true, outputExcerpt: FAILED }),
        edit(b, 'e1'),
        odd(b, 'c3', RUN, { timedOut: true, outputExcerpt }),
      ]);
      expect([group, runs]).toEqual(['red', [['c2', '9 passed, 2 failed']]]);
      expect(line).toContain(later);
    }
  });

  it('is over when the check passed later', () => {
    const { group, runs } = told((b) => [
      odd(b, 'c1', RUN, { timedOut: true, outputExcerpt: FAILED }),
      edit(b, 'e1'),
      b.command('c2', RUN, PASSED, { exitCode: 0 }),
    ]);
    expect([group, runs]).toEqual(['day', [['c2', '11 passed']]]);
  });

  it('is not red when two records of it contradict each other', () => {
    const { group, line } = told((b) => [
      ...odd(b, 'c1', RUN, {
        exit: { code: 0, observation: 'explicit' },
        outputExcerpt: PASSED,
      }),
      b.toolCompleted(
        'c1',
        'Bash',
        {
          kind: 'command',
          exit: { code: 1, observation: 'explicit' },
          outputExcerpt: FAILED,
          outputChars: FAILED.length,
          truncated: false,
        },
        true,
      ),
    ]);
    expect(line).toContain('contradict each other');
    expect(group).toBe('day');
  });
});

describe('a run whose tests all passed, behind a filter that would hide any other error', () => {
  const FILTERED = `npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)"`;
  const UNSEEN =
    'The recorded output would not show an error outside these tests, such as a failed hook or a missed coverage limit.';
  const numbers = (passed: number, failed = 0) =>
    [`ℹ tests ${passed + failed}`, `ℹ pass ${passed}`, `ℹ fail ${failed}`, ''].join('\n');
  const failed = (b: EventBuilder, output: string) => [
    b.command('c1', 'npm test', output, { exitCode: 1 }),
    edit(b, 'e1'),
  ];
  const last = (b: EventBuilder, passed = 28) =>
    b.command('c2', FILTERED, numbers(passed), { exitCode: 0 });

  it('is told with its numbers, and answers the tests that failed before it', () => {
    const { group, line, runs, page } = told((b) => [...failed(b, numbers(27, 1)), last(b)]);
    expect([group, line]).toEqual(['day', `28 passed. ${UNSEEN}`]);
    expect(runs).toEqual([['c2', '28 passed']]);
    expect(say.lastRun(page.facts)).toBe('Last run');
    // It is no pass whose end somebody saw.
    expect(page.facts.runs[0]?.end).toBe('unknown');
  });

  it('names the failure before it when that run had more tests', () => {
    const { group, line, runs } = told((b) => [...failed(b, numbers(27, 1)), last(b, 27)]);
    const missing =
      'An earlier run had 27 passed, 1 failed. It ran more tests than this one, so a failed test may be missing here.';
    expect([group, line]).toEqual(['day', `27 passed. ${UNSEEN} ${missing}`]);
    expect(runs).toEqual([['c2', '27 passed']]);
    // One between them that ran as many has answered it.
    const between = told((b) => [
      ...failed(b, numbers(27, 1)),
      ...[last(b), edit(b, 'e2')],
      b.command('c3', FILTERED, numbers(20), { exitCode: 0 }),
    ]);
    expect(between.line).toBe(`20 passed. ${UNSEEN}`);
  });

  it('does not stand before a failure outside of the tests, which it would not show', () => {
    const hook = `${numbers(28)}\n✖ failing tests:\n\n✖ after (3ms)\n`;
    for (const command of ['npm test', 'node --test test/a.test.js']) {
      const { group, runs } = told((b) => [
        ...[b.command('c1', command, hook, { exitCode: 1 }), edit(b, 'e1'), last(b)],
      ]);
      expect(group).toBe('red');
      expect(runs[0]).toEqual(['c1', '28 passed']);
      if (command === 'npm test') expect(runs).toHaveLength(1);
    }
    // Nobody knows what failed there.
    expect(told((b) => [...failed(b, ''), last(b)]).runs[0]).toEqual(['c1', 'failed']);
    // A suite hook failing beside a failing test stays ahead of tests-only (read-wrong #14).
    const mix =
      '▶ s\n  ✔ ok (0.8ms)\n  ✖ bad (0.2ms)\n✖ s (1.9ms)\nℹ tests 2\nℹ suites 1\nℹ pass 1\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 114.5\n\n✖ failing tests:\n\ntest at mix.test.js:4:3\n✖ bad (0.2ms)\n  Error: test boom\n\ntest at mix.test.js:2:1\n✖ s (1.9ms)\n  Error: suite after boom\n';
    const nt2 = told((b) => [
      b.command('c1', 'npm test', mix, { exitCode: 1 }),
      edit(b, 'e1'),
      last(b, 2),
    ]);
    expect(nt2.group).toBe('red');
    expect(nt2.runs).toEqual([['c1', '1 passed, 1 failed']]);
    // Skipped tests in the earlier failing run count toward its total (read-wrong #14).
    const withSkipped = 'ℹ tests 30\nℹ pass 27\nℹ fail 1\nℹ skipped 2\n';
    const nt6 = told((b) => [...failed(b, withSkipped), last(b, 28)]);
    expect(nt6.line).toContain(
      'An earlier run had 27 passed, 1 failed, 2 skipped. It ran more tests than this one, so a failed test may be missing here.',
    );
  });

  it('ranks printed failures in exit-0 commands ahead of passes', () => {
    const lp4 = told((b) => [
      b.command('c1', 'pnpm typecheck', '', { exitCode: 0 }),
      b.command('c2', 'pnpm test', PASSED, { exitCode: 0 }),
      b.command(
        'c3',
        'for t in typecheck lint test; do pnpm $t 2>&1 | tail -4; done',
        `ELIFECYCLE  Command failed with exit code 2.\n${PASSED}`,
        { exitCode: 0 },
      ),
    ]);
    expect(lp4.page.facts.runs[0]?.check).toBe('pnpm lint');
    expect(lp4.page.facts.runs[0]?.why).toBe('failure-shared');
    const un37 = told((b) => [
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
      b.command('c2', 'npx tsc --noEmit; cat err.log', 'src/pay.ts(1,1): error TS2322: bad\n', {
        exitCode: 0,
      }),
    ]);
    expect(un37.page.facts.runs[0]?.check).toBe('tsc --noEmit');
    expect(un37.page.facts.runs[0]?.why).toBe('failure-shared');
  });

  it('surfaces lost tests on the page, list row, and forAgent text', () => {
    const moved = told((b) => [
      edit(b, 'e0'),
      b.command('c0', 'mv src/pay.test.ts /tmp/x.ts', '', { exitCode: 0 }),
      b.command('c1', RUN, PASSED, { exitCode: 0 }),
    ]);
    const movedSentence = 'The test file pay.test.ts was moved, and no check shows what it tested.';
    expect(say.lostTests(moved.page.facts.lostTests)).toBe(movedSentence);
    expect(moved.row.lostTests).toEqual([{ kind: 'moved', name: 'pay.test.ts' }]);
    expect(
      say
        .marks(moved.row, moved.page.last ?? '')
        .map((m) => m.text)
        .join(''),
    ).toContain(movedSentence);
    expect(copiedForAgent(say, moved.page)).toContain(movedSentence);

    const skipped = told((b) => [
      edit(b, 'e0'),
      b.edit('e1', '/repo/app/src/pay.test.ts', 1, 1, [
        "-it('p', () => {})",
        "+it.skip('p', () => {})",
      ]),
      b.command('c1', RUN, PASSED, { exitCode: 0 }),
    ]);
    const skipSentence = 'A test in pay.test.ts was skipped, and no check shows what it tested.';
    expect(say.lostTests(skipped.page.facts.lostTests)).toBe(skipSentence);
    expect(
      say
        .marks(skipped.row, skipped.page.last ?? '')
        .map((m) => m.text)
        .join(''),
    ).toContain(skipSentence);
    expect(copiedForAgent(say, skipped.page)).toContain(skipSentence);
  });

  it('suppresses an open subfolder check when the same folder completed later, and does not call absent completed', () => {
    const sameFolder = told((b) => [
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'cd web && npx vitest run' }),
      b.command('c2', 'cd web && npx vitest run', PASSED, { exitCode: 0 }),
    ]);
    expect(sameFolder.line).toBe('11 passed in the folder “web”');

    const otherFolder = told((b) => [
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'cd api && npx vitest run' }),
      b.command('c2', 'cd web && npx vitest run', PASSED, { exitCode: 0 }),
    ]);
    expect(otherFolder.line).toContain('No completion is recorded.');

    const absentOpen = told((b) => [
      b.command('c1', 'npx tsc --noEmit', 'sh: tsc: command not found\n', { exitCode: 127 }),
      b.toolCalled('c2', 'Bash', { kind: 'command', command: 'npx tsc --noEmit' }),
      b.edit('e1', '/repo/app/src/rate.ts', 1, 1),
    ]);
    const rateFile = absentOpen.page.files.list.find((file) => file.path.endsWith('rate.ts'));
    expect(rateFile?.late).toBe('tsc --noEmit');
    expect(rateFile?.lateAgain).toBeUndefined();
    expect(say.late(rateFile ?? { late: 'tsc --noEmit' })).toBe(
      'Changed after the last run of tsc --noEmit',
    );
  });

  it('is the last run behind one that passed, and before one without a result', () => {
    const { runs, page } = told((b) => [
      b.command('c1', 'npm test', numbers(28), { exitCode: 0 }),
      ...[edit(b, 'e1'), last(b)],
      odd(b, 'c3', FILTERED, { timedOut: true }),
    ]);
    expect(runs).toEqual([['c2', '28 passed']]);
    expect(say.lastRun(page.facts)).toBe('Last run with a result');
  });
});

describe('a command that failed, with another step behind its check', () => {
  const NOBODY_KNOWS =
    /^(?:\d+ failed\. )?The command failed\. The record does not show whether .+ failed\.$/;

  it.each<[command: string, output: string, says?: string]>([
    ['npx jest', 'FAIL src/a.test.ts\nTest Suites: 1 failed, 1 total\nTests:       0 total\n'],
    ['npx jest --silent', 'npm ERR! Test failed.  See above for more details.\n'],
    ['pytest -q', 'F...\n=== FAILURES ===\n1 failed, 3 passed in 0.10s\n', '3 passed, 1 failed'],
    ['mypy .', 'a.py:1: error: No\nFound 1 error in 1 file (checked 1 source file)\n', '1 failed'],
    ['./gradlew test', '> Task :test FAILED\n3 tests completed, 1 failed\nBUILD FAILED in 3s\n'],
    ['make test', 'assertion failed\nmake: *** [Makefile:4: test] Error 1\n'],
    ['npm run lint', 'npm error Lifecycle script `lint` failed with error:\nnpm error code 1\n'],
    ['pnpm test', 'Error: total is 3\n ELIFECYCLE  Test failed. See above for more details.\n'],
  ])(
    'is the failure of the check when its output says so: %s',
    (check, output, says = 'failed') => {
      for (const next of ['git commit -am "Fix"', 'git push', 'npm run deploy']) {
        const { group, line, page } = ran(`${check} && ${next}`, output);
        expect(group).toBe('red');
        // What stands behind it may have printed the numbers.
        expect([says, 'failed']).toContain(line);
        // Only the check stands there and is copied, and not what stood behind it.
        expect(page.facts.runs[0]?.command).toBe(check);
      }
      expect(ran(check, output)).toMatchObject({ group: 'red', line: says });
    },
  );

  const LINE = 'src/a.py:1:0: C0114: Missing module docstring (missing-module-docstring)\n';
  const PRETTIER =
    'Checking formatting...\n[warn] src/a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n';

  it.each<[check: string, output: string, other: string]>([
    ['npm run lint', PRETTIER, 'npm run format:check'],
    ['npx eslint .', PRETTIER, 'npx prettier --check .'],
    ['ruff check .', 'Found 2 issues in the schema\n', 'python gen.py'],
    ['ruff check .', 'a.py:1:8: F401 `os` imported but unused\nFound 1 error.\n', 'flake8 .'],
    // Several linters print the same line for a fault, and one often runs behind another.
    ['npm run lint', LINE, 'pylint src'],
    ['cargo clippy', './a.py:1:80: E501 line too long\n', 'flake8 .'],
    ['npm run lint', '1 file inspected, 1 offense detected\n', 'bundle exec rubocop'],
    ['npx eslint .', 'Oops! Something went wrong! :(\n', 'npm run lint:api'],
    [
      'go build ./...',
      'main.go:5:2: this value of err is never used (SA4006)\n',
      'staticcheck ./...',
    ],
    ['go build ./...', 'cmd/gen/main.go:5:2: undefined: foo\n', 'go run ./cmd/gen'],
    ['mypy .', 'Found 1 error\n', 'python manage.py check'],
    ['npm run build', 'Uploaded 12 files with 2 errors\n', 'npm run deploy'],
    ['npm test', 'Assertions: 3 failed\n', 'npx lighthouse-ci'],
    // What stands behind a build is often built once more.
    [
      'npm run build',
      'Failed to compile.\n\n./app/page.tsx:3:10\nType error: No.\n',
      'npm run deploy',
    ],
    [
      'npx vite build',
      'error during build:\nCould not resolve "./x"\n',
      'npm run build:docs -- --out docs',
    ],
    ['npx vite build', '✗ Build failed in 310ms\n', 'docker compose up -d'],
    ['npm run build', 'webpack 5.99.0 compiled with 1 error in 300 ms\n', 'npx storybook dev'],
  ])(
    'is not blamed on %s for words that the program behind it prints too',
    (check, output, other) => {
      const { group, line, page } = ran(`${check} && ${other}`, output);
      expect(group).toBe('day');
      expect(line).toMatch(NOBODY_KNOWS);
      expect(page.facts.runs[0]?.command).toBe(`${check} && ${other}`);
      const itsFailure = { group: 'red', line: expect.stringMatching(/^(?:1 )?failed$/) };
      // Git prints no such words, and nothing else ran.
      for (const next of ['git commit -am "Fix"', 'git push && echo ok'])
        expect(ran(`${check} && ${next}`, output)).toMatchObject(itsFailure);
      expect(ran(check, output)).toMatchObject(itsFailure);
    },
  );

  it('is not blamed on a linter that said that all is well', () => {
    const output = `All checks passed!\n${PRETTIER}`;
    // A hook of Git runs checks of its own, and Prettier never prints the first line.
    const { group, line } = ran('ruff check . && git commit -am "Fix"', output);
    expect(group).toBe('day');
    expect(line).toMatch(NOBODY_KNOWS);
    expect(ran('ruff check . && npx prettier --check .', output).line).toBe(
      'passed, but the command reported an error. Files may have changed since.',
    );
    // Alone it is the one that ended with an error.
    expect(ran('ruff check .', output).line).toBe('failed');
  });

  it.each<[check: string, output: string]>([
    ['npm run build', 'RollupError: Could not resolve "./x" from "src/a.ts"\n'],
    ['npm run build', '✘ [ERROR] Could not resolve "x"\n'],
    ['npm test', 'AssertionError [ERR_ASSERTION]: 1 == 2\n'],
    ['npx eslint .', 'Oops! Something went wrong! :(\n'],
  ])('is that of %s when what stands behind it prints no such words', (check, output) => {
    for (const next of ['ls -la dist', 'which node'])
      expect(ran(`${check} && ${next}`, output)).toMatchObject({ group: 'red', line: 'failed' });
  });

  it.each<[check: string, output: string, next: string]>([
    ['npm run build', '[ERROR] The message must begin with a ticket.\n', 'git commit -m x'],
    ['npm run build', 'remote: [ERROR] Names of branches begin with feature/\n', 'git push'],
    ['npm test', 'AssertionError: no ticket in the name of the branch\n', 'git push'],
    ['npm run build', '+throw new RollupError("x")\n', 'git diff --exit-code'],
  ])('may be that of a hook or a server behind %s: %s', (check, output, next) => {
    const { group, line } = ran(`${check} && ${next}`, output);
    expect(group).toBe('day');
    expect(line).toMatch(NOBODY_KNOWS);
    expect(ran(check, output)).toMatchObject({ group: 'red', line: 'failed' });
  });

  it('is that of a build whose program names itself in the mark of the line', () => {
    const output = '✘ [ERROR] Could not resolve "x"\n';
    expect(ran('npm run build && git push', output)).toMatchObject({ group: 'red' });
  });

  it.each([
    'husky - pre-commit script failed (code 1)\n',
    '✖ lint-staged failed\n',
    '- hook id: prettier\n- exit code: 1\n',
  ])('may be that of a check which a hook of Git ran: %s', (mark) => {
    const { group, line } = ran('npm run lint && git commit -m x', PRETTIER + mark);
    expect(group).toBe('day');
    expect(line).toMatch(NOBODY_KNOWS);
  });

  it('is that of the check when a script of its own did not find a folder', () => {
    const output = 'sh: line 0: cd: packages/x: No such file or directory\n';
    expect(ran('npm test --silent', output)).toMatchObject({ group: 'red', line: 'failed' });
  });

  it('names no folder when nobody knows in which of them a check failed', () => {
    const { line } = ran('cd web && npm test && cd ../api && npm test', '');
    expect(line).toBe('One of the 2 runs of npm test failed. The record does not show which one.');
    const same = ran('cd web && npm run lint && npm test', '').line;
    expect(same).toContain('Run in the folder “web”.');
  });

  it.each<[command: string, output: string]>([
    ['npx tsc --noEmit && git push', ' ! [rejected]  main -> main (fetch first)\n'],
    ['npm run lint && git commit -m x', 'nothing to commit, working tree clean\n'],
    ['npm test && npm run deploy', 'Error: 503 from host\n'],
    // Words about a failure that are not those of this check.
    ['npm test && npm run deploy', 'npm error Lifecycle script `deploy` failed with error:\n'],
    ['npm test && ./deploy.sh', 'attempt 2 failed, 0 failed before\n'],
    ['npm run lint && npm run deploy', 'Failed to compile.\n'],
    // A step that only looks, and that ends with an error when there is nothing to see.
    ['npm test && which vitest', 'vitest not found\n'],
    // Ways to a folder that did not work, in the words of zsh.
    ['npm test && cd a b', '(eval):cd:1: string not in pwd: a\n'],
    ['npm test && popd', '(eval):popd:1: directory stack empty\n'],
    // A step before the check may have failed too.
    ['npm ci && pytest -q && git push', 'no matching version\n'],
    ['which pnpm && pnpm test', 'pnpm not found\n'],
    ['which bun && bun test', 'which: no bun in (/usr/bin:/bin)\n'],
    ['type bun && bun test', 'bash: line 1: type: bun: not found\n'],
    // It asks whether something is there, and when it is not, it can end without a word.
    ['which bun && bun test', ''],
    ['ls dist 2>/dev/null && npm test', ''],
  ])('leaves open who failed when nothing says it: %s', (command, output) => {
    const { group, line } = ran(command, output);
    expect(group).toBe('day');
    expect(line).toMatch(NOBODY_KNOWS);
  });

  it.each([
    ['npx tsc --noEmit && ls dist/index.js', 'ls: dist/index.js: No such file or directory\n'],
    ['npm test && cd dist/a.js', '(eval):cd:1: not a directory: dist/a.js\n'],
  ])(
    'is no failure of the check when the step behind it says that it failed: %s',
    (command, output) => {
      const { group, line } = ran(command, output);
      expect([group, line]).toEqual(['day', 'passed, but the command reported an error']);
    },
  );

  it.each([
    ['ls dist && npm test', 'ls: dist: No such file or directory\n'],
    ['mkdir out && npm test', 'mkdir: out: File exists\n'],
    ['cd web && ls bin/x && npm test', 'ls: bin/x: No such file or directory\n'],
    ['cd web && npm test', '(eval):cd:1: no such file or directory: web\n'],
    [
      'cd web && npm test',
      'bash: line 1: cd: web: No such file or directory\nShell cwd was reset to /repo/app\n',
    ],
    [
      'source .venv/bin/activate && npm test',
      '(eval):source:1: no such file or directory: .venv/bin/activate\n',
    ],
  ])('did not run when the step before it says that it failed: %s', (command, output) => {
    const { group, line } = ran(command, output);
    expect([group, line]).toEqual([
      'day',
      'npm test: The check did not run, because an earlier step of the command failed.',
    ]);
  });

  it('is no run after which a file can have changed when it did not get its turn', () => {
    const { group, page } = told((b) => [
      b.command('c1', 'ls dist && npm test', 'ls: dist: No such file or directory\n', {
        exitCode: 1,
      }),
      edit(b, 'e1'),
    ]);
    expect(group).toBe('day');
    expect(page.facts.after).toMatchObject([{ changed: [], perhaps: [], wrote: [] }]);
    expect(page.files.list).toMatchObject([{ path: 'src/a.ts' }]);
    expect(page.files.list[0]?.late).toBeUndefined();
  });

  // The path that is printed says that `which` ended well, and the judge does not read it.
  it.fails('is that of the check when `which` before it found its program', () => {
    const { line } = ran('which node && npm test', '/usr/local/bin/node\nit broke\n');
    expect(line).toBe('failed');
  });

  it.each<[command: string, output: string]>([
    ['ls -la && npm test', 'total 8\nit broke\n'],
    ['ls src/a.ts && npm run lint', 'src/a.ts\nsrc/a.ts:3:1: error Module not found\n'],
    ['ls dist && npm test', 'dist: not found\n> test\nit broke\n'],
    // The exit code is that of the last step.
    ['ls dist; npm test', 'ls: dist: No such file or directory\n'],
    ['which bun; npm test', ''],
    // These have nothing to look for.
    ['export CI=1 && npm test', ''],
    ['set -e; sleep 1 && npm test', ''],
  ])('is that of the check when the step before it did not complain: %s', (command, output) => {
    expect(ran(command, output)).toMatchObject({ group: 'red', line: 'failed' });
  });

  it('keeps the check that passed before the step that failed', () => {
    for (const [step, said] of [
      ['ls dist', 'ls: dist: No such file or directory\n'],
      ['cd nope', 'bash: line 1: cd: nope: No such file or directory\n'],
    ]) {
      const { group, runs } = ran(`${RUN} && ${step} && npx tsc --noEmit`, `${PASSED}${said}`);
      expect(group).toBe('day');
      expect(runs).toEqual([
        ['c1', '11 passed'],
        ['c1', 'no result recorded'],
      ]);
    }
  });
});

describe('what stands behind a check and cannot have failed in its place', () => {
  it.each([
    'npm test || exit 1',
    'npm test > out.txt 2>&1 || (tail -20 out.txt; exit 1)',
    'npm test || { echo "It failed"; exit 1; }',
    'npm test ||\n  exit 1',
    'set -o pipefail; npm test | tail -20',
    'set -o pipefail; npm test 2>&1 | tee out.txt | tail -20',
    'npm test -- -t "a && b; c || d"',
    'cd web && npm test',
    'cd web && npm test && cd ..',
    'pushd web && npm test && popd',
    'npm test && echo ok',
  ])('leaves the failure with the check: %s', (command) => {
    const { group, line } = ran(command, 'Error: total is 3, expected 4\n');
    expect([group, line]).toEqual([
      'red',
      expect.stringMatching(/^failed( in the folder “web”| \(possibly partial\))?$/),
    ]);
  });

  it('is not a way to the folder of the next check', () => {
    const { group, line } = ran('(cd web && npm run lint) && (cd api && npm run lint)', 'No\n');
    expect(group).toBe('red');
    expect(line).toBe(
      'One of the 2 runs of npm run lint failed. The record does not show which one.',
    );
  });

  it('is not the line break behind a long text and its check', () => {
    const text = `cat > a.test.ts <<'EOF'\n${'const a = 1;\n'.repeat(600)}EOF\n`;
    const { group, page } = ran(`${text}npx vitest run a.test.ts\n`, PASSED);
    expect(group).toBe('red');
    expect(page.facts.runs[0]?.command).toBe('npx vitest run a.test.ts');
  });

  it('is nothing that came later, where nobody knows which step failed', () => {
    const { line, page } = ran('npm run lint && npm run build', '');
    expect(line).toMatch(/The record does not show which one\.$/);
    expect(page.facts.after.flatMap(({ wrote }) => wrote)).toEqual([]);
    // Here the tests had passed before the next step began.
    for (const [output, exitCode] of [
      ['', 0],
      [PASSED, 1],
    ] as const) {
      const { after } = ran('npm test && node scripts/make.mjs', output, exitCode).page.facts;
      expect(after.flatMap(({ wrote }) => wrote.map(({ what }) => what))).toEqual([
        'scripts/make.mjs',
      ]);
    }
  });

  it.each([
    // A search without a hit ends with an error too.
    'set -o pipefail; npx tsc --noEmit | grep error',
    'npm test || exit 1; npm run deploy',
    'npm test || exit 1 && npm run deploy',
    'set -o pipefail; npm test | tail -20 && npm run deploy',
  ])('is not all that stands there: %s', (command) => {
    expect(ran(command, 'some words\n').group).toBe('day');
  });
});

describe('a command with thousands of steps', () => {
  it('has a check that failed only when nobody can have failed in its place', () => {
    const many = ' && node a.js'.repeat(60);
    const echoes = ran(
      `${RUN}${' && echo ok'.repeat(60)} && npm run deploy`,
      `${PASSED}${'ok\n'.repeat(60)}`,
    );
    expect(echoes.group).toBe('day');
    expect(ran(`npm test${many}`, 'some words\n').group).toBe('day');
    expect(ran(`npm test${';'.repeat(3_000)}`, 'some words\n').line).not.toMatch(/^failed/);
    // What it printed itself says so also there.
    expect(ran(`npm test${many}`, 'Tests: 2 failed\n').group).toBe('red');
  });
});

describe('a check that ran more than once in one command', () => {
  const node = (passed: number) => `# tests ${passed}\n# pass ${passed}\n# fail 0\n`;
  const after = (command: string, output: string, exitCode = 0) => {
    const { page, row } = sessionFrom((b) => [
      b.turnStarted('Do it'),
      b.command('c1', command, output, { exitCode }),
      b.edit('e1', '/repo/app/src/size.ts', 1, 1),
    ]);
    return {
      check: page.facts.runs.map(({ check }) => check),
      said: [say.changedAfter(row), ...page.files.list.map(say.late)],
    };
  };

  it('has a result for each run, and its last one counts', () => {
    expect(after('npm test; npm test', node(3) + node(4))).toEqual({
      check: ['npm test'],
      said: [
        'size.ts changed after the last run of npm test',
        'Changed after the last run of npm test',
      ],
    });
    // Two different ones both stand there.
    expect(after('npm test; npm run test:unit; npm test', node(3)).check).toEqual([
      'npm test',
      'npm run test:unit',
    ]);
  });

  it('is named once where one of its runs failed, and nobody knows which', () => {
    expect(ran('npm test && npm test', '').line).toBe(
      'One of the 2 runs of npm test failed. The record does not show which one.',
    );
    expect(ran('npm test && npm run lint && npm test', '').line).toBe(
      'One of these checks failed: npm test (2 runs) and npm run lint. The record does not show which one.',
    );
    expect(ran('npm test && npm test && npm run deploy', '').line).toBe(
      'The command failed. The record does not show whether npm test (2 runs) or another step of it failed.',
    );
  });

  it('has the folder of each of its runs', () => {
    const { page, runs } = ran('cd a && npm test && cd ../b && npm test', node(3) + node(4), 0);
    expect(runs).toEqual([
      ['c1', '3 passed'],
      ['c1', '4 passed'],
    ]);
    expect(page.facts.runs.map((run) => say.notes(page, run))).toEqual([
      ['Run in the folder “a”.'],
      ['Run in the folder “b”.'],
    ]);
    const unknown = ran('cd $A && npm test && npm test', node(3) + node(4), 0);
    expect(unknown.line).toBe('4 passed in a folder that is not recorded');
  });

  it('has its name as it stands there, whatever signs it holds', () => {
    const part = 'npx vitest run -t "a + b"';
    expect(after(part, PASSED).check).toEqual(['vitest run -t "a + b"']);
    expect(after(`${part}; npm test`, node(3)).check).toEqual([
      'npm test',
      'vitest run -t "a + b"',
    ]);
  });

  it('has no numbers where nobody knows which of its runs printed them', () => {
    const { page } = ran(`${RUN} $(ls a) && ${RUN} $(ls b)`, PASSED, 0);
    expect(page.facts.runs.map(say.result)).toEqual(['passed', 'passed']);
  });
});

describe('the piece of a command that stands at a run', () => {
  it('ends with its step when the judge names the check in other words', () => {
    const shown = (command: string) => ran(command, PASSED, 0).page.facts.runs[0]?.command;
    expect(shown("npm test -w api && git commit -am 'Fix the test'")).toBe('npm test -w api');
    expect(shown('npm t > out.txt 2>&1; cat out.txt')).toBe('npm t');
    expect(shown('npm test -w "my > app" 2>&1 | tail -5')).toBe('npm test -w "my > app"');
    expect(shown('(cd web && npm t)')).toBe('npm t');
  });
});

describe('the pieces of a command that holds several checks', () => {
  const shown = (command: string, output = PASSED) =>
    ran(command, output, 0).page.facts.runs.map((run) => [run.command, run.rerun?.command]);

  it('are the words of each check, and what runs it again', () => {
    const [a, b] = [`${RUN} $(ls a)`, `${RUN} $(ls b)`];
    expect(shown(`${a} && ${b}`)).toEqual([
      [a, a],
      [b, `${a} && ${b}`],
    ]);
    const command = '(cd api && go test ./...) && (cd web && npm test)';
    expect(shown(command)).toEqual([
      ['go test ./...', '(cd api && go test ./...)'],
      ['npm test', command],
    ]);
    expect(shown('{ npm test; ls; } > out.txt', '')[0]?.[0]).toBe('npm test');
  });

  it.each([
    'npm test; git stash; npm test; git stash pop',
    "npm test; sed -i '' 's/floor/round/' src/size.js; npm test; sed -i '' 's/round/floor/' src/size.js",
    'npm test && npm run deploy && npm test',
  ])('do not run the last one again when another step stands before it: %s', (command) => {
    expect(shown(command)).toEqual([['npm test', undefined]]);
  });
});

describe('a loop over names of scripts', () => {
  const LOOP = 'for t in typecheck test; do pnpm $t 2>&1 | tail -4; done';
  const ELIFECYCLE = '\u2009ELIFECYCLE\u2009 Command failed with exit code 2.\n';

  it('has a run for each of its checks, with the name that it has there', () => {
    const { page, runs } = ran(LOOP, PASSED, 0);
    expect(page.facts.runs.map(({ check, command }) => [check, command])).toEqual([
      ['pnpm test', 'pnpm test'],
      ['pnpm typecheck', 'pnpm typecheck'],
    ]);
    expect(runs.map(([, result]) => result)).toEqual(['11 passed', 'no result recorded']);
  });

  it('takes the place of a check that passed before, when a script says that it failed', () => {
    const { group, runs } = told((b) => [
      b.command('c1', 'pnpm typecheck', '', { exitCode: 0 }),
      edit(b, 'e1'),
      b.command('c2', LOOP, `src/a.ts(3,1): error TS2322: No.\n${ELIFECYCLE}${PASSED}`, {
        exitCode: 0,
      }),
    ]);
    expect(group).toBe('red');
    expect(runs).toEqual([
      ['c2', '1 failed'],
      ['c2', '11 passed'],
    ]);
  });
});

describe('a command that ended with an error after all its tests had passed', () => {
  it.each([
    // These say so when they fail.
    ['ls dist', 'ls: dist: No such file or directory\n'],
    ['cd dist && ls', '(eval):cd:1: no such file or directory: dist\n'],
    ['mkdir out', 'mkdir: out: File exists\n'],
    ['source .env.local', ''],
    ['which vitest', ''],
    ['npm run deploy', ''],
    ['exit 1', ''],
  ])('is no failed check when another step behind it may have failed: %s', (step, said) => {
    const { group, line, page } = ran(`${RUN} && ${step}`, `${PASSED}${said}`);
    expect(group).toBe('day');
    expect(line).toMatch(/^11 passed, but the command reported an error(?:\.|$)/);
    expect(page.facts.runs[0]).toMatchObject({ broke: 'command' });
  });

  it.each(['', ' && echo ok', ' || exit 1', ' # all of them', '; echo done || true'])(
    'is one when nothing else can have: %s',
    (rest) => {
      const { group, page } = ran(`${rest.startsWith(';') ? 'set -e; ' : ''}${RUN}${rest}`, PASSED);
      expect(group).toBe('red');
      expect(page.facts.runs[0]).toMatchObject({ end: 'passed', broke: 'check' });
    },
  );
});
