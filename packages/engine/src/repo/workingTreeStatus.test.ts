/**
 * The edits Salidium sees are the ones the person's own `git status` shows, and one it cannot read
 * is named with a reason.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSnapshot,
  checkRepoRoot,
  createWorkingTreeOverlay,
  folderId,
  openSnapshot,
  type WorkingTreeOverlayOptions,
} from '../index.ts';

const made: string[] = [];
const personal = ['.gitconfig', '.config', 'more-settings'];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const path of personal) rmSync(join(homedir(), path), { recursive: true, force: true });
});

/** git as the person runs it: with their own settings from the home folder. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      HOME: homedir(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });

const own = (name: string, text: string): void => {
  const path = join(homedir(), name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

interface Repo {
  base: string;
  root: string;
  write: (path: string, text: string | Buffer) => void;
  /** As if an hour had passed since, so that git has to compare the content. */
  touch: (path: string) => void;
}

function folder(): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-status-')));
  made.push(base);
  return base;
}

function repo(files: Record<string, string | Buffer> = {}): Repo {
  const base = folder();
  const root = join(base, 'repo');
  git(base, 'init', '-q', '-b', 'main', root);
  const write = (path: string, text: string | Buffer): void => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries({ 'src/a.ts': 'export const a = 1;\n', ...files }))
    write(path, text);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'first');
  return {
    base,
    root,
    write,
    touch: (path) => {
      const at = Date.now() / 1000 - 3_600;
      utimesSync(join(root, path), at, at);
    },
  };
}

async function look(r: { base: string; root: string }, options: WorkingTreeOverlayOptions = {}) {
  const built = await buildSnapshot({
    repoRoot: r.root,
    snapshotsRoot: join(r.base, 'snapshots'),
    repoId: folderId(r.root),
  });
  const overlay = createWorkingTreeOverlay(r.root, openSnapshot(built.dir), options);
  if (!overlay) throw new Error('no overlay');
  const now = overlay.refresh(true);
  const later = await overlay.refreshAsync(true);
  expect({ ...later, refreshedAt: 0 }).toEqual({ ...now, refreshedAt: 0 });
  return { overlay, files: now.files.map((f) => f.path), notRead: now.notRead, summary: now };
}

const status = (r: Repo): string => git(r.root, 'status', '--porcelain');

