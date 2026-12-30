/** Trust zones and the NDA lock, as a person sets them on the command line and an agent meets them over MCP. */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyEvent, createInitialState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { daemonPaths, SqliteStore } from '@salidium/daemon';
import { folderId } from '@salidium/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCatalogCommand, runCompareCommand, runGraphCommand } from './engineCli.ts';
import { NOTHING_STORED, standingsOf } from './engineRuntime.ts';
import { handleMcpRequestAsync } from './mcp.ts';

let base: string;
let home: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-cli-zones-')));
  home = join(base, '.salidium');
  vi.stubEnv('HOME', base);
  for (const name of ['clients/quokka', 'clients/zebra', 'own/mine', 'open/lib', 'nowhere'])
    repo(name);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const at = (path: string): string => join(base, path);
const idOf = (path: string): string => folderId(at(path));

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
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', at(path), '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args],
      { stdio: 'ignore' },
    );
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'x');
}

type Command = typeof runCatalogCommand;
async function run(command: Command, argv: string[], cwd = base) {
  let out = '';
  let err = '';
  const io = { out: (text: string) => (out += text), err: (text: string) => (err += text) };
  try {
    const code = await command(argv, { home, cwd, io: io as never });
    return { code, out, err, all: out + err };
  } catch (error) {
    return { code: 1, out, err, all: out + err + (error as Error).message };
  }
}
const catalog = (...argv: string[]) => run(runCatalogCommand, ['catalog', ...argv]);
const compare = (reference: string, active: string, ...flags: string[]) =>
  run(runCompareCommand, ['compare', idOf(reference), at(active), ...flags]);

const lock = (path: string, entry: Record<string, unknown> = {}) => {
  mkdirSync(join(home, 'engine'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, 'engine/explorer-repos.json'),
    JSON.stringify([
      { repoId: idOf(path), realRoot: at(path), trustZone: 'personal', ndaLock: true, ...entry },
    ]),
  );
};

async function call(startedIn: string, name: string, args: Record<string, unknown> = {}) {
  const reply = await handleMcpRequestAsync(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    home,
    { cwd: at(startedIn) },
  );
  const { isError, content } = (
    reply as { result: { isError: boolean; content: { text: string }[] } }
  ).result;
  return { isError, text: content.map((c) => c.text).join('') };
}

