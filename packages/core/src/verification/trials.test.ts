import type { CommandChanges, ExitStatus, FileChange } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { Activity } from '../state/runState.ts';
import { judgeCommand } from './judgeCommand.ts';

/*
 * A run for which the command changed a file that it put back behind it. Each condition stands here
 * with the smallest command that holds it, and with a neighbour that lacks it. A mark that is wrong
 * hides a real failure, so the neighbours look much like a trial. A command here is only text.
 */

const FAILED = 'ℹ tests 12\nℹ pass 11\nℹ fail 1';

/** What was recorded of a command beside its words. It ended well where nothing else is said. */
interface Recorded {
  output?: string;
  exit?: ExitStatus;
  cut?: true;
  cwd?: string;
  interrupted?: true;
  background?: true;
  /** What the agent's own tool listed as changed. Below the project unless it begins with `/`. */
  list?: CommandChanges;
}

const SHOP = '/repo/shop';

/** A complete list, with one line that is another one in each of these files. */
const listOf = (...paths: string[]): CommandChanges => ({
  files: paths.map((path) => ({
    path: path.startsWith('/') ? path : `${SHOP}/${path}`,
    change: 'update',
    linesAdded: 1,
    linesRemoved: 1,
    applied: true,
  })),
  complete: true,
});

function activityOf(command: string, record: Recorded = {}): Activity {
  const { output = FAILED, exit = { observation: 'inferred-success' }, cut = false } = record;
  return {
    callId: 'one',
    toolName: 'Bash',
    kind: 'command',
    title: '',
    input: {
      kind: 'command',
      command,
      cwd: record.cwd ?? SHOP,
      ...(record.background ? { background: true } : {}),
    },
    startedAt: '2026-12-26T10:00:00.000Z',
    status: 'completed',
    isError: false,
    seqCalled: 1,
    eventIds: [],
    exit,
    result: {
      kind: 'command',
      exit,
      outputExcerpt: output,
      outputChars: output.length,
      truncated: cut,
      ...(record.interrupted ? { interrupted: true } : {}),
      ...(record.list ? { changed: record.list } : {}),
    },
  };
}

/** Each run with the file that was changed for it: `npm test: src/a.js`, or `npm test: no trial`. */
function trialsOf(command: string, record?: Recorded, earlier: readonly Activity[] = []): string[] {
  const activity = activityOf(command, record);
  const { runs } = judgeCommand(activity, SHOP, 'claude-code', () => earlier);
  return runs.map(({ checks, trial }) => {
    const file = trial?.file.replace(`${SHOP}/`, '') ?? 'no trial';
    return `${checks.map(({ check }) => check).join(' or ')}: ${file}`;
  });
}

const BREAK = "sed -i '' 's/>=/>/' src/a.js";
const sedWith = (words: string) => `sed -i '' '${words}' src/a.js`;

