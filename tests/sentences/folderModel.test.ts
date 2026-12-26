import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Change,
  type Commit,
  changes,
  type Files,
  Folder,
  history,
  describe as inWords,
  isFinished,
  type Moment,
  type Played,
  played,
} from './folderModel.ts';
import { madeUp } from './madeUp.ts';
import {
  apply,
  CHECKS,
  CWD,
  commit,
  edit,
  FILES,
  goTo,
  make,
  OTHER,
  output,
  type Part,
  pop,
  push,
  remove,
  removeWhen,
  restore,
  type Session,
  type Step,
  session,
  stash,
  together,
  UNSEEN,
} from './session.ts';

/*
 * Plays the steps of made-up sessions with real Git and a real shell, and holds the model of
 * `folderModel.ts` against what lies in the folder after each of them. Everything lies below one
 * throwaway folder: the project, the other project, the server, and what a command names below
 * `/tmp`. Small programs stand in front of the checks and of the script that nobody can read: they
 * write down what they see, and do what the model says.
 */
const PROGRAMS = {
  /** Every file that a check would see, whether it runs in the project or in a copy. */
  npx: `case $PWD in
  "$TOP"/tmp/shop-copy*) cd "$TOP/tmp/shop-copy" ;;
  "$TOP"/work/shop-tree*) cd "$TOP/work/shop-tree" ;;
  *) cd "$TOP/work/shop" ;;
esac
grep -r --exclude-dir=.git --exclude=.git '' . > "$TOP/saw"
exit "$ENDS"`,
  python3: `[ -z "$HITS" ] || printf '%s' "$BYTES" > "$HITS"`,
  /** Linux does not take the empty word behind \`-i\` that macOS asks for. */
  sed: `PATH=/usr/bin:/bin
sed "$3" "$4" > "$TOP/sed" && cat "$TOP/sed" > "$4"`,
};

/** So many made-up sessions. More of them once: SEQUENCES=300 npx vitest run tests/sentences/folderModel.test.ts */
const SEQUENCES = Number(process.env.SEQUENCES ?? 24);
const movesFiles = (step: Step) =>
  !/^(?:edit|make|theirs|script|check|print|serve|plan|turn|say)$/.test(step.do);

const git = process.env.PATH?.split(delimiter).find((folder) => existsSync(join(folder, 'git')));

class RealFolder {
  readonly #top: string;
  readonly #env: Record<string, string>;
  /** Git keeps one of two equal entries of the same second, so each command has a second of its own. */
  #second = 1_800_000_000;