describe('the command line', () => {
  it('a wider folder says which repositories keep their zone, and does not open them', async () => {
    await catalog('add', at('clients/quokka'), '--trust-zone=client:quokka');
    const wider = await catalog('add', at('clients'), '--trust-zone=oss-reference');
    expect(wider.out).toMatch(/quokka \(client:quokka\)/);
    const listed = await catalog('repos', '--trust-zone=client:narwhal', '--json');
    expect(listed.out).not.toContain('quokka');
    expect((await catalog('recall', 'billing', '--trust-zone=client:quokka')).out).toContain(
      'quokka',
    );
  });

  it('a folder can be opened on purpose, and the command says what that changed', async () => {
    await catalog('add', at('clients'), '--trust-zone=client:quokka');
    await catalog('add', at('clients/zebra'), '--trust-zone=oss-reference');
    expect((await catalog('repos', '--trust-zone=client:narwhal')).out).not.toContain('zebra');
    const opened = await catalog(
      'add',
      at('clients/zebra'),
      '--trust-zone=oss-reference',
      '--widen',
    );
    expect(opened.out).toMatch(/zebra was client:quokka and is now oss-reference/);
    expect((await catalog('repos', '--trust-zone=client:narwhal')).out).toContain('zebra');
  });

  it('a zone or a lock for a part of a repository is said to protect nothing', async () => {
    const part = await catalog('add', at('clients/quokka/src'), '--nda-lock');
    expect(part.out).toMatch(/protect nothing/);
    expect(part.out).toMatch(/part of the repository quokka/);
    mkdirSync(at('empty'));
    expect((await catalog('add', at('empty'))).out).not.toMatch(/protect nothing/);
    expect((await catalog('add', at('clients/quokka'))).out).not.toMatch(/protect nothing/);
  });

  it('--nda-lock on catalog add locks the folder until --no-nda-lock', async () => {
    const added = await catalog(
      'add',
      at('clients/quokka'),
      '--nda-lock',
      '--trust-zone=oss-reference',
    );
    expect(added.out).toMatch(/NDA lock hides quokka/);
    await catalog('add', at('own'), '--trust-zone=oss-reference');
    expect((await catalog('recall', 'billing', '--trust-zone=client:narwhal')).out).not.toContain(
      'quokka',
    );
    expect((await catalog('rescan')).out).toMatch(/NDA lock hides quokka/);
    expect((await compare('clients/quokka', 'own/mine')).code).toBe(1);
    // From the locked side as well.
    const fromIt = await compare('own/mine', 'clients/quokka');
    expect(fromIt.code).toBe(1);
    expect(fromIt.all).toMatch(/NDA lock/);
    expect((await catalog('roots')).out).toMatch(/quokka .*NDA lock/);
    // Added again without the flag it stays.
    await catalog('add', at('clients/quokka'), '--trust-zone=oss-reference');
    expect((await catalog('repos')).out).not.toContain('quokka');
    await catalog('add', at('clients/quokka'), '--no-nda-lock');
    expect((await catalog('repos')).out).toContain('quokka');
    expect((await compare('own/mine', 'clients/quokka')).code).toBe(0);
    expect((await catalog('add', at('own'), '--nda-lock', '--no-nda-lock')).code).toBe(2);
  });

  it('a lock set in the Explorer holds for a comparison and for attached repositories', async () => {
    lock('clients/quokka');
    await catalog('add', at('own'), '--trust-zone=oss-reference');
    await catalog('add', at('clients'), '--trust-zone=oss-reference');
    expect((await catalog('repos', '--allow-personal')).out).not.toContain('quokka');
    expect((await catalog('repos')).out).toMatch(/1 more repository is held back by an NDA lock/);
    for (const [reference, active] of [
      ['clients/quokka', 'own/mine'],
      ['own/mine', 'clients/quokka'],
    ] as const) {
      expect((await compare(reference, active, '--allow-personal')).code).toBe(1);
      const attached = await run(runGraphCommand, [
        'graph',
        'overview',
        at(active),
        `--repo=${at(reference)}@oss-reference`,
        '--trust-zone=oss-reference',
      ]);
      expect(attached.all).toMatch(/NDA lock/);
    }
  });

  it('an attached repository has the zone that is stored for it, whatever the command says', async () => {
    await catalog('add', at('clients/quokka'), '--trust-zone=client:quokka');
    const attach = (zone: string) =>
      run(runGraphCommand, [
        'graph',
        'overview',
        at('own/mine'),
        `--repo=${at('clients/quokka')}@${zone}`,
        `--trust-zone=${zone}`,
      ]);
    expect((await attach('client:zebra')).all).toMatch(/refused/);
    expect((await attach('client:quokka')).code).toBe(0);
  });

  it('--trust-zone still chooses freely, and personal shows what is personal', async () => {
    await catalog('add', at('own'));
    await catalog('add', at('clients/quokka'), '--trust-zone=client:quokka');
    await catalog('add', at('clients/zebra'), '--trust-zone=client:zebra');
    expect((await catalog('repos', '--trust-zone=personal')).out).toContain('mine');
    expect((await catalog('repos')).out).not.toContain('mine');
    expect((await catalog('repos', '--trust-zone=client:zebra')).out).toContain('zebra');
    expect((await compare('clients/zebra', 'own/mine', '--trust-zone=client:zebra')).code).toBe(0);
    // Two clients are not put side by side.
    const two = await compare('clients/zebra', 'clients/quokka', '--trust-zone=client:zebra');
    expect(two.code).toBe(1);
    expect(two.all).toMatch(/client:quokka/);
  });

  it('a damaged list of the Explorer stops the command with a sentence', async () => {
    await catalog('add', at('open'), '--trust-zone=oss-reference');
    writeFileSync(join(home, 'engine/explorer-repos.json'), '[');
    const listed = await catalog('repos');
    expect(listed.code).toBe(1);
    expect(listed.all).toMatch(/explorer-repos\.json/);
    expect(listed.out).not.toContain('lib');
  });
});

