/**
 * Who may see a repository of the catalog: it keeps the narrowest zone that a person gave it, a lock hides it
 * from everyone, and both follow its clones, its worktrees and a move.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { folderId } from '../repo/registry.ts';
import { fingerprintRepo } from './fingerprint.ts';
import { addressOf } from './identity.ts';
import { PortfolioCatalog } from './store.ts';

const HEADING = 'Northwind settlement discount';
const git = (root: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-C', root, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();

function commit(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'x');
}

function repo(root: string, files?: Record<string, string>): string {
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  commit(root, files ?? { 'README.md': `# ${root}\n## ${HEADING}\n` });
  return root;
}

let base: string;
let engineDir: string;
let open: PortfolioCatalog[];
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-zones-')));
  engineDir = join(base, 'home/engine');
  mkdirSync(engineDir, { recursive: true });
  open = [];
});
afterEach(() => {
  for (const catalog of open) catalog.close();
  rmSync(base, { recursive: true, force: true });
});

const at = (path: string): string => join(base, path);
function catalog(): PortfolioCatalog {
  const opened = PortfolioCatalog.open({
    dataDir: join(engineDir, 'catalog'),
    home: base,
    snapshotsRoot: join(engineDir, 'snapshots'),
  });
  open.push(opened);
  return opened;
}
const as = (zone: string, allowPersonalRecall = false) => ({
  workspaceTrustZone: zone,
  allowPersonalRecall,
});
const PERSONAL = as('personal', true);
const seen = (c: PortfolioCatalog, zone: string, allowPersonal = zone === 'personal'): string[] =>
  c
    .listRepos(as(zone, allowPersonal))
    .repos.map((r) => r.displayName)
    .sort();
/** What the Explorer keeps about the repositories that it lists. */
const register = (...entries: Array<{ at: string } & Record<string, unknown>>): void =>
  writeFileSync(
    join(engineDir, 'explorer-repos.json'),
    JSON.stringify(
      entries.map(({ at: path, ...rest }) => ({
        repoId: folderId(at(path)),
        realRoot: at(path),
        displayName: path,
        trustZone: 'personal',
        ndaLock: false,
        allowPersonalRecall: false,
        ...rest,
      })),
    ),
  );
/** The files under the data folder that hold one of these words. */
function holds(words: readonly string[], dir = engineDir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return holds(words, path);
    const text = readFileSync(path).toString('latin1');
    return words.some((word) => text.includes(word)) ? [path.slice(engineDir.length)] : [];
  });
}

