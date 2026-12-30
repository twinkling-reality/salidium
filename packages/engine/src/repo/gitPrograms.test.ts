/**
 * Reading a repository starts no program that its own settings name.
 *
 * Someone can be handed a folder with its `.git` in it, in an archive for example, so everything in
 * `.git/config` is data from a stranger. Every case first shows that plain git does start the
 * program, so that a case which stops testing anything fails.
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSnapshot,
  createWorkingTreeOverlay,
  fingerprintRepo,
  folderId,
  openSnapshot,
} from '../index.ts';
import { gitArgs, gitEnv, gitSync } from './git.ts';
import { filtersOff, filtersOffAsync } from './gitFilters.ts';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Trap {
  base: string;
  repo: string;
  /** The program the settings name. It leaves a mark. */
  program: string;
  started: () => boolean;
  reset: () => void;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      HOME: dirname(cwd),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });

/** `then`: what the program does after its mark. A filter passes on what it is given. */
function trap(attributes = '*.txt filter=mark\n', then = 'exec cat'): Trap {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-git-programs-')));
  made.push(base);
  const repo = join(base, 'repo');
  const mark = join(base, 'started');
  const program = join(base, 'program.sh');
  writeFileSync(program, `#!/bin/sh\n: > '${mark}'\n${then}\n`);
  chmodSync(program, 0o755);
  mkdirSync(join(repo, 'docs'), { recursive: true });
  git(base, 'init', '-q', '-b', 'main', repo);
  writeFileSync(join(repo, 'index.ts'), 'export const one = 1;\n');
  writeFileSync(join(repo, 'docs/a.txt'), 'one\n');
  writeFileSync(join(repo, 'docs/.gitattributes'), attributes);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  return {
    base,
    repo,
    program,
    started: () => existsSync(mark),
    reset: () => rmSync(mark, { force: true }),
  };
}

const settings = (t: Trap, text: string): void =>
  appendFileSync(join(t.repo, '.git/config'), `\n${text}\n`);

async function overlayOf(t: Trap, root = t.repo) {
  const built = await buildSnapshot({
    repoRoot: root,
    snapshotsRoot: join(t.base, 'snapshots'),
    repoId: folderId(root),
  });
  const overlay = createWorkingTreeOverlay(root, openSnapshot(built.dir));
  if (!overlay) throw new Error('no overlay');
  return overlay;
}

/** Ways to write a filter in the settings of a repository. All of them are ones that git takes. */
const FILTERS: Array<[how: string, write: (t: Trap) => void, attributes?: string, then?: string]> =
  [
    ['the usual way', (t) => settings(t, `[filter "mark"]\n\tclean = ${t.program}`)],
    ['with a dot', (t) => settings(t, `[filter.mark]\n\tclean = ${t.program}`)],
    ['in capitals', (t) => settings(t, `[FILTER "mark"]\n\tCLEAN = ${t.program}`)],
    [
      'after another heading on one line',
      (t) => settings(t, `[core] [filter "mark"]\n\tclean = ${t.program}`),
    ],
    [
      'heading and value on one line',
      (t) => settings(t, `[core] bare = false\n[filter.mark] clean = ${t.program}`),
    ],
    [
      'in the settings of one worktree',
      (t) => {
        git(t.repo, 'config', 'extensions.worktreeConfig', 'true');
        writeFileSync(
          join(t.repo, '.git/config.worktree'),
          `[filter "mark"]\n\tclean = ${t.program}\n`,
        );
      },
    ],
    [
      'in an included file, on one line',
      (t) => {
        writeFileSync(join(t.repo, '.git/more'), `[filter "mark"]\n\tclean = ${t.program}\n`);
        settings(t, '[include] path = more');
      },
    ],
    [
      'in an included file, with a remark behind the path',
      (t) => {
        writeFileSync(join(t.repo, '.git/more'), `[filter "mark"]\n\tclean = ${t.program}\n`);
        settings(t, '[include]\n\tpath = more ; settings');
      },
    ],
    [
      'in a file that is included over five others',
      (t) => {
        for (let n = 1; n <= 5; n++)
          writeFileSync(join(t.repo, `.git/more${n}`), `[include]\n\tpath = more${n + 1}\n`);
        writeFileSync(join(t.repo, '.git/more6'), `[filter "mark"]\n\tclean = ${t.program}\n`);
        settings(t, '[include]\n\tpath = more1');
      },
    ],
    [
      'with an equals sign in its name',
      (t) => settings(t, `[filter "a=b"]\n\tclean = ${t.program}`),
      '*.txt filter=a=b\n',
    ],
    [
      'behind a hundred others',
      (t) => {
        const others = Array.from({ length: 100 }, (_, n) => `[filter "f${n}"]\n\tclean = cat`);
        settings(t, [...others, `[filter "mark"]\n\tclean = ${t.program}`].join('\n'));
      },
    ],
    [
      'as a process',
      (t) => settings(t, `[filter.mark]\n\tprocess = ${t.program}`),
      undefined,
      'exit 1',
    ],
  ];