describe('a file that was copied away and back', () => {
  it.each([
    `cp src/a.js /tmp/a.js; ${BREAK}; npm test; cp /tmp/a.js src/a.js`,
    `cp src/a.js src/a.js.bak && ${BREAK}; npm test; mv src/a.js.bak src/a.js`,
    'mv src/a.js /tmp/a.js; npm test; mv /tmp/a.js src/a.js',
    'mv src/a.js /tmp/a.js; echo "x" > src/a.js; npm test; mv -f /tmp/a.js src/a.js',
    `cp src/a.js /tmp/; ${BREAK}; npm test; cp /tmp/a.js src/`,
    `cp src/a.js /tmp/old; ${BREAK}; npm test; cp /tmp/old src/a.js`,
    `cp src/a.js /tmp/$$.keep; ${BREAK}; npm test; cp /tmp/$$.keep src/a.js`,
    `cp src/a.js "/tmp/a.$$"; ${BREAK}; npm test; mv "/tmp/a.$$" src/a.js`,
    `mkdir -p /tmp/old; cp src/a.js /tmp/old; ${BREAK}; npm test; cp /tmp/old/a.js src/a.js`,
    `cp -p src/a.js /private/tmp/a; ${BREAK}; npm test; cp -p /tmp/a src/a.js`,
    `cp src/a.js /tmp/a; cp /tmp/a /tmp/b; ${BREAK}; npm test; cp /tmp/b src/a.js`,
    `F=src/a.js; cp $F $F.bak; sed -i '' 's/a/b/' $F; npm test; mv $F.bak $F`,
    `T=$(mktemp); cp src/a.js "$T"; ${BREAK}; npm test; cp "$T" src/a.js; rm "$T"`,
    `back() { cp /tmp/a src/a.js; }; cp src/a.js /tmp/a; ${BREAK}; npm test; back`,
    `cd src; cp a.js /tmp/a; sed -i '' 's/a/b/' a.js; cd ..; npm test; cp /tmp/a src/a.js`,
    `cp src/a.js /tmp/a; python3 -c "open('src/a.js','w').write('')"; npm test; cp /tmp/a src/a.js`,
    "sed -i '.bak' 's/>=/>/' src/a.js; npm test; mv src/a.js.bak src/a.js",
    "perl -pi.bak -e 's/>=/>/' src/a.js; npm test; mv src/a.js.bak src/a.js",
    `cp src/a.js src/a.js.bak; perl -pi.bak -e s/a/b/ src/a.js; perl -pi.bak -e s/c/d/ src/a.js; npm test; mv src/a.js.bak src/a.js`,
    `\\cp src/a.js /tmp/a; ${BREAK}; npm test; \\cp /tmp/a src/a.js`,
    `cp src/a.js /tmp/a; tee src/a.js <<'E'\n1\nE\nnpm test; cp /tmp/a src/a.js`,
    `cp src/a.js /tmp/a; ${BREAK}; rm -rf /tmp/cache; npm test; cp /tmp/a src/a.js`,
    `cp src/a.js /tmp/a; ${BREAK}; for i in 1 2; do npm test; done; cp /tmp/a src/a.js`,
    // What was changed before the copy was made stays, and belongs to no trial.
    `echo 1 > src/b.js; cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    `go generate ./...; cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    `./gen.sh; cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    `git commit -qam x; cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
  ])('%s', (command) => {
    expect(trialsOf(command)).toEqual(['npm test: src/a.js']);
  });

  it('is one where its name is no name of a source file', () => {
    expect(trialsOf('mv .env .env.off; npm test; mv .env.off .env')).toEqual(['npm test: .env']);
  });

  it.each([
    // The copy.
    ['was not made in this command', `${BREAK}; npm test; cp /tmp/a src/a.js`],
    ['is of another file', `cp src/b.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`],
    ['is one of the changed file', `${BREAK}; cp src/a.js /tmp/a; npm test; cp /tmp/a src/a.js`],
    [
      'was written again',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; echo 1 > /tmp/a; cp /tmp/a src/a.js`,
    ],
    [
      'was added to',
      `cp src/a.js /tmp/a; echo 1 >> /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'was written again by a pattern',
      `cp src/a.js /tmp/a.js; ${BREAK}; npm test; sed -i '' s/a/b/ /tmp/*.js; cp /tmp/a.js src/a.js`,
    ],
    [
      'lies in a folder that was copied over',
      `cp src/a.js /tmp/o/a.js; cp -r old /tmp/o; ${BREAK}; npm test; cp /tmp/o/a.js src/a.js`,
    ],
    ['may not have been made', `cp -n src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`],
    ['may not have been taken', `cp src/a.js /tmp/a; ${BREAK}; npm test; cp -u /tmp/a src/a.js`],
    [
      'was made where nobody would see it fail',
      `cp src/a.js /tmp/a 2>/dev/null; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'was written again by a program that keeps a copy itself',
      `cp src/a.js src/a.js.bak; perl -pi.bak -e s/a/b/ src/a.js; npm test; perl -pi.bak -e s/c/d/ src/a.js; mv src/a.js.bak src/a.js`,
    ],
    [
      'has the number of another shell',
      `cp src/a.js /tmp/$$; ${BREAK}; npm test; cp /tmp/$! src/a.js`,
    ],
    ['is another one', `cp src/a.js /tmp/$$.a; ${BREAK}; npm test; cp /tmp/$$.b src/a.js`],
    [
      'may have another name',
      `F=/tmp/a; [ -n "$CI" ] && F=/tmp/$$; cp src/a.js /tmp/$$; ${BREAK}; npm test; cp $F src/a.js`,
    ],
    // A run reads that file as well, and then it saw a change that stays.
    ['is a file of the project', `cp src/a.js src/b.js; ${BREAK}; npm test; cp src/b.js src/a.js`],
    [
      'is a file of the project too',
      'cp .env .env.test; echo A=3 > .env; npm test; cp .env.test .env',
    ],
    // Then a folder comes back in the place of the file.
    ['may be a folder', 'mkdir -p /tmp/bak; mv src/a.js /tmp/bak; npm test; mv /tmp/bak src/a.js'],
    ['may be a folder from before', 'mv src/a.js /tmp/bak; npm test; mv /tmp/bak src/a.js'],
    [
      'is a folder with the name of a file',
      'mkdir /tmp/a.js; mv src/a.js /tmp/a.js; npm test; mv /tmp/a.js src/a.js',
    ],
    [
      'was written again by a step that seems to look',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; sed -n 'w /tmp/a' src/c.js; cp /tmp/a src/a.js`,
    ],
    [
      'was written again by the second name',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; uniq src/c.js /tmp/a; cp /tmp/a src/a.js`,
    ],
    [
      'was written again by an option',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; git diff --output=/tmp/a; cp /tmp/a src/a.js`,
    ],
    [
      'is of what the name stood for in a function',
      'F=src/b.js; f() { local F=src/a.js; }; f; cp $F /tmp/a; echo 1 > src/a.js; npm test; cp /tmp/a src/a.js',
    ],
    [
      'can be the same file as one in the folder for temporary files',
      `cp src/a.js /tmp/x/a; ${BREAK}; npm test; cp src/b.js $TMPDIR/a; cp /tmp/x/a src/a.js`,
    ],
    [
      'lies in a folder of which the name is written otherwise',
      `cp src/a.js /tmp/o/a.js; cp -r old/. /tmp/O; ${BREAK}; npm test; cp /tmp/o/a.js src/a.js`,
    ],
    [
      'can have been written by a script that starts programs',
      `cp src/a.js /tmp/a; python3 -c "import subprocess; open('src/a.js','w').write(''); subprocess.run(['x'])"; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'may be of another file',
      `F=src/b.js; [ -n "$CI" ] && F=src/a.js; cp $F /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'may be of another file, by the round of a loop',
      `for F in src/b.js src/a.js; do [ -n "$X" ] && break; done; cp $F /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'was written again by what the run printed',
      `cp src/a.js /tmp/a; ${BREAK}; npm test | tee /tmp/a; cp /tmp/a src/a.js`,
    ],
    [
      'was written again by what all of it printed',
      `{ cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; } > /tmp/a`,
    ],
    [
      'may have been moved away',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; mv $X /tmp/b; cp /tmp/a src/a.js`,
    ],
    [
      'was changed in a folder that was moved',
      `mv src /tmp/src; echo 1 > /tmp/src/a.js; npm test; mv /tmp/src src`,
    ],
    [
      'is one of two that have no name, from a function',
      `t() { T=$(mktemp); }; t; cp src/a.js $T; ${BREAK}; npm test; t; cp $T src/a.js`,
    ],
    [
      'is one of two that have no name, in the folder for temporary files',
      `D=$(mktemp -d); cp src/b.js $D/a; cp src/a.js $TMPDIR/a; ${BREAK}; npm test; cp $D/a src/a.js`,
    ],
    [
      'came from a folder that is another one now',
      `cp /tmp/o/a src/a.js; cp -r old /tmp/o; ${BREAK}; npm test; cp /tmp/o/a src/a.js`,
    ],
    [
      'is one of two that have no name',
      `A=$(mktemp); B=$(mktemp); cp src/a.js $A; ${BREAK}; npm test; cp $B src/a.js`,
    ],
    [
      'has a name that is written otherwise',
      `cp src/a.js /tmp/A; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    // The way there and back.
    ['did not come back', `cp src/a.js /tmp/a; ${BREAK}; npm test`],
    ['came back before the run', `cp src/a.js /tmp/a; ${BREAK}; cp /tmp/a src/a.js; npm test`],
    [
      'came back before the run, as the command wrote it',
      'echo 1 > src/a.js; cp src/a.js /tmp/a; echo 2 > src/a.js; cp /tmp/a src/a.js; npm test; echo 3 > /tmp/x',
    ],
    [
      'came back only where the tests passed',
      `cp src/a.js /tmp/a; ${BREAK}; npm test && cp /tmp/a src/a.js; ls`,
    ],
    [
      'came back in the background',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js & sleep 1`,
    ],
    [
      'comes back when the shell ends',
      `trap 'cp /tmp/a src/a.js' EXIT; cp src/a.js /tmp/a; ${BREAK}; npm test`,
    ],
    ['came back in another place', `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/b.js`],
    ['was never changed', 'cp src/a.js /tmp/a; npm test; cp /tmp/a src/a.js'],
    [
      'may not have been changed',
      `cp src/a.js /tmp/a; [ -n "$X" ] && ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'may not have been changed, by a name that can be of another file',
      'F=src/b.js; [ -n "$X" ] && F=src/a.js; cp src/a.js /tmp/a; echo 1 > $F; npm test; cp /tmp/a src/a.js',
    ],
    [
      'may not have been changed by a program that has words of its own for that',
      "cp src/a.js /tmp/a; ruby -pi -e 's/a/b/' src/a.js; npm test; cp /tmp/a src/a.js",
    ],
    ['was only touched', 'cp src/a.js /tmp/a; touch src/a.js; npm test; cp /tmp/a src/a.js'],
    ...[
      "sed -i '' 's/>=/>=/' src/a.js",
      "sed -i '' 's/>=/&/' src/a.js",
      "sed -n -i '' p src/a.js",
      "sed 's/>=/>=/' /tmp/a > src/a.js",
      'cat /tmp/a > src/a.js',
      'cp /tmp/a src/a.js',
      'truncate -s +0 src/a.js',
      // Each of these can find that it has nothing to do, or fail in words that nobody knows here.
      'git checkout src/a.js',
      'git apply x.patch',
      "git apply -q <<'E'\n--- a/src/a.js\n+++ b/src/a.js\nE\n",
      "patch -p1 -N <<'E'\n--- a/src/a.js\n+++ b/src/a.js\nE\n",
      'dd if=src/none of=src/a.js',
      'curl -o src/a.js http://localhost/a.js',
      'mv -n /tmp/new.js src/a.js',
    ].map((step) => [
      'may hold what it held before',
      `cp src/a.js /tmp/a; ${step}; npm test; cp /tmp/a src/a.js`,
    ]),
    // What stands between, or runs beside it.
    [
      'another file in the background',
      `(sleep 1; echo 1 > src/b.js) & cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'other files in a loop',
      `cp src/a.js /tmp/a; ${BREAK}; for f in b c; do echo 1 > src/$f.js; done; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'a program nobody knows in the background',
      `./fix.sh & cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'a change in the background',
      `(sleep 1; echo 1 > src/a.js) & cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'a program nobody knows',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; ./fix.sh; cp /tmp/a src/a.js`,
    ],
    [
      'a program in a temporary folder',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; (cd /tmp && ./fix.sh); cp /tmp/a src/a.js`,
    ],
    [
      'a program that writes files',
      `cp src/a.js /tmp/a; ${BREAK}; npx prettier --write .; npm test; cp /tmp/a src/a.js`,
    ],
    ['a commit', `cp src/a.js /tmp/a; ${BREAK}; git commit -qam x; npm test; cp /tmp/a src/a.js`],
    [
      'another file',
      `cp src/a.js /tmp/a; ${BREAK}; echo 1 > src/b.js; npm test; cp /tmp/a src/a.js`,
    ],
    [
      'another file behind the run',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; echo 1 > src/b.js; cp /tmp/a src/a.js`,
    ],
    [
      'a file for the output',
      `cp src/a.js /tmp/a; ${BREAK}; npm test > run.log; cp /tmp/a src/a.js`,
    ],
    ...[
      // What a build made is read by the tests.
      'echo 1 > src/build/conf.js',
      'rm -rf node_modules',
      'mv node_modules/x node_modules/y',
      // Their names say that they only look or check, which is no proof.
      'sh scripts/dev.sh',
      './scripts/clean.sh',
      'make clean',
      'node scripts/check.js',
      // An option or a second name makes these write.
      "sed -n 'w src/b.js' src/c.js",
      "sed 's/3/4/w src/b.js' src/c.js",
      'uniq src/c.js src/b.js',
      'git diff --output=src/b.js',
      `awk '{ print > "src/b.js" }' src/c.js`,
      `awk '{ system("echo 1 > src/b.js") }' src/c.js`,
      '(cd /tmp && sort -o /repo/shop/src/b.js x)',
      'fd b.js -x rm',
    ].map((step) => [
      'what stays there',
      `cp src/a.js /tmp/a; ${BREAK}; ${step}; npm test; cp /tmp/a src/a.js`,
    ]),
    [
      'a copy in a folder that nobody knows',
      `cp src/a.js /tmp/a; ${BREAK}; (cd $X; cp b.js c.js); npm test; cp /tmp/a src/a.js`,
    ],
    [
      'all of a folder that comes from Git behind the run',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; git restore src`,
    ],
    ['a new file', `cp src/a.js /tmp/a; touch src/b.js; ${BREAK}; npm test; cp /tmp/a src/a.js`],
    // The run.
    ['ran in the background', `cp src/a.js /tmp/a; ${BREAK}; npm test & cp /tmp/a src/a.js; wait`],
    [
      'ran in a loop',
      `cp src/a.js /tmp/a; for i in 1 2; do ${BREAK}; npm test; done; cp /tmp/a src/a.js`,
    ],
    ['ran beside the change', `cp src/a.js /tmp/a; ${BREAK} | npm test; cp /tmp/a src/a.js`],
  ])('is no trial where %s: %s', (_, command) => {
    const marked = trialsOf(command).filter((run) => /^npm test: (?!no trial)/.test(run));
    expect(marked).toEqual([]);
  });

  /** Nothing in the end of a script tells how it went, so only the lines of the record do. */
  it.each([
    [`python3 -c "open('src/a.js','w').write('')"`, '  File "<string>", line 1, in <module>'],
    [`python3 - <<'E'\nopen('src/a.js','w').write('')\nE`, '  File "<stdin>", line 1'],
    [
      `cat > /tmp/fix.py <<'E'\nopen('src/a.js','w').write('')\nE\npython3 /tmp/fix.py`,
      '  File "/tmp/fix.py", line 1, in <module>',
    ],
    [`node -e "fs.writeFileSync('src/a.js','')"`, '[eval]:1'],
    [`python3 -c "open('src/a.js','w').write('')"`, 'mutate (eval):1: command not found: python3'],
    ["perl -pi -e 's/a/b/' src/a.js", "Can't open src/a.js: No such file or directory."],
    ["perl -pi -e 's/a/b' src/a.js", 'Substitution replacement not terminated at -e line 1.'],
  ])('knows whether the script ran that changes the file: %s', (script, line) => {
    const marks = (output: string, change = script) =>
      trialsOf(`cp src/a.js /tmp/a; ${change}\nnpm test; cp /tmp/a src/a.js`, { output });
    const failed = `AssertionError: 1 is not 2\n${FAILED}`;
    expect(marks(failed)).toEqual(['npm test: src/a.js']);
    expect(marks(`${line}\n${failed}`)).toEqual(['npm test: no trial']);
    // Here it can have said so where nobody sees it.
    const quiet = script.replace(/$(?![\s\S]*python3 \/)/m, ' 2>/dev/null');
    if (!script.includes('/tmp/fix.py'))
      expect(marks(failed, quiet)).toEqual(['npm test: no trial']);
  });

  it('does not take what the tests complain of for the words of the script', () => {
    const python = `python3 -c "p='a.py'; s=open(p).read(); open(p,'w').write(s.replace('x','y'))"`;
    const unittest = `Traceback (most recent call last):\n  File "${SHOP}/test_a.py", line 7, in test_edge\nAssertionError: 1 != 2\n\nRan 3 tests in 0.001s\n\nFAILED (failures=1)`;
    expect(
      trialsOf(`cp a.py /tmp/a; ${python}; python3 -m unittest; cp /tmp/a a.py`, {
        output: unittest,
      }),
    ).toEqual(['unittest: a.py']);
    const cargo =
      'test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n\nerror: test failed, to rerun pass `--lib`';
    expect(
      trialsOf(
        "cp src/lib.rs /tmp/a; perl -pi -e 's/x/y/' src/lib.rs; cargo test; cp /tmp/a src/lib.rs",
        { output: cargo },
      ),
    ).toEqual(['cargo test: src/lib.rs']);
  });

  /** Such a script says so in words of its own, or in none. */
  it.each([
    "s=open('src/a.js').read(); 'x' in s or sys.exit('x is not there'); open('src/a.js','w').write('')",
    "s=open('src/a.js').read()\nif 'x' not in s: raise SystemExit('none')\nopen('src/a.js','w').write('')",
    "s=open('src/a.js').read()\nif 'x' in s:\n  open('src/a.js','w').write(s.replace('x','y'))",
    "try:\n  open('src/a.js','w').write('')\nexcept OSError as e:\n  print(e)",
    "def main():\n  open('src/a.js','w').write('')",
    "open('src/a.js','w').write(open('/tmp/a').read())",
  ])('is no trial where the script may give up, or change nothing: %s', (script) => {
    const command = `cp src/a.js /tmp/a; python3 - <<'E'\n${script}\nE\nnpm test; cp /tmp/a src/a.js`;
    expect(trialsOf(command)).toEqual(['npm test: no trial']);
  });

  it('is one where the texts of the script hold such words', () => {
    const script =
      "s=open('src/a.js').read()\nopen('src/a.js','w').write(s.replace('if (a)','if (b)'))";
    const command = `cp src/a.js /tmp/a; python3 - <<'E'\n${script}\nE\nnpm test; cp /tmp/a src/a.js`;
    expect(trialsOf(command)).toEqual(['npm test: src/a.js']);
  });

  it('is no trial where a program of one line may give up', () => {
    const script = `perl -0pi -e 's/none/x/ or die "none\\n"' src/a.js`;
    expect(trialsOf(`cp src/a.js /tmp/a; ${script}; npm test; cp /tmp/a src/a.js`)).toEqual([
      'npm test: no trial',
    ]);
  });

  it('is no trial where the record shows that the change did nothing', () => {
    const command = `cp src/a.js /tmp/a; ${BREAK}; diff src/a.js /tmp/a && echo SAME; npm test; cp /tmp/a src/a.js`;
    const says = (lines: string) => trialsOf(command, { output: `${lines}\n${FAILED}` });
    expect(says('SAME')).toEqual(['npm test: no trial']);
    const tests =
      'SAME\n> shop@1.0.0 test\n> vitest run\n- Expected\n+ Received\n@@ -1 +1 @@\n+++ b/src/b.js';
    expect(says(tests)).toEqual(['npm test: no trial']);
    for (const line of [
      '3c3\n< a > b\n---\n> a >= b',
      '--- src/a.js\n+++ /tmp/a',
      'Files src/a.js and /tmp/a differ',
      'src/a.js /tmp/a differ: char 5, line 1',
    ])
      expect(says(line)).toEqual(['npm test: src/a.js']);
    const quiet = `cp src/a.js /tmp/a; ${BREAK}; cmp -s /tmp/a src/a.js && echo SAME; npm test; cp /tmp/a src/a.js`;
    expect(trialsOf(quiet, { output: `SAME\n${FAILED}` })).toEqual(['npm test: no trial']);
  });

  it('is no trial where another run may be the one that failed', () => {
    const command = `cp src/a.js /tmp/a; ${BREAK}; npm run lint; a=$?; cp /tmp/a src/a.js; npx tsc --noEmit; b=$?; [ $a -eq 0 ] && [ $b -eq 0 ]`;
    const failed = { output: '', exit: { observation: 'explicit', code: 1 } } as const;
    expect(trialsOf(command, failed)).toEqual(['npm run lint or tsc --noEmit: no trial']);
  });

  it('is no trial where the record says that a step of it failed, or does not say how it went', () => {
    const command = `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; ls`;
    const says = (line: string) => trialsOf(command, { output: `${line}\n${FAILED}` });
    expect(says('README.md')).toEqual(['npm test: src/a.js']);
    expect(says('cp: src/a.js: No such file or directory')).toEqual(['npm test: no trial']);
    expect(says('sed: src/a.js: No such file or directory')).toEqual(['npm test: no trial']);
    // It can stand behind what another step printed without the end of a line.
    expect(says('restoring... cp: src/a.js: Permission denied')).toEqual(['npm test: no trial']);
    const never = '(eval):1: no matches found: *.zzz';
    const moved = 'rm *.zzz; mv src/a.js /tmp/a.js; npm test; mv /tmp/a.js src/a.js';
    expect(trialsOf(moved, { output: `${never}\n${FAILED}` })).toEqual(['npm test: src/a.js']);
    expect(trialsOf(command, { cut: true })).toEqual(['npm test: no trial']);
    expect(trialsOf(command, { interrupted: true })).toEqual(['npm test: no trial']);
    expect(trialsOf(command, { background: true })).toEqual(['npm test: no trial']);
    expect(trialsOf(command, { exit: { observation: 'unknown' } })).toEqual(['npm test: no trial']);
  });
});

describe('several files, runs and trials in one command', () => {
  it.each([
    [
      'two files that both came back',
      `cp src/a.js /tmp/a; cp src/b.js /tmp/b; ${BREAK}; echo 1 > src/b.js; npm test; cp /tmp/a src/a.js; cp /tmp/b src/b.js`,
      ['npm test: src/a.js'],
    ],
    [
      'two files of which one did not come back',
      `cp src/a.js /tmp/a; cp src/b.js /tmp/b; ${BREAK}; echo 1 > src/b.js; npm test; cp /tmp/a src/a.js`,
      ['npm test: no trial'],
    ],
    [
      "two files that came back in each other's place",
      `cp src/a.js /tmp/a; cp src/b.js /tmp/b; ${BREAK}; echo 1 > src/b.js; npm test; cp /tmp/a src/b.js; cp /tmp/b src/a.js`,
      ['npm test: no trial'],
    ],
    [
      'two checks of one trial, and the output of one in a temporary file',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; npx tsc --noEmit > /tmp/tsc.log; cp /tmp/a src/a.js`,
      ['npm test: src/a.js', 'tsc --noEmit: src/a.js'],
    ],
    [
      'a run before the trial and one behind it',
      `npm run lint; cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; npx tsc --noEmit`,
      ['npm run lint: no trial', 'npm test: src/a.js', 'tsc --noEmit: no trial'],
    ],
    [
      'a second trial that begins where the first one ends',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; echo 1 > src/a.js; npx tsc --noEmit; cp /tmp/a src/a.js`,
      ['npm test: src/a.js', 'tsc --noEmit: src/a.js'],
    ],
    [
      'a second trial of another file',
      `cp src/a.js /tmp/a; cp src/b.js /tmp/b; ${BREAK}; npm test; cp /tmp/a src/a.js; echo 1 > src/b.js; npx tsc --noEmit; cp /tmp/b src/b.js`,
      ['npm test: src/a.js', 'tsc --noEmit: src/b.js'],
    ],
    [
      'a second change without a way back between them, which may be one',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; sed -i '' 's/>/>=/' src/a.js; npx tsc --noEmit; cp /tmp/a src/a.js`,
      ['npm test: no trial', 'tsc --noEmit: no trial'],
    ],
    [
      'a real change of another file behind the trial',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; echo 1 > src/b.js`,
      ['npm test: src/a.js'],
    ],
    // What the first run saw may be what is there now.
    [
      'the same change behind the trial',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; npm run lint; ${BREAK}`,
      ['npm test: no trial', 'npm run lint: no trial'],
    ],
    [
      'an old state and the new one, which ends with the old one',
      'cp src/a.js /tmp/a; cp /tmp/old src/a.js; npm test; cp /tmp/a src/a.js; npm run lint; cp /tmp/old src/a.js',
      ['npm test: no trial', 'npm run lint: no trial'],
    ],
    [
      'an old state and a new one that is known to be another, which ends with the old one',
      'cp src/a.js /tmp/a; cp src/a.js /tmp/b; echo 1 > src/a.js; npm run lint; cp /tmp/b src/a.js; npm test',
      ['npm run lint: src/a.js', 'npm test: no trial'],
    ],
    [
      'a file that goes for good behind the trial',
      'mv src/a.js /tmp/a.js; npm test; mv /tmp/a.js src/a.js; npm run lint; rm src/a.js',
      ['npm test: no trial', 'npm run lint: no trial'],
    ],
    [
      'a check that repairs what it finds behind the trial',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; npx eslint --fix src`,
      ['npm test: no trial', 'eslint --fix src: no trial'],
    ],
    [
      'a check that is a script of the project behind the trial',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; node scripts/check.js`,
      ['npm test: src/a.js', 'node scripts/check.js: no trial'],
    ],
    [
      'a check that is a script of the project and may write',
      `cp src/a.js /tmp/a; ${BREAK}; node scripts/check.js; npm test; cp /tmp/a src/a.js`,
      ['node scripts/check.js: src/a.js', 'npm test: no trial'],
    ],
    [
      'a real change to the file before it was copied',
      `echo 1 > src/a.js; cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`,
      ['npm test: src/a.js'],
    ],
  ])('%s: %s', (_, command, runs) => {
    expect(trialsOf(command, { output: '' })).toEqual(runs);
  });
});