describe('a repository keeps the narrowest zone that it was given', () => {
  it('whatever wider folder is added, and in whatever order', () => {
    repo(at('work/clients/quokka'));
    repo(at('work/side'));
    const folders: Array<[string, string]> = [
      ['work/clients/quokka', 'client:quokka'],
      ['work', 'personal'],
      ['work/clients', 'oss-reference'],
    ];
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2],
    ]) {
      const c = catalog();
      const ids: string[] = [];
      for (const i of order) {
        const [path, trustZone] = folders[i] as [string, string];
        ids.push(c.addRoot({ path: at(path), trustZone }).rootId);
        c.rescanAll();
      }
      expect(seen(c, 'client:quokka')).toEqual(['quokka']);
      expect(seen(c, 'client:narwhal', true)).toEqual(['side']);
      expect(seen(c, 'personal')).toEqual(['side']);
      expect(c.search('settlement', as('client:narwhal', true)).results).toHaveLength(1);
      for (const id of ids) c.removeRoot(id);
    }
  });

  it("a client's folder takes in what lies in it, and an open folder of its own inside stays the client's", () => {
    repo(at('acme/app'));
    repo(at('acme/tools'));
    for (const order of [
      ['acme/tools', 'acme'],
      ['acme', 'acme/tools'],
    ]) {
      const c = catalog();
      const ids = order.map(
        (path) =>
          c.addRoot({
            path: at(path),
            trustZone: path === 'acme' ? 'client:acme' : 'oss-reference',
          }).rootId,
      );
      expect(seen(c, 'client:narwhal', true)).toEqual([]);
      expect(seen(c, 'client:acme')).toEqual(['app', 'tools']);
      for (const id of ids) c.removeRoot(id);
    }
  });

  it('what is personal is not shown to the client whose folder is around it, nor to another', () => {
    repo(at('acme/app'));
    repo(at('acme/notes'));
    const c = catalog();
    c.addRoot({ path: at('acme/notes'), trustZone: 'personal' });
    c.addRoot({ path: at('acme'), trustZone: 'client:acme' });
    expect(seen(c, 'client:acme')).toEqual(['app']);
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
    expect(seen(c, 'client:acme', true)).toEqual(['app', 'notes']);
  });

  it('a folder added without a zone gets the one of the client whose folder is around it', () => {
    repo(at('acme/app'));
    const c = catalog();
    c.addRoot({ path: at('acme'), trustZone: 'client:acme' });
    expect(c.addRoot({ path: at('acme/app') }).trustZone).toBe('client:acme');
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
    repo(at('own/side'));
    expect(c.addRoot({ path: at('own') }).trustZone).toBe('personal');
  });

  it('when its folder is removed, and says so', () => {
    repo(at('work/clients/quokka'));
    const c = catalog();
    const narrow = c.addRoot({ path: at('work/clients/quokka'), trustZone: 'client:quokka' });
    c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    const removed = c.removeRoot(narrow.rootId);
    expect(removed?.notes.join(' ')).toMatch(/quokka.*client:quokka/);
    c.rescanAll();
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
    expect(seen(c, 'client:quokka')).toEqual(['quokka']);
    // Adding the same folder again is no choice about this repository.
    c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
  });

  it('in a linked worktree and in every clone, whichever was added first', () => {
    const quokka = repo(at('clients/quokka'));
    commit(quokka, { 'more.md': '# more\n' });
    mkdirSync(at('open'));
    git(quokka, 'worktree', 'add', '-q', '-b', 'fix', at('open/worktree'));
    git(base, 'clone', '-q', quokka, at('open/clone'));
    git(at('open/clone'), 'remote', 'set-url', 'origin', 'https://git.example.invalid/a/b.git');
    commit(at('open/clone'), { 'own.md': '# own\n' });
    git(base, 'clone', '-q', '--depth', '1', `file://${quokka}`, at('open/shallow'));
    git(at('open/shallow'), 'remote', 'remove', 'origin');
    repo(at('open/other'));
    const names = ['clone', 'shallow', 'worktree'];
    for (const order of [
      ['clients', 'open'],
      ['open', 'clients'],
    ]) {
      const c = catalog();
      const reports = order.map((path) =>
        c.addRoot({
          path: at(path),
          trustZone: path === 'open' ? 'oss-reference' : 'client:quokka',
        }),
      );
      expect(reports[1]?.notes.join(' ')).toMatch(/client:quokka/);
      expect(seen(c, 'client:narwhal', true)).toEqual(['other']);
      expect(seen(c, 'client:quokka')).toEqual([...names, 'other', 'quokka'].sort());
      // Its client's folder goes: that opens no copy of it.
      const [client, wide] = order[0] === 'clients' ? reports : [...reports].reverse();
      c.removeRoot(client?.rootId ?? '');
      c.rescanAll();
      expect(seen(c, 'client:narwhal', true)).toEqual(['other']);
      expect(seen(c, 'client:quokka')).toEqual([...names, 'other'].sort());
      c.removeRoot(wide?.rootId ?? '');
    }
  });

  it('after a move, also when its old folder was read again first', () => {
    repo(at('clients/quokka'));
    repo(at('open/other'));
    const c = catalog();
    const clients = c.addRoot({ path: at('clients'), trustZone: 'client:quokka' });
    c.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    renameSync(at('clients/quokka'), at('open/renamed'));
    expect(c.rescanRoot(clients.rootId).removed).toBe(1);
    const moved = c.rescanAll();
    expect(moved.flatMap((r) => r.notes).join(' ')).toMatch(/renamed.*client:quokka/);
    expect(seen(c, 'client:narwhal', true)).toEqual(['other']);
    expect(seen(c, 'client:quokka')).toEqual(['other', 'renamed']);
  });

  it('after a move, also when another repository was put in its place', () => {
    repo(at('clients/quokka'));
    mkdirSync(at('open'));
    const c = catalog();
    c.addRoot({ path: at('clients'), trustZone: 'client:quokka' });
    c.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    renameSync(at('clients/quokka'), at('open/moved'));
    repo(at('clients/quokka'), { 'other.md': '# Something else\n' });
    c.rescanAll();
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
    expect(seen(c, 'client:quokka')).toEqual(['moved', 'quokka']);
  });

  it('two clients with a copy each see their own', () => {
    const one = repo(at('narwhal/lib'));
    mkdirSync(at('quokka'));
    git(base, 'clone', '-q', one, at('quokka/lib-copy'));
    const c = catalog();
    c.addRoot({ path: at('narwhal'), trustZone: 'client:narwhal' });
    c.addRoot({ path: at('quokka'), trustZone: 'client:quokka' });
    expect(seen(c, 'client:narwhal')).toEqual(['lib']);
    expect(seen(c, 'client:quokka')).toEqual(['lib-copy']);
  });
});

