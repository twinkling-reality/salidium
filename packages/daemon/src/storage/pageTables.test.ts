import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionSummary } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../logging/logger.ts';
import { HistoryCleaning } from '../sessions/historyCleaning.ts';
import { optimizeStoreLayout } from './optimizeStore.ts';
import { PageTables } from './pageTables.ts';
import { SqliteStore } from './sqliteStore.ts';

const TABLES = ['session_put_away', 'session_rows', 'session_answers', 'session_words'];
const AT = '2026-08-01T10:00:00.000Z';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-page-tables-'));
  path = join(dir, 'test.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const summary = (id: string): SessionSummary =>
  ({
    id,
    provider: 'claude-code',
    providerSessionId: id,
    cwd: '/made-up/shop',
    title: `Session ${id}`,
    status: 'ended',
    startedAt: AT,
    lastEventAt: AT,
    latestSeq: 3,
    counts: {
      turns: 1,
      toolCalls: 0,
      filesChanged: 0,
      linesAdded: 0,
      linesRemoved: 0,
      reviewOpen: 0,
      remaining: 0,
    },
  }) as SessionSummary;

const answerOf = (turnId: string, seq = 3) => ({
  turnId,
  seq,
  at: AT,
  seconds: 12.5,
  program: 'codex',
  model: 'made-up-1',
  text: 'Two things are open.',
  rules: 4,
});

/** The store, and its tables of the page over a connection of their own. */
function open(options: { readOnly?: boolean } = {}) {
  const store = new SqliteStore(path, options);
  const db = new DatabaseSync(path, options);
  const close = () => {
    db.close();
    store.close();
  };
  return { store, pages: new PageTables(db), close };
}
type Opened = ReturnType<typeof open>;

function fill({ store, pages }: Opened, id: string): void {
  store.upsertSession(summary(id));
  fillPages(pages, id);
}

function fillPages(pages: PageTables, id: string): void {
  pages.putAway(id, AT, AT);
  pages.writeRow(id, { v: 1, seq: 3, json: '{"v":1}' });
  pages.writeAnswer(id, answerOf('t1'));
  pages.writeWords(id, { seq: 3, words: `basket ${id}` });
}

/** The tables of 0.9.0 are those of today without these four. */
function asOlder(): void {
  raw((db) => {
    for (const table of TABLES) db.exec(`DROP TABLE ${table}`);
  });
}

/** In the layout from before the one that compacting makes. */
function asLoose(): void {
  raw((db) => {
    db.exec("DELETE FROM meta WHERE key LIKE 'storage_layout_%'");
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA page_size = 4096; VACUUM;');
  });
}

function raw<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const count = (table: string, where = '1') =>
  raw((db) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get()?.n));

const allTables = () =>
  raw((db) =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(({ name }) => name),
  );