describe('an edit that cannot be read is named', () => {
  const CASES: Array<[what: string, path: string, reason: RegExp, edit: (r: Repo) => void]> = [
    [
      'one byte that is not UTF-8',
      'src/a.ts',
      /^not UTF-8 text$/,
      (r) => r.write('src/a.ts', Buffer.from('export const a = 2; // caf\xe9\n', 'latin1')),
    ],
    [
      'more than 1 MB',
      'src/a.ts',
      /^larger than 1 MB$/,
      (r) => r.write('src/a.ts', `export const a = 2;\n${'// long\n'.repeat(140_000)}`),
    ],
    [
      'a folder that is held back',
      'src/private/key.ts',
      /^held back/,
      (r) => r.write('src/private/key.ts', 'export const key = 2;\n'),
    ],
    [
      'a link in its place',
      'src/a.ts',
      /^a link/,
      (r) => {
        rmSync(join(r.root, 'src/a.ts'));
        symlinkSync('b.ts', join(r.root, 'src/a.ts'));
      },
    ],
    [
      'a second name on the disk',
      'src/a.ts',
      /^a hard link/,
      (r) => {
        r.write('src/a.ts', 'export const a = 2;\n');
        linkSync(join(r.root, 'src/a.ts'), join(r.base, 'other'));
      },
    ],
    [
      'content that is not text',
      'src/logo.bin',
      /^not UTF-8 text$/,
      (r) => r.write('src/logo.bin', Buffer.from([1, 0, 2, 0, 3])),
    ],
    [
      'an old Mac line end',
      'src/a.ts',
      /line ends/,
      (r) => r.write('src/a.ts', 'export const a = 2;\rexport const b = 1;\n'),
    ],
    [
      'a file that was never read, and is gone',
      'src/logo.bin',
      /^deleted/,
      (r) => rmSync(join(r.root, 'src/logo.bin')),
    ],
    [
      'another repository inside',
      'tools/',
      /^another git repository/,
      (r) => {
        git(r.base, 'init', '-q', join(r.root, 'tools'));
        r.write('tools/a.ts', 'export const t = 1;\n');
      },
    ],
  ];

  it.each(CASES)('%s', async (_what, path, reason, edit) => {
    const r = repo({
      'src/logo.bin': Buffer.from([1, 0, 2]),
      'src/private/key.ts': 'export const key = 1;\n',
    });
    edit(r);
    expect(status(r)).toContain(path);
    const { files, notRead, summary, overlay } = await look(r);
    expect(files).toEqual([]);
    expect(notRead).toEqual([{ path, reason: expect.stringMatching(reason) }]);
    expect(summary.skippedCount).toBe(1);
    expect(overlay.diff().notRead).toEqual(notRead);
  });

  it('a submodule on another commit, and one with edits inside', async () => {
    const r = repo();
    const lib = repo({ 'lib.ts': 'export const lib = 1;\n' });
    git(r.root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'vendor');
    git(r.root, 'commit', '-q', '-m', 'vendor');
    expect((await look(r)).notRead).toEqual([]);

    writeFileSync(join(r.root, 'vendor/lib.ts'), 'export const lib = 2;\n');
    expect(status(r)).toBe(' M vendor\n');
    const inside = [{ path: 'vendor', reason: expect.stringMatching(/^a submodule/) }];
    expect((await look(r)).notRead).toEqual(inside);

    git(join(r.root, 'vendor'), 'commit', '-qam', 'second');
    expect(status(r)).toBe(' M vendor\n');
    expect((await look(r)).notRead).toEqual(inside);
  });

  it('starts no program that a submodule names in its settings', async () => {
    const r = repo();
    const lib = repo({ 'a.txt': 'one\n', '.gitattributes': '*.txt filter=mark\n' });
    git(r.root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'vendor');
    git(r.root, 'commit', '-q', '-m', 'vendor');
    const mark = join(r.base, 'started');
    const program = join(r.base, 'program.sh');
    writeFileSync(program, `#!/bin/sh\n: > '${mark}'\nexec cat\n`);
    chmodSync(program, 0o755);
    git(join(r.root, 'vendor'), 'config', 'filter.mark.clean', program);
    writeFileSync(join(r.root, 'vendor/a.txt'), 'two\n');
    status(r);
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    expect((await look(r)).notRead).toMatchObject([{ path: 'vendor' }]);
    expect(existsSync(mark)).toBe(false);
  });

  it('a name that is not UTF-8, as git writes it', async () => {
    if (process.platform === 'darwin') return;
    const r = repo();
    writeFileSync(
      Buffer.concat([Buffer.from(`${r.root}/caf`), Buffer.from([0xe9]), Buffer.from('.ts')]),
      'x\n',
    );
    expect(status(r)).toContain('"caf\\351.ts"');
    expect((await look(r)).notRead).toEqual([
      { path: '"caf\\351.ts"', reason: 'its name is not UTF-8 text' },
    ]);
  });

  it('names a control character in a path the way git does', async () => {
    const r = repo();
    r.write('src/a\u001b[2J.ts', 'x\n');
    const { notRead } = await look(r);
    expect(notRead).toMatchObject([{ path: '"src/a\\033[2J.ts"' }]);
  });

  it('says once how many more there are', async () => {
    const r = repo();
    for (let n = 0; n < 130; n++) r.write(`src/private/f${n}.ts`, 'x\n');
    const { notRead, summary } = await look(r);
    expect(notRead).toHaveLength(100);
    expect(notRead.at(-1)?.reason).toContain('(and 30 more)');
    expect(summary.skippedCount).toBe(130);
  });
});