describe('a wider zone needs a step by the person', () => {
  it('the zone of the folder itself can be changed, and the command says for which repositories', () => {
    repo(at('quokka'));
    const c = catalog();
    c.addRoot({ path: at('quokka'), trustZone: 'client:quokka', label: 'Quokka' });
    // Without a zone nothing changes: the default is no choice.
    const again = c.addRoot({ path: at('quokka') });
    expect(again).toMatchObject({ trustZone: 'client:quokka', label: 'Quokka', notes: [] });
    const opened = c.addRoot({ path: at('quokka'), trustZone: 'oss-reference' });
    expect(opened.notes.join(' ')).toMatch(/quokka.*client:quokka.*oss-reference/);
    expect(seen(c, 'client:narwhal')).toEqual(['quokka']);
  });

  it('a zone from another folder or a copy goes only when the person asks for that', () => {
    const quokka = repo(at('clients/quokka'));
    mkdirSync(at('open'));
    git(base, 'clone', '-q', quokka, at('open/copy'));
    const c = catalog();
    c.addRoot({ path: at('clients'), trustZone: 'client:quokka' });
    const kept = c.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    expect(kept.notes.join(' ')).toMatch(/copy.*client:quokka.*--widen/);
    const opened = c.addRoot({ path: at('open'), trustZone: 'oss-reference', widen: true });
    expect(opened.notes.join(' ')).toMatch(/copy.*oss-reference/);
    c.rescanAll();
    expect(seen(c, 'client:narwhal', true)).toEqual(['copy']);
    // That was said about this client. Another one narrows it again, and so does a new copy in the folder.
    git(base, 'clone', '-q', quokka, at('open/second'));
    c.rescanAll();
    expect(seen(c, 'client:narwhal', true)).toEqual(['copy']);
    mkdirSync(at('zebra'));
    git(base, 'clone', '-q', quokka, at('zebra/copy'));
    c.addRoot({ path: at('zebra'), trustZone: 'client:zebra' });
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
  });
});