describe('a file that the record shows to be as it was', () => {
  const before = (record: Recorded = {}): Activity => ({
    ...activityOf('sed -i "" s/a/b/ src/a.js', { list: listOf('src/a.js'), ...record }),
    callId: 'before',
  });
  const NOTHING = listOf();
  const COMMANDS = [
    `${BREAK}; npm test; sed -i '' 's/>/>=/' src/a.js`,
    `${BREAK}; npm test; git checkout src/a.js`,
    `${BREAK}; npm test; git checkout -- src/a.js`,
    `${BREAK}; npm test; git restore src/a.js`,
    `${BREAK}; npm test; git restore .`,
    `${BREAK}; npm test; git checkout -- src`,
    `rm src/a.js; npm test; git checkout src/a.js`,
    `python3 -c "open('src/a.js','w').write('')"; npm test; python3 -c "open('src/a.js','w').write(open('/tmp/o').read())"`,
  ];

  it.each(COMMANDS)('%s', (command) => {
    expect(trialsOf(command, { list: NOTHING }, [before()])).toEqual(['npm test: src/a.js']);
  });

  it.each(COMMANDS)('is no trial where nothing shows it: %s', (command) => {
    const none = ['npm test: no trial'];
    // Without a list, or with one that may leave something out.
    expect(trialsOf(command, {}, [before()])).toEqual(none);
    expect(trialsOf(command, { list: { files: [], more: 3 } }, [before()])).toEqual(none);
    expect(trialsOf(command, { list: { ...NOTHING, shared: true } }, [before()])).toEqual(none);
    // The list names it, also where a Mac writes its name otherwise.
    expect(trialsOf(command, { list: listOf('src/a.js') }, [before()])).toEqual(none);
    expect(trialsOf(command, { list: listOf('SRC/a.js') }, [before()])).toEqual(none);
    const moved = { ...NOTHING, files: listOf('src/b.js').files };
    for (const file of moved.files) file.movedFrom = `${SHOP}/src/a.js`;
    expect(trialsOf(command, { list: moved }, [before()])).toEqual(none);
    // Git ignores it, for all that anybody knows.
    expect(trialsOf(command, { list: NOTHING })).toEqual(none);
    expect(trialsOf(command, { list: NOTHING }, [before({ list: listOf('src/b.js') })])).toEqual(
      none,
    );
    expect(trialsOf(command, { list: NOTHING }, [before({ cwd: '/repo/api' })])).toEqual(none);
    expect(trialsOf(command, { list: NOTHING }, [{ ...before(), callId: 'one' }])).toEqual(none);
  });

  it.each([
    ['the run stands behind both', `${BREAK}; git checkout src/a.js; npm test`],
    ['the run stands before both', `npm test; ${BREAK}; git checkout src/a.js`],
    [
      'the change may not have been made',
      `[ -n "$X" ] && ${BREAK}; npm test; git checkout src/a.js`,
    ],
    ['nobody knows a step between', `${BREAK}; npm test; ./fix.sh; git checkout src/a.js`],
    ['nobody knows a step behind it', `${BREAK}; npm test; git checkout src/a.js; ./fix.sh`],
    ['all is put aside', 'git stash; npm test; git stash pop'],
    // The list says the same where none of it changed anything.
    ['the way back may not have run', `${BREAK}; npm test && git restore src/a.js; ls`],
    ['both ways lead to the same', 'git restore src/a.js; npm test; git restore src/a.js'],
    ['both copies are of one file', 'cp /tmp/o src/a.js; npm test; cp /tmp/o src/a.js'],
    [
      'the second round of a loop runs behind the way back',
      `${BREAK}; for i in 1 2; do npm test; git restore .; done`,
    ],
    ['Git brings back another file', `${BREAK}; npm test; git restore src/b.js`],
    ['Git brings back another folder', `${BREAK}; npm test; git restore docs`],
    [
      'the file may not have been taken away',
      '[ -n "$X" ] && rm src/a.js; npm test; git checkout src/a.js',
    ],
    [
      'another file did not come back',
      `${BREAK}; echo 1 > src/b.js; npm test; git checkout src/a.js`,
    ],
  ])('is no trial where %s: %s', (_, command) => {
    expect(trialsOf(command, { list: NOTHING }, [before()])).toEqual(['npm test: no trial']);
  });

  it('is one for each run, where Git brings the file back between them', () => {
    const command = `${BREAK}; npm test; git checkout src/a.js; echo 1 > src/a.js; npx tsc --noEmit; git checkout src/a.js`;
    expect(trialsOf(command, { list: NOTHING, output: '' }, [before()])).toEqual([
      'npm test: src/a.js',
      'tsc --noEmit: src/a.js',
    ]);
  });

  it('is no trial where the script that should change it broke', () => {
    const command = COMMANDS.at(-1) ?? '';
    const output = `Traceback (most recent call last):\n  File "<string>", line 1\nNameError: x\n${FAILED}`;
    const record = { list: NOTHING, output };
    expect(trialsOf(command, record, [before()])).toEqual(['npm test: no trial']);
    // What it said may be in the part that was left out.
    expect(trialsOf(command, { list: NOTHING, cut: true }, [before()])).toEqual([
      'npm test: no trial',
    ]);
  });

  it('is no trial where Git may have brought back an older state behind it', () => {
    const command = `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; git restore src`;
    const list = listOf('src/b.js');
    expect(trialsOf(command, { list: { ...list, shared: true } }, [before()])).toEqual([
      'npm test: no trial',
    ]);
  });

  it('is not taken for all below a folder where the list names a file', () => {
    const command = `${BREAK}; npm test; git restore .`;
    expect(trialsOf(command, { list: listOf('src/b.js') }, [before()])).toEqual([
      'npm test: no trial',
    ]);
    expect(trialsOf(command, { list: { ...NOTHING, shared: true } }, [before()])).toEqual([
      'npm test: no trial',
    ]);
  });

  it('counts more than the words, which say that the file came back', () => {
    const command = `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`;
    expect(trialsOf(command, { list: NOTHING })).toEqual(['npm test: src/a.js']);
    expect(trialsOf(command, { list: listOf('src/a.js') })).toEqual(['npm test: no trial']);
    const moved = 'mv src/a.js /tmp/a.js; npm test; mv /tmp/a.js src/a.js';
    expect(trialsOf(moved, { list: NOTHING })).toEqual(['npm test: src/a.js']);
    expect(trialsOf(moved, { list: listOf('src/a.js') })).toEqual(['npm test: no trial']);
    // Here a real change is what the list names.
    const more = `echo 1 > src/a.js; ${command}`;
    expect(trialsOf(more, { list: listOf('src/a.js') })).toEqual(['npm test: src/a.js']);
  });

  it('asks what the session did before only where it can tell something', () => {
    const asked = (command: string, list?: CommandChanges) => {
      let times = 0;
      const earlier = () => {
        times += 1;
        return [];
      };
      judgeCommand(activityOf(command, list ? { list } : {}), SHOP, 'claude-code', earlier);
      return times;
    };
    const [command = ''] = COMMANDS;
    expect(asked(command)).toBe(0);
    expect(asked('npm test', NOTHING)).toBe(0);
    expect(asked('npm test > run.log', NOTHING)).toBe(0);
    expect(asked('echo 1 > src/a.js; npm test; echo 1 > src/b.js', NOTHING)).toBe(0);
    expect(asked(command, NOTHING)).toBe(1);
  });
});