describe('when git status could not be read', () => {
  const fakeGit = (r: Repo, body: string): string => {
    const path = join(r.base, 'git');
    writeFileSync(
      path,
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = status ] && s=1; [ "$a" = -uall ] && u=1; done\n${body}\nexec git "$@"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  };

  it('the edits are not known, which is not the same as none', async () => {
    const r = repo();
    r.write('src/a.ts', 'export const a = 2;\n');
    const { files, notRead, overlay } = await look(r, { git: fakeGit(r, '[ "$s" ] && exit 1') });
    expect(files).toEqual([]);
    expect(notRead).toEqual([{ path: null, reason: expect.stringMatching(/not known/) }]);
    expect(overlay.diff().notRead).toEqual(notRead);
  });

  it('says so when the filters cannot all be switched off', async () => {
    const r = repo();
    const many = Array.from({ length: 1_000 }, (_, n) => `[filter "f${n}"]\n\tclean = cat`);
    writeFileSync(
      join(r.root, '.git/config'),
      `${readFileSync(join(r.root, '.git/config'), 'utf8')}\n${many.join('\n')}\n`,
    );
    expect((await look(r)).notRead).toMatchObject([{ path: null }]);
  });

  it('says so when the branch moved to another commit', async () => {
    const r = repo();
    const { overlay } = await look(r);
    r.write('src/a.ts', 'export const a = 2;\n');
    git(r.root, 'commit', '-qam', 'second');
    expect(overlay.refresh(true).notRead).toEqual([
      { path: null, reason: expect.stringMatching(/another commit/) },
    ]);
    expect((await overlay.refreshAsync(true)).notRead).toHaveLength(1);
  });

  it('still reads the changed files when the search for new ones takes too long', async () => {
    const r = repo();
    r.write('src/a.ts', 'export const a = 2;\n');
    const { files, notRead } = await look(r, {
      git: fakeGit(r, '[ "$s" ] && [ "$u" ] && exec sleep 5'),
      statusTimeoutMs: 700,
    });
    expect(files).toEqual(['src/a.ts']);
    expect(notRead).toEqual([{ path: null, reason: expect.stringMatching(/new files/) }]);
  });
});

describe('the settings of the person count', () => {
  it('leaves out what their own ignore file names', async () => {
    const r = repo();
    r.write('notes/dana.ts', '// raise for dana: 12 percent\n');
    r.write('src/b.ts', 'export const b = 1;\n');
    expect((await look(r)).files).toEqual(['notes/dana.ts', 'src/b.ts']);

    own('.config/git/ignore', 'notes/\n');
    expect(status(r)).toBe('?? src/b.ts\n');
    expect(await look(r)).toMatchObject({ files: ['src/b.ts'], notRead: [] });

    own('.config/git/ignore', '');
    own('.gitconfig', '[core]\n\texcludesFile = ~/more-settings\n');
    own('more-settings', 'notes/\n');
    expect(status(r)).toBe('?? src/b.ts\n');
    expect(await look(r)).toMatchObject({ files: ['src/b.ts'], notRead: [] });
  });

  it('finds that file also where they moved the folder of their settings', async () => {
    const r = repo();
    r.write('notes/dana.ts', 'x\n');
    r.write('src/b.ts', 'export const b = 1;\n');
    vi.stubEnv('XDG_CONFIG_HOME', join(r.base, 'moved'));
    mkdirSync(join(r.base, 'moved/git'), { recursive: true });
    writeFileSync(join(r.base, 'moved/git/ignore'), 'notes/\n');
    expect(await look(r)).toMatchObject({ files: ['src/b.ts'], notRead: [] });
  });

  it('lists no new file when they asked git not to', async () => {
    const r = repo();
    r.write('notes/dana.ts', 'x\n');
    r.write('src/a.ts', 'export const a = 2;\n');
    own('.gitconfig', '[status]\n\tshowUntrackedFiles = no\n');
    expect(status(r)).toBe(' M src/a.ts\n');
    expect(await look(r)).toMatchObject({ files: ['src/a.ts'], notRead: [] });
  });

  it('knows their line ends', async () => {
    const r = repo();
    own('.gitconfig', '[core]\n\tautocrlf = true\n');
    const clone = join(r.base, 'clone');
    git(r.base, 'clone', '-q', r.root, clone);
    expect(readFileSync(join(clone, 'src/a.ts'), 'utf8')).toContain('\r\n');
    const c = { ...r, root: clone };
    const at = Date.now() / 1000 - 3_600;
    utimesSync(join(clone, 'src/a.ts'), at, at);
    expect(status(c)).toBe('');
    expect(await look(c)).toMatchObject({ files: [], notRead: [] });

    writeFileSync(join(clone, 'src/a.ts'), 'export const a = 2;\r\n');
    const { files, summary } = await look(c);
    expect(files).toEqual(['src/a.ts']);
    expect(summary).toMatchObject({ totalAdded: 1, totalRemoved: 1 });
  });

  it('opens a repository whose settings include a file under the home folder', async () => {
    const r = repo();
    git(r.root, 'config', 'include.path', '~/more-settings');
    r.write('src/a.ts', 'export const a = 2;\n');
    r.write('notes/dana.ts', 'x\n');
    expect(checkRepoRoot(r.root)).toBe('ok');
    expect((await look(r)).files).toEqual(['notes/dana.ts', 'src/a.ts']);
    own('more-settings', '[status]\n\tshowUntrackedFiles = no\n');
    expect(status(r)).toBe(' M src/a.ts\n');
    expect((await look(r)).files).toEqual(['src/a.ts']);
  });

  it('starts no program that their settings name either', async () => {
    const r = repo({ '.gitattributes': '*.ts filter=mark\n' });
    const mark = join(r.base, 'started');
    const program = join(r.base, 'program.sh');
    writeFileSync(program, `#!/bin/sh\n: > '${mark}'\nexec cat\n`);
    chmodSync(program, 0o755);
    own('.gitconfig', `[filter "mark"]\n\tclean = ${program}\n`);
    r.write('src/a.ts', 'export const a = 2;\n');
    status(r);
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    expect((await look(r)).files).toEqual(['src/a.ts']);
    expect(existsSync(mark)).toBe(false);
  });
});

