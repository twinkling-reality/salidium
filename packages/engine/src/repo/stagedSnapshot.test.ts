import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildSnapshot, buildStagedSnapshot, type OpenSnapshot, openSnapshot } from './snapshot.ts';

let base: string;
let repo: string;
let head: OpenSnapshot;

const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=Dev', '-c', 'user.email=d@e.co', ...args], {
    encoding: 'utf8',
  });
const write = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const staged = (indexFile = join(repo, '.git', 'index')) =>
  buildStagedSnapshot({ repoRoot: repo, referenceSnapshot: head, indexFile });

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-staged-')));
  repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  write('src/a.ts', 'export const a = 1;\n');
  write('src/gone.ts', 'export const gone = 1;\n');
  write('src/same.ts', 'export const same = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  const built = await buildSnapshot({
    repoRoot: repo,
    snapshotsRoot: join(base, 'snapshots'),
    repoId: '0123456789abcdef',
  });
  head = openSnapshot(built.dir);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** Every file below `.git` with its size and time. */
function gitFolder(): string[] {
  return readdirSync(join(repo, '.git'), { recursive: true, encoding: 'utf8' })
    .map((name) => {
      const { size, mtimeMs } = statSync(join(repo, '.git', name));
      return `${name} ${size} ${mtimeMs}`;
    })
    .sort();
}

it('holds what is staged, and nothing of what is only in the folder', async () => {
  write('src/a.ts', 'export const a = 2;\n');
  write('src/new.ts', 'export const fresh = 1;\n');
  git('add', '.');
  git('rm', '-q', 'src/gone.ts');
  write('src/a.ts', 'export const a = 3;\n');
  write('src/untracked.ts', 'export const untracked = 1;\n');
  // `git add -N` names a file for later. It is no part of the commit.
  git('add', '-N', 'src/untracked.ts');
  const before = gitFolder();

  const snapshot = await staged();
  expect(snapshot?.read('src/a.ts')?.text).toBe('export const a = 2;\n');
  expect(snapshot?.manifest.files.map((f) => f.path)).toEqual([
    'src/a.ts',
    'src/new.ts',
    'src/same.ts',
  ]);
  expect(snapshot?.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(snapshot?.commit).not.toBe(head.commit);
  expect(gitFolder()).toEqual(before);
});

it('is the snapshot of HEAD when nothing is staged', async () => {
  write('src/a.ts', 'export const a = 3;\n');
  expect(await staged()).toBe(head);
});

it('reads the index that git makes for `git commit -a`', async () => {
  write('src/a.ts', 'export const a = 4;\n');
  const other = join(base, 'index.lock');
  writeFileSync(other, readFileSync(join(repo, '.git', 'index')));
  execFileSync('git', ['-C', repo, 'add', '-u'], {
    env: { ...process.env, GIT_INDEX_FILE: other },
  });
  expect(await staged()).toBe(head);
  expect((await staged(other))?.read('src/a.ts')?.text).toBe('export const a = 4;\n');
});

it('starts no program that the repository names', async () => {
  const ran = join(base, 'ran');
  const program = `touch '${ran}'; cat`;
  git('config', 'filter.x.clean', program);
  git('config', 'filter.x.smudge', program);
  git('config', 'diff.x.textconv', program);
  git('config', 'diff.external', program);
  git('config', 'core.fsmonitor', program);
  write('.gitattributes', '*.ts filter=x diff=x\n');
  write('src/a.ts', 'export const a = 5;\n');
  git('add', '.');
  rmSync(ran);
  expect((await staged())?.read('src/a.ts')?.text).toBe('export const a = 5;\n');
  expect(existsSync(ran)).toBe(false);
});

it('gives nothing when more is staged than it reads at once', async () => {
  for (let i = 0; i <= 2_000; i++) write(`many/${i}.txt`, `${i}\n`);
  git('add', '.');
  expect(await staged()).toBeNull();
});

it('gives nothing when the index cannot be read', async () => {
  const broken = join(base, 'broken');
  writeFileSync(broken, 'not an index');
  expect(await staged(broken)).toBeNull();
});