describe('a file that sed changed and turned round', () => {
  const OLD = 'const ROUND = Math.floor;';
  const NEW = 'const ROUND = Math.round;';
  const sed = (words: string, how = "-i ''") => `sed ${how} '${words}' src/a.js`;
  const REAL = sed(`s/^const ROUND = .*/${NEW}/`);
  const TRIAL = sed('s/Math.round;/Math.floor;/');
  const BACK = sed('s/Math.floor;/Math.round;/');
  const steps = ({ real = REAL, between = 'npm test', trial = TRIAL, back = BACK } = {}) =>
    `${real}\n${between}; ${trial}; npm run lint; ${back}; cat src/a.js`;
  /** The list of the command, with these lines in the file. */
  const showing = (...lines: string[]): CommandChanges => {
    const hunk = { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines };
    const { files, ...list } = listOf('src/a.js');
    return { ...list, files: files.map((file) => ({ ...file, hunks: [hunk] })) };
  };
  const LIST = showing(' const STEP = 4;', `-${OLD}`, `+${NEW}`, ' ');
  const but = (other: Partial<FileChange>): CommandChanges => ({
    ...LIST,
    files: LIST.files.map((file) => ({ ...file, ...other })),
  });
  const marked = (command: string, record: Recorded = { list: LIST }) =>
    judgeCommand(activityOf(command, record), SHOP, 'claude-code').runs.map(({ trial }) => trial);
  const MARK = { file: `${SHOP}/src/a.js`, was: 'Math.round;', now: 'Math.floor;' };

  it('is what it was where the list shows the change before it and nothing else', () => {
    expect(marked(steps())).toEqual([undefined, MARK]);
    expect(marked(steps(), {})).toEqual([undefined, undefined]);
  });

  it.each([
    ['no run between', steps({ between: 'true' })],
    ['another sign between the parts', steps({ trial: sed('s|Math.round;|Math.floor;|g') })],
    ['the words behind -e', steps({ real: sed(`s/^const ROUND = .*/${NEW}/`, '-i.bak -e') })],
    ['a sign that is only a sign', steps({ trial: sed('s/Math\\.round;/Math.floor;/') })],
    ['the whole line in the words', steps({ real: sed(`s/^${OLD}$/${NEW}/`) })],
  ])('takes %s: %s', (_, command) => {
    expect(marked(command).at(-1)).toEqual(MARK);
  });

  it('reads the signs as sed does without -E', () => {
    const list = showing('-size(1+1)', '+a/size(2)');
    const real = sed('s/^size(1+1)$/a\\/size(2)/');
    const command = steps({ real, trial: sed('s/(2)/(3)/'), back: sed('s/(3)/(2)/') });
    expect(marked(command, { list }).at(-1)).toEqual({ ...MARK, was: '(2)', now: '(3)' });
  });

  it.each([
    // Where only a part of the line is replaced nobody knows what else stands in other lines.
    ['replaces a word first', steps({ real: BACK })],
    [
      'replaces the beginning first',
      steps({ real: sed('s/^const ROUND = Math.floor/const ROUND = Math.round/') }),
    ],
    ['replaces the end first', steps({ real: sed('s/Math.floor;$/Math.round;/') })],
    ['makes another line first', steps({ real: sed('s/^const ROUND = .*/const ROUND = 1;/') })],
    ['changes another line first', steps({ real: sed(`s/^const STEP = .*/${NEW}/`) })],
    ['changes nothing first', steps({ real: 'true' })],
    ['may not have made the change first', steps({ real: `[ -n "$X" ] && ${REAL}` })],
    ['does not say whether that went well', steps({ real: `${REAL} 2>/dev/null` })],
    ['changes a file of another name first', steps({ real: REAL.replace('src', 'SRC') })],
    ['could take very long', steps({ real: sed(`s/^.*const.*/${NEW}/`) })],
    ['finds nothing to change', steps({ trial: sed('s/Math.ceil;/Math.floor;/') })],
    ['puts another word back', steps({ back: sed('s/Math.floor;/Math.ceil;/') })],
    ['does not find the word again', steps({ back: sed('s/Math.ceil;/Math.round;/') })],
    ['puts it back in one line only', steps({ back: sed('2s/Math.floor;/Math.round;/') })],
    ['puts it back with other signs', steps({ back: BACK.replace("''", "'' -E") })],
    ['puts it back in two ways', steps({ back: sed("s/floor/round/' -e 's/a/b/", "-i '' -e") })],
    ['has a word that nobody knows', steps({ real: sed(`s/^${OLD}$/${NEW}/`, `-i '' "$HOW"`) })],
    ['changes it once more', `${steps()}; ${BACK}`],
    [
      'turned it round before the run',
      `${REAL}; ${TRIAL}; ${BACK}; npm run lint; ${sed('s/ceil/round/')}`,
    ],
    ['changes a file of another name', steps({ between: 'echo 1 > SRC/a.js' })],
    ['has a step that nobody knows', steps({ between: './fix.sh' })],
  ])('is no trial where the command %s: %s', (_, command) => {
    expect(marked(command).at(-1)).toBeUndefined();
  });

  it('reads no words that are longer than any line', () => {
    const real = sed(`s/^${'a'.repeat(40_000)}$/b/`);
    expect(marked(steps({ real }))).toEqual([undefined, undefined]);
  });

  it('says no word that would be made unreadable where it stands alone', () => {
    // Between the signs of `sed` nothing takes this for the key that it is made up to be.
    const secret = `npm_${'madeUp'.repeat(6)}`;
    const list = showing('-const A = 1;', `+const A = x${secret}/;`);
    const command = steps({
      real: sed(`s|^const A = .*|const A = x${secret}/;|`),
      trial: sed(`s/${secret}/none/`),
      back: sed(`s/none/${secret}/`),
    });
    expect(marked(command, { list }).at(-1)).toEqual({ file: `${SHOP}/src/a.js` });
  });

  it('does not take a sign at the end of the words for the end of the line', () => {
    const list = showing('-a$b', '+cb');
    const command = (real: string) =>
      steps({ real: sed(real), trial: sed('s/c/d/'), back: sed('s/d/c/') });
    expect(marked(command('s/^a\\$/c/'), { list }).at(-1)).toBeUndefined();
    expect(marked(command('s/^a\\$b$/cb/'), { list }).at(-1)).toMatchObject({ was: 'c', now: 'd' });
  });

  it.each<[string, CommandChanges]>([
    ['has no lines', listOf('src/a.js')],
    ['is of another file', but({ path: `${SHOP}/src/b.js` })],
    ['may leave something out', { files: LIST.files, more: 1 }],
    ['holds the changes of others', { ...LIST, shared: true }],
    ['counts more lines', but({ linesAdded: 2 })],
    ['counts none', but({ linesUnknown: true })],
    ['is of a new file', but({ change: 'add' })],
    ['shows another line', showing(`-const STEP = 4;`, `+${NEW}`)],
    ['shows another text', showing(`-${OLD}`, `+${OLD}`)],
    ['shows a new line behind it', showing(`-${OLD}`, ` ${NEW}`, '+const STEP = 4;')],
    ['shows two lines', showing(`-${OLD}`, `+${NEW}`, '-Math.round;', '+Math.floor;')],
    ['shows a line that was made unreadable', showing(`-${OLD} // [redacted:key]`, `+${NEW}`)],
    ['shows a sign that sed may count twice', showing(`-${OLD} // \u00e4`, `+${NEW}`)],
  ])('is no trial where the list %s', (_, list) => {
    expect(marked(steps(), { list })).toEqual([undefined, undefined]);
  });
});

