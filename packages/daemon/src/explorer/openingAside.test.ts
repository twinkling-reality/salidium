import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SymbolIndex } from '@salidium/engine';
import { afterEach, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import * as aside from './indexAside.ts';

let root = '';
let daemon: DaemonHandle | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await daemon?.stop();
  daemon = null;
  rmSync(root, { recursive: true, force: true });
});

async function again() {
  await daemon?.stop();
  daemon = await startDaemon({
    home: join(root, 'home'),
    userHome: root,
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    historyWarmup: false,
  });
}

async function ask(path: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${daemon?.port}/api/explorer/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${daemon?.token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** A repository with one function, and a daemon that does not know it yet. */
async function start() {
  root = mkdtempSync(join(tmpdir(), 'salidium-aside-'));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'src/pay.ts'), 'export function total(a: number) {\n  return a;\n}\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  await again();
  return { repo, post: ask };
}

it('makes the index of a project on another thread, so that the service keeps answering', async () => {
  const { repo, post } = await start();
  const here = vi.spyOn(SymbolIndex, 'build');
  const opened = await post('repos/register', { path: repo });
  expect(opened.status).toBe(200);
  expect(here).not.toHaveBeenCalled();
  const { repoId } = opened.body.repo as { repoId: string };
  const impact = await post('graph/impact', { repoId, symbol: 'total' });
  expect(impact.status).toBe(200);

  // An edit is read on top of it.
  writeFileSync(join(repo, 'src/fee.ts'), 'export const FEE = 1;\n');
  const review = await post('review/change', { repoId });
  expect(JSON.stringify(review.body)).toContain('src/fee.ts');
  const fee = await post('search', { repoId, query: 'FEE' });
  expect(JSON.stringify(fee.body)).toContain('src/fee.ts');
  expect(here).not.toHaveBeenCalled();
  rmSync(join(repo, 'src/fee.ts'));
  await post('review/change', { repoId });
  expect(JSON.stringify((await post('search', { repoId, query: 'FEE' })).body)).not.toContain(
    'src/fee.ts',
  );
});

it('opens a project once when several requests ask for it at the same time', async () => {
  const { repo, post } = await start();
  const opened = await post('repos/register', { path: repo });
  const { repoId } = opened.body.repo as { repoId: string };
  await again();
  const copies = vi.spyOn(aside, 'indexMadeAside');
  const answers = await Promise.all(
    ['graph/overview', 'graph/overview', 'review/change'].map((path) => ask(path, { repoId })),
  );
  expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
  expect(copies).toHaveBeenCalledTimes(1);
});

it('keeps the zone of a registration that comes while the project is being opened', async () => {
  const { repo, post } = await start();
  const real = aside.indexMadeAside;
  let letFirstGoOn = () => {};
  const held = new Promise<void>((resolve) => {
    letFirstGoOn = resolve;
  });
  const opening = vi.spyOn(aside, 'indexMadeAside').mockImplementationOnce(async (...job) => {
    await held;
    return real(...job);
  });
  const first = post('repos/register', { path: repo });
  await vi.waitFor(() => expect(opening).toHaveBeenCalledTimes(1));
  const last = post('repos/register', { path: repo, trustZone: 'client:alpha' });
  // The second one is written down before it waits for the opening that runs.
  await vi.waitFor(() =>
    expect(readFileSync(join(root, 'home/engine/explorer-repos.json'), 'utf8')).toContain(
      'client:alpha',
    ),
  );
  letFirstGoOn();
  expect((await first).status).toBe(200);
  const { status, body } = await last;
  expect(status).toBe(200);
  const { repoId } = body.repo as { repoId: string };
  const drift = await ask(`drift?repoId=${repoId}&trustZone=client:alpha`);
  expect(drift.status).toBe(200);
});

it('shows an edit that something else in the service read before', async () => {
  const { repo, post } = await start();
  const opened = await post('repos/register', { path: repo });
  const { repoId } = opened.body.repo as { repoId: string };
  const found = async (query: string) =>
    JSON.stringify((await post('search', { repoId, query })).body);
  expect(await found('total')).toContain('src/pay.ts');

  writeFileSync(join(repo, 'src/fee.ts'), 'export const FEE = 1;\n');
  // Longer than an answer of git counts as new, so that the next look at a file asks again.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await post('graph/impact', { repoId, symbol: 'total' });
  await post('review/change', { repoId });
  expect(await found('FEE')).toContain('src/fee.ts');
});
