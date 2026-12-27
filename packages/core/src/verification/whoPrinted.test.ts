import { describe, expect, it } from 'vitest';
import { Changes } from '../shell/changes.ts';
import { plain, readShell, stepsOf } from '../shell/readShell.ts';
import { startedBy } from './checkTable.ts';
import {
  ALWAYS_SAYS,
  endsWell,
  hasFailures,
  letsNoneThrough,
  mayTell,
  nameOfReport,
  saysItBroke,
  showsEnd,
  showsLines,
  type Tells,
} from './whoPrinted.ts';

const ROOT = '/work/shop';

/** Asks whether the last step of a command tells. The checks before it print into `run.log`. */
function questionOf(command: string, telling: Record<string, Tells> = {}) {
  const changes = new Changes(ROOT);
  const steps = [...stepsOf(readShell(command))];
  for (const node of steps) changes.of(node, ROOT);
  const node = steps.at(-1);
  const started = node && startedBy(node.words);
  if (!started) return () => undefined;
  const document = node.documents[0]?.text ?? '';
  const left = {
    reports: new Set([nameOfReport('./run.log')]),
    telling: new Map(Object.entries(telling)),
    script: changes.textRunBy(started.program, started.args, document, ROOT),
  };
  return () => mayTell(started, node, left);
}

const tellerIn = (command: string, telling?: Record<string, Tells>) =>
  questionOf(command, telling)();

describe('a step that shows a text which was written before', () => {
  it.each([
    'cat <<< "12 passed"',
    'jq -r .text report.json',
    'git show HEAD:notes.md',
    'git show --stat',
    'git --no-pager log -3',
    'git log --stat',
    'git log --oneline -p',
    'git diff',
    'git -C api diff HEAD~1 -- docs',
    'git stash show -p',
    'git grep -h passed',
    'diff -u a.txt b.txt',
    'python3 -c "print(open(\'old.log\').read())"',
    'python3 - <<\'E\'\nfrom pathlib import Path\nprint(Path("a.md").read_text())\nE',
    "node -e \"console.log(require('fs').readFileSync('old.log', 'utf8'))\"",
    'node -p "require(\'./report.json\').text"',
    "cat > /tmp/a.py <<'E'\nprint(open('old.log').read())\nE\npython3 /tmp/a.py",
    'cat src/a.ts README.md',
    'cat .env.example a.patch Makefile',
    'head -20 tests/test_a.py',
    'grep passed src/*.ts',
  ])('%s', (command) => {
    expect(tellerIn(command)).toBe('text');
  });

  it.each([
    'cat old.log',
    'cat run.log old.log',
    'cat < old.log',
    'head -5 old.log',
    'tail -n 20 old.log',
    'tail -n +5 old.log',
    'less old.log',
    'sort -t , -k 2 old.log',
    'uniq old.log',
    "cut -d ' ' -f 1 old.log",
    "sed -n '1,5p' old.log",
    'sed -n -e 1,5p old.log',
    "awk -F , '{print $1}' old.log",
    'gawk 1 old.log',
    'tr a b < old.log',
    'grep passed old.log',
    'grep -A 3 -e passed old.log',
    'egrep "a|b" *.log',
    'grep -rh passed logs',
    'rg passed old.log',
    'paste old.log new.log',
    'curl -s https://a.b/c',
    'gh run view 12 --log',
    'docker logs web',
    'kubectl logs web',
    'ssh host cat a.log',
    "find . -name '*.log' -exec cat {} +",
    'ls *.log | xargs cat',
    'command cat old.log',
    'time cat old.log',
    'heroku logs -n 200',
    'cat src/a.ts last-run.txt',
    'cat out/*',
  ])('it may be what a run printed: %s', (command) => {
    expect(tellerIn(command)).toBe('record');
  });

  // biome-ignore lint/suspicious/noTemplateCurlyInString: a variable of the shell is the subject.
  it.each(['echo "$out"', 'echo "last: ${out: -200}"', 'printf \'%s\\n\' "$out"'])(
    'out of a variable: %s',
    (command) => {
      expect(tellerIn(command, { out: 'text' })).toBe('text');
      expect(tellerIn(command, { out: 'program' })).toBe('program');
      expect(tellerIn(command, { other: 'text' })).toBeUndefined();
    },
  );
});

describe('a tool whose words are never those of a runner', () => {
  it.each(['npx prettier --check .', 'npx prisma generate', 'npx stylelint src'])(
    '%s',
    (command) => {
      expect(tellerIn(command)).toBeUndefined();
    },
  );
});

