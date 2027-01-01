/** Trust zones, the NDA lock and deletion, as the Explorer of a running Salidium has to keep them. */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { folderId, PortfolioCatalog, type RegisteredRepo } from '@salidium/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';

let base: string;
let home: string;
let engine: string;
let daemon: DaemonHandle | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-explorer-zones-')));
  home = join(base, '.salidium');
  engine = join(home, 'engine');
  for (const name of ['clients/quokka', 'clients/zebra', 'own/mine', 'open/lib']) repo(name);
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  rmSync(base, { recursive: true, force: true });
});

const at = (path: string): string => join(base, path);
const idOf = (path: string): string => folderId(at(path));

const git = (path: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', path, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args],
    { stdio: 'ignore' },
  );

function repo(path: string): void {
  const name = path.split('/').pop() as string;
  const files = {
    // The path too: the same text in the same second is the same commit, and so the same repository.
    'README.md': `# ${name}\n## ${name} merger billing plan\nMade in ${path}.\n`,
    [`src/${name}Router.ts`]: `export function route${name}(path: string): string {\n  return path;\n}\n`,
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at(path), file)), { recursive: true });
    writeFileSync(join(at(path), file), text);
  }
  git(at(path), 'init', '-q', '-b', 'main');
  git(at(path), 'add', '-A');
  git(at(path), 'commit', '-q', '-m', 'x');
}

async function start(): Promise<void> {
  daemon = await startDaemon({
    home,
    userHome: base,
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    historyWarmup: false,
    logLevel: 'silent',
  });
}

interface Answer {
  status: number;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: each route has its own answer.
  body: any;
}
async function ask(path: string, body?: Record<string, unknown>): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${daemon?.port}/api/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${daemon?.token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}
const register = (path: string, more: Record<string, unknown> = {}) =>
  ask('explorer/repos/register', { path: at(path), ...more });
const addFolder = (path: string, trustZone?: string, more: Record<string, unknown> = {}) =>
  ask('explorer/catalog/roots', { path: at(path), ...(trustZone ? { trustZone } : {}), ...more });
/** What the Compare panel asks for. */
const listFor = async (path: string, more: Record<string, string> = {}) => {
  const { body } = await ask(
    `explorer/catalog/repos?${new URLSearchParams({ repoId: idOf(path), ...more })}`,
  );
  return (body.repos as { displayName: string }[]).map((r) => r.displayName).sort();
};
const compare = (active: string, reference: string, more: Record<string, unknown> = {}) =>
  ask('explorer/catalog/compare', {
    repoId: idOf(active),
    referenceCatalogId: idOf(reference),
    ...more,
  });
const entries = (): RegisteredRepo[] =>
  JSON.parse(readFileSync(join(engine, 'explorer-repos.json'), 'utf8'));

