import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderId } from '@salidium/engine';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runExploreCommand } from './engineCli.ts';

const { opened, token } = vi.hoisted(() => ({ opened: [] as string[], token: 'a'.repeat(64) }));
vi.mock('./shared.ts', async (original) => ({
  ...(await original<typeof import('./shared.ts')>()),
  ensureDaemon: async () => ({ pid: 1, port: 47822, token }),
  openBrowser: (url: string) => opened.push(url),
}));

let folder: string;
let printed = '';

beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-explore-')));
  opened.length = 0;
  printed = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    printed += text;
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

it('opens the Explorer signed in, and prints the address without the token', async () => {
  expect(await runExploreCommand(['explore', '--open'], { cwd: folder })).toBe(0);
  expect(opened).toEqual([`http://127.0.0.1:47822/#/explore&token=${token}`]);
  expect(printed).toBe('Opened Salidium Explorer at http://127.0.0.1:47822/#/explore\n');
});

it('opens it at the repository that the command was called in, or that it names', async () => {
  const repository = join(folder, 'shop');
  const inside = join(repository, 'src');
  mkdirSync(inside, { recursive: true });
  execFileSync('git', ['init', '-q', repository]);
  const address = `http://127.0.0.1:47822/#/explore?repoId=${folderId(repository)}`;
  await runExploreCommand(['explore', '--open'], { cwd: inside });
  await runExploreCommand(['explore', 'shop', '--open'], { cwd: folder });
  expect(opened).toEqual([`${address}&token=${token}`, `${address}&token=${token}`]);
  expect(printed).toBe(`Opened Salidium Explorer at ${address}\n`.repeat(2));
});

it('suppresses opening a browser when --no-open or --json is passed alongside --open', async () => {
  const repository = join(folder, 'shop');
  mkdirSync(repository, { recursive: true });
  execFileSync('git', ['init', '-q', repository]);
  writeFileSync(join(repository, 'index.ts'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['-C', repository, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repository, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', ['-C', repository, 'commit', '-q', '-m', 'init']);

  const home = join(folder, 'home');
  mkdirSync(home, { recursive: true });
  expect(
    await runExploreCommand(['explore', repository, '--open', '--no-open'], {
      cwd: folder,
      home,
      noOpen: true,
    }),
  ).toBe(0);
  expect(opened).toEqual([]);
  expect(printed).not.toContain('Opened Salidium Explorer');

  printed = '';
  expect(
    await runExploreCommand(['explore', repository, '--open', '--json'], {
      cwd: folder,
      home,
      json: true,
    }),
  ).toBe(0);
  expect(opened).toEqual([]);
  expect(printed).not.toContain('Opened Salidium Explorer');
  expect(() => JSON.parse(printed)).not.toThrow();
});