describe('the NDA lock', () => {
  it('set on a folder it hides every repository in it, and their copies, from everyone', () => {
    const quokka = repo(at('clients/quokka'));
    mkdirSync(at('open'));
    git(base, 'clone', '-q', quokka, at('open/copy'));
    repo(at('open/other'));
    const c = catalog();
    c.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    const locked = c.addRoot({
      path: at('clients'),
      trustZone: 'client:quokka',
      ndaLock: true,
    });
    expect(locked.notes.join(' ')).toMatch(/NDA lock/);
    expect(c.listRoots().map((r) => r.ndaLock)).toEqual([false, true]);
    for (const zone of ['client:quokka', 'client:narwhal', 'personal', 'oss-reference']) {
      expect(seen(c, zone, true)).toEqual(['other']);
      expect(c.search('settlement', as(zone, true)).results).toHaveLength(1);
      expect(c.recall({ query: 'settlement' }, as(zone, true)).candidates).toHaveLength(1);
      expect(c.getRepo(folderId(quokka), as(zone, true))).toBeNull();
      expect(c.resolveRepoRootForHydration(folderId(at('open/copy')), as(zone, true))).toBeNull();
    }
    expect(c.listRepos(as('client:quokka')).heldBack).toBe(2);
    expect(c.standingOf(quokka)).toMatchObject({ ndaLock: true });
    expect(c.standingOf(at('open/copy'))).toMatchObject({ ndaLock: true });
    // Neither a second add nor a zone takes it away.
    c.addRoot({ path: at('clients'), trustZone: 'oss-reference', widen: true });
    expect(seen(c, 'client:quokka', true)).toEqual(['other']);
    const unlocked = c.addRoot({ path: at('clients'), ndaLock: false });
    expect(unlocked.notes.join(' ')).toMatch(/lock/);
    expect(seen(c, 'client:quokka', true)).toEqual(['copy', 'other', 'quokka']);
  });

  it('stays on a copy when the locked folder is removed', () => {
    const quokka = repo(at('clients/quokka'));
    mkdirSync(at('open'));
    git(base, 'clone', '-q', quokka, at('open/copy'));
    const c = catalog();
    c.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    const { rootId } = c.addRoot({ path: at('clients'), ndaLock: true });
    c.removeRoot(rootId);
    expect(seen(c, 'personal')).toEqual([]);
    c.addRoot({ path: at('open'), ndaLock: false });
    expect(c.standingOf(at('open/copy')).ndaLock).toBe(false);
  });

  it('set in the Explorer it holds in the catalog too, for the clones as well', () => {
    const quokka = repo(at('work/quokka'));
    repo(at('work/side'));
    git(base, 'clone', '-q', quokka, at('work/copy'));
    register({ at: 'work/quokka', ndaLock: true });
    const c = catalog();
    c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    expect(seen(c, 'client:narwhal', true)).toEqual(['side']);
    // Its folder is gone, but not its lock.
    renameSync(quokka, at('elsewhere'));
    expect(seen(c, 'client:narwhal', true)).toEqual(['side']);
    c.rescanAll();
    expect(c.standingOf(at('elsewhere')).ndaLock).toBe(true);
    register({ at: 'work/quokka', ndaLock: false });
    expect(seen(c, 'client:narwhal', true)).toEqual(['copy', 'side']);
  });

  it('when the list of the Explorer cannot be read, nothing is shown and the reason is said', () => {
    repo(at('work/side'));
    const c = catalog();
    c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    writeFileSync(join(engineDir, 'explorer-repos.json'), '[{"repoId":');
    expect(() => c.listRepos(PERSONAL)).toThrow(/explorer-repos\.json/);
    expect(() => c.standingOf(at('work/side'))).toThrow(/explorer-repos\.json/);
  });
});

