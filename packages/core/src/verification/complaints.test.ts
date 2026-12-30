import { describe, expect, it } from 'vitest';
import { nodesOf, readShell } from '../shell/readShell.ts';
import { blame, complains, complaintsIn } from './complaints.ts';

/** What is read from some lines, as `cd: api`. */
const said = (...lines: string[]) =>
  complaintsIn(lines).map(({ about, program, names, times }) =>
    [
      about === 'program' ? program : about,
      ...(names.length > 0 ? [`: ${names.join(', ')}`] : []),
      ...(times > 1 ? [` (${times})`] : []),
    ].join(''),
  );

// Every line stood in the output of a real zsh, bash or program of macOS, but for those that say so.
describe('what a shell says', () => {
  it.each([
    ['(eval):1: no matches found: src/*.bak', 'pattern: src/*.bak'],
    ['zsh:1: bad pattern: [a', 'pattern: [a'],
    ["(eval):1: parse error near `)'", 'syntax'],
    ['zsh:1: unmatched "', 'syntax'],
    ["bash: -c: line 0: syntax error near unexpected token `)'", 'syntax'],
    ['bash: -c: line 0: unexpected EOF while looking for matching `"\'', 'syntax'],
    ['bash: -c: line 1: syntax error: unexpected end of file', 'syntax'],
    ['(eval):1: no such file or directory: out/a.log', 'into: out/a.log'],
    ['zsh:1: is a directory: src', 'into: src'],
    ['bash: out/a.log: No such file or directory', 'into: out/a.log'],
    ['/bin/bash: line 3: out/a.log: Permission denied', 'into: out/a.log'],
    ['zsh:1: permission denied: ./a.txt', 'into: ./a.txt'],
    ['(eval):cd:1: no such file or directory: api', 'cd: api'],
    ['zsh:cd:1: not a directory: a.txt', 'cd: a.txt'],
    ['bash: line 0: cd: my api: No such file or directory', 'cd: my api'],
    ['(eval):source:1: no such file or directory: env.sh', 'source: env.sh'],
    ['zsh:.:1: no such file or directory: ./env.sh', '.: ./env.sh'],
    ['zsh:[:1: integer expression expected: a', '['],
    ["bash: line 0: return: can only `return' from a function or sourced script", 'return'],
    ['/bin/bash: line 0: exit: [1]: numeric argument required', 'exit'],
    ['(eval):1: read-only variable: status', 'variable: status'],
    ['lint: read-only variable: status', 'variable: status'],
    ['zsh:1: command not found: gen', 'gen'],
    ['zsh: command not found: gen', 'gen'],
    ['bash: gen: command not found', 'gen'],
    // A newer bash.
    ['bash: line 1: gen: command not found', 'gen'],
  ])('%s', (line, expected) => {
    expect(said(line)).toEqual([expected]);
  });
});