describe('a file that git keeps in another form', () => {
  const pointer = (content: string): string =>
    `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(content).digest('hex')}\nsize ${Buffer.byteLength(content)}\n`;

  /** A filter that keeps a pointer in git and the content on disk, as Git LFS does. */
  function withFilter(name: string, stored: (content: string) => string): Repo {
    const content = 'a long list of numbers\n';
    const r = repo();
    const clean = join(r.base, 'clean.sh');
    const store = join(r.base, 'stored');
    writeFileSync(store, stored(content));
    writeFileSync(clean, `#!/bin/sh\ncat > /dev/null\nexec cat '${store}'\n`);
    chmodSync(clean, 0o755);
    own('.gitconfig', `[filter "${name}"]\n\tclean = ${clean}\n\trequired = true\n`);
    r.write('.gitattributes', `data/*.json filter=${name}\n`);
    r.write('data/list.json', content);
    git(r.root, 'add', '-A');
    git(r.root, 'commit', '-q', '-m', 'data');
    expect(git(r.root, 'show', 'HEAD:data/list.json')).toBe(stored(content));
    return r;
  }

  it('is no edit when a Git LFS file was only written again', async () => {
    const r = withFilter('lfs', pointer);
    r.touch('data/list.json');
    expect(status(r)).toBe('');
    expect(await look(r)).toMatchObject({ files: [], notRead: [] });
  });

  it('names a Git LFS file whose content is another one', async () => {
    const r = withFilter('lfs', pointer);
    r.write('data/list.json', 'other numbers\n');
    expect(await look(r)).toMatchObject({
      files: [],
      notRead: [{ path: 'data/list.json', reason: expect.stringMatching(/Git LFS/) }],
    });
  });

  it('says that it does not know with any other filter', async () => {
    const r = withFilter('shorten', () => 'short\n');
    r.touch('data/list.json');
    expect(status(r)).toBe('');
    const { files, notRead } = await look(r);
    expect(files).toEqual([]);
    expect(notRead).toEqual([
      { path: 'data/list.json', reason: expect.stringMatching(/filter.*may be unchanged/) },
    ]);
  });

  it('does not read what git keeps encrypted', async () => {
    const r = repo({ '.gitattributes': 'conf/* filter=git-crypt\n' });
    own('.gitconfig', '[filter "git-crypt"]\n\tclean = cat\n');
    r.write('conf/db.ts', 'export const place = "north";\n');
    expect(await look(r)).toMatchObject({
      files: [],
      notRead: [{ path: 'conf/db.ts', reason: expect.stringMatching(/encrypted/) }],
    });
  });
});

describe('a file that was not changed', () => {
  it('is not counted as changed when only git was told to forget it', async () => {
    const r = repo({ 'src/b.ts': 'export const b = 1;\n' });
    git(r.root, 'rm', '-q', '--cached', 'src/a.ts');
    expect(await look(r)).toMatchObject({
      files: [],
      notRead: [{ path: 'src/a.ts', reason: expect.stringMatching(/^removed from git/) }],
    });
    r.write('src/a.ts', 'export const a = 2;\n');
    expect((await look(r)).files).toEqual(['src/a.ts']);
  });
});
