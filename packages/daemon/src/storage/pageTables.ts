import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { StoredEvent } from '@salidium/protocol';
import { decodeEventJson, type EncodedJson } from './sqliteEncoding.ts';
import { storeIsLocked, writeFailure } from './writeFailure.ts';

/** What the person put away, and the last entry it had then: a newer one brings it back. */
export interface PutAway {
  at: string;
  lastEventAt?: string;
}

/** A row of the list as it was stored. `v` says which version of the row it is, `seq` what it knows. */
export interface StoredRow {
  v: number;
  seq: number;
  json: string;
}

/** What another agent answered about one request. */
export interface StoredAnswer {
  turnId: string;
  seq: number;
  at: string;
  seconds: number;
  program: string;
  model?: string;
  text: string;
  /** The version of the rules for secrets with which the text was cleaned. */
  rules: number;
}

/** What the search looks through. */
export interface StoredWords {
  seq: number;
  words: string;
}

type PageTable = 'session_put_away' | 'session_rows' | 'session_answers' | 'session_words';

/*
 * They came without a new version of the store, so that 0.9.0 opens it again. The first three go
 * with their session. Words can be long, so what is left of them after a deletion is erased in
 * small steps, as events are, and not in the transaction that takes the session out.
 */
export const PAGE_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS session_put_away (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  put_away_at TEXT NOT NULL,
  last_event_at TEXT
);
CREATE TABLE IF NOT EXISTS session_rows (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  v INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_answers (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  seconds REAL NOT NULL,
  program TEXT NOT NULL,
  model TEXT,
  text TEXT NOT NULL,
  rules INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id)
);
CREATE TABLE IF NOT EXISTS session_words (
  session_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  words TEXT NOT NULL
);
`;

/** The bytes of what these tables hold for each session. No text is read for it, only its length. */
export const PAGE_BYTES = `
  SELECT session_id AS id, octet_length(json) AS b FROM session_rows
  UNION ALL SELECT session_id, octet_length(text) FROM session_answers
  UNION ALL SELECT session_id, octet_length(words) FROM session_words`;

/** The entry in `meta` that says of which version all kept words are. */
const WORDS_KEY = 'words_version';
/** So many are dropped in one transaction. Each can be 60 KB, and is written over with zeros. */
const DROPPED_AT_ONCE = 20;

const STILL_THERE = 'WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?1)';
const ANSWER = 'turn_id, seq, at, seconds, program, model, text, rules';

/**
 * The tables of the page of a session and of the list. A store that is only read can lack them,
 * when no Salidium that knows them has written to it yet: then each question is answered with
 * nothing. So a statement is made at its first use and never when the store is opened.
 */
export class PageTables {
  private readonly db: DatabaseSync;
  private readonly there = new Set<PageTable>();
  private readonly prepared = new Map<string, StatementSync>();
  /** The version of the words to come, while the store can still hold some of another one. */
  private wordsToCome: number | undefined;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  has(table: PageTable): boolean {
    if (this.there.has(table)) return true;
    const found = this.db
      .prepare("SELECT 1 AS yes FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (found) this.there.add(table);
    return found !== undefined;
  }

  private on(table: PageTable, sql: string): StatementSync | undefined {
    return this.has(table) ? this.statement(sql) : undefined;
  }

  private statement(sql: string): StatementSync {
    let statement = this.prepared.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.prepared.set(sql, statement);
    }
    return statement;
  }

  private events(sql: string, ...values: Array<string | number>): StoredEvent[] {
    const rows = this.statement(sql).all(...values) as Array<{ json: EncodedJson }>;
    return rows.map(({ json }) => decodeEventJson(json));
  }

  /**
   * What was asked, said and called in a session up to an entry, on which branches it was and when
   * its program began and ended. What the calls gave back is left out: that is most of a record, and
   * it is not decoded for this.
   */
  said(sessionId: string, untilSeq: number): StoredEvent[] {
    return this.events(
      `SELECT json FROM events WHERE session_id = ? AND seq <= ?
         AND kind IN ('session.started', 'session.updated', 'session.ended', 'turn.started',
                      'turn.ended', 'agent.message', 'tool.called') ORDER BY seq`,
      sessionId,
      untilSeq,
    );
  }

  /** Entries of some turns, and some by their number, that lie outside of a range. */
  outside(
    sessionId: string,
    range: { from: number; until: number },
    turns: readonly string[],
    seqs: readonly number[],
  ): StoredEvent[] {
    return this.events(
      `SELECT json FROM events WHERE session_id = ? AND NOT seq BETWEEN ? AND ?
         AND (turn_id IN (SELECT value FROM json_each(?)) OR seq IN (SELECT value FROM json_each(?)))
       ORDER BY seq`,
      sessionId,
      range.from,
      range.until,
      JSON.stringify(turns),
      JSON.stringify(seqs),
    );
  }

  /**
   * Sessions without a row of this version, or whose row knows fewer entries than they have, the
   * newest first. Only those that the present reducer has read, and none of Salidium's own.
   */
  withoutRow(version: number, reducerVersion: string, limit: number, since = ''): string[] {
    const older = `r.v <> ${Math.trunc(version)}`;
    return this.lacking('session_rows', older, reducerVersion, limit, since);
  }

  /** The same for the words. */
  withoutWords(reducerVersion: string, limit: number, since = ''): string[] {
    return this.lacking('session_words', '0', reducerVersion, limit, since);
  }

  private lacking(
    table: 'session_rows' | 'session_words',
    older: string,
    reducerVersion: string,
    limit: number,
    since: string,
  ): string[] {
    const rows = this.on(
      table,
      `SELECT s.id FROM sessions s LEFT JOIN ${table} r ON r.session_id = s.id
       WHERE s.internal = 0 AND s.latest_seq >= 0 AND ifnull(s.last_event_at, '') >= ?
         AND (r.seq IS NULL OR r.seq < s.latest_seq OR ${older})
         AND EXISTS (SELECT 1 FROM checkpoints c
                     WHERE c.session_id = s.id AND c.reducer_version = ?)
       ORDER BY s.last_event_at DESC, s.id LIMIT ?`,
    )?.all(since, reducerVersion, limit) as Array<{ id: string }> | undefined;
    return rows?.map(({ id }) => id) ?? [];
  }

  /** False when there is no such session. */
  putAway(sessionId: string, at: string, lastEventAt: string | undefined): boolean {
    const written = this.on(
      'session_put_away',
      `INSERT INTO session_put_away (session_id, put_away_at, last_event_at)
       SELECT ?1, ?2, ?3 ${STILL_THERE}
       ON CONFLICT(session_id) DO UPDATE SET
         put_away_at = excluded.put_away_at, last_event_at = excluded.last_event_at`,
    )?.run(sessionId, at, lastEventAt ?? null);
    return Boolean(written?.changes);
  }

  /** False when it was not put away. */
  restore(sessionId: string): boolean {
    return Boolean(
      this.on('session_put_away', 'DELETE FROM session_put_away WHERE session_id = ?')?.run(
        sessionId,
      ).changes,
    );
  }

  putAwayOf(sessionId: string): PutAway | undefined {
    const row = this.on(
      'session_put_away',
      'SELECT put_away_at, last_event_at FROM session_put_away WHERE session_id = ?',
    )?.get(sessionId) as { put_away_at: string; last_event_at: string | null } | undefined;
    return (
      row && {
        at: row.put_away_at,
        ...(row.last_event_at === null ? {} : { lastEventAt: row.last_event_at }),
      }
    );
  }

  /**
   * False when nothing was written: there is no such session, or its row knows more entries. A row
   * of another version counts as missing, so it is replaced whatever it knows.
   */
  writeRow(sessionId: string, row: StoredRow): boolean {
    const written = this.on(
      'session_rows',
      `INSERT INTO session_rows (session_id, v, seq, json)
       SELECT ?1, ?2, ?3, ?4 ${STILL_THERE}
       ON CONFLICT(session_id) DO UPDATE SET v = excluded.v, seq = excluded.seq, json = excluded.json
         WHERE excluded.v <> session_rows.v OR excluded.seq >= session_rows.seq`,
    )?.run(sessionId, row.v, row.seq, row.json);
    return Boolean(written?.changes);
  }

  row(sessionId: string): StoredRow | undefined {
    const row = this.on(
      'session_rows',
      'SELECT v, seq, json FROM session_rows WHERE session_id = ?',
    )?.get(sessionId) as StoredRow | undefined;
    return row && { v: row.v, seq: row.seq, json: row.json };
  }

  /**
   * The sessions whose row says that the agent works or waits. No other row changes by time alone, or
   * because the computer was started again.
   */
  rowsOfNow(version: number): string[] {
    const rows = this.on(
      'session_rows',
      `SELECT session_id AS id FROM session_rows
       WHERE v = ?
         AND (instr(json, '"state":"works"') > 0 OR instr(json, '"state":"waits"') > 0)`,
    )?.all(version) as Array<{ id: string }> | undefined;
    return rows?.map(({ id }) => id) ?? [];
  }

  /** Whether the present reducer has read a session, so that not all its entries are read again. */
  isRead(sessionId: string, reducerVersion: string): boolean {
    const found = this.statement(
      'SELECT 1 FROM checkpoints WHERE session_id = ? AND reducer_version = ? LIMIT 1',
    ).get(sessionId, reducerVersion);
    return found !== undefined;
  }

  /** The answer to a request takes the place of an earlier one to the same request. */
  writeAnswer(sessionId: string, answer: StoredAnswer): boolean {
    const written = this.on(
      'session_answers',
      `INSERT INTO session_answers (session_id, ${ANSWER})
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 ${STILL_THERE}
       ON CONFLICT(session_id, turn_id) DO UPDATE SET
         seq = excluded.seq, at = excluded.at, seconds = excluded.seconds,
         program = excluded.program, model = excluded.model, text = excluded.text,
         rules = excluded.rules`,
    )?.run(
      sessionId,
      answer.turnId,
      answer.seq,
      answer.at,
      answer.seconds,
      answer.program,
      answer.model ?? null,
      answer.text,
      answer.rules,
    );
    return Boolean(written?.changes);
  }

  /** All answers about a session, in the order of the entries that they knew. */
  answers(sessionId: string): StoredAnswer[] {
    const rows = (this.on(
      'session_answers',
      `SELECT ${ANSWER} FROM session_answers WHERE session_id = ? ORDER BY seq, turn_id`,
    )?.all(sessionId) ?? []) as Array<
      Omit<StoredAnswer, 'turnId' | 'model'> & { turn_id: string; model: string | null }
    >;
    return rows.map(({ turn_id, model, seq, at, seconds, program, text, rules }) => ({
      turnId: turn_id,
      seq,
      at,
      seconds,
      program,
      ...(model === null ? {} : { model }),
      text,
      rules,
    }));
  }

  /** Sessions with an answer that was cleaned with older rules for secrets than these. */
  withOlderAnswers(rules: number): string[] {
    const rows = this.on(
      'session_answers',
      'SELECT DISTINCT session_id AS id FROM session_answers WHERE rules < ? ORDER BY id',
    )?.all(rules) as Array<{ id: string }> | undefined;
    return rows?.map(({ id }) => id) ?? [];
  }

  deleteAnswer(sessionId: string, turnId: string): boolean {
    return Boolean(
      this.on(
        'session_answers',
        'DELETE FROM session_answers WHERE session_id = ? AND turn_id = ?',
      )?.run(sessionId, turnId).changes,
    );
  }

  /**
   * Says of which version the words have to be. A number for each session would need another column,
   * so one entry speaks for all. When it names another version, or is not there, the kept words count
   * as missing and none are written beside them, until `dropOtherWords` has dropped the last one.
   */
  expectWords(version: number): void {
    const kept = this.statement('SELECT value FROM meta WHERE key = ?').get(WORDS_KEY);
    this.wordsToCome = kept?.value === String(version) ? undefined : version;
    if (this.wordsToCome === undefined) return;
    if (this.on('session_words', 'SELECT 1 FROM session_words LIMIT 1')?.get()) return;
    try {
      this.dropOtherWords();
    } catch (error) {
      // It is tried again with the others, which wait for the store.
      if (!writeFailure(error) && !storeIsLocked(error)) throw error;
    }
  }

  /** Drops a few of them, so that other work has its turn. True when none is left. */
  dropOtherWords(): boolean {
    if (this.wordsToCome === undefined) return true;
    const dropped = this.on(
      'session_words',
      `DELETE FROM session_words
        WHERE session_id IN (SELECT session_id FROM session_words LIMIT ${DROPPED_AT_ONCE})`,
    )?.run().changes;
    if (Number(dropped ?? 0) >= DROPPED_AT_ONCE) return false;
    this.statement(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(WORDS_KEY, String(this.wordsToCome));
    this.wordsToCome = undefined;
    return true;
  }

  /** The words, as far as they are of the version that is expected. */
  private onWords(sql: string): StatementSync | undefined {
    return this.wordsToCome === undefined ? this.on('session_words', sql) : undefined;
  }

  /** As with a row: false for a session that is gone, or when the stored words know more entries. */
  writeWords(sessionId: string, words: StoredWords): boolean {
    const written = this.onWords(
      `INSERT INTO session_words (session_id, seq, words)
       SELECT ?1, ?2, ?3 ${STILL_THERE}
       ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq, words = excluded.words
         WHERE excluded.seq >= session_words.seq`,
    )?.run(sessionId, words.seq, words.words);
    return Boolean(written?.changes);
  }

  words(sessionId: string): StoredWords | undefined {
    const row = this.onWords('SELECT seq, words FROM session_words WHERE session_id = ?')?.get(
      sessionId,
    ) as StoredWords | undefined;
    return row && { seq: row.seq, words: row.words };
  }

  /** The sessions whose words are kept. */
  withWords(): Set<string> {
    const rows = this.onWords('SELECT session_id AS id FROM session_words')?.all();
    return new Set(rows?.map(({ id }) => String(id)));
  }

  /** The words of some sessions. One that has none or is deleted is not among them. */
  wordsOf(sessionIds: readonly string[]): Array<StoredWords & { id: string }> {
    const rows = this.onWords(
      `SELECT session_id AS id, seq, words FROM session_words
        WHERE session_id IN (SELECT value FROM json_each(?))
          AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = session_id)`,
    )?.all(JSON.stringify(sessionIds)) as Array<StoredWords & { id: string }> | undefined;
    return rows ?? [];
  }

  bytesOf(sessionId: string): number {
    const sum = this.on(
      'session_words',
      `SELECT ifnull(sum(b), 0) AS bytes FROM (${PAGE_BYTES}) WHERE id = ?`,
    )?.get(sessionId) as { bytes: number } | undefined;
    return sum?.bytes ?? 0;
  }

  /** Drops what was made out of the texts of a session, because these have changed. */
  dropDerived(sessionId: string): void {
    this.on('session_rows', 'DELETE FROM session_rows WHERE session_id = ?')?.run(sessionId);
    this.on('session_words', 'DELETE FROM session_words WHERE session_id = ?')?.run(sessionId);
  }
}