describe('what a program says that failed', () => {
  it.each([
    ['rm: src/a.ts: No such file or directory', 'rm: src/a.ts'],
    ['rm: src: is a directory', 'rm: src'],
    ['rm: src/ro: Directory not empty', 'rm: src/ro'],
    ['mv: rename a b.ts to lib/a b.ts: No such file or directory', 'mv: a b.ts'],
    ['mv: lib/zz is not a directory', 'mv: lib/zz'],
    ['cp: a.ts and a.ts are identical (not copied).', 'cp: a.ts'],
    ['mkdir: lib: File exists', 'mkdir: lib'],
    ['wc: a.txt: open: No such file or directory', 'wc: a.txt'],
    ['/bin/cat: a.txt: Permission denied', 'cat: a.txt'],
    // Linux.
    ["rm: cannot remove 'a.ts': No such file or directory", 'rm: a.ts'],
    ['mkdir: cannot create directory ‘lib’: File exists', 'mkdir: lib'],
    ["cp: -r not specified; omitting directory 'src'", 'cp: src'],
    // Whatever it means, it is no name.
    ['mv: illegal option -- z', 'mv'],
    ['sort: No such file or directory', 'sort'],
    ['sed: 1: "s/a', 'sed'],
    ['make: *** [test] Error 1', 'make'],
    ["make[1]: *** No rule to make target `gen'.  Stop.", 'make'],
    ['fatal: not a git repository (or any of the parent directories): .git', 'git'],
    ["fatal: pathspec 'src/a.ts' did not match any files", 'git: src/a.ts'],
    ["error: pathspec 'topic' did not match any file(s) known to git", 'git: topic'],
    ['fatal: bad source, source=src/a.ts, destination=lib/a.ts', 'git: src/a.ts'],
    ['error: Your local changes to the following files would be overwritten by merge:', 'git'],
    ['error: The following untracked working tree files would be overwritten by checkout:', 'git'],
    ['npm error Missing script: "gen"', 'npm: gen'],
    ['npm ERR! missing script: gen', 'npm: gen'],
    [' ERR_PNPM_NO_SCRIPT  Missing script: gen', 'pnpm: gen'],
    ['error Command "gen" not found.', 'yarn: gen'],
    ['error: Script not found "gen"', 'bun: gen'],
  ])('%s', (line, expected) => {
    expect(said(line)).toEqual([expected]);
  });

  it('names all files that Git lists below', () => {
    const line = 'error: the following file has local modifications:';
    const after = ['    src/a.ts', '    src/b.ts', '(use --cached to keep the file)'];
    expect(said(line, ...after)).toEqual(['git: src/a.ts, src/b.ts']);
    expect(said(line)).toEqual([]);
  });

  it('says the same once, and how often', () => {
    const line = 'rm: a.ts: No such file or directory';
    expect(said(line, 'rm: b.ts: No such file or directory', line)).toEqual([
      'rm: a.ts (2)',
      'rm: b.ts',
    ]);
  });
});

describe('a line that is no complaint of the command', () => {
  it.each([
    // The shell of a script, behind a package manager or make.
    'sh: line 0: cd: api: No such file or directory',
    'sh: vitest: command not found',
    'scripts/gen.sh: line 3: cd: api: No such file or directory',
    // Their own words stand in it, and they are not at its beginning.
    '  zsh:1: command not found: gen',
    'the shell says zsh:1: command not found: gen',
    '✓ rm: a file that is not there',
    'warm: rm: a.ts',
    'error: something else',
    'error: Cannot find module x',
    'fatal: the build failed',
    'Error: ENOENT: no such file or directory, open a.txt',
    'zsh:1: no such user: x',
    'cd: nothing before it',
    `rm: ${'a'.repeat(2000)}: No such file or directory`,
  ])('%#', (line) => {
    expect(said(line)).toEqual([]);
  });
});

/** The steps that the lines are about, as `cd api: failed`. */
function blamed(command: string, ...lines: string[]) {
  const tree = readShell(command);
  const { fates, lost, explained } = blame(tree, complaintsIn(lines));
  const steps = [...nodesOf(tree)].flatMap((node) => {
    const words = node.words.map(({ raw }) => raw).join(' ') || node.kind;
    const fate = fates.get(node);
    return fate ? [`${words}: ${fate}`] : [];
  });
  return { steps, lost, explained };
}