describe('a step that runs a program which nobody knows', () => {
  it.each([
    './gen',
    'time ./gen',
    'command ./gen',
    'env A=1 ./gen',
    'source scripts/env.sh',
    '. ./env.sh',
    'node scripts/gen.mjs',
    'python3 tools/gen.py --all',
    'bash scripts/build.sh',
    'make deploy',
    'npm start',
    'npm run gen',
    'npx jscodeshift src',
    'npx some-tool --check .',
    'npm ci',
    'git commit -m x',
    'git push',
    'git bisect run npm test',
    'find . -name package.json -execdir npm test \\;',
    'ls | xargs -n 1 node',
    'xargs xargs cat',
    "python3 -c \"import subprocess; subprocess.run(['npm', 'test'])\"",
    'node -e "import(\'./gen.mjs\')"',
    'perl -e "system q(npm test)"',
    // What it prints is none of its input.
    "python3 gen.py <<'E'\n1,2\nE",
  ])('%s', (command) => {
    expect(tellerIn(command)).toBe('program');
  });
});

describe('a step that prints no result of a check', () => {
  it.each([
    'cd api',
    'export A=1',
    'A=$(cat old.log)',
    'echo "12 passed"',
    'printf "%s\\n" done',
    '[ -f a ]',
    'sleep 5',
    'mkdir -p dist',
    'cp old.log new.log',
    'ls -la',
    'wc -l old.log',
    'date',
    "sed -i '' 's/a/b/' src/a.ts",
    'sed -i.bak s/a/b/ src/a.ts',
    "perl -pi -e 's/a/b/' src/a.ts",
    'node --version',
    'npx tsc -v',
    'command -v node',
    'grep -n passed old.log',
    'grep -rn passed logs',
    'grep -r passed .',
    'grep -c passed old.log',
    'grep -l passed *.log',
    'grep --count passed old.log',
    'git status --short',
    'git diff --stat',
    'git diff --name-only HEAD~1',
    'git log --oneline -5',
    'git --no-pager log --oneline',
    'git stash',
    'git stash show',
    'git grep passed',
    'git add -A',
    'git checkout -b new',
    'diff a.txt b.txt',
    "find . -name '*.log'",
    'find . -name x -exec rm {} +',
    'ls *.log | xargs grep -l passed',
    'source .venv/bin/activate',
    'python3 -c "print(1 + 1)"',
    // It changes a file, and the code in it is only a text here.
    `python3 - <<'E'\np = 'a.test.js'\ns = open(p).read()\ns = s.replace("import a from './a.js'", "console.log(1)")\nopen(p, 'w').write(s)\nE`,
    'python3 - <<\'E\'\nimport re, pathlib\npathlib.Path("a.md").write_text("x")\nE',
    // What a check of this command wrote is its own result.
    'cat run.log',
    'tail -5 ./run.log',
    'grep passed < run.log',
  ])('%s', (command) => {
    expect(tellerIn(command)).toBeUndefined();
  });

  it.each([
    'cat',
    'cat -',
    'tail -3',
    'tail -n +5',
    'sort -t , -k 2',
    'uniq -c',
    'grep passed',
    'grep -A 3 passed',
    'grep -e a -e b',
    'grep -E "^(a|b)"',
    'sed s/a/b/',
    "awk -F , '{print $1}'",
    'cut -f 1,3 -d ,',
    'jq .total',
    'tee new.log',
    'tr a b',
    "tr -d '\\r'",
    'wc -l',
  ])('and only shows what comes before it in the pipe: %s', (command) => {
    expect(tellerIn(`npx vitest run | ${command}`)).toBeUndefined();
  });
});

const VITEST = [
  ' Test Files  1 passed (1)',
  '      Tests  3 passed (3)',
  '   Start at  12:00:00',
  '   Duration  1.2s',
  '',
];

/** Whether the end of a check can be read behind these programs. */
function isShown(
  runner: string,
  pipe: string,
  lines: readonly string[] = VITEST,
  { others = false, of = 'any' as 'any' | 'pass', alone = true, check = runner } = {},
): boolean {
  const [{ node } = {}] = readShell(`check | ${pipe}`).items;
  const through = (node?.parts.slice(1) ?? []).map(({ items }) => {
    const [program = '', ...words] = items[0]?.node.words.map(({ text }) => plain(text)) ?? [];
    return { program, words, alone };
  });
  return showsEnd(runner, { check, through }, lines, others ? undefined : lines, of);
}

