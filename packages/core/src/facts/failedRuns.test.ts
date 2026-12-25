import type { ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { LOOKED_AT, sessionFrom, type Tell } from '../testing/examplePagesBuilder.ts';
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
  };
}
/** One command with its output and an exit code. */
const ran = (command: string, output: string, exitCode = 1) =>
  told((b) => [b.command('c1', command, output, { exitCode })]);

const NOT_FINAL = 'so these numbers may not be the final result.';

describe('a run that printed failed tests and did not come to its end', () => {
  it.each<[string, Partial<CommandResult>, string]>([
    ['hit its time limit', { timedOut: true }, 'The command exceeded its time limit'],
    ['was interrupted', { interrupted: true }, 'The command was interrupted before it finished'],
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
    for (const outputExcerpt of ['', PASSED]) {
      const { group, line, runs } = told((b) => [
        b.command('c1', RUN, PASSED, { exitCode: 0 }),
        odd(b, 'c2', RUN, { timedOut: true, outputExcerpt: FAILED }),
        edit(b, 'e1'),
        odd(b, 'c3', RUN, { timedOut: true, outputExcerpt }),
      ]);
      expect([group, runs]).toEqual(['red', [['c2', '9 passed, 2 failed']]]);
      expect(line).toContain('A later run has no result.');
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

describe('a command that failed, with another step behind its check', () => {
  const NOBODY_KNOWS = /^The command failed\. The record does not show whether .+ failed\.$/;

  it.each<[command: string, output: string]>([
    ['npx jest', 'FAIL src/a.test.ts\nTest Suites: 1 failed, 1 total\nTests:       0 total\n'],
    ['npx jest --silent', 'npm ERR! Test failed.  See above for more details.\n'],
    ['pytest -q', 'F...\n=== FAILURES ===\n1 failed, 3 passed in 0.10s\n'],
    ['mypy .', 'a.py:1: error: No\nFound 1 error in 1 file (checked 1 source file)\n'],
    ['./gradlew test', '> Task :test FAILED\n3 tests completed, 1 failed\nBUILD FAILED in 3s\n'],
    ['make test', 'assertion failed\nmake: *** [Makefile:4: test] Error 1\n'],
    ['npm run lint', 'npm error Lifecycle script `lint` failed with error:\nnpm error code 1\n'],
    ['pnpm test', 'Error: total is 3\n ELIFECYCLE  Test failed. See above for more details.\n'],
  ])('is the failure of the check when its output says so: %s', (check, output) => {
    for (const next of ['git commit -am "Fix"', 'git push', 'npm run deploy']) {
      const { group, line, page } = ran(`${check} && ${next}`, output);
      expect([group, line]).toEqual(['red', 'failed']);
      // Only the check stands there and is copied, and not what stood behind it.
      expect(page.facts.runs[0]?.command).toBe(check);
    }
    expect(ran(check, output)).toMatchObject({ group: 'red', line: 'failed' });
  });

  const LINE = 'src/a.py:1:0: C0114: Missing module docstring (missing-module-docstring)\n';
  const PRETTIER =
    'Checking formatting...\n[warn] src/a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n';

  it.each<[check: string, output: string, other: string]>([
    ['npm run lint', PRETTIER, 'npm run format:check'],
    ['npx eslint .', PRETTIER, 'npx prettier --check .'],
    ['ruff check .', `All checks passed!\n${PRETTIER}`, 'npx prettier --check .'],
    ['ruff check .', 'Found 2 issues in the schema\n', 'python gen.py'],
    ['ruff check .', 'a.py:1:8: F401 `os` imported but unused\nFound 1 error.\n', 'flake8 .'],
    // Several linters print the same line for a fault, and one often runs behind another.
    ['ruff check .', `All checks passed!\n${LINE}`, 'pylint src'],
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
      // Git prints no such words, and nothing else ran.
      for (const next of ['git commit -am "Fix"', 'git push && echo ok'])
        expect(ran(`${check} && ${next}`, output)).toMatchObject({ group: 'red', line: 'failed' });
      expect(ran(check, output)).toMatchObject({ group: 'red', line: 'failed' });
    },
  );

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
    // Steps that only look, and that end with an error when there is nothing to see.
    ['npx tsc --noEmit && ls dist/index.js', 'ls: dist/index.js: No such file or directory\n'],
    ['npm test && which vitest', 'vitest not found\n'],
    // Ways to a folder that did not work, in the words of zsh.
    ['npm test && cd dist/a.js', '(eval):cd:1: not a directory: dist/a.js\n'],
    ['npm test && cd a b', '(eval):cd:1: string not in pwd: a\n'],
    ['npm test && popd', '(eval):popd:1: directory stack empty\n'],
    // A step before the check may have failed too.
    ['npm ci && pytest -q && git push', 'no matching version\n'],
    ['ls dist && npm test', 'ls: dist: No such file or directory\n'],
    ['mkdir out && npm test', 'mkdir: out: File exists\n'],
    ['which pnpm && pnpm test', 'pnpm not found\n'],
    ['which bun && bun test', 'which: no bun in (/usr/bin:/bin)\n'],
    ['type bun && bun test', 'bash: line 1: type: bun: not found\n'],
    ['source .venv/bin/activate && pytest', '.venv/bin/activate: No such file or directory\n'],
    // It asks whether something is there, and when it is not, it can end without a word.
    ['which bun && bun test', ''],
    ['ls dist 2>/dev/null && npm test', ''],
  ])('leaves open who failed when nothing says it: %s', (command, output) => {
    const { group, line } = ran(command, output);
    expect(group).toBe('day');
    expect(line).toMatch(NOBODY_KNOWS);
  });

  it.each<[command: string, output: string]>([
    ['ls -la && npm test', 'total 8\nit broke\n'],
    ['which node && npm test', '/usr/local/bin/node\nit broke\n'],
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

  it('leaves it open behind a way to another folder, and behind a check that passed', () => {
    const web = ran('cd web && ls bin/x && npm test', 'ls: bin/x: No such file or directory\n');
    expect(web.group).toBe('day');
    expect(web.line).toMatch(/^The command failed\. The record does not show whether npm test or/);
    const later = ran(
      `${RUN} && ls dist && npx tsc --noEmit`,
      `${PASSED}ls: dist: No such file or directory\n`,
    );
    expect(later.group).toBe('day');
  });

  it('blames no check when its folder is not there', () => {
    for (const output of [
      '(eval):cd:1: no such file or directory: web\n',
      'bash: line 1: cd: web: No such file or directory\nShell cwd was reset to /repo/app\n',
    ]) {
      const { group, line } = ran('cd web && npm test', output);
      expect(group).toBe('day');
      expect(line).toMatch(/does not show whether|is not known/);
    }
    const later = ran(
      `${RUN} && cd nope && npx tsc --noEmit`,
      `${PASSED}cd: nope: No such file or directory`,
    );
    expect(later.group).toBe('day');
    expect(later.page.facts.runs).toMatchObject([{ step: 'c1' }, { step: 'c1' }]);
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
    const many = ' && ls'.repeat(60);
    // What stands behind the steps that are looked at is one more that may have failed.
    expect(ran(`${RUN}${' && echo ok'.repeat(60)} && npm run deploy`, PASSED).group).toBe('day');
    expect(ran(`npm test${many}`, 'some words\n').group).toBe('day');
    expect(ran(`npm test${';'.repeat(3_000)}`, 'some words\n').line).not.toMatch(/^failed/);
    // What it printed itself says so also there.
    expect(ran(`npm test${many}`, 'Tests: 2 failed\n').group).toBe('red');
  });
});

describe('a check that ran more than once in one command', () => {
  // The judge cannot tell these apart and joins their names.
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

  it('has its name once, with the number of its runs', () => {
    expect(after('npm test; npm test', node(3) + node(4))).toEqual({
      check: ['npm test'],
      said: [
        'size.ts changed after the last 2 runs of npm test',
        'Changed after the last 2 runs of npm test',
      ],
    });
    // Two different ones both stand there.
    expect(after('npm test; npm run test:unit; npm test', node(3))).toEqual({
      check: ['npm test and npm run test:unit'],
      said: [
        'size.ts changed after the last run of npm test and npm run test:unit',
        'Changed after the last run of npm test and npm run test:unit',
      ],
    });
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

  it('names no folder as not recorded when its runs were in several', () => {
    const { line, page } = ran('cd a && npm test && cd ../b && npm test', node(3) + node(4), 0);
    expect(line).toBe('7 passed (2 runs) in several folders');
    expect(page.facts.runs.map((run) => say.notes(page, run))).toEqual([
      ['Salidium could not separate the numbers of these 2 runs.', 'Run in several folders.'],
    ]);
    const unknown = ran('cd $A && npm test && npm test', node(3) + node(4), 0);
    expect(unknown.line).toBe('7 passed (2 runs) in a folder that is not recorded');
  });

  it('keeps the sign that joins names where it stands in its own words', () => {
    const part = 'npx vitest run -t "a + b"';
    expect(after(part, PASSED).check).toEqual(['vitest run -t "a + b"']);
    expect(after(`${part}; npm test`, node(3)).check).toEqual([
      'vitest run -t "a + b" and npm test',
    ]);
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

describe('the piece of a command that stands at a run of several checks', () => {
  const shown = (command: string, output = PASSED) => {
    const [run] = ran(command, output, 0).page.facts.runs;
    return [run?.command, run?.rerun?.command];
  };
  it('is all of the command when their names hold half a bracket', () => {
    const command = `${RUN} $(ls a) && ${RUN} $(ls b)`;
    expect(shown(command)).toEqual([command, command]);
  });

  it.each([
    ['npm test || npm test', 'npm test || npm test'],
    ['npm test 2>&1; npm test | tail -5', 'npm test 2>&1; npm test'],
    ['npm test; echo again; npm test', 'npm test; echo again; npm test'],
    ['cd web && npm test; npm test', 'npm test; npm test'],
  ])('is as it was typed when it holds nothing else: %s', (command, piece) => {
    expect(shown(command)[0]).toBe(piece);
  });

  it.each([
    'npm test; git stash; npm test; git stash pop',
    "npm test; sed -i '' 's/floor/round/' src/size.js; npm test; sed -i '' 's/round/floor/' src/size.js",
    'npm test && npm run deploy && npm test',
  ])('has only their names when another step stands between them: %s', (command) => {
    expect(shown(command)).toEqual(['npm test … npm test', undefined]);
  });

  it('has only their names when a bracket would be left open, and the press copies all of it', () => {
    const command = '(cd api && go test ./...) && (cd web && npm test)';
    expect(shown(command)).toEqual(['go test ./... … npm test', command]);
    expect(shown('{ npm test; ls; } > out.txt', '')[0]).toBe('npm test');
  });
});

describe('a command that ended with an error after all its tests had passed', () => {
  it.each([
    'ls dist',
    'cd dist && ls',
    'source .env.local',
    'mkdir out',
    'which vitest',
    'npm run deploy',
    'exit 1',
  ])('is no failed check when another step behind it may have failed: %s', (step) => {
    const { group, line, page } = ran(`${RUN} && ${step}`, PASSED);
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