describe('the step that a complaint is about', () => {
  const NO_API = '(eval):cd:1: no such file or directory: api';

  it.each<[command: string, line: string, steps: string[]]>([
    ['cd api && npm test', NO_API, ['cd api: failed']],
    ['cd "$DIR" && npm test', NO_API, ['cd "$DIR": failed']],
    // The first one went there, and then there was no other one inside.
    ['cd api && ls; cd api && npm test', NO_API, ['cd api: failed']],
    ['pushd api; pushd api', NO_API.replace('cd', 'pushd'), ['pushd api: failed']],
    ['rm a.ts; rm b.ts', 'rm: b.ts: No such file or directory', ['rm b.ts: failed']],
    ['rm $OLD', 'rm: b.ts: No such file or directory', ['rm $OLD: failed']],
    ['rm -r lib/', 'rm: lib/ro/a.ts: Permission denied', ['rm -r lib/: failed']],
    ['mkdir a/b/c', 'mkdir: a/b: No such file or directory', ['mkdir a/b/c: failed']],
    ['A=1 cp a.ts b.ts; ls', 'cp: illegal option -- z', ['A=1 cp a.ts b.ts: failed']],
    ['npm run gen && npm test', 'npm error Missing script: "gen"', ['npm run gen: failed']],
    ['gen && npm test', 'zsh:1: command not found: gen', ['gen: failed']],
    ['./gen && npm test', 'zsh:1: no such file or directory: ./gen', ['./gen: failed']],
    ['source env.sh; ls', 'bash: env.sh: No such file or directory', ['source env.sh: failed']],
    // The shell opens the file before it starts the program.
    ['npm test > a/b.log', '(eval):1: no such file or directory: a/b.log', ['npm test: never']],
    ['cat < a.txt; ls', 'bash: a.txt: No such file or directory', ['cat: never']],
    ['{ ls; } > a/b.log', '(eval):1: no such file or directory: a/b.log', ['group: never']],
    ['./a > ./a', 'zsh:1: permission denied: ./a', ['./a: never']],
    ['ls *.zzz; npm test', '(eval):1: no matches found: *.zzz', ['ls *.zzz: never']],
    // Zsh runs these itself, and ends.
    ['echo *.zzz; npm test', '(eval):1: no matches found: *.zzz', ['echo *.zzz: ends']],
    ['[ -f *.zzz ]; npm test', '(eval):1: no matches found: *.zzz', ['[ -f *.zzz ]: ends']],
    // Zsh takes `=name` for the place of a program, and ends whatever the step is.
    ['npm test; echo === end', '(eval):1: == not found', ['echo === end: ends']],
    ['ls ===; npm test', '(eval):1: == not found', ['ls ===: ends']],
    ['[ $A == b ] && npm test', '(eval):1: = not found', ['[ $A == b ]: ends']],
    // Of several it came to the first one, and to no other.
    ['echo === a ===; ls; echo === b ===', '(eval):1: == not found', ['echo === a ===: ends']],
    ['ls && echo *.zzz; echo *.zzz', '(eval):1: no matches found: *.zzz', []],
    // Zsh keeps this name for itself.
    ...['status=$?', 'export status=$?', 'read status', 'for status in a b; do ls; done'].map(
      (step): [string, string, string[]] => [
        `npm test; ${step}; ls`,
        '(eval):1: read-only variable: status',
        [step.startsWith('for') ? 'status in a b: ends' : `${step}: ends`],
      ],
    ),
    [
      'for f in a b; do ls; done; status=$?',
      '(eval):1: read-only variable: status',
      ['status=$?: ends'],
    ],
    // It is set for another program, and only that one does not start.
    ['status=1 ls', '(eval):1: read-only variable: status', ['status=1 ls: never']],
    // `builtin` starts the `cd` that complains.
    ['builtin cd api && npm test', NO_API, ['builtin cd api: failed']],
    ['for f in *.zzz; do rm $f; done', '(eval):1: no matches found: *.zzz', ['f in *.zzz: ends']],
    [
      'run() { npx eslint $1; }; run *.zzz; ls',
      '(eval):1: no matches found: *.zzz',
      ['run *.zzz: ends'],
    ],
  ])('%s', (command, line, steps) => {
    const { lost, ...found } = blamed(command, line);
    expect(found.steps).toEqual(steps);
    expect(lost).toBe(steps.length === 0);
  });

  it.each([
    // A script behind npm says the same words of its own files.
    ['cp a.ts b.ts && npm test', 'cp: dist/x.js: No such file or directory'],
    ['cd web && npm test', '(eval):cd:1: no such file or directory: api'],
    ['npm test', 'rm: b.ts: No such file or directory'],
  ])('nobody: %s', (command, line) => {
    expect(blamed(command, line)).toEqual({ steps: [], lost: false, explained: [] });
  });

  it.each([
    [
      'rm $A; rm $B; rm c.ts',
      ['rm: b.ts: No such file or directory'],
      ['rm $A: perhaps', 'rm $B: perhaps'],
    ],
    // Here the second one may never have run, because the first one failed.
    ...['cd api || exit 1; cd api', 'if cd api; then cd api; fi', 'set -e; cd api; cd api'].map(
      (command): [string, string[], string[]] => [
        command,
        [NO_API],
        ['cd api: perhaps', 'cd api: perhaps'],
      ],
    ),
    // Two rounds said it, or one of them and the step before.
    [
      'cd api && ls; for d in web api; do (cd $d && ls); done',
      [NO_API, NO_API],
      ['cd api: perhaps', 'cd $d: perhaps'],
    ],
  ])('one of several: %s', (command, lines, steps) => {
    expect(blamed(command, ...lines)).toEqual({ steps, lost: false, explained: [] });
  });

  it.each([
    ['ls *.zzz; npx eslint *.zzz', '(eval):1: no matches found: *.zzz'],
    ['ls $A; npm test', '(eval):1: no matches found: *.zzz'],
    ['ls; echo )', "bash: -c: line 0: syntax error near unexpected token `)'"],
  ])('of the shell, and nobody knows of which step: %s', (command, line) => {
    expect(blamed(command, line)).toEqual({ steps: [], lost: true, explained: [] });
  });

  it('is each of them where it is said as often', () => {
    const line = 'rm: a.ts: No such file or directory';
    expect(blamed('rm a.ts; rm a.ts', line, line).steps).toEqual([
      'rm a.ts: failed',
      'rm a.ts: failed',
    ]);
    expect(blamed('rm a.ts; rm a.ts', line).steps).toEqual([
      'rm a.ts: perhaps',
      'rm a.ts: perhaps',
    ]);
  });

  it('tells the programs of which nobody else complained', () => {
    const [a, b] = ['rm: a.ts: No such file or directory', 'cp: c.ts: No such file or directory'];
    expect(blamed('rm a.ts; cp $A $B; cp b.ts d.ts', a, b).explained).toEqual(['rm', 'cp']);
    expect(blamed('rm a.ts; cp x.ts d.ts', a, b).explained).toEqual(['rm']);
  });
});

