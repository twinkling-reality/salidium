/** The stored copies of a repository: complete or built again, and not one for every commit. */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSnapshot, openSnapshot } from './snapshot.ts';

const REPO_ID = '0123456789abcdef';
let base: string;
let repoRoot: string;
let snapshotsRoot: string;

const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-C', repoRoot, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args],
    { stdio: 'ignore' },
  );
const commit = (text: string) => {
  writeFileSync(join(repoRoot, 'a.ts'), `export const a = '${text}';\n`);
  git('add', '-A');
  git('commit', '-q', '-m', text);
};
const build = (storage: 'files' | 'packed' = 'files') =>
  buildSnapshot({ repoRoot, snapshotsRoot, repoId: REPO_ID, storage });
const minutesAgo = (dir: string, minutes: number) => {
  if (!existsSync(dir)) return;
  const at = Date.now() / 1000 - minutes * 60;
  utimesSync(dir, at, at);
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'salidium-copies-'));
  repoRoot = join(base, 'repo');
  snapshotsRoot = join(base, 'snapshots');
  mkdirSync(repoRoot);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repoRoot, 'b.ts'), 'export const b = 1;\n');
  commit('one');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('the stored copy of a commit', () => {
  it.each(['files', 'packed'] as const)(
    'is built again when it lost something (%s)',
    async (storage) => {
      const first = await build(storage);
      expect((await build(storage)).reused).toBe(true);
      rmSync(join(first.dir, storage === 'files' ? 'files/b.ts' : 'blobs.pack'));
      const again = await build(storage);
      expect(again.reused).toBe(false);
      expect(openSnapshot(again.dir).read('b.ts')?.text).toBe('export const b = 1;\n');
    },
  );

  it('does not hand a gap on to the next commit', async () => {
    const first = await build();
    rmSync(join(first.dir, 'files/b.ts'));
    commit('two');
    expect(openSnapshot((await build()).dir).read('b.ts')?.text).toBe('export const b = 1;\n');
  });

  it.each(['files', 'packed'] as const)(
    'that was deleted while somebody reads it is not an empty repository (%s)',
    async (storage) => {
      const { dir } = await build(storage);
      const snapshot = openSnapshot(dir);
      rmSync(dir, { recursive: true });
      expect(() => snapshot.read('b.ts')).toThrow(/copy .* deleted/);
      expect(snapshot.read('never-listed.ts')).toBeNull();
    },
  );

  it('goes when three newer ones are there and nobody used it for half an hour', async () => {
    const dirs: string[] = [];
    for (const text of ['one', 'two', 'three', 'four', 'five', 'six']) {
      if (text !== 'one') commit(text);
      dirs.push((await build()).dir);
      for (const [i, dir] of dirs.entries()) minutesAgo(dir, 60 * (dirs.length - i));
    }
    // One of an older commit is asked for again, so it is in use.
    await buildSnapshot({
      repoRoot,
      snapshotsRoot,
      repoId: REPO_ID,
      commit: (dirs[3] as string).split('/').pop() as string,
    });
    commit('seven');
    const last = (await build()).dir;
    const left = readdirSync(join(snapshotsRoot, REPO_ID)).filter((name) =>
      /^[0-9a-f]{40}$/.test(name),
    );
    expect(left.sort()).toEqual(
      [dirs[3], dirs[5], last].map((d) => (d as string).split('/').pop()).sort(),
    );
  });
});