describe('zones and locks in the Explorer', () => {
  beforeEach(start);

  it('a request can only narrow the zone and the lock that are stored', async () => {
    await register('clients/quokka', { trustZone: 'client:quokka' });
    await register('clients/zebra', { trustZone: 'client:zebra' });
    await addFolder('clients', 'oss-reference');
    await addFolder('open', 'oss-reference');
    expect(await listFor('clients/quokka')).toEqual(['lib', 'quokka']);
    expect(await listFor('clients/quokka', { trustZone: 'client:zebra' })).toEqual(['lib']);
    for (const more of [{}, { trustZone: 'client:zebra' }, { allowPersonal: true }]) {
      expect((await compare('clients/quokka', 'clients/zebra', more)).status).toBe(403);
    }
    expect((await compare('clients/quokka', 'open/lib')).status).toBe(200);
    expect((await compare('clients/quokka', 'open/lib', { ndaLock: true })).status).toBe(403);
    await register('clients/quokka', { ndaLock: true });
    const unlocked = await compare('clients/quokka', 'open/lib', { ndaLock: false });
    expect(unlocked.status).toBe(403);
    expect(unlocked.body.error).toMatch(/NDA lock/);
  });

  it('a locked repository is in no list, comparison or attachment of another one', async () => {
    await register('clients/quokka', { trustZone: 'oss-reference', ndaLock: true });
    await register('own/mine');
    await register('open/lib', { trustZone: 'oss-reference' });
    await addFolder('clients', 'oss-reference');
    expect(await listFor('own/mine', { allowPersonal: 'true' })).toEqual(['zebra']);
    expect((await compare('own/mine', 'clients/quokka', { allowPersonal: true })).status).toBe(403);
    const attach = (one: string, other: string) =>
      ask('explorer/graph/overview', { repoId: idOf(one), workspaceRepoIds: [idOf(other)] });
    expect((await attach('own/mine', 'clients/quokka')).status).toBe(403);
    expect((await attach('clients/quokka', 'open/lib')).status).toBe(403);
    expect((await attach('own/mine', 'open/lib')).status).toBe(200);
    // The person still sees it in the own list, with the lock.
    const { body } = await ask('explorer/repos');
    expect(body.repos).toContainEqual(
      expect.objectContaining({ repoId: idOf('clients/quokka'), ndaLock: true }),
    );
  });

  it('two clients see each other only when the person gave both the same name', async () => {
    await addFolder('clients', 'oss-reference');
    await addFolder('open', 'oss-reference');
    const quokka = await register('clients/quokka', { client: 'Quokka Ltd' });
    expect(quokka.body.repo.trustZone).toBe('client:quokka-ltd');
    await register('clients/zebra', { client: 'zebra' });
    const attach = (one: string, other: string) =>
      ask('explorer/graph/overview', { repoId: idOf(one), workspaceRepoIds: [idOf(other)] });
    for (const [mine, other] of [
      ['quokka', 'zebra'],
      ['zebra', 'quokka'],
    ] as const) {
      const from = `clients/${mine}`;
      expect(await listFor(from)).toEqual(['lib', mine]);
      const found = await ask('explorer/catalog/recall', { repoId: idOf(from), query: 'merger' });
      expect(found.text).not.toContain(other);
      expect((await compare(from, `clients/${other}`)).status).toBe(403);
      expect((await attach(from, `clients/${other}`)).status).toBe(403);
    }
    for (const client of ['', 'Müller', 'a/b', 'x'.repeat(64)]) {
      const refused = await register('own/mine', { client });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/name of a client.*letters a to z/);
    }
    expect(entries()).toHaveLength(2);
    await register('clients/zebra', { client: 'quokka ltd', widen: true });
    expect(await listFor('clients/zebra')).toEqual(['lib', 'quokka', 'zebra']);
    expect((await compare('clients/quokka', 'clients/zebra')).status).toBe(200);
  });

  it('two that share client:default keep it, and a name of its own separates one', async () => {
    await register('clients/quokka', { trustZone: 'client:default' });
    await register('clients/zebra', { trustZone: 'client:default' });
    await addFolder('clients', 'oss-reference');
    expect(await listFor('clients/quokka')).toEqual(['quokka', 'zebra']);
    expect((await register('clients/quokka', { client: 'quokka' })).status).toBe(409);
    await register('clients/quokka', { client: 'quokka', widen: true });
    expect(await listFor('clients/quokka')).toEqual(['quokka']);
    expect(await listFor('clients/zebra')).toEqual(['zebra']);
  });

  it('tells the zone in force before a repository is added, and a free name for its client', async () => {
    const zoneOf = async (path: string) =>
      (await ask('explorer/repos/zone', { path: at(path) })).body;
    expect(await zoneOf('clients/quokka')).toEqual({ zone: null, client: 'quokka' });
    await register('own/mine');
    expect(await zoneOf('own/mine')).toEqual({ zone: 'personal', client: 'mine' });
    await addFolder('clients/quokka', 'client:acme');
    expect(await zoneOf('clients/quokka/src')).toEqual({ zone: 'client:acme', client: 'acme' });
    // Another folder of the same name is not put with the first one.
    await register('clients/zebra', { client: 'quokka' });
    repo('other/quokka');
    expect(await zoneOf('other/quokka')).toEqual({ zone: null, client: 'other-quokka' });
    expect((await ask('explorer/repos/zone', { path: at('nowhere') })).status).toBe(400);
  });

  it('a repository without a commit is refused with the reason, and is not in the list then', async () => {
    mkdirSync(at('own/empty'));
    git(at('own/empty'), 'init', '-q', '-b', 'main');
    await register('own/mine');
    const refused = await register('own/empty');
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error).toMatch(/has no commit on its current branch yet/);
    expect(entries().map((entry) => entry.repoId)).toEqual([idOf('own/mine')]);
    // One that was in the list before stays there, with the lock that was asked for now.
    writeFileSync(at('own/mine/.git/HEAD'), 'ref: refs/heads/none\n');
    expect((await register('own/mine', { ndaLock: true })).status).toBeGreaterThanOrEqual(400);
    expect(entries()).toMatchObject([{ repoId: idOf('own/mine'), ndaLock: true }]);
  });

  it('says so when the catalog and the Explorer name two clients', async () => {
    await addFolder('clients/quokka', 'client:acme');
    const added = await register('clients/quokka', { trustZone: 'client:default' });
    const claimedBy = ['client:acme', 'client:default'];
    expect(added.body.repo.claimedBy).toEqual(claimedBy);
    expect(added.body.notes.join(' ')).toMatch(/hidden from both/);
    expect(added.body.notes.join(' ')).not.toMatch(/NDA lock/);
    expect((await ask('explorer/repos/zone', { path: at('clients/quokka') })).body).toEqual({
      zone: 'client:acme and client:default',
      client: 'acme',
    });
    const solved = await register('clients/quokka', { client: 'acme', widen: true });
    expect(solved.body.repo).toMatchObject({ trustZone: 'client:acme', ndaLock: false });
    expect(solved.body.repo.claimedBy).toBeUndefined();
  });

  it('a lock and a zone set in the catalog hold here too', async () => {
    await addFolder('clients/quokka', 'client:quokka', { ndaLock: true });
    await addFolder('clients/zebra', 'client:zebra');
    await register('clients/quokka');
    const added = await register('clients/zebra', { trustZone: 'oss-reference' });
    expect(added.body.repo).toMatchObject({ trustZone: 'client:zebra' });
    expect(added.body.notes.join(' ')).toMatch(/client:zebra.*--widen/);
    const { body } = await ask('explorer/repos');
    expect(body.repos).toContainEqual(
      expect.objectContaining({
        repoId: idOf('clients/quokka'),
        ndaLock: true,
        trustZone: 'client:quokka',
      }),
    );
    await addFolder('open', 'oss-reference');
    expect((await compare('clients/quokka', 'open/lib')).status).toBe(403);
    expect((await compare('clients/zebra', 'open/lib')).status).toBe(200);
  });

  it('a lock of the catalog also keeps findings out of the brief of a session', async () => {
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(at('own/mine'), file)), { recursive: true });
      writeFileSync(join(at('own/mine'), file), text);
    };
    const rule = {
      id: 'no-db',
      kind: 'layer-boundary',
      severity: 'must',
      fromPrefix: 'src/ui',
      forbiddenTargetPrefixes: ['src/db'],
      description: 'made up',
    };
    write('.salidium/invariants.json', JSON.stringify({ version: 1, rules: [rule] }));
    write('src/db/store.ts', 'export function readRow() { return 1; }\n');
    write('src/ui/panel.ts', 'export function panel() { return 1; }\n');
    git(at('own/mine'), 'add', '-A');
    git(at('own/mine'), 'commit', '-q', '-m', 'y');
    write(
      'src/ui/panel.ts',
      "import { readRow } from '../db/store.ts';\nexport function panel() { return readRow(); }\n",
    );
    const store = new SqliteStore(join(home, 'salidium.db'));
    const now = new Date().toISOString();
    store.upsertSession({
      id: 's1',
      provider: 'claude-code',
      providerSessionId: 'p1',
      cwd: at('own/mine'),
      repoRoot: at('own/mine'),
      title: 'made up',
      status: 'ended',
      startedAt: now,
      lastEventAt: now,
      counts: {
        turns: 0,
        toolCalls: 0,
        filesChanged: 0,
        linesAdded: 0,
        linesRemoved: 0,
        reviewOpen: 0,
        remaining: 0,
      },
      latestSeq: 1,
    });
    store.insertEvents([
      {
        seq: 1,
        id: 'e1',
        sessionId: 's1',
        ts: now,
        tsSource: 'provider',
        source: { channel: 'transcript', provider: 'claude-code' },
        kind: 'tool.completed',
        callId: 'c1',
        toolName: 'Edit',
        isError: false,
        result: {
          kind: 'fileChanges',
          changes: [
            {
              path: join(at('own/mine'), 'src/ui/panel.ts'),
              change: 'update',
              linesAdded: 1,
              linesRemoved: 1,
              applied: true,
            },
          ],
        },
      },
    ]);
    store.close();
    await register('own/mine');
    // The compiler works in the background and sets the review aside once.
    const brief = async () => {
      expect((await ask('explorer/sessions/s1/attribution')).status).toBe(200);
      return (await ask('sessions/s1/brief?draftSteering=1')).text;
    };
    await vi.waitFor(async () => expect(await brief()).toMatch(/Structural Impact/), 20_000);
    await addFolder('own', undefined, { ndaLock: true });
    expect(await brief()).not.toMatch(/Structural Impact/);
  });

  it('adding a repository again opens it only when the person says so a second time', async () => {
    await register('clients/quokka', { trustZone: 'client:quokka', ndaLock: true, label: 'One' });
    // Without a word about them, both stay.
    expect((await register('clients/quokka', { label: 'Two' })).body.repo).toMatchObject({
      displayName: 'Two',
      trustZone: 'client:quokka',
      ndaLock: true,
    });
    for (const more of [
      { trustZone: 'personal' },
      { trustZone: 'client:zebra' },
      { ndaLock: false },
    ]) {
      const refused = await register('clients/quokka', more);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/client:quokka|NDA lock/);
    }
    expect(entries()[0]).toMatchObject({ trustZone: 'client:quokka', ndaLock: true });
    const opened = await register('clients/quokka', {
      trustZone: 'oss-reference',
      ndaLock: false,
      widen: true,
    });
    expect(opened.body.repo).toMatchObject({ trustZone: 'oss-reference', ndaLock: false });
  });

  it('a folder without a zone is personal, not open to every client', async () => {
    const { body } = await addFolder('clients/quokka');
    expect(body.report.trustZone).toBe('personal');
    expect((await ask('explorer/catalog/repos?trustZone=client:zebra')).body.repos).toEqual([]);
  });

  it('a damaged list shows nothing, and is not written over', async () => {
    await register('clients/quokka', { ndaLock: true });
    writeFileSync(join(engine, 'explorer-repos.json'), '[{"repoId"');
    for (const answer of [
      await ask('explorer/repos'),
      await register('own/mine'),
      await ask('explorer/catalog/repos'),
    ]) {
      expect(answer.status).toBe(500);
      expect(answer.body.error).toMatch(/explorer-repos\.json/);
    }
    expect(readFileSync(join(engine, 'explorer-repos.json'), 'utf8')).toBe('[{"repoId"');
  });
});