  constructor(top: string, programs: string) {
    this.#top = top;
    this.#env = {
      PATH: [programs, git, '/usr/bin', '/bin'].join(delimiter),
      TOP: top,
      HOME: top,
      TMPDIR: top,
      LC_ALL: 'C',
      // Whatever the person who runs this test has set up for Git stays out of it.
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      // After a commit Git would look whether it should tidy up, with programs of its own.
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'gc.auto',
      GIT_CONFIG_VALUE_0: '0',
      GIT_CONFIG_KEY_1: 'maintenance.auto',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_AUTHOR_NAME: 'Made up',
      GIT_AUTHOR_EMAIL: 'made-up@example.test',
      GIT_COMMITTER_NAME: 'Made up',
      GIT_COMMITTER_EMAIL: 'made-up@example.test',
    };
  }

  path(path: string): string {
    return join(this.#top, path);
  }

  /** Runs a command as an agent does, from the top of the project. */
  run(command: string, more: Record<string, string> = {}, folder = CWD) {
    const text = command.replace(/(?<![\w.])\/(?=(?:work|tmp)\/)/g, `${this.#top}/`);
    const outside = [...text.matchAll(/(?<=^|[\s'"=(<>])\/[^\s'";)]*/g)]
      .map(([path]) => path)
      .filter((path) => path !== '/dev/null' && !path.startsWith(`${this.#top}/`));
    expect(outside, 'a command names a path outside of the throwaway folder').toEqual([]);
    this.#second += 1;
    const now = `${this.#second} +0000`;
    const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', text], {
      cwd: this.path(folder),
      encoding: 'utf8',
      env: { ...this.#env, GIT_AUTHOR_DATE: now, GIT_COMMITTER_DATE: now, ...more },
    });
    return { worked: status === 0, printed: stdout + stderr };
  }

  /** What a tool of the agent, or somebody else, writes. */
  write(changed: readonly Change[]): void {
    for (const { path, after } of changed) {
      mkdirSync(dirname(this.path(path)), { recursive: true });
      if (after === undefined) rmSync(this.path(path));
      else writeFileSync(this.path(path), after);
    }
  }

  /** Every file that is there, without what Git and the test need for themselves. */
  files(): Files {
    const found = new Map<string, string>();
    const look = (folder: string) => {
      for (const one of readdirSync(this.path(folder), { withFileTypes: true })) {
        const path = `${folder}/${one.name}`;
        if (one.name === '.git' || one.name === 'shop.git') continue;
        if (one.isDirectory()) look(path);
        else found.set(path, readFileSync(this.path(path), 'utf8'));
      }
    };
    look('/work');
    look('/tmp');
    return found;
  }

  /** What the last check saw, by the paths of the project. */
  saw(): Files {
    const lines = new Map<string, string>();
    for (const line of readFileSync(this.path('saw'), 'utf8').split('\n').slice(0, -1)) {
      const at = line.indexOf(':');
      const path = join(CWD, line.slice(0, at));
      lines.set(path, `${lines.get(path) ?? ''}${line.slice(at + 1)}\n`);
    }
    return lines;
  }

  /** The branch, and how many entries `git stash` has, as Git writes them down. */
  standing() {
    const read = (path: string) =>
      existsSync(this.path(path)) ? readFileSync(this.path(path), 'utf8') : '';
    return {
      branch: /^ref: refs\/heads\/(.*)/.exec(read(`${CWD}/.git/HEAD`))?.[1],
      asides: read(`${CWD}/.git/logs/refs/stash`).split('\n').length - 1,
    };
  }

  /** The files of the last commit by their hashes, and the names of all commits. */
  committed() {
    const { printed } = this.run(
      [
        'git ls-tree -r HEAD',
        'echo; git log --format=%s',
        `echo; git --git-dir=../shop.git log --format=%s main`,
        `echo; git -C ${OTHER} log --format=%s`,
      ].join('; '),
    );
    const [files = '', ...logs] = printed.trimEnd().split('\n\n');
    return { files: files.split('\n').sort(), logs };
  }
}

const hashOf = (text: string) =>
  createHash('sha1')
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest('hex');
const committedIn = ({ head, server, other }: Moment) => ({
  files: [...head.files]
    .map(([path, text]) => `100644 blob ${hashOf(text)}\t${relative(CWD, path)}`)
    .sort(),
  logs: [head, server, other].map((last) =>
    history(last)
      .map((one) => one.says)
      .join('\n'),
  ),
});

const sorted = (files: Files) => [...files].sort(([a], [b]) => (a < b ? -1 : 1));
/**
 * Lines that Git prints in every version, with one name for every commit. How it words an error or a
 * hint is not among them, so of a command that fails the code and the folder are held.
 */
const lines = (text: string) =>
  text
    .replace(/\b[0-9a-f]{7,40}\b/g, 'SHA')
    .split('\n')
    .filter((line) => line && !/^(?:hint|error|fatal): /.test(line));

describe.skipIf(process.platform === 'win32' || !git)('the model of the folder', () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'folder-model-')));
  const programs = join(top, 'bin');
  let played_ = 0;

  /** The project as it is when a session begins, with its server. */
  const begin = (name: string, ahead: boolean) => {
    const real = new RealFolder(join(top, name), programs);
    const start = new Folder(ahead).now;
    const save = (one: Commit) => {
      real.write([...one.files].map(([path, after]) => ({ path, after })));
      real.run(`git add -A && git commit -q -m "${one.says}"`);
    };
    const [more, first] = history(start.head) as [Commit, Commit];
    for (const folder of [CWD, OTHER, '/tmp']) mkdirSync(real.path(folder), { recursive: true });
    real.run('git init -q -b main --template=');
    save(first);
    real.run('git checkout -q -b next');
    save(start.branches.get('next') as Commit);
    real.run('git checkout -q main');
    save(more);
    real.run('git clone -q --bare --template= . ../shop.git && git remote add origin ../shop.git');
    real.run('git fetch -q && git branch -q -u origin/main');
    if (ahead)
      real.run(
        `git clone -q ../shop.git ../else && cd ../else && git commit -q --allow-empty -m "${start.server.says}" && git push -q && rm -r ../else`,
      );
    real.write(changes(new Map(), start.files));
    real.run('git init -q -b main --template= && git add -A && git commit -q -m Begin', {}, OTHER);
    expect(sorted(real.files())).toEqual(sorted(start.files));
    expect(real.committed()).toEqual(committedIn(start));
  };

  beforeAll(() => {
    mkdirSync(programs);
    for (const [name, text] of Object.entries(PROGRAMS))
      writeFileSync(join(programs, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    symlinkSync('npx', join(programs, 'npm'));
    begin('level', false);
    begin('ahead', true);
  });
  afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 3 }));

  const compare = (real: RealFolder, { step, done, before, after }: Played) => {
    const parts: readonly Part[] = step.do === 'together' ? step.steps : [step as Part];
    const checked = parts.find((one) => one.do === 'check');
    const changed = changes(before.files, after.files);
    // A check alone sees the files that were compared a step ago, and a script alone writes what the
    // model says. Neither would tell anything, and each start of a program costs time.
    const isPlain = /^(?:script|serve)$/.test(step.do) || (step.do === 'check' && !step.in);
    if (done.command === undefined || isPlain) real.write(changed);
    else {
      const script = parts.find((one) => one.do === 'script');
      const hits = script?.hit && (script.hit === 'unseen' ? UNSEEN : FILES[script.hit]);
      const ends =
        checked && isFinished(checked.end)
          ? output(CHECKS[checked.run].kind, checked.end, 1).code
          : 0;
      const { worked, printed } = real.run(done.command, {
        ENDS: String(ends),
        HITS: hits ? real.path(hits) : '',
        // What it wrote may be gone again when the command ends, but a check behind it saw it.
        BYTES: (hits && (done.saw ?? after.files).get(hits)) || '',
      });
      expect(worked, `${done.command}\n${printed}`).toBe(done.code === 0);
      if (done.saw) expect(sorted(real.saw())).toEqual(sorted(done.saw));
      else expect(lines(printed)).toEqual(expect.arrayContaining(lines(done.text)));
    }
    expect(sorted(real.files())).toEqual(sorted(after.files));
    expect(real.standing()).toEqual({ branch: after.branch, asides: after.asides.length });
  };

  const play = (made: Session) => {
    played_ += 1;
    const name = `run-${played_}`;
    cpSync(join(top, made.ahead ? 'ahead' : 'level'), join(top, name), { recursive: true });
    const real = new RealFolder(join(top, name), programs);
    const steps = played(made);
    steps.forEach((one, i) => {
      try {
        compare(real, one);
      } catch (error) {
        const until = inWords({ ...made, steps: made.steps.slice(0, i + 1) });
        throw new Error(`${until}\n${(error as Error).message}`);
      }
    });
    const last = steps.at(-1)?.after;
    if (last) expect(real.committed(), inWords(made)).toEqual(committedIn(last));
    rmSync(join(top, name), { recursive: true, force: true, maxRetries: 3 });
  };

  it(
    'has the same bytes, commits and entries as real Git after every step',
    () => {
      for (let seed = 0, left = SEQUENCES; left > 0; seed += 1) {
        const made = madeUp(seed);
        if (!made.steps.some(movesFiles)) continue;
        play(made);
        left -= 1;
      }
    },
    SEQUENCES * 5_000,
  );

  /* What made-up sessions reach seldom. */
  it.each<[about: string, ...steps: Step[]]>([
    ['nothing to put aside, and an older entry comes back', edit('pay'), stash(), stash(), pop],
    ['an entry is brought back twice', edit('pay'), stash(), apply, apply, restore('pay'), pop],
    ['a deleted file is put aside', make('fresh'), commit('all'), remove('fresh'), stash(), pop],
    ['a deleted file is listed', remove('pay'), edit('cart'), stash(), pop, goTo('next')],
    ['a deleted file comes back with a branch', remove('rate'), goTo('next'), goTo('main')],
    [
      'a file is deleted on a condition',
      removeWhen('not there', 'pay'),
      removeWhen('there', 'pay'),
    ],
    ['a new file is put aside', make('fresh'), stash('fresh'), stash('new'), pop, commit('fresh')],
    ['a change is in the way', edit('cart'), goTo('next'), goTo('before'), goTo('main')],
    ['a commit without a branch', goTo('before'), edit('pay'), commit(), goTo('main')],
    ['a new branch', goTo('later'), edit('pay'), commit('all'), goTo('main'), goTo('later')],
    ['nothing to commit', commit(), make('fresh'), commit(), edit('pay'), commit('cart')],
    ['a commit and a push in one command', edit('pay'), together(commit(), push()), push()],
    ['a push that would work', edit('pay'), commit(), push('dry'), push('piped')],
    ['a commit before the first one', goTo('before'), goTo('before')],
    [
      'a new file comes back although its entry stays',
      ...[edit('pay'), make('fresh'), stash('new'), edit('pay'), pop, stash('pay')],
    ],
    ['the same change is put aside twice', edit('pay'), stash(), apply, stash(), pop, stash()],
    ['the newest entry comes back first', edit('pay'), stash(), edit('cart'), stash(), pop, pop],
  ])('%s', (_, ...steps) => play(session(...steps)));

  it('a push that the server refuses', () =>
    play({ ...session(edit('pay'), commit(), push('dry'), push('piped'), push()), ahead: true }));
});