describe('what the Explorer says about a repository', () => {
  it("a client's zone narrows an open folder, and two clients hide it from both", () => {
    repo(at('work/quokka'));
    repo(at('work/side'));
    register({ at: 'work/quokka', trustZone: 'client:quokka' });
    const c = catalog();
    c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    expect(seen(c, 'client:narwhal', true)).toEqual(['side']);
    expect(seen(c, 'client:quokka')).toEqual(['quokka', 'side']);
    expect(c.standingOf(at('work/quokka'))).toMatchObject({ trustZone: 'client:quokka' });
    c.addRoot({ path: at('work'), trustZone: 'client:zebra' });
    expect(seen(c, 'client:zebra')).toEqual(['side']);
    expect(seen(c, 'client:quokka')).toEqual([]);
  });

  it('personal counts when the person chose it, not when it is only the default', () => {
    repo(at('work/side'));
    const c = catalog();
    c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    register({ at: 'work/side' });
    expect(seen(c, 'client:narwhal')).toEqual(['side']);
    register({ at: 'work/side', zoneChosen: true });
    expect(seen(c, 'client:narwhal')).toEqual([]);
  });
});

describe('the zone of the repository somebody works in', () => {
  it('comes from its folder, its Explorer entry or its copy, also when it was not scanned yet', () => {
    const quokka = repo(at('clients/quokka'));
    const c = catalog();
    expect(c.standingOf(quokka)).toMatchObject({ trustZone: null, ndaLock: false });
    c.addRoot({ path: at('clients'), trustZone: 'client:quokka' });
    expect(c.standingOf(repo(at('clients/new')))).toMatchObject({ trustZone: 'client:quokka' });
    git(base, 'clone', '-q', quokka, at('elsewhere'));
    expect(c.standingOf(at('elsewhere'))).toMatchObject({ trustZone: 'client:quokka' });
  });
});