describe('whether a failure would have come through', () => {
  it.each([
    ['vitest', 'cat'],
    ['vitest', 'tee run.log'],
    ['vitest', 'tee run.log | sort -u'],
    // The two lines in which a failure stands are there.
    ['vitest', 'tail -4'],
    // More lines than were printed.
    ['tsc', 'tail -20'],
    ['tsc', 'head -n 20'],
    ['vitest', 'grep -E "Test|Err|Coverage"'],
    ['vitest', 'grep -iE "test|coverage"'],
    ['vitest', 'grep -v "✓"'],
    ['vitest', 'grep -e Test -e Coverage -e "unhandled error"'],
    ['vitest', 'grep "Test\\|Err\\|Coverage"'],
    ['vitest', 'grep -A 3 -E "^ *Test|^ *Err|Coverage"'],
    ['vitest', 'rg "Test|Err|Coverage"'],
    ['unittest', 'grep -E "^(FAIL|ERROR|Ran|OK|FAILED)"'],
    ['unittest', 'grep -E "\\<(Ran|OK|FAILED)\\>"'],
    ['node-test', 'grep -E "^[[:alpha:]✖ℹ]"'],
    // It prints this sign for a test that was cancelled too.
    ['node-test', 'grep -E "✖|^ℹ (pass|fail)"'],
    ['tsc', 'grep error'],
    ['eslint', 'grep -E "error|problem" | tail -30'],
    // The last thing that it says is which target failed.
    ['make', 'tail -5'],
    ['make', 'grep -E "Error|passed"'],
  ])('yes: %s | %s', (runner, pipe) => {
    expect(isShown(runner, pipe)).toBe(true);
  });

  it.each([
    ['vitest', 'tail -1', ['a']],
    ['vitest', 'tail -4', VITEST.slice(1)],
    ['vitest', 'tail -n +2', VITEST],
    ['vitest', 'tail -c 300', VITEST],
    ['vitest', 'head -5', VITEST],
    ['vitest', 'head -n -9', VITEST],
    // It puts a number before each line, so none is the line of a runner any more.
    ['vitest', 'cat -n', VITEST],
    ['vitest', 'sort | uniq -c', VITEST],
    ['vitest', 'nl', VITEST],
    ['tsc', 'grep -n error', []],
    ['vitest', 'grep Tests', VITEST],
    // An error from outside of the tests fails the run too.
    ['vitest', 'grep -E "Test|Coverage"', VITEST],
    ['playwright', 'grep -E "passed|failed|interrupted|did not run"', []],
    ['playwright', 'grep -v interrupted', []],
    ['playwright', 'grep -v "did not run"', []],
    ['vitest', 'grep -E "passed|failed"', VITEST],
    ['vitest', 'grep -v -E "\\<failed\\>"', VITEST],
    ['vitest', 'grep -v "[[:digit:]] failed"', VITEST],
    ['vitest', 'grep -c Test', VITEST],
    ['vitest', 'grep -q Test', VITEST],
    ['vitest', 'grep -oE "Test.*|Cov.*"', VITEST],
    ['vitest', 'grep -m 1 Test', VITEST],
    ['vitest', 'grep -f words.txt', VITEST],
    ['vitest', 'grep "" old.log', VITEST],
    ['vitest', 'grep "$WORDS"', VITEST],
    ['vitest', 'grep -E "("', VITEST],
    ['vitest', 'grep "[[:graph:]]"', VITEST],
    // A test that ran out of time counts as cancelled, and a hook that failed is in no number.
    ['node-test', 'grep -E "^ℹ (pass|fail)"', []],
    ['node-test', 'grep "^ℹ"', []],
    // TAP names it only above them.
    ['node-test', 'tail -8', Array.from({ length: 8 }, () => '# fail 0')],
    ['make', 'grep -E "FAIL|passed"', []],
    ['cut-off', 'grep .', []],
    ...['cut -c1-200', "sed 's/a/b/'", "awk '{print}'", 'wc -l', 'python3 a.py', 'jq .'].map(
      (pipe): [string, string, string[]] => ['vitest', pipe, VITEST],
    ),
  ])('no: %s | %s', (runner, pipe, lines) => {
    expect(isShown(runner, pipe, lines)).toBe(false);
  });

  it.each([
    [
      'node-test',
      'grep -E "^✖|^ℹ (tests|pass|fail|cancelled)"',
      'node --test --test-coverage-lines=90',
    ],
    ['playwright', 'grep -vE "✘|flaky"', 'playwright test --fail-on-flaky-tests'],
    ['eslint', 'grep "✖"', 'eslint . --max-warnings 0'],
    ['eslint', 'grep "✖"', 'npm run lint'],
    ['biome', 'grep -E "Checked|Found"', 'biome lint --error-on-warnings'],
  ])('%s | %s: no where the command asks for one more way to fail', (runner, pipe, check) => {
    expect(isShown(runner, pipe, [])).toBe(true);
    expect(isShown(runner, pipe, [], { check })).toBe(false);
  });

  it('counts the lines of `tail` from what stands there, or from what a runner ends with', () => {
    const lines = Array.from({ length: 7 }, () => 'a');
    expect(isShown('pytest', 'tail', lines)).toBe(true);
    expect(isShown('pytest', 'tail -1', lines)).toBe(true);
    expect(isShown('vitest', 'tail -6', lines)).toBe(false);
    expect(isShown('vitest', 'tail -7', lines)).toBe(true);
    // The lines in which a failure would stand are there.
    const jest = ['Test Suites: 1 passed, 1 total', 'Tests:       2 passed, 2 total', '', '', ''];
    expect(isShown('jest', 'tail -5', jest)).toBe(true);
    expect(isShown('jest', 'tail -5', ['', ...jest.slice(1)])).toBe(false);
    expect(isShown('biome', 'tail -3', ['Checked 3 files in 5ms.', '', ''])).toBe(true);
    expect(isShown('biome', 'tail -3', ['', '', ''])).toBe(false);
    // Two steps print into it, and the other one may have pushed the result out.
    expect(isShown('vitest', 'tail -7', lines, { alone: false })).toBe(false);
    // Another step may have printed the two lines.
    expect(isShown('vitest', 'tail -5', VITEST, { others: true })).toBe(false);
  });

  it('asks for the pass alone where only that has to come through', () => {
    expect(isShown('vitest', 'grep passed', VITEST, { of: 'pass' })).toBe(true);
    expect(isShown('vitest', 'grep failed', VITEST, { of: 'pass' })).toBe(false);
    // It says nothing when it passes.
    expect(isShown('tsc', 'grep error', [], { of: 'pass' })).toBe(false);
  });

  it.each([
    '(a+)+$',
    '(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)(.|.)x',
    '.*.*.*.*x',
    '.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?x',
    '(\\)?.|.)'.repeat(17),
    '([)]?.|.)'.repeat(17),
    'a'.repeat(100_000),
  ])('never tries a pattern that may take very long: %.40s', (pattern) => {
    expect(isShown('vitest', `grep -v -E '${pattern}'`)).toBe(false);
  });
});

