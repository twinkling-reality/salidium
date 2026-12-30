/** The Explorer keeps a repository in memory. It has to notice what happened to it since. */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SymbolIndex } from '@salidium/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCheckedOutCommit } from '../projectMap/head.ts';
import { createExplorerRoutes } from './routes.ts';

const built = vi.hoisted(() => ({
  commits: [] as string[],
  started: 0,
  hold: undefined as Promise<void> | undefined,
}));
vi.mock('@salidium/engine', async (original) => {
  const engine = await original<typeof import('@salidium/engine')>();
  return {
    ...engine,
    buildSnapshot: async (...args: Parameters<typeof engine.buildSnapshot>) => {
      built.started++;
      await built.hold;
      const one = await engine.buildSnapshot(...args);
      built.commits.push(one.commit);
      return one;
    },
  };
});

const ends: Array<() => void> = [];
afterEach(() => {
  for (const end of ends.splice(0).reverse()) end();
  built.commits = [];
  built.started = 0;
  built.hold = undefined;
});

interface Answer {
  error?: string;
  repo?: { repoId: string; commit: string; dirty: boolean };
  review?: {
    dirty: boolean;
    changedFiles: { path: string }[];
    notRead: { path: string | null; reason: string }[];
  };
}

async function explorer(files: Record<string, string>) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-head-')));
  ends.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'made-up');
  const home = join(base, 'home');
  mkdirSync(home);
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args],
      { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  const write = (path: string, text: string | Buffer): void => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  mkdirSync(root);
  git('init', '-q', '-b', 'main');
  for (const [path, text] of Object.entries(files)) write(path, text);
  const commit = (): string => {
    git('add', '-A');
    git('commit', '-q', '-m', 'step');
    return git('rev-parse', 'HEAD');
  };
  const first = commit();

  const routes = createExplorerRoutes({
    home,
    catalogHome: home,
    autoPrecise: false,
    watchDebounceMs: 20,
  });
  const server: Server = createServer((req, res) => {
    void routes.handle(req, res, new URL(req.url ?? '/', 'http://localhost'));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/explorer`;
  ends.push(() => {
    routes.close();
    server.closeAllConnections();
    server.close();
  });
  const post = async (path: string, body: object): Promise<Answer> =>
    (await fetch(`${at}/${path}`, { method: 'POST', body: JSON.stringify(body) })).json();
  const repoId = (await post('repos/register', { path: root })).repo?.repoId ?? '';
  const ask = (path: string, more: object = {}) => post(path, { repoId, ...more });
  return { base, root, home, git, write, commit, first, at, ask, repoId, routes };
}

const A = 'export function a() {\n  return 1;\n}\n';
const B = 'export function b() {\n  return 2;\n}\n';

describe('a commit while the Explorer has the repository open', () => {
  it('is seen by the next request of any kind', async () => {
    const x = await explorer({ 'src/a.ts': A });
    x.write('src/b.ts', B);
    expect((await x.ask('review/change')).review?.changedFiles).toHaveLength(1);

    const second = x.commit();
    expect(await x.ask('graph/overview')).toMatchObject({ repo: { commit: second, dirty: false } });
    expect((await x.ask('review/change')).review).toMatchObject({
      dirty: false,
      changedFiles: [],
      notRead: [],
    });
    expect(JSON.stringify(await x.ask('graph/trace', { symbol: 'b' }))).toContain('src/b.ts');

    x.git('reset', '-q', '--hard', x.first);
    expect(await x.ask('graph/overview')).toMatchObject({ repo: { commit: x.first } });
    expect(JSON.stringify(await x.ask('graph/trace', { symbol: 'b' }))).not.toContain('src/b.ts');
  });

  it('is read once, however many ask at the same time', async () => {
    const x = await explorer({ 'src/a.ts': A });
    x.write('src/b.ts', B);
    const second = x.commit();
    built.commits = [];
    const answers = await Promise.all(
      ['graph/overview', 'review/change', 'graph/overview', 'diagnostics/repo'].map((path) =>
        x.ask(path),
      ),
    );
    for (const answer of answers) expect(answer).toMatchObject({ repo: { commit: second } });
    expect(built.commits).toEqual([second]);
    for (let n = 0; n < 5; n++) await x.ask('graph/overview');
    expect(built.commits).toEqual([second]);
  });

  it('is read from the files of git, also in a linked worktree', async () => {
    const { root, base, git, write, commit, first } = await explorer({ 'src/a.ts': A });
    expect(await readCheckedOutCommit(root)).toBe(first);
    git('worktree', 'add', '-q', '-b', 'side', join(base, 'side'));
    write('src/b.ts', B);
    const second = commit();
    expect(await readCheckedOutCommit(root)).toBe(second);
    expect(await readCheckedOutCommit(join(base, 'side'))).toBe(first);
    git('pack-refs', '--all');
    expect(await readCheckedOutCommit(root)).toBe(second);
    expect(await readCheckedOutCommit(join(base, 'side'))).toBe(first);
    git('checkout', '-q', '--detach', first);
    expect(await readCheckedOutCommit(root)).toBe(first);
    expect(await readCheckedOutCommit(base)).toBeNull();
  });

  it('is asked of git when a branch is only another name for one', async () => {
    const { root, git, write, commit, ask } = await explorer({ 'src/a.ts': A });
    git('branch', 'alias');
    git('pack-refs', '--all');
    git('symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
    git('symbolic-ref', 'HEAD', 'refs/heads/alias');
    write('src/b.ts', B);
    const second = commit();
    expect(await readCheckedOutCommit(root)).toBeNull();
    built.commits = [];
    for (let n = 0; n < 3; n++)
      expect(await ask('graph/overview')).toMatchObject({ repo: { commit: second } });
    expect(built.commits).toEqual([second]);
  });

  it('is told to an open page that asks nothing', async () => {
    const x = await explorer({ 'src/a.ts': A });
    x.write('src/b.ts', B);
    const page = new AbortController();
    ends.push(() => page.abort());
    const events = await fetch(`${x.at}/events?repoId=${x.repoId}`, { signal: page.signal });
    const reader = (events.body as ReadableStream<Uint8Array>).getReader();
    const second = x.commit();
    let text = '';
    while (!text.includes(second)) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toMatch(/event: working-tree-changed\ndata: .*"dirty":false/);
    expect(text).toContain(second);
  }, 15_000);
});

describe('a stored copy that was deleted', () => {
  it('is made again, as a whole and when only one file of it is gone', async () => {
    const x = await explorer({ 'src/a.ts': A, 'src/b.ts': B });
    const copies = join(x.home, 'engine/snapshots');
    rmSync(copies, { recursive: true, force: true });
    expect(await x.ask('graph/overview')).toMatchObject({ repo: { commit: x.first } });
    expect(built.commits).toEqual([x.first, x.first]);

    for (const name of readdirSync(copies, { recursive: true, encoding: 'utf8' }))
      if (/src\/b\.ts$|blobs\./.test(name)) rmSync(join(copies, name));
    const loc = { path: 'src/b.ts', startLine: 1, endLine: 3 };
    await x.ask('context/pack', { locs: [loc] });
    expect(JSON.stringify(await x.ask('context/pack', { locs: [loc] }))).toContain('return 2');
  });
});

describe('a copy that a person deletes', () => {
  it('does not come back because a file changed while a page is open', async () => {
    const x = await explorer({ 'src/a.ts': A });
    const page = new AbortController();
    ends.push(() => page.abort());
    await fetch(`${x.at}/events?repoId=${x.repoId}`, { signal: page.signal });
    const copies = join(x.home, 'engine/snapshots');
    rmSync(copies, { recursive: true, force: true });
    const before = built.started;
    x.write('src/a.ts', B);
    x.commit();
    // Longer than the wait for changed files and the look at HEAD together.
    await new Promise((done) => setTimeout(done, 2_600));
    expect(built.started).toBe(before);
    expect(existsSync(copies)).toBe(false);
    expect(await x.ask('graph/overview')).toMatchObject({ repo: { dirty: false } });
  }, 15_000);

  it('is deleted after a repository that is just being opened', async () => {
    const x = await explorer({ 'src/a.ts': A });
    x.routes.dropAll();
    let go = (): void => {};
    built.hold = new Promise<void>((done) => {
      go = done;
    });
    const before = built.started;
    const opened = x.ask('graph/overview');
    await vi.waitFor(() => expect(built.started).toBe(before + 1));
    let settled = false;
    const settle = x.routes.settle().then(() => {
      settled = true;
    });
    await new Promise((done) => setTimeout(done, 50));
    expect(settled).toBe(false);
    go();
    await settle;
    expect(built.commits).toHaveLength(2);
    await opened;
  });
});

describe('an edit that was not read', () => {
  it('is in the answer, and the folder is not clean', async () => {
    const x = await explorer({ 'src/a.ts': A });
    x.write('src/a.ts', Buffer.from('export const a = 1; // caf\xe9\n', 'latin1'));
    expect(await x.ask('review/change')).toMatchObject({
      repo: { dirty: true },
      review: {
        dirty: true,
        changedFiles: [],
        notRead: [{ path: 'src/a.ts', reason: 'not UTF-8 text' }],
      },
    });
  });
});

describe('an index of names that ran out of time', () => {
  it('is told on the page, and the users that were not followed are named', async () => {
    const x = await explorer({
      'src/a.ts': 'export function a() {}\n',
      'src/b.ts': "import { a } from './a.ts';\nexport const b = () => a();\n",
    });
    // A commit, so that the next request lays the edit over a new index.
    x.write('src/c.ts', '');
    x.commit();
    x.write('src/a.ts', 'export function a() {\n  return 2;\n}\n');
    const lay = SymbolIndex.prototype.withWorkingTreeOverlay;
    const cut = vi
      .spyOn(SymbolIndex.prototype, 'withWorkingTreeOverlay')
      .mockImplementation(function (this: SymbolIndex, overlay, options) {
        return lay.call(this, overlay, { ...options, deadlineMs: -1 });
      });
    ends.push(() => cut.mockRestore());
    const note = expect.stringMatching(/ran out of time/);
    expect(await x.ask('graph/overview')).toMatchObject({ repo: { preciseNotes: [note] } });
    expect(await x.ask('context/pack', { query: 'a' })).toMatchObject({ indexNotes: [note] });
    expect(await x.ask('review/change')).toMatchObject({
      review: {
        notRead: [{ path: 'src/b.ts', reason: expect.stringMatching(/^the time ran out/) }],
      },
    });
  });
});

describe('an edit that the list of repositories noticed first', () => {
  const found = async (x: Awaited<ReturnType<typeof explorer>>, name: string) => {
    const said = await fetch(`${x.at}/search?repoId=${x.repoId}&q=${name}`);
    return JSON.stringify(((await said.json()) as { hits: unknown[] }).hits).includes(name);
  };

  it('is in the index of the next answer', async () => {
    const x = await explorer({ 'src/a.ts': A });
    x.write('src/a.ts', `${A}export function addedLater() {\n  return a();\n}\n`);
    // Longer than an answer about the edits is used again.
    await new Promise((done) => setTimeout(done, 400));
    expect(await (await fetch(`${x.at}/repos`)).json()).toMatchObject({ repos: [{ dirty: true }] });
    expect(await found(x, 'addedLater')).toBe(true);
    expect(await x.ask('graph/impact', { symbol: 'addedLater' })).not.toHaveProperty('error');
    x.write('src/a.ts', A);
    await new Promise((done) => setTimeout(done, 400));
    expect(await (await fetch(`${x.at}/repos`)).json()).toMatchObject({
      repos: [{ dirty: false }],
    });
    expect(await found(x, 'addedLater')).toBe(false);
  });
});

describe('a repository with more folders than are watched', () => {
  it('tells an open page of an edit in any of them', async () => {
    const folders = Array.from({ length: 140 }, (_, i) => `src/part${String(i).padStart(3, '0')}`);
    const x = await explorer(Object.fromEntries(folders.map((folder) => [`${folder}/a.ts`, A])));
    const page = new AbortController();
    ends.push(() => page.abort());
    const events = await fetch(`${x.at}/events?repoId=${x.repoId}`, { signal: page.signal });
    const reader = (events.body as ReadableStream<Uint8Array>).getReader();
    let text = '';
    const until = async (word: RegExp) => {
      while (!word.test(text)) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    };
    x.write(`${folders.at(-1)}/a.ts`, B);
    await until(/event: working-tree-changed\ndata: .*"dirty":true/);
    text = '';
    x.write(`${folders.at(-1)}/a.ts`, A);
    await until(/event: working-tree-changed\ndata: .*"dirty":false/);
  }, 20_000);
});
