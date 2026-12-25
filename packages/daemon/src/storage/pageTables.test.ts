import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionSummary } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
});

describe('a store that 0.9.0 wrote', () => {
  beforeEach(() => {
    const opened = open();
    fill(opened, 'a');
    opened.close();
  });

  it('answers with nothing to a command that only reads', () => {
    asOlder();
    const opened = open({ readOnly: true });
    const { store, pages } = opened;
    expect(store.listSessions()).toHaveLength(1);
    expect(pages.putAwayOf('a')).toBeUndefined();
    expect(pages.row('a')).toBeUndefined();
    expect(pages.answers('a')).toEqual([]);
    expect(pages.words('a')).toBeUndefined();
    opened.close();
    expect(allTables()).not.toContain('session_rows');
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
});
