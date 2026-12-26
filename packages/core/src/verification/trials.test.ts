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

describe('a file that was copied away and back', () => {
  it.each([
    `cp src/a.js /tmp/a.js; ${BREAK}; npm test; cp /tmp/a.js src/a.js`,
    `cp src/a.js src/a.js.bak && ${BREAK}; npm test; mv src/a.js.bak src/a.js`,
    'mv src/a.js /tmp/a.js; npm test; mv /tmp/a.js src/a.js',
    'mv src/a.js /tmp/a.js; echo "x" > src/a.js; npm test; mv -f /tmp/a.js src/a.js',
    `cp src/a.js /tmp/; ${BREAK}; npm test; cp /tmp/a.js src/`,
    `cp src/a.js /tmp/old; ${BREAK}; npm test; cp /tmp/old src/a.js`,
    `mkdir -p /tmp/old; cp src/a.js /tmp/old; ${BREAK}; npm test; cp /tmp/old/a.js src/a.js`,
    `cp -p src/a.js /private/tmp/a; ${BREAK}; npm test; cp -p /tmp/a src/a.js`,
    `cp src/a.js /tmp/a; cp /tmp/a /tmp/b; ${BREAK}; npm test; cp /tmp/b src/a.js`,
    `F=src/a.js; cp $F $F.bak; sed -i '' 's/a/b/' $F; npm test; mv $F.bak $F`,
    `T=$(mktemp); cp src/a.js "$T"; ${BREAK}; npm test; cp "$T" src/a.js; rm "$T"`,
    `back() { cp /tmp/a src/a.js; }; cp src/a.js /tmp/a; ${BREAK}; npm test; back`,
    `cd src; cp a.js /tmp/a; sed -i '' 's/a/b/' a.js; cd ..; npm test; cp /tmp/a src/a.js`,
    `cp src/a.js /tmp/a; python3 -c "open('src/a.js','w').write('')"; npm test; cp /tmp/a src/a.js`,
  ])('%s', (command) => {
    expect(trialsOf(command)).toEqual(['npm test: src/a.js']);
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
      `cp src/a.js src/a.js.bak; perl -pi.bak -e s/a/b/ src/a.js; perl -pi.bak -e s/c/d/ src/a.js; npm test; mv src/a.js.bak src/a.js`,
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
    ['was only touched', 'cp src/a.js /tmp/a; touch src/a.js; npm test; cp /tmp/a src/a.js'],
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
    ['a new file', `cp src/a.js /tmp/a; touch src/b.js; ${BREAK}; npm test; cp /tmp/a src/a.js`],
    // The run.
    ['ran in the background', `cp src/a.js /tmp/a; ${BREAK}; npm test & cp /tmp/a src/a.js; wait`],
    [
      'ran in a loop',
      `cp src/a.js /tmp/a; for i in 1 2; do ${BREAK}; npm test; done; cp /tmp/a src/a.js`,
    ],
    ['ran beside the change', `cp src/a.js /tmp/a; ${BREAK} | npm test; cp /tmp/a src/a.js`],
  ])('is no trial where %s: %s', (_, command) => {
    const marked = trialsOf(command).filter((run) => !run.endsWith('no trial'));
    expect(marked).toEqual([]);
  });

  /** Nothing in the end of a script tells how it went, so only the lines of the record do. */
  it.each([
    [`python3 -c "open('src/a.js','w').write('')"`, 'NameError: name x is not defined'],
    [`python3 - <<'E'\nopen('src/a.js','w').write('')\nE`, '  File "<stdin>", line 1'],
    [`node -e "fs.writeFileSync('src/a.js','')"`, '[eval]:1'],
    ["perl -pi -e 's/a/b/' src/a.js", "Can't open src/a.js: No such file or directory."],
    ["perl -pi -e 's/a/b' src/a.js", 'Substitution replacement not terminated at -e line 1.'],
  ])('knows whether the script ran that changes the file: %s', (script, line) => {
    const marks = (output: string, change = script) =>
      trialsOf(`cp src/a.js /tmp/a; ${change}\nnpm test; cp /tmp/a src/a.js`, { output });
    const failed = `AssertionError: 1 is not 2\n${FAILED}`;
    expect(marks(failed)).toEqual(['npm test: src/a.js']);
    const said = line.startsWith('NameError')
      ? `Traceback (most recent call last):\n${line}`
      : line;
    expect(marks(`${said}\n${failed}`)).toEqual(['npm test: no trial']);
    // Here it can have said so where nobody sees it.
    const quiet = script.replace(/$/m, ' 2>/dev/null');
    expect(marks(failed, quiet)).toEqual(['npm test: no trial']);
  });

  it('is no trial where the script may have given up without a change', () => {
    const script = `python3 -c "s=open('src/a.js').read(); 'x' in s or sys.exit('x is not there'); open('src/a.js','w').write('')"`;
    expect(trialsOf(`cp src/a.js /tmp/a; ${script}; npm test; cp /tmp/a src/a.js`)).toEqual([
      'npm test: no trial',
    ]);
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
    const never = '(eval):1: no matches found: *.zzz';
    const moved = 'rm *.zzz; mv src/a.js /tmp/a; npm test; mv /tmp/a src/a.js';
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
      'a real change behind the trial',
      `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js; echo 1 > src/b.js; echo 1 >> src/a.js`,
      ['npm test: src/a.js'],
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
    [
      'another file did not come back',
      `${BREAK}; echo 1 > src/b.js; npm test; git checkout src/a.js`,
    ],
  ])('is no trial where %s: %s', (_, command) => {
    expect(trialsOf(command, { list: NOTHING }, [before()])).toEqual(['npm test: no trial']);
  });

  it('is no trial where the script that should change it broke', () => {
    const [, , , , , command = ''] = COMMANDS;
    const output = `Traceback (most recent call last):\nNameError: x\n${FAILED}`;
    const record = { list: NOTHING, output };
    expect(trialsOf(command, record, [before()])).toEqual(['npm test: no trial']);
    // What it said may be in the part that was left out.
    expect(trialsOf(command, { list: NOTHING, cut: true }, [before()])).toEqual([
      'npm test: no trial',
    ]);
  });

  it('counts more than the words, which say that the file came back', () => {
    const command = `cp src/a.js /tmp/a; ${BREAK}; npm test; cp /tmp/a src/a.js`;
    expect(trialsOf(command, { list: NOTHING })).toEqual(['npm test: src/a.js']);
    expect(trialsOf(command, { list: listOf('src/a.js') })).toEqual(['npm test: no trial']);
    const moved = 'mv src/a.js /tmp/a; npm test; mv /tmp/a src/a.js';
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
    ['changes a file of another name', steps({ between: 'echo 1 > SRC/a.js' })],
    ['has a step that nobody knows', steps({ between: './fix.sh' })],
  ])('is no trial where the command %s: %s', (_, command) => {
    expect(marked(command).at(-1)).toBeUndefined();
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