it('knows the runners that end every run with a result', () => {
  expect(['vitest', 'go', 'cargo'].every((runner) => ALWAYS_SAYS.test(runner))).toBe(true);
  expect(['tsc', 'eslint', 'biome', 'npm-script'].some((one) => ALWAYS_SAYS.test(one))).toBe(false);
});

describe('a program that lets no line through', () => {
  it.each(['wc -l', 'grep -c ok', 'grep -qi "fail 0"', 'rg --count ok', 'grep -El a'])(
    '%s',
    (command) => {
      const [program = '', ...words] = command.split(' ');
      expect(letsNoneThrough({ program, words })).toBe(true);
    },
  );

  it.each(['tail -5', 'grep -i ok', 'cat', 'sort -c', 'grep -A 3 -E fail'])('not %s', (command) => {
    const [program = '', ...words] = command.split(' ');
    expect(letsNoneThrough({ program, words })).toBe(false);
  });
});

it('knows the programs that print the lines of a file', () => {
  const programs = ['cat', 'tail', 'grep', 'sed', 'tee', 'tr', 'rm', 'wc', 'node'];
  expect(programs.filter(showsLines)).toEqual(['cat', 'tail', 'grep', 'sed']);
});

describe('words that say that a program broke', () => {
  it.each([
    'Error: Cannot find module x',
    'src/a.ts: error: x',
    'fatal: not a git repository',
    'panic: runtime error: index out of range',
    'Traceback (most recent call last):',
    'usage: pytest [options]',
    'Aborted',
    'Killed',
    'Segmentation fault: 11',
    'TypeError: x is not a function',
    'java.lang.RuntimeException: x',
    'No tests found, exiting with code 1',
    'no test files found',
    '(eval):1: command not found: vitest',
    'Could not resolve "x"',
    'Failed to load config from vitest.config.ts',
    'EACCES: permission denied, open x',
    'code: ERR_MODULE_NOT_FOUND',
    'npm error Lifecycle script `test` failed',
    ' ELIFECYCLE  Test failed. See above for more details.',
    'Command exited with code 1',
    'make: *** [test] exit code 2',
  ])('%s', (line) => {
    expect(saysItBroke(`a\n${line}\nb`)).toBe(true);
  });

  it.each([
    'Tests  12 passed (12)',
    // The name of a test may hold any word.
    '✓ says error: no such file or directory',
    'ok 3 - cannot find a menu',
    'not ok 4 - Error: x',
    'test pay::fails ... error: x',
    'test_missing (tests.PayTest) ... Error: not found',
    'tests/test_a.py::test_no_such_file Error: x',
    // Another program complains of something else.
    'ls: api: No such file or directory',
    'grep: a.log: No such file or directory',
    'cat: a.log: Permission denied',
  ])('none: %s', (line) => {
    expect(saysItBroke(line)).toBe(false);
  });
});