describe('what is kept', () => {
  it('gives back what was written, and nothing for a session that has nothing', () => {
    const opened = open();
    const { store, pages } = opened;
    fill(opened, 'a');
    store.upsertSession(summary('b'));
    expect(pages.putAwayOf('a')).toEqual({ at: AT, lastEventAt: AT });
    expect(pages.row('a')).toEqual({ v: 1, seq: 3, json: '{"v":1}' });
    expect(pages.answers('a')).toEqual([answerOf('t1')]);
    expect(pages.words('a')).toEqual({ seq: 3, words: 'basket a' });

    expect(pages.putAwayOf('b')).toBeUndefined();
    expect(pages.row('b')).toBeUndefined();
    expect(pages.answers('b')).toEqual([]);
    expect(pages.words('b')).toBeUndefined();
    opened.close();
  });

  it('writes nothing about a session that is not there', () => {
    const opened = open();
    const { pages } = opened;
    expect(pages.putAway('gone', AT, AT)).toBe(false);
    expect(pages.writeRow('gone', { v: 1, seq: 3, json: '{}' })).toBe(false);
    expect(pages.writeAnswer('gone', answerOf('t1'))).toBe(false);
    expect(pages.writeWords('gone', { seq: 3, words: 'basket' })).toBe(false);
    opened.close();
    for (const table of TABLES) expect(count(table), table).toBe(0);
  });

  it('never puts an older row or older words in the place of newer ones', () => {
    const opened = open();
    const { pages } = opened;
    fill(opened, 'a');
    expect(pages.writeRow('a', { v: 1, seq: 2, json: '"old"' })).toBe(false);
    expect(pages.writeWords('a', { seq: 2, words: 'old' })).toBe(false);
    expect(pages.row('a')?.json).toBe('{"v":1}');
    expect(pages.words('a')?.words).toBe('basket a');
    // Something else than an entry changed.
    expect(pages.writeRow('a', { v: 1, seq: 3, json: '"again"' })).toBe(true);
    // Another version counts as missing.
    expect(pages.writeRow('a', { v: 2, seq: 0, json: '"other"' })).toBe(true);
    expect(pages.row('a')).toEqual({ v: 2, seq: 0, json: '"other"' });
    opened.close();
  });

  it('keeps one answer for each request, and leaves out a model that nobody named', () => {
    const opened = open();
    const { pages } = opened;
    fill(opened, 'a');
    const { model: _, ...unnamed } = answerOf('t2', 5);
    pages.writeAnswer('a', unnamed);
    pages.writeAnswer('a', { ...answerOf('t1'), text: 'Nothing is open.' });
    expect(pages.answers('a')).toEqual([{ ...answerOf('t1'), text: 'Nothing is open.' }, unnamed]);
    expect(pages.deleteAnswer('a', 't1')).toBe(true);
    expect(pages.deleteAnswer('a', 't1')).toBe(false);
    expect(pages.answers('a')).toEqual([unnamed]);
    opened.close();
  });

  it('finds the rows that say what an agent does now, and not those that only quote such words', () => {
    const { store, pages } = open();
    const row = (id: string, more: object, v = 1) =>
      pages.writeRow(id, { v, seq: 3, json: JSON.stringify({ v, requests: 1, ...more }) });
    for (const id of ['works', 'waits', 'quotes', 'ended', 'older'])
      store.upsertSession(summary(id));
    row('works', { state: 'works', known: 'nothing' });
    row('waits', { state: 'waits', waits: { for: 'answer', since: AT } });
    row('quotes', { first: 'Why does it say {"state":"works"}?', state: 'answered' });
    row('ended', { state: 'ended' });
    row('older', { state: 'works' }, 2);
    expect(pages.rowsOfNow(1).sort()).toEqual(['waits', 'works']);
  });

  it('finds the answers that were cleaned with older rules for secrets', () => {
    const opened = open();
    const { pages } = opened;
    for (const id of ['a', 'b', 'c']) fill(opened, id);
    pages.writeAnswer('a', { ...answerOf('t2'), rules: 6 });
    pages.writeAnswer('b', { ...answerOf('t1'), rules: 5 });
    expect(pages.withOlderAnswers(4)).toEqual([]);
    expect(pages.withOlderAnswers(5)).toEqual(['a', 'c']);
    expect(pages.withOlderAnswers(6)).toEqual(['a', 'b', 'c']);
    opened.close();
    asOlder();
    const older = open({ readOnly: true });
    expect(older.pages.withOlderAnswers(9)).toEqual([]);
    older.close();
  });

  it('drops row and words when the texts of a session were cleaned', () => {
    const opened = open();
    const { store, pages } = opened;
    fill(opened, 'a');
    fill(opened, 'b');
    store.rewriteSessionText('a', summary('a'), {} as never);
    expect(pages.row('a')).toBeUndefined();
    expect(pages.words('a')).toBeUndefined();
    expect(pages.putAwayOf('a')).toBeDefined();
    expect(pages.answers('a')).toHaveLength(1);
    expect(pages.row('b')).toBeDefined();
    opened.close();
  });
});