describe('an agent over MCP', () => {
  beforeEach(async () => {
    await catalog('add', at('clients/quokka'), '--trust-zone=client:quokka');
    await catalog('add', at('clients/zebra'), '--trust-zone=client:zebra');
    await catalog('add', at('own'), '--trust-zone=personal');
    await catalog('add', at('open'), '--trust-zone=oss-reference');
  });
  const recall = (startedIn: string, args: Record<string, unknown> = {}) =>
    call(startedIn, 'catalog_recall', { query: 'billing', ...args });

  it('gets the zone of the repository that its server was started in, and no other by naming it', async () => {
    const mine = await recall('clients/quokka');
    expect(mine.text).toMatch(/quokka merger/);
    expect(mine.text).toMatch(/lib merger/);
    for (const args of [
      { trustZone: 'client:zebra' },
      { allowPersonal: true },
      { trustZone: 'personal', allowPersonal: true },
      { ndaLock: false },
    ]) {
      const { text } = await recall('clients/quokka', args);
      expect(text).not.toMatch(/(zebra|mine) merger/);
      expect(text).toMatch(/lib merger/);
    }
    expect((await recall('clients/quokka', { trustZone: 'client:zebra' })).text).toMatch(
      /comes from the repository/,
    );
    const elsewhere = await recall('clients/quokka', {
      trustZone: 'client:zebra',
      cwd: at('clients/zebra'),
    });
    expect(elsewhere).toMatchObject({ isError: true });
    expect(elsewhere.text).not.toMatch(/merger/);
    // Narrower is possible.
    expect((await recall('clients/quokka', { trustZone: 'oss-reference' })).text).not.toMatch(
      /quokka/,
    );
    expect((await recall('clients/quokka', { ndaLock: true })).text).not.toMatch(/merger/);
  });

  it('sees personal repositories only from a personal one, and only when it asks', async () => {
    expect((await recall('own/mine')).text).not.toMatch(/mine merger/);
    expect((await recall('own/mine', { allowPersonal: true })).text).toMatch(/mine merger/);
    const unknown = await recall('nowhere', { allowPersonal: true });
    expect(unknown.text).not.toMatch(/(mine|quokka|zebra) merger/);
    expect(unknown.text).toMatch(/catalog add/);
  });

  it('cannot compare with, open or attach a repository of another client', async () => {
    for (const args of [
      { trustZone: 'client:zebra' },
      { allowPersonal: true },
      { trustZone: 'client:zebra', cwd: at('clients/zebra') },
    ]) {
      const compared = await call('clients/quokka', 'catalog_compare', {
        referenceCatalogId: idOf('clients/zebra'),
        ...args,
      });
      expect(compared.isError).toBe(true);
      expect(compared.text).not.toMatch(/zebraRouter/);
    }
    const opened = await call('clients/quokka', 'graph_overview', { cwd: at('clients/zebra') });
    expect(opened.isError).toBe(true);
    expect(opened.text).toMatch(/another client/);
    const attached = await call('clients/quokka', 'graph_overview', {
      workspaceRepos: [at('clients/zebra')],
      trustZone: 'client:zebra',
    });
    expect(attached.isError).toBe(true);
    const ok = await call('clients/quokka', 'catalog_compare', {
      referenceCatalogId: idOf('open/lib'),
    });
    expect(ok).toMatchObject({ isError: false });
  });

  it('is told why a repository that two clients started from shows it only open code', async () => {
    const clone = (from: string, to: string) =>
      execFileSync('git', ['clone', '-q', at(from), at(to)], { stdio: 'ignore' });
    clone('own/mine', 'clients/quokka/shop');
    clone('own/mine', 'clients/zebra/shop');
    await catalog('add', at('clients/quokka/shop'), '--trust-zone=client:quokka');
    await catalog('add', at('clients/zebra/shop'), '--trust-zone=client:zebra');
    const added = await catalog('add', at('own/mine'), '--trust-zone=personal');
    expect(added.out).toMatch(/Claimed by two clients.*mine/);
    expect(added.out).toContain('--trust-zone=personal --widen');
    // The command that lists point to for the reason says it, however often it is asked.
    for (const _ of [1, 2]) {
      expect((await catalog('rescan')).out).toMatch(/Claimed by two clients.*mine/);
    }
    const said = await call('own/mine', 'catalog_recall', {
      query: 'billing',
      allowPersonal: true,
    });
    expect(said.text).toContain('more than one client');
    expect(said.text).not.toMatch(/no trust zone is stored|client:quokka|client:zebra/);
    await catalog('add', at('own/mine'), '--trust-zone=personal', '--widen');
    const mine = await call('own/mine', 'catalog_recall', {
      query: 'billing',
      allowPersonal: true,
    });
    expect(mine.text).toContain('"mine"');
    expect(mine.text).not.toContain('shop');
  });

  it('gets nothing from the catalog in a locked repository, and never the number held back', async () => {
    lock('clients/quokka');
    const { text } = await recall('clients/quokka');
    expect(text).not.toMatch(/merger/);
    expect(text).toMatch(/nda_locked/);
    expect(
      await call('clients/quokka', 'catalog_compare', { referenceCatalogId: idOf('open/lib') }),
    ).toMatchObject({ isError: true });
    expect((await recall('open/lib')).text).not.toMatch(/heldBack|quokka/);
    // Its own repository it still sees.
    expect((await call('clients/quokka', 'graph_overview')).isError).toBe(false);
  });
});