describe('a change that looked for what it replaces', () => {
  const around = (change: string) => `cp src/a.js /tmp/a; ${change}; npm test; cp /tmp/a src/a.js`;
  const isUnsure = (command: string, record?: Recorded) =>
    judgeCommand(activityOf(command, record), SHOP).runs.map(({ trial }) => trial?.unsure);

  it.each([
    BREAK,
    'sed s/a/b/ /tmp/a > src/a.js',
    'perl -pi -e s/a/b/ src/a.js',
    `python3 -c "p='src/a.js'; s=open(p).read(); open(p,'w').write(s.replace('a','b'))"`,
    `${BREAK}; perl -pi -e s/a/b/ src/a.js`,
  ])('may have found nothing: %s', (change) => {
    expect(trialsOf(around(change))).toEqual(['npm test: src/a.js']);
    expect(isUnsure(around(change))).toEqual([true]);
  });

  it.each([
    'echo 1 > src/a.js',
    'echo 1 >> src/a.js',
    'mv src/a.js /tmp/b',
    `python3 -c "p='src/a.js'; s=open(p).read(); open(p,'w').write(s + 'x')"`,
    `python3 -c "p='src/a.js'; s=open(p).read(); assert 'a' in s; open(p,'w').write(s.replace('a','b'))"`,
    `echo 1 > src/a.js; ${BREAK}`,
  ])('is none where the file surely held something else: %s', (change) => {
    expect(trialsOf(around(change))).toEqual(['npm test: src/a.js']);
    expect(isUnsure(around(change))).toEqual([undefined]);
  });
});

