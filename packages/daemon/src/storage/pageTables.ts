import type { DatabaseSync, StatementSync } from 'node:sqlite';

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
    if (!this.has(table)) return undefined;
    let statement = this.prepared.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.prepared.set(sql, statement);
    }
    return statement;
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

  deleteAnswer(sessionId: string, turnId: string): boolean {
    return Boolean(
      this.on(
        'session_answers',
        'DELETE FROM session_answers WHERE session_id = ? AND turn_id = ?',
      )?.run(sessionId, turnId).changes,
    );
  }

  /** As with a row: false for a session that is gone, or when the stored words know more entries. */
  writeWords(sessionId: string, words: StoredWords): boolean {
    const written = this.on(
      'session_words',
      `INSERT INTO session_words (session_id, seq, words)
       SELECT ?1, ?2, ?3 ${STILL_THERE}
       ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq, words = excluded.words
         WHERE excluded.seq >= session_words.seq`,
    )?.run(sessionId, words.seq, words.words);
    return Boolean(written?.changes);
  }

  words(sessionId: string): StoredWords | undefined {
    const row = this.on(
      'session_words',
      'SELECT seq, words FROM session_words WHERE session_id = ?',
    )?.get(sessionId) as StoredWords | undefined;
    return row && { seq: row.seq, words: row.words };
  }

  /** Drops what was made out of the texts of a session, because these have changed. */
  dropDerived(sessionId: string): void {
    this.on('session_rows', 'DELETE FROM session_rows WHERE session_id = ?')?.run(sessionId);
    this.on('session_words', 'DELETE FROM session_words WHERE session_id = ?')?.run(sessionId);
  }
}