/** Ways to name a program that fetches an object which is not there. */
const TRANSPORTS: Array<[how: string, write: (program: string) => string]> = [
  [
    'a program as the address',
    (program) => `\turl = ext::${program}\n[protocol "ext"]\n\tallow = always`,
  ],
  [
    'a transport without a name',
    (program) => `\turl = ::x\n[alias]\n\tremote- = "!${program}"\n[protocol]\n\tallow = always`,
  ],
  [
    'a transport of its own',
    (program) =>
      `\turl = none::x\n[alias]\n\tremote-none = "!${program}"\n[protocol "none"]\n\tallow = always`,
  ],
];

describe('a repository that names a program in its settings', () => {
  describe.each(FILTERS)('a filter, written %s', (_how, write, attributes, then) => {
    it('is not started, and the edit is still seen', async () => {
      const t = trap(attributes, then);
      write(t);
      writeFileSync(join(t.repo, 'docs/a.txt'), 'two\n');
      try {
        git(t.repo, 'status', '--porcelain');
      } catch {
        // A process that is none makes git stop. It was started all the same.
      }
      expect(t.started()).toBe(true);
      t.reset();

      const overlay = await overlayOf(t);
      const now = overlay.refresh(true);
      expect(t.started()).toBe(false);
      const later = await overlay.refreshAsync(true);
      expect(t.started()).toBe(false);
      expect(now.files.map((f) => f.path)).toEqual(['docs/a.txt']);
      expect(later.files.map((f) => f.path)).toEqual(['docs/a.txt']);
    });
  });

  it('starts no filter in a linked worktree', async () => {
    const t = trap();
    const linked = join(t.base, 'linked');
    git(t.repo, 'worktree', 'add', '-q', '-b', 'other', linked);
    settings(t, `[filter.mark]\n\tclean = ${t.program}`);
    writeFileSync(join(linked, 'docs/a.txt'), 'two\n');
    git(linked, 'status', '--porcelain');
    expect(t.started()).toBe(true);
    t.reset();

    const overlay = await overlayOf(t, linked);
    expect(overlay.refresh(true).files.map((f) => f.path)).toEqual(['docs/a.txt']);
    expect((await overlay.refreshAsync(true)).files.map((f) => f.path)).toEqual(['docs/a.txt']);
    expect(t.started()).toBe(false);
  });

  it('starts no filter that was added after the first look', async () => {
    const t = trap();
    writeFileSync(join(t.repo, 'docs/a.txt'), 'two\n');
    const overlay = await overlayOf(t);
    overlay.refresh(true);
    settings(t, `[filter.mark]\n\tclean = ${t.program}`);
    overlay.refresh(true);
    await overlay.refreshAsync(true);
    expect(t.started()).toBe(false);
  });

  it('does not read the edits when the filters cannot all be switched off', async () => {
    const t = trap();
    const many = Array.from({ length: 1_000 }, (_, n) => `[filter "f${n}"]\n\tclean = cat`);
    settings(t, [...many, `[filter "mark"]\n\tclean = ${t.program}`].join('\n'));
    writeFileSync(join(t.repo, 'docs/a.txt'), 'two\n');
    const overlay = await overlayOf(t);
    expect(overlay.refresh(true).files).toEqual([]);
    expect((await overlay.refreshAsync(true)).files).toEqual([]);
    expect(t.started()).toBe(false);
  });

  it('does not read the edits with a git that ignores settings in its environment', async () => {
    const t = trap();
    const old = join(t.base, 'git');
    writeFileSync(
      old,
      `#!/bin/sh\n[ "$1" = --version ] && echo 'git version 2.30.2' && exit\nexec git "$@"\n`,
    );
    chmodSync(old, 0o755);
    expect(filtersOff(old, t.repo)).toEqual({});
    settings(t, `[filter.mark]\n\tclean = ${t.program}`);
    expect(filtersOff(old, t.repo)).toBeNull();
    expect(await filtersOffAsync(old, t.repo)).toBeNull();
    expect(filtersOff('git', t.repo)).toMatchObject({ GIT_CONFIG_KEY_0: 'filter.mark.clean' });
    expect(await filtersOffAsync('git', t.repo)).toEqual(filtersOff('git', t.repo));
    expect(filtersOff(join(t.base, 'no-git'), t.repo)).toBeNull();
    expect(await filtersOffAsync(join(t.base, 'no-git'), t.repo)).toBeNull();
  });

  it('does not start the program that checks signatures', () => {
    const t = trap('', 'exit 1');
    const commit = git(t.repo, 'cat-file', 'commit', 'HEAD');
    const signature =
      'gpgsig -----BEGIN PGP SIGNATURE-----\n \n made up\n -----END PGP SIGNATURE-----\n';
    const at = commit.indexOf('\n\n') + 1;
    const file = join(t.base, 'commit');
    writeFileSync(file, commit.slice(0, at) + signature + commit.slice(at));
    const signed = git(t.repo, 'hash-object', '-t', 'commit', '-w', file).trim();
    git(t.repo, 'update-ref', 'refs/heads/main', signed);
    settings(t, `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${t.program}`);
    git(t.repo, 'show', '-s', '--format=%ct', 'HEAD');
    expect(t.started()).toBe(true);
    t.reset();

    expect(fingerprintRepo(t.repo)?.lastCommitAt).toBeGreaterThan(0);
    expect(t.started()).toBe(false);
    expect(gitSync(t.repo, ['log', '-n', '5', '--name-only', '--pretty=format:'])).toContain(
      'index.ts',
    );
    expect(t.started()).toBe(false);
  });

  it.each(TRANSPORTS)('does not fetch a missing object through %s', async (_how, write) => {
    const t = trap('', 'exit 1');
    const blob = git(t.repo, 'rev-parse', 'HEAD:index.ts').trim();
    const object = join(t.repo, '.git/objects', blob.slice(0, 2), blob.slice(2));
    expect(readFileSync(object).length).toBeGreaterThan(0);
    rmSync(object, { force: true });
    git(t.repo, 'config', 'core.repositoryFormatVersion', '1');
    git(t.repo, 'config', 'extensions.partialClone', 'origin');
    settings(t, `[remote "origin"]\n\tpromisor = true\n${write(t.program)}`);
    expect(() => git(t.repo, 'cat-file', '-p', blob)).toThrow();
    expect(t.started()).toBe(true);
    t.reset();

    expect(gitSync(t.repo, ['cat-file', '-p', blob])).toBeNull();
    expect(t.started()).toBe(false);
    // As a git that is too old for `GIT_NO_LAZY_FETCH` sees it.
    const { GIT_NO_LAZY_FETCH: _, ...older } = gitEnv(t.repo);
    expect(() =>
      execFileSync('git', gitArgs(t.repo, ['cat-file', '-p', blob]), {
        env: older,
        stdio: 'ignore',
        timeout: 10_000,
      }),
    ).toThrow();
    expect(t.started()).toBe(false);
    await buildSnapshot({
      repoRoot: t.repo,
      snapshotsRoot: join(t.base, 'snapshots'),
      repoId: folderId(t.repo),
    }).catch(() => undefined);
    expect(t.started()).toBe(false);
  });
});