describe('a command that is very long', () => {
  it('is gone through no further than a trial would need', () => {
    const trial = `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`;
    const many = (count: number) => `${'echo 1 > /tmp/x; '.repeat(count)}${trial}`;
    expect(trialsOf(many(400))).toEqual(['npm test: src/a.js']);
    expect(trialsOf(many(500))).toEqual(['npm test: no trial']);
  });

  /** The least of ten times, because what else runs on this computer only adds to it. */
  const spent = (command: string) => {
    const times = Array.from({ length: 10 }, () => {
      const from = process.cpuUsage();
      trialsOf(command);
      const { user, system } = process.cpuUsage(from);
      return user + system;
    });
    return Math.min(...times);
  };

  it.each<[string, (n: number) => string]>([
    ['signs of sed', (n) => sedWith('1'.repeat(n))],
    ['an option of sed', (n) => `sed -${'i'.repeat(n)}! s/a/b/ src/a.js`],
    ['an option of perl', (n) => `perl -${'i'.repeat(n)}! -e s/a/b/ src/a.js`],
    ['a name', (n) => `cp src/c.js ${'a'.repeat(n)}`],
  ])('takes no longer than four times as many letters need: %s', (_, step) => {
    const command = (n: number) => `cp src/a.js /tmp/a; ${step(n)}; npm test; cp /tmp/a src/a.js`;
    // By the square it would take sixteen times as long.
    expect(spent(command(20_000)) / spent(command(5_000))).toBeLessThan(8);
  });
});