describe('words of a failure', () => {
  it.each([
    '      Tests  2 failed | 10 passed (12)',
    '✖ 3 problems (1 error, 2 warnings)',
    "src/a.ts(3,7): error TS2322: Type 'string'",
    'Found 2 errors.',
    '12 examples, 1 failure',
    'FAIL src/a.test.ts',
    '[INFO] BUILD FAILURE',
    'make: *** [Makefile:3: lint] Error 1',
    'ℹ cancelled 1',
    '# fail 2',
  ])('%s', (line) => {
    expect(hasFailures(`a\n${line}\nb`)).toBe(true);
    expect(endsWell(`a\n${line}\nb`, true)).toBe(false);
  });

  it.each([
    'Found 0 errors.',
    'ℹ fail 0',
    '12 examples, 0 failures',
    '✓ tells 2 errors apart',
    'ok 3 - FAIL is read',
  ])('none: %s', (line) => {
    expect(hasFailures(line)).toBe(false);
  });
});

describe('what stands below the last result of a script in which nothing failed', () => {
  it.each([
    '',
    '   Start at  12:00:00\n   Duration  1.2s (transform 1ms)',
    'ℹ duration_ms 31.2',
    'Ran all test suites.',
    'ok  \tshop/pay\t0.3s',
    '✓ built in 1.2s',
    'npm notice New version of npm available!',
    '> shop@1.0.0 lint\n> eslint .',
    ' % Coverage report from v8\n----------|---------|\nFile      | % Stmts | % Lines |\n----------|---------|',
    'Checked 12 files in 5ms. No fixes applied.',
    'All matched files use Prettier code style!',
    'make[1]: Leaving directory a',
    ' Tasks:    3 successful, 3 total',
  ])('%j', (text) => {
    expect(endsWell(text, false)).toBe(true);
  });

  it.each([
    'Deploying to production',
    'Error: x',
    'Broken links: 3',
    '      Tests  2 failed | 10 passed (12)',
  ])('none: %s', (text) => {
    expect(endsWell(text, false)).toBe(false);
  });

  it('may be the line of another step, unless it says that something broke', () => {
    expect(endsWell('Deploying to production', true)).toBe(true);
    expect(endsWell('Error: x', true)).toBe(false);
  });
});

it('takes at most two and a half times as long for a line that is twice as long', () => {
  const UNITS = [
    ' ',
    '=',
    '|',
    '- ',
    'a',
    'a: ',
    'a::',
    '1',
    '1 ',
    '✖ 1',
    'print',
    'open(',
    'n',
    '(',
  ];
  const questions = (count: number) =>
    UNITS.flatMap((unit) => {
      const line = `${unit.repeat(count)}~`;
      const commands = [
        `grep -${line}`,
        `node -e '${line}'`,
        `python3 -c '${line}"'`,
        `git log ${line}`,
        `echo '${line}'`,
      ];
      const words = [() => saysItBroke(line), () => hasFailures(line), () => endsWell(line, false)];
      return [...words, ...commands.map((command) => questionOf(command))];
    });
  const [short, twice] = [questions(3000), questions(6000)];
  const timeFor = (all: typeof short) => {
    const from = process.cpuUsage();
    for (const ask of all) ask();
    const { user, system } = process.cpuUsage(from);
    return user + system;
  };
  timeFor(short);
  // The middle of several pairs, because whatever else the computer does slows both of a pair.
  const pairs = Array.from({ length: 15 }, () => timeFor(twice) / timeFor(short));
  expect(pairs.sort((a, b) => a - b)[7]).toBeLessThan(2.5);
});