describe('a store that 0.9.0 wrote', () => {
  beforeEach(() => {
    const opened = open();
    const { store } = opened;
    fill(opened, 'a');
    fill(opened, 'b');
    store.forgetSession('b');
    store.eraseForgotten();
    opened.close();
  });

  it('answers with nothing to a command that only reads', () => {
    asOlder();
    const opened = open({ readOnly: true });
    const { store, pages } = opened;
    expect(store.listSessions()).toHaveLength(1);
    expect(store.sessionsNotErased()).toEqual([]);
    expect(pages.putAwayOf('a')).toBeUndefined();
    expect(pages.row('a')).toBeUndefined();
    expect(pages.answers('a')).toEqual([]);
    expect(pages.words('a')).toBeUndefined();
    opened.close();
    expect(allTables()).not.toContain('session_rows');
  });

  it('is measured without them by a command that only reads', () => {
    asOlder();
    const { store, close } = open({ readOnly: true });
    expect(store.storageComposition().sessions).toBe(1);
    expect(store.previewStorageDeletion({ kind: 'all' }).sessions).toBe(1);
    close();
  });

  it('opens on a full disk without them, and gets all of them at the next start', () => {
    asOlder();
    const { exec } = DatabaseSync.prototype;
    const disk = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql.includes('session_words')) {
        exec.call(this, 'CREATE TABLE session_put_away (id TEXT)');
        throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
      }
      return exec.call(this, sql);
    });
    const full = open();
    disk.mockRestore();
    expect(full.store.listSessions()).toHaveLength(1);
    expect(full.pages.putAway('a', AT, AT)).toBe(false);
    full.close();
    expect(allTables()).not.toContain('session_put_away');

    const later = open();
    fill(later, 'a');
    expect(later.pages.putAwayOf('a')).toBeDefined();
    later.close();
  });

  it('gets the tables when a daemon opens it, without a new version', () => {
    const version = () =>
      raw((db) => db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value);
    const before = version();
    asOlder();
    const opened = open();
    const { pages } = opened;
    fill(opened, 'a');
    expect(pages.words('a')).toBeDefined();
    opened.close();
    expect(version()).toBe(before);
  });

  it('can be compacted, and what the tables hold is copied', () => {
    asOlder();
    asLoose();
    optimizeStoreLayout(path, { availableBytes: Number.MAX_SAFE_INTEGER });
    expect(allTables()).toEqual(expect.arrayContaining(TABLES));

    const opened = open();
    fill(opened, 'a');
    opened.close();
    asLoose();
    optimizeStoreLayout(path, { availableBytes: Number.MAX_SAFE_INTEGER });
    const copy = open();
    expect(copy.pages.answers('a')).toEqual([answerOf('t1')]);
    expect(copy.pages.words('a')).toEqual({ seq: 3, words: 'basket a' });
    copy.close();
  });

  it('loses the words of a session that 0.9.0 removed, at the next start', () => {
    raw((db) => {
      // As 0.9.0 does it: it writes the line about the session and does not know of the words.
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(`INSERT INTO session_tombstones VALUES ('a', '${AT}', '${AT}', 'forgotten')`);
      db.exec("DELETE FROM sessions WHERE id = 'a'");
    });
    for (const table of TABLES) expect(count(table), table).toBe(table === 'session_words' ? 1 : 0);
    const opened = open();
    const { store } = opened;
    expect(store.sessionsNotErased()).toEqual(['a']);
    expect(store.eraseForgotten()).toBe(true);
    opened.close();
    expect(count('session_words')).toBe(0);
  });
});