describe('a catalog that 0.10.0 wrote', () => {
  /** The file as 0.10.0 leaves it: every row has the zone of the folder that was read last. */
  function old(rows: Record<string, string>): void {
    for (const opened of open.splice(0)) opened.close();
    const db = new DatabaseSync(join(engineDir, 'catalog/catalog.db'));
    db.exec(`
      DROP TABLE catalog_known;
      ALTER TABLE catalog_roots DROP COLUMN nda_lock;
      PRAGMA user_version = 0;
    `);
    for (const [path, zone] of Object.entries(rows)) {
      const root = db.prepare('SELECT root_id FROM catalog_roots WHERE trust_zone = ?').get(zone);
      db.prepare('UPDATE catalog_repos SET trust_zone = ?, root_id = ? WHERE catalog_id = ?').run(
        zone,
        (root as { root_id: string }).root_id,
        folderId(at(path)),
      );
      db.prepare('UPDATE catalog_fts SET trust_zone = ? WHERE catalog_id = ?').run(
        zone,
        folderId(at(path)),
      );
    }
    db.close();
  }

  it('a client gets back the repositories that a wider folder took, and the person is told once', () => {
    repo(at('work/quokka'));
    repo(at('work/side'));
    const first = catalog();
    first.addRoot({ path: at('work/quokka'), trustZone: 'client:quokka' });
    first.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    old({ 'work/quokka': 'oss-reference' });
    const c = catalog();
    expect(seen(c, 'client:narwhal', true)).toEqual(['side']);
    expect(seen(c, 'client:quokka')).toEqual(['quokka', 'side']);
    expect(c.updateNotice()).toMatch(/quokka.*client:quokka/s);
    c.close();
    const later = catalog();
    expect(later.updateNotice()).toMatch(/quokka/);
    later.dismissUpdateNotice();
    expect(later.updateNotice()).toBeNull();
    expect(catalog().updateNotice()).toBeNull();
  });

  it('nothing gets wider by the update, and one that was right is only told about the lock', () => {
    repo(at('work/open'));
    const first = catalog();
    first.addRoot({ path: at('work/open'), trustZone: 'oss-reference' });
    first.addRoot({ path: at('work'), trustZone: 'personal' });
    old({ 'work/open': 'personal' });
    const c = catalog();
    expect(seen(c, 'client:narwhal')).toEqual([]);
    expect(seen(c, 'personal')).toEqual(['open']);
    c.close();
    old({ 'work/open': 'oss-reference' });
    const other = catalog();
    expect(other.updateNotice()).toMatch(/--nda-lock had no effect/);
    expect(other.updateNotice()).not.toMatch(/open \(/);
    expect(seen(other, 'client:narwhal')).toEqual(['open']);
    // A new catalog has nothing to be told about.
    rmSync(join(engineDir, 'catalog'), { recursive: true });
    expect(catalog().updateNotice()).toBeNull();
  });

  it('tells which repositories share the one zone that the Explorer gave to every client', () => {
    for (const name of ['quokka', 'zebra', 'locked']) repo(at(`work/${name}`));
    register(
      { at: 'work/quokka', trustZone: 'client:default' },
      { at: 'work/locked', trustZone: 'client:default', ndaLock: true },
    );
    expect(catalog().updateNotice()).toBeNull();
    for (const opened of open.splice(0)) opened.close();
    rmSync(join(engineDir, 'catalog'), { recursive: true });
    register(
      { at: 'work/quokka', trustZone: 'client:default' },
      { at: 'work/zebra', trustZone: 'client:default' },
      { at: 'work/locked', trustZone: 'client:default', ndaLock: true },
    );
    // Also without a folder in the catalog, because the Explorer alone lets them see each other.
    const said = catalog().updateNotice();
    expect(said).toMatch(/quokka, work\/zebra can see each other.*client:default.*add each/s);
    expect(said).not.toContain('locked');
    expect(catalog().standingOf(at('work/quokka')).trustZone).toBe('client:default');
  });

  it('says after an update who is hidden because the Explorer had no name for its client', () => {
    for (const name of ['quokka', 'locked']) repo(at(`work/${name}`));
    const first = catalog();
    first.addRoot({ path: at('work/quokka'), trustZone: 'client:quokka' });
    first.addRoot({ path: at('work/locked'), trustZone: 'client:locked' });
    first.close();
    const db = new DatabaseSync(join(engineDir, 'catalog/catalog.db'));
    db.exec('PRAGMA user_version = 0; DELETE FROM catalog_notice');
    db.close();
    register(
      { at: 'work/quokka', trustZone: 'client:default' },
      { at: 'work/locked', trustZone: 'client:default', ndaLock: true },
    );
    const c = catalog();
    const said = c.updateNotice();
    expect(said).toMatch(/quokka.*client:quokka and client:default.*Explorer.*name of its client/);
    expect(said).not.toContain('locked (');
    // The command that names the reason later points to the same way, because --widen is none here.
    const notes = c.rescanAll().flatMap((report) => report.notes);
    expect(notes.join('\n')).toMatch(/quokka.*Explorer.*name of its client/);
    expect(notes.join('\n')).not.toMatch(/quokka.*--widen/);
    register(
      { at: 'work/quokka', trustZone: 'client:quokka' },
      { at: 'work/locked', trustZone: 'client:default', ndaLock: true },
    );
    expect(seen(c, 'client:quokka')).toEqual(['quokka']);
  });

  it('says that the disk is full, and not that something could not be rolled back', () => {
    const c = catalog();
    const { db } = c as unknown as { db: DatabaseSync };
    const { page_count: pages } = db.prepare('PRAGMA page_count').get() as { page_count: number };
    db.exec(`PRAGMA max_page_count = ${pages}`);
    for (let i = 0; i < 40; i += 1) repo(at(`work/many${i}`));
    expect(() => c.addRoot({ path: at('work'), trustZone: 'personal' })).toThrow(/disk is full/);
  });

  it('a zone of the Explorer that is not one is kept narrow in an open folder', () => {
    repo(at('work/side'));
    register({ at: 'work/side', trustZone: 'internal' });
    const c = catalog();
    c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    expect(seen(c, 'client:narwhal')).toEqual([]);
    expect(seen(c, 'personal')).toEqual(['side']);
  });

  it('a zone that is not one opens nothing', () => {
    repo(at('work/side'));
    const first = catalog();
    first.addRoot({ path: at('work'), trustZone: 'client:acme' });
    first.close();
    const db = new DatabaseSync(join(engineDir, 'catalog/catalog.db'));
    db.exec(`UPDATE catalog_roots SET trust_zone = 'client:?'`);
    db.close();
    const c = catalog();
    c.rescanAll();
    expect(seen(c, 'client:narwhal', false)).toEqual([]);
    expect(seen(c, 'oss-reference', false)).toEqual([]);
  });
});

describe('a removed folder', () => {
  it('leaves no name, path or heading in the files, and no copy of the code', () => {
    repo(at('work/ledger'));
    repo(at('own/side'), { 'README.md': '# Side\n' });
    const c = catalog();
    c.addRoot({ path: at('own') });
    const { rootId } = c.addRoot({ path: at('work'), trustZone: 'client:quokka' });
    const copy = join(engineDir, 'snapshots', folderId(at('work/ledger')));
    mkdirSync(join(copy, 'abc'), { recursive: true });
    writeFileSync(join(copy, 'abc/text'), HEADING);
    const words = ['ledger', 'Northwind', 'northwind', 'settlement', 'quokka', at('work')];
    expect(holds(words).length).toBeGreaterThan(1);
    expect(c.removeRoot(rootId)).toMatchObject({ repositories: 1, copies: 1 });
    expect(holds(words)).toEqual([]);
    expect(seen(c, 'personal')).toEqual(['side']);
  });

  it('what 0.10.0 had only marked as deleted goes at the first start after the update', () => {
    repo(at('own/side'), { 'README.md': '# Side\n' });
    const first = catalog();
    first.addRoot({ path: at('own') });
    first.close();
    const db = new DatabaseSync(join(engineDir, 'catalog/catalog.db'));
    db.exec(`
      PRAGMA secure_delete = OFF;
      INSERT INTO catalog_fts(catalog_fts, rank) VALUES('secure-delete', 0);
      INSERT INTO catalog_fts (catalog_id, trust_zone, display_name, capabilities, top_modules, readme_headings)
        VALUES ('ffffffffffffffff', 'personal', 'old', '', '', 'zanzibarplan heading');
      DELETE FROM catalog_fts WHERE catalog_id = 'ffffffffffffffff';
      PRAGMA user_version = 0;
    `);
    db.close();
    expect(holds(['zanzibarplan'])).not.toEqual([]);
    const c = catalog();
    expect(c.search('side', PERSONAL).results).toHaveLength(1);
    expect(holds(['zanzibarplan'])).toEqual([]);
  });

  it('a repository deleted on disk leaves with the next scan, and only its zone is kept', () => {
    repo(at('work/ledger'));
    const c = catalog();
    const { rootId } = c.addRoot({ path: at('work'), trustZone: 'client:quokka' });
    rmSync(at('work/ledger'), { recursive: true });
    c.rescanRoot(rootId);
    expect(holds(['Northwind', 'northwind', 'settlement'])).toEqual([]);
    c.removeRoot(rootId);
    expect(holds(['ledger', 'quokka'])).toEqual([]);
  });
});

describe('forgetting', () => {
  it('one repository: its copies and its entry in the Explorer go, and its lock stays in the catalog', () => {
    const ledger = repo(at('work/ledger'));
    register(
      { at: 'work/ledger', trustZone: 'client:quokka', ndaLock: true },
      { at: 'work/other' },
    );
    const c = catalog();
    const { rootId } = c.addRoot({ path: at('work'), trustZone: 'oss-reference' });
    const copy = join(engineDir, 'snapshots', folderId(ledger));
    mkdirSync(copy, { recursive: true });
    const said = c.forgetRepo(folderId(ledger))?.notes.join(' ') ?? '';
    expect(said).toMatch(/NDA lock/);
    // The lock is still there, so nothing may say that it went with the entry.
    expect(said).toContain('Its entry in the Explorer is gone.');
    expect(said).toContain(`npx salidium catalog remove ${rootId}`);
    expect(existsSync(copy)).toBe(false);
    expect(readFileSync(join(engineDir, 'explorer-repos.json'), 'utf8')).not.toContain('ledger');
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
    expect(c.standingOf(ledger)).toMatchObject({ trustZone: 'client:quokka', ndaLock: true });
    c.removeRoot(rootId);
    expect(holds(['ledger', 'Northwind', 'quokka'])).toEqual([]);
    expect(c.forgetRepo(folderId(at('nothing')))).toBeNull();
  });

  it('everything: what was read goes, the folders stay with their zones and locks', () => {
    repo(at('work/ledger'));
    repo(at('open/lib'));
    const c = catalog();
    c.addRoot({ path: at('work'), trustZone: 'client:quokka', ndaLock: true });
    c.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    expect(c.clearRepos()).toBe(2);
    expect(holds(['Northwind', 'northwind', 'settlement'])).toEqual([]);
    expect(seen(c, 'client:quokka', true)).toEqual([]);
    expect(c.listRoots().map((r) => [r.trustZone, r.ndaLock, r.repoCount])).toEqual([
      ['client:quokka', true, 0],
      ['oss-reference', false, 0],
    ]);
    // Moved in the meantime, it is still known.
    renameSync(at('work/ledger'), at('open/ledger'));
    c.rescanAll();
    expect(seen(c, 'client:quokka', true)).toEqual(['lib']);
  });
});

describe('what git did not say yet', () => {
  it('is held back until it is known whether it is a copy', () => {
    const quokka = repo(at('clients/quokka'));
    mkdirSync(at('open'));
    git(base, 'clone', '-q', quokka, at('open/copy'));
    const first = catalog();
    first.addRoot({ path: at('clients'), trustZone: 'client:quokka' });
    first.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    // The git folder of the copy is damaged, so nothing says what it is.
    rmSync(at('open/copy/.git/HEAD'));
    first.close();
    const db = new DatabaseSync(join(engineDir, 'catalog/catalog.db'));
    db.exec('UPDATE catalog_known SET identity_json = NULL');
    db.close();
    const c = catalog();
    expect(seen(c, 'client:narwhal')).toEqual([]);
    expect(c.listRepos(as('client:narwhal')).heldBack).toBe(1);
    expect(seen(c, 'client:quokka')).toEqual(['quokka']);
  });
});

describe('where a repository comes from', () => {
  it('one address is known in every way to write it, and none is kept in the file', () => {
    const same = [
      'https://git.example.invalid/acme/ledger.git',
      'https://user:token@git.example.invalid/acme/ledger',
      'git@git.example.invalid:acme/ledger.git',
      'ssh://git@git.example.invalid:2222/Acme/Ledger.git/',
    ];
    expect([...new Set(same.map((url) => addressOf(url, '/x')))]).toEqual([
      'git.example.invalid/acme/ledger',
    ]);
    git(repo(at('work/one')), 'remote', 'add', 'origin', same[1] as string);
    git(repo(at('open/two')), 'remote', 'add', 'origin', same[2] as string);
    const c = catalog();
    c.addRoot({ path: at('work'), trustZone: 'client:quokka' });
    c.addRoot({ path: at('open'), trustZone: 'oss-reference' });
    expect(seen(c, 'client:narwhal', true)).toEqual([]);
    expect(holds(['git.example.invalid', 'user:token'])).toEqual([]);
  });

  it('an address at a public host does not say that the code is public', () => {
    const one = repo(at('one'));
    git(one, 'remote', 'add', 'origin', 'https://github.com/acme-private/ledger.git');
    expect(fingerprintRepo(one)?.originKind).toBe('public-host');
  });
});