describe('a program that says so when it fails', () => {
  it.each([
    'cd api',
    'rm -r lib',
    'cp -r src lib',
    'mv a b',
    'sort -c a.txt',
    'make gen',
    "sed -i '' s/a/b/ a.ts",
    'git add -A',
    'git -C api --no-pager log',
    'sleep 5',
    'pwd',
    'date +%s',
    'popd',
    'source .venv/bin/activate',
    '. ../env/bin/activate',
  ])('%s', (command) => {
    const [program = '', ...words] = command.split(' ');
    expect(complains(program, words)).toBe(true);
  });

  it.each([
    'grep -q a b.txt',
    'npm test',
    'node gen.js',
    // Their end is an answer.
    'git diff --exit-code',
    'git rev-parse --verify main',
    'git merge-base --is-ancestor a b',
    'sed /x/q1 a.txt',
    // It ends as the last step of the file does.
    '. env.sh',
    // The file is there, or somebody would have to say yes.
    'cp -n .env.example .env',
    'cp -i a b',
    'mv --no-clobber a b',
    'sort -C a.txt',
    'make -q gen',
  ])('not always: %s', (command) => {
    const [program = '', ...words] = command.split(' ');
    expect(complains(program, words)).toBe(false);
  });
});

it('takes at most two and a half times as long for twice as many lines and steps', () => {
  const LINES = [
    'rm: a.ts: No such file',
    '(eval):1: no matches found: *.a',
    'zsh: a: ',
    "rm: 'a ",
  ];
  const inputs = (count: number) => ({
    lines: LINES.flatMap((line) => Array.from({ length: count }, (_, i) => `${line}${i}`)),
    tree: readShell('rm a.ts$i; cd a; ls *.a1; '.repeat(count)),
  });
  const [short, twice] = [inputs(3000), inputs(6000)];
  /** The least processor time of several runs: other work on the machine only ever adds to it. */
  const timeFor = ({ lines, tree }: typeof short) => {
    const times = Array.from({ length: 10 }, () => {
      const from = process.cpuUsage();
      blame(tree, complaintsIn(lines).slice(0, 100));
      const { user, system } = process.cpuUsage(from);
      return user + system;
    });
    return Math.min(...times);
  };
  timeFor(short);
  // A time that grows with the square is four times as long, however often it is measured.
  const ratios: number[] = [];
  while (ratios.length < 3 && !((ratios.at(-1) ?? 9) < 2.5))
    ratios.push(timeFor(twice) / timeFor(short));
  expect(Math.min(...ratios)).toBeLessThan(2.5);
});