describe('what a deletion leaves readable in the file', () => {
  const secret = (i: number) => `zebra${i}quartz`;
  /** Sessions large enough that their entries fill pages, which are then split and joined. */
  function write(store: SqliteStore, from: number, until: number): void {
    for (let i = from; i < until; i++) {
      store.upsertSession({ ...summary(`s${i}`), title: secret(i) });
      const words = (n: number) => `${secret(i)} ${'words '.repeat(5 + n * 9)}`;
      store.insertChanges(
        Array.from({ length: 8 }, (_, n) => ({
          sessionId: `s${i}`,
          seq: n,
          ordinal: 0,
          ts: AT,
          facet: 'work',
          summary: words((i * 7 + n * 13) % 20),
          epistemic: 'observed',
        })) as never,
        'r',
      );
    }
  }
  const traces = (ids: number[]) => {
    const files = [path, `${path}-wal`].filter((file) => existsSync(file));
    const bytes = Buffer.concat(files.map((file) => readFileSync(file)));
    return ids.filter((i) => bytes.includes(secret(i)));
  };
  const thirds = Array.from({ length: 50 }, (_, i) => i * 3);

  /** As 0.9.0 does it, which knows of no mark and does not overwrite what it deletes. */
  function forgetAsOlder(ids: number[], at = new Date(Date.now() + 1_000).toISOString()): void {
    raw((db) => {
      db.exec('PRAGMA secure_delete = OFF');
      for (const i of ids) {
        db.exec(`INSERT INTO session_tombstones VALUES ('s${i}', '${at}', '${at}', 'forgotten')`);
        for (const [table, key] of [
          ['changes', 'session_id'],
          ['sessions', 'id'],
        ])
          db.exec(`DELETE FROM ${table} WHERE ${key} = 's${i}'`);
      }
    });
  }

  it('is nothing after the store was compacted', () => {
    const { store, close } = open();
    write(store, 0, 150);
    close();
    asLoose();
    optimizeStoreLayout(path, { availableBytes: Number.MAX_SAFE_INTEGER });
    const compacted = new SqliteStore(path);
    expect(compacted.pagesAreClean()).toBe(true);
    for (const i of thirds) compacted.forgetSession(`s${i}`);
    compacted.eraseRemoved();
    compacted.close();
    expect(traces(thirds)).toEqual([]);
    expect(traces([1])).toEqual([1]);
  });

  it('is nothing after 0.9.0 deleted, once this version cleans again', () => {
    const { store, close } = open();
    write(store, 0, 150);
    close();
    forgetAsOlder(thirds);
    expect(traces(thirds).length).toBeGreaterThan(0);
    const again = new SqliteStore(path);
    expect(again.pagesAreClean()).toBe(false);
    again.eraseRemoved();
    expect(again.pagesAreClean()).toBe(true);
    again.close();
    expect(traces(thirds)).toEqual([]);
  });

  it('is cleaned by the daemon after 0.9.0 deleted, without going over the sessions', async () => {
    const clean = async () => {
      const store = new SqliteStore(path);
      const read = vi.spyOn(store, 'eventsAfter');
      const cleaning = new HistoryCleaning({
        store,
        log: { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger,
        isPaused: () => false,
        isQuiet: () => true,
        release: () => true,
      });
      cleaning.start();
      await cleaning.settled();
      cleaning.leave();
      const result = [store.pagesAreClean(), store.historyCleaning()?.phase, read.mock.calls];
      store.close();
      return result;
    };
    const { store, close } = open();
    write(store, 0, 150);
    close();
    await clean();
    forgetAsOlder(thirds);
    expect(traces(thirds).length).toBeGreaterThan(0);
    expect(await clean()).toEqual([true, 'done', []]);
    expect(traces(thirds)).toEqual([]);
  });

  it('is looked for again only when an older version wrote or deleted', () => {
    const done = {
      redactionVersion: '1',
      phase: 'done' as const,
      afterSession: 's9',
      changedSessions: 0,
      changedEvents: 0,
      failedSessions: 0,
      ownUntil: AT,
    };
    const { store, close } = open();
    write(store, 0, 10);
    store.forgetSession('s0');
    store.saveHistoryCleaning(done);
    close();
    // What this version wrote and deleted itself is no reason.
    let next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(true);
    expect(next.historyCleaning()).toEqual(done);
    write(next, 10, 12);
    next.forgetSession('s1');
    // As the daemon does it at its end.
    next.saveHistoryCleaning({ ...done, ownUntil: new Date().toISOString() });
    next.close();
    new SqliteStore(path, { readOnly: true }).close();
    // Nor is an agent that it started itself, also when it was killed after that.
    vi.useFakeTimers({ now: Date.now() + 1_000, toFake: ['Date'] });
    const killed = new SqliteStore(path);
    killed.refuseHelper('helper');
    vi.useRealTimers();
    next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(true);
    expect(next.historyCleaning()?.phase).toBe('done');
    next.close();
    killed.close();

    // Deletions alone leave the cleaning no session to read, so its last part is due again.
    forgetAsOlder([2]);
    next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(false);
    expect(next.historyCleaning()).toMatchObject({ phase: 'pages', afterSession: 's9' });
    next.saveHistoryCleaning(done);
    next.rebuildPages();
    next.close();

    // A session that it wrote is read, and the pages come after that by themselves.
    raw((db) =>
      db.exec("UPDATE sessions SET updated_at = '2100-01-01T00:00:00.000Z' WHERE id = 's5'"),
    );
    next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(false);
    expect(next.historyCleaning()).toEqual(done);
    // Written anew once, and not again at each start until that time has come.
    next.rebuildPages();
    next.close();
    next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(true);
    next.close();
  });

  it('is nothing after a crash, or after a clock that was ahead, when only this version wrote', () => {
    const { store, close } = open();
    write(store, 0, 3);
    close();
    // Neither is closed, as after `kill -9`.
    const killed = new SqliteStore(path);
    write(killed, 3, 5);
    killed.forgetSession('s0');
    const ahead = new SqliteStore(path);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2099-01-01T00:00:00.000Z') });
    write(ahead, 5, 7);
    ahead.forgetSession('s1');
    vi.useRealTimers();
    expect(ahead.sessionTombstone('s1')?.deletedAt).toBe('2099-01-01T00:00:00.000Z');

    const next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(true);
    for (const one of [next, ahead, killed]) one.close();
  });

  it('is seen also when the clock of the older version was behind', () => {
    const { store, close } = open();
    write(store, 0, 3);
    close();
    forgetAsOlder([1], '2020-01-01T00:00:00.000Z');
    const next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(false);
    next.close();
  });

  it('is remembered when the disk has no room to note it, and what is stored is shown', () => {
    const { store, close } = open();
    write(store, 0, 3);
    close();
    raw((db) => db.exec(`UPDATE sessions SET updated_at = '${AT}' WHERE id = 's1'`));
    const { prepare } = DatabaseSync.prototype;
    const disk = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql.startsWith('DELETE FROM meta'))
        throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
      return prepare.call(this, sql);
    });
    const full = new SqliteStore(path);
    expect(full.listSessions()).toHaveLength(3);
    expect(full.pagesAreClean()).toBe(false);
    // The row of that session is the only sign, so it is not written over before it is noted.
    expect(() => full.upsertSession(summary('s1'))).toThrow('full');
    expect(() => full.forgetSession('s1')).toThrow('full');
    disk.mockRestore();
    // Writing the file anew starts with the rows, and is stopped in the middle.
    const { exec } = DatabaseSync.prototype;
    const stopped = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (/\bVACUUM\b/.test(sql)) throw new Error('stopped');
      return exec.call(this, sql);
    });
    expect(() => full.rebuildPages()).toThrow('stopped');
    stopped.mockRestore();
    full.upsertSession(summary('s1'));
    full.close();

    const next = new SqliteStore(path);
    expect(next.pagesAreClean()).toBe(false);
    next.close();
  });
});

it('takes 5,000 sessions out without their words, and erases these one at a time', () => {
  const opened = open();
  const { store } = opened;
  const ids = Array.from({ length: 5_000 }, (_, i) => `s${i}`);
  store.transaction(() => {
    for (const id of ids) store.upsertSession(summary(id));
  });
  raw((db) => {
    const pages = new PageTables(db);
    db.exec('BEGIN');
    for (const id of ids) fillPages(pages, id);
    db.exec('COMMIT');
  });
  expect(store.applyStorageDeletion({ kind: 'all' }).status).toBe('deleted');
  expect(store.listSessions()).toEqual([]);
  // The transaction left them all where they were.
  expect(count('session_words')).toBe(5_000);
  for (const table of TABLES.slice(0, 3)) expect(count(table), table).toBe(0);

  store.eraseForgotten({ sliceMs: 0 });
  expect(count('session_words')).toBe(4_999);
  store.eraseForgotten();
  expect(count('session_words')).toBe(0);
  opened.close();
});