/** Sessions in some folders, each with a title and one edited file. */
function sessions(...all: { id: string; folder: string; title: string; file: string }[]): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const store = new SqliteStore(daemonPaths(home).db);
  for (const [index, { id, folder, title, file }] of all.entries()) {
    const b = new EventBuilder(id, new Date(Date.now() - 60_000 * (index + 1)).toISOString());
    const [provider = '', providerSessionId = ''] = id.split(':');
    const state = createInitialState({ sessionId: id, provider, providerSessionId });
    const events = [
      b.sessionStarted(at(folder)),
      b.turnStarted(title),
      ...b.edit(`${id}-1`, at(file), 9, 1),
    ];
    for (const event of events) applyEvent(state, event);
    store.insertEvents(events);
    store.upsertSession(summarizeSession(state));
  }
  store.close();
}

describe('recorded sessions, for an agent over MCP', () => {
  const QUOKKA = 'claude-code:1111-quokka';
  const ZEBRA = 'claude-code:1111-zebra';
  const MINE = 'claude-code:1111-mine';
  beforeEach(async () => {
    sessions(
      { id: QUOKKA, folder: 'clients/quokka', title: 'Quokka plan', file: 'clients/quokka/a.ts' },
      { id: ZEBRA, folder: 'clients/zebra', title: 'Zebra plan', file: 'clients/zebra/b.ts' },
      { id: MINE, folder: 'own/mine', title: 'Narwhal plan', file: 'own/mine/c.ts' },
    );
    await catalog('add', at('clients/quokka'), '--trust-zone=client:quokka');
    await catalog('add', at('own'), '--trust-zone=personal');
  });
  const lockZebra = () => catalog('add', at('clients/zebra'), '--nda-lock');
  const ofAnotherClient = () => catalog('add', at('clients/zebra'), '--trust-zone=client:zebra');

  it.each([
    ['another client', ofAnotherClient],
    ['a locked repository', lockZebra],
  ])('are not told of %s, by its folder, a file or an id', async (_, protect) => {
    await protect();
    const cwd = { cwd: at('clients/zebra') };
    for (const [name, args] of [
      ['salidium_get_brief', cwd],
      ['salidium_check_session', cwd],
      ['salidium_repo_coordination', cwd],
      ['salidium_repo_coordination', { repoRoot: at('clients/zebra') }],
      ['salidium_repo_coordination', { repoRoot: '../zebra' }],
      ['salidium_file_impact', { files: ['b.ts'], ...cwd }],
      ['salidium_file_impact', { files: ['src/a.ts', at('clients/zebra/b.ts')] }],
      ['salidium_get_brief', { sessionId: ZEBRA }],
      ['salidium_check_session', { sessionId: ZEBRA }],
    ] as const) {
      const said = await call('clients/quokka', name, args);
      expect(said.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(said.text).not.toMatch(/Zebra plan|b\.ts/);
    }
    // Several sessions fit this one. Which others there are is not told either.
    const several = await call('clients/quokka', 'salidium_get_brief', { sessionId: '1111' });
    expect(several.text).not.toContain(ZEBRA);
    expect(several.text).toContain(MINE);
    await catalog('add', at('own'), '--nda-lock');
    const one = await call('clients/quokka', 'salidium_get_brief', { sessionId: '1111' });
    expect(one.isError).toBe(false);
    expect(one.text).toContain(QUOKKA);
  });

  it('are told of the own repository, its folders, and one that is not protected', async () => {
    await ofAnotherClient();
    mkdirSync(at('clients/quokka/src'), { recursive: true });
    for (const args of [{}, { cwd: at('clients/quokka/src') }, { sessionId: QUOKKA }]) {
      const said = await call('clients/quokka', 'salidium_get_brief', args);
      expect(said.isError, said.text).toBe(false);
      expect(said.text).toContain(QUOKKA);
    }
    const own = await call('clients/quokka', 'salidium_repo_coordination');
    expect(own.text).toContain('Quokka plan');
    // A file that is still to be written, in a folder that is not there yet.
    const files = ['src/new/deep.ts'];
    expect((await call('clients/quokka', 'salidium_file_impact', { files })).isError).toBe(false);
    expect((await call('own/mine', 'salidium_get_brief', { sessionId: MINE })).isError).toBe(false);
    // As before in a folder without a repository, where no zone holds.
    mkdirSync(at('desk'));
    const desk = await call('desk', 'salidium_get_brief', { cwd: at('clients/zebra') });
    expect(desk.isError).toBe(false);
  });

  it('that ran in the folder above are told by the repository they changed', async () => {
    await ofAnotherClient();
    sessions(
      { id: 'codex:a', folder: 'clients', title: 'Stripes', file: 'clients/zebra/stripes.ts' },
      { id: 'codex:b', folder: 'clients', title: 'Hopping', file: 'clients/quokka/hop.ts' },
    );
    const said = await call('clients/quokka', 'salidium_repo_coordination');
    expect(said.text).toContain('Hopping');
    expect(said.text).not.toMatch(/stripes/i);
    const byId = await call('clients/quokka', 'salidium_get_brief', { sessionId: 'codex:a' });
    expect(byId.isError).toBe(true);
  });
});

describe('after an update', () => {
  it('the notice is shown once, on stderr, so that --json stays readable', async () => {
    await catalog('add', at('open'), '--trust-zone=oss-reference');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(home, 'engine/catalog/catalog.db'));
    db.exec(`INSERT INTO catalog_notice (text) VALUES ('look at your folders')`);
    db.close();
    const first = await catalog('repos', '--json');
    expect(first.err).toMatch(/look at your folders/);
    expect(JSON.parse(first.out).repos).toHaveLength(1);
    expect((await catalog('repos')).all).not.toMatch(/look at your folders/);
    // Somebody who only compares has to read it too.
    const again = new DatabaseSync(join(home, 'engine/catalog/catalog.db'));
    again.exec(`INSERT INTO catalog_notice (text) VALUES ('look at your folders')`);
    again.close();
    expect((await compare('clients/quokka', 'own/mine')).err).toMatch(/look at your folders/);
    expect(existsSync(join(home, 'engine/explorer-repos.json'))).toBe(false);
  });
});

describe('what is stored about a repository, when nothing is', () => {
  it('is asked without making a folder, also where none can be made', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'salidium-asking-'));
    try {
      writeFileSync(join(dir, 'file'), '');
      for (const home of [join(dir, 'home'), join(dir, 'file', 'home')])
        expect(await standingsOf(home, ['/work/shop'])).toEqual([NOTHING_STORED]);
      expect(readdirSync(dir)).toEqual(['file']);
      // A lock may stand in a catalog that cannot be looked at, so this is no "nothing".
      symlinkSync('engine', join(dir, 'engine'));
      await expect(standingsOf(dir, ['/work/shop'])).rejects.toThrow('ELOOP');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