/** Every file below the Salidium folder that holds one of these words. */
function filesWith(...words: string[]): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const bytes = readFileSync(path);
        if (words.some((word) => bytes.includes(word))) found.push(path.slice(home.length + 1));
      }
    }
  };
  walk(home);
  return found;
}

describe('deleting while the Explorer runs', () => {
  beforeEach(async () => {
    await start();
    await register('clients/quokka', { trustZone: 'client:quokka' });
    await register('own/mine');
  });
  const pack = (path: string) =>
    ask('explorer/context/pack', {
      repoId: idOf(path),
      locs: [{ path: `src/${path.split('/').pop()}Router.ts`, startLine: 1, endLine: 2 }],
    });
  const forget = (scope: Record<string, unknown>) =>
    ask('operations/storage/delete', { scope: { ...scope } });

  it('one project: its copies, its entry and its text are gone, and it is not answered for', async () => {
    await ask('explorer/drift', { repoId: idOf('clients/quokka'), record: true });
    expect((await pack('clients/quokka')).text).toMatch(/quokkaRouter/);
    const { body } = await forget({ kind: 'project', project: at('clients/quokka') });
    expect(body.notes.join(' ')).toMatch(/zone client:quokka/);
    expect((await pack('clients/quokka')).status).toBe(404);
    expect((await pack('own/mine')).text).toMatch(/mineRouter/);
    expect(filesWith('quokka').filter((file) => file.startsWith('engine'))).toEqual([]);
  });

  it('everything: copies are made again before an answer, never read as empty', async () => {
    await addFolder('clients', 'client:quokka');
    expect((await pack('own/mine')).text).toMatch(/mineRouter/);
    const { body } = await forget({ kind: 'all' });
    expect(body.notes.join(' ')).toMatch(/engine/);
    // Folders, zones and locks stay as settings. Nothing that was read from the repositories does.
    expect(filesWith('merger billing', 'quokkaRouter', 'mineRouter')).toEqual([]);
    expect((await ask('explorer/catalog/repos?trustZone=client:quokka')).body.repos).toEqual([]);
    expect((await pack('own/mine')).text).toMatch(/mineRouter/);
  });

  it('a copy that another program deleted is made again', async () => {
    for (const path of ['graph/expand', 'context/pack']) {
      const { text } = await ask('explorer/graph/overview', { repoId: idOf('own/mine') });
      const nodeId = /"(sub:[^"]*src[^"]*)"/.exec(text)?.[1];
      expect(nodeId).toBeDefined();
      rmSync(join(engine, 'snapshots', idOf('own/mine')), { recursive: true });
      const answer = await ask(`explorer/${path}`, {
        repoId: idOf('own/mine'),
        nodeId,
        locs: [{ path: 'src/mineRouter.ts', startLine: 1, endLine: 2 }],
      });
      expect(answer.status).toBe(200);
      expect(answer.text).toMatch(/mineRouter/);
      expect(existsSync(join(engine, 'snapshots', idOf('own/mine')))).toBe(true);
    }
  });

  it('one file that is gone is an error, and the next answer is whole again', async () => {
    await pack('own/mine');
    const copies = join(engine, 'snapshots', idOf('own/mine'));
    const commit = readdirSync(copies).find((name) => /^[0-9a-f]{40}$/.test(name)) as string;
    rmSync(join(copies, commit, 'files/src/mineRouter.ts'));
    const first = await pack('own/mine');
    if (first.status === 200) expect(first.text).toMatch(/mineRouter/);
    else expect(first.body.error).toMatch(/Try again/);
    expect((await pack('own/mine')).text).toMatch(/mineRouter/);
  });

  it('a repository that the catalog removed meanwhile is not in its lists', async () => {
    const { body } = await addFolder('clients', 'client:quokka');
    expect(await listFor('clients/quokka')).toEqual(['quokka', 'zebra']);
    const elsewhere = PortfolioCatalog.open({
      dataDir: join(engine, 'catalog'),
      home: base,
      snapshotsRoot: join(engine, 'snapshots'),
    });
    elsewhere.removeRoot(body.report.rootId);
    elsewhere.close();
    expect(await listFor('clients/quokka')).toEqual([]);
  });
});
