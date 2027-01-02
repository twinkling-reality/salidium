import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { isOwnSummary, isOwnText, type RunState } from '@salidium/core';
import type {
  CanonicalEvent,
  SemanticChange,
  SessionSummary,
  StorageComposition,
  StorageDeletionPreview,
  StorageDeletionScope,
  StoredEvent,
} from '@salidium/protocol';
import { OPERATIONS_CONTRACT_VERSION } from '@salidium/protocol';
import { explainerFolder, isExplainerFolder } from '../enrich/explainerFolder.ts';
import { compactionShortage } from './compactionRoom.ts';
import { PAGE_BYTES, PAGE_TABLES_DDL, PageTables } from './pageTables.ts';
import type {
  AppliedStorageDeletion,
  AuditMessageRow,
  CheckpointRow,
  HealthHistorySample,
  HistoryCleaningRecord,
  KnownSession,
  RawRecordFingerprint,
  ReingestJob,
  RetentionDays,
  RetentionPreview,
  SalidiumStore,
  SalidiumStoreFactory,
  SessionNeedingReplay,
  SessionSearchResult,
  SessionToClean,
  SessionTombstone,
  SourceCursor,
  UsageBackfillProgress,
  UsageTotals,
} from './salidiumStore.ts';
import {
  canonicalizeTimestamp,
  comparableEvent,
  decodeCheckpoint,
  decodeEventJson,
  type EncodedJson,
  encodeCheckpoint,
  encodeEventJson,
  MAX_RAW_FINGERPRINT_CONFLICTS,
  OPTIMIZED_STORE_PAGE_SIZE,
  registerEventDecoder,
  STORAGE_LAYOUT_VERSION,
} from './sqliteEncoding.ts';
import {
  DDL,
  eventReferencedSources,
  eventsTableHasRowid,
  existingSchemaVersion,
  hasOptimizedStorageLayout,
  INGEST_PARSER_REVISION,
  migrateToSchema2,
  migrateToSchema3,
  migrateToSchema4,
  migrateToSchema5,
  migrateToSchema6,
  migrateToSchema7,
  migrateToSchema8,
  rejectNewerSchema,
  SCHEMA_6_DDL,
  SCHEMA_7_DDL,
  SCHEMA_VERSION,
} from './sqliteSchema.ts';
import { sessionsWithUnreadWork } from './unreadWork.ts';
import { vacuumAside } from './vacuumAside.ts';
import { writeFailure } from './writeFailure.ts';

export {
  decodeCheckpointValue,
  decodeEventJson,
  decodeEventJsonValue,
  EVENT_COMPRESS_MIN_BYTES,
  encodeCheckpointValue,
  encodeEventJson,
  MAX_RAW_FINGERPRINT_CONFLICTS,
  OPTIMIZED_STORE_PAGE_SIZE,
  STORAGE_LAYOUT_VERSION,
} from './sqliteEncoding.ts';
export { INGEST_PARSER_REVISION, SCHEMA_VERSION } from './sqliteSchema.ts';

/** How many rows the session list asks for when nobody says otherwise. */
export const SESSION_PAGE = 500;

/**
 * A window over the sessions a reader could want, and the two numbers that say what it is a window
 * *of*. `matched` counts the whole matched set, `total` every user session in the store; `sessions`
 * is the newest `limit` of the matched set. All three are counted, none is derived from another.
 */
/*
 * One predicate for "a session a person might want to read", shared by the search and its count so
 * the rows and the number can never be answers to different questions.
 *
 * Schema 8 materializes this classification and `upsertSession` keeps it, see `isOwnSummary`.
 *
 * `instr`, not `LIKE`, everywhere: LIKE reads `_` and `%` as wildcards and these fields are full of
 * paths. `instr` matches the literal-substring behavior the UI defines.
 */
const REAL_SESSION = `internal = 0`;
/** What `KnownSession` holds. */
const KNOWN = `SELECT id, provider_session_id AS providerSessionId, title,
       json_extract(summary_json, '$.titleSource') AS titleSource,
       json_extract(summary_json, '$.worktree.mainRoot') AS mainRoot,
       repo_root AS repoRoot, cwd, last_event_at AS lastEventAt, latest_seq AS latestSeq,
       activity_at AS at
  FROM sessions`;

/*
 * Salidium's own helpers run in a folder called explainer. An older version also took a person's
 * session for one of them when it opened with the same words, so those are judged again too.
 */
const WORTH_JUDGING_AGAIN = `s.latest_seq >= 0
          AND (s.internal = 0 OR (s.cwd <> ''
            AND rtrim(s.cwd, '/') NOT LIKE '%/.salidium/explainer'
            AND rtrim(s.cwd, '\\') NOT LIKE '%\\.salidium\\explainer'
            AND rtrim(s.cwd, '/') <> ?
            AND rtrim(s.cwd, '\\') <> ?
            AND rtrim(s.cwd, '/') <> ?
            AND rtrim(s.cwd, '\\') <> ?))`;

function explainerFolders(): [string, string] {
  const own = explainerFolder();
  try {
    return [own, realpathSync(own)];
  } catch {
    try {
      return [own, join(realpathSync(dirname(own)), basename(own))];
    } catch {
      return [own, own];
    }
  }
}

/*
 * Every typed word has to appear somewhere in the row's name, repo, path or provider session id:
 * the same conjunction, over the same four fields, that the list's own matcher used when this ran
 * in the browser. The id is in there because it is the only thing a "Nothing recorded" row shows,
 * so leaving it out would make the one group a reader has to search the one group they cannot.
 *
 * Terms arrive as a JSON array so the statement text is fixed however many words were typed, and
 * are lowercased by the caller. SQLite's `lower()` is ASCII-only, so casing rules for arbitrary
 * user text remain a limitation rather than an implied Unicode guarantee.
 */
const MATCHES_TERMS = `NOT EXISTS (
             SELECT 1 FROM json_each(?)
              WHERE instr(
                      lower(COALESCE(title, '') || ' ' || COALESCE(repo_root, '') || ' ' ||
                            COALESCE(cwd, '') || ' ' || provider_session_id),
                      json_each.value) = 0)`;

const HISTORY_CLEANING_KEY = 'history_cleaning';
const PAGES_CLEAN_KEY = 'pages_clean';
/** The reason in `session_tombstones` for an agent that Salidium itself started. */
const HELPER = 'helper';
/**
 * How this version ends the time at which it wrote or removed a session or read a file. Version 0.9.0
 * ends it with `Z`, which says the same time, so its end tells who wrote it, whatever the clock said.
 */
const OWN_ZONE = '+00:00';
const ownTime = (time: string) => time.replace(/Z$/, OWN_ZONE);
const HASHES_TIDY_KEY = 'hashes_tidy';
const TIDY_ROWS = 200;
/**
 * So many events of a session are measured at once, and in so many places. Twenty come within four
 * percent of all of them on a real week of 545,000 events, which takes a minute to add up in turns.
 */
const BYTES_STEP = 50;
const BYTES_PLACES = 20;
const WIPE_TABLE = 'wipe_free_pages';
const WIPE_SLICE_BYTES = 8 * 1024 * 1024;
/** How large the write log gets before SQLite moves it into the database file and starts it again. */
const WRITE_LOG_BYTES = 2 * 1024 * 1024;

/** What a session recorded, and how many rows of it one transaction erases. A checkpoint can be large. */
const ERASED_BY_ROWS = [
  { table: 'events', key: 'seq', rows: 200 },
  { table: 'changes', key: 'seq, ordinal', rows: 200 },
  { table: 'checkpoints', key: 'seq', rows: 1 },
  { table: 'raw_record_fingerprints', key: 'event_id', rows: 200 },
  { table: 'usage_messages', key: 'lane, message_id', rows: 200 },
  { table: 'session_words', key: 'session_id', rows: 1 },
  { table: 'reingest_jobs', key: 'id', rows: 200 },
] as const;

export class SqliteStore implements SalidiumStore {
  private readonly db: DatabaseSync;
  private readonly eventsHaveRowid: boolean;
  /** An older version wrote to this store, and there was no room to note it. See `doubtPages`. */
  private isInDoubt = false;
  private rebuilding: Promise<boolean> | undefined;
  private readonly stmts;
  private pageTables: PageTables | undefined;
  /** Forgotten sessions of which records are still in the file, read from it at the first use. */
  private unerased: Set<string> | undefined;
  private eraseRows: Array<{ rows: number; statement: StatementSync }> | undefined;

  /**
   * `readOnly` opens the store for inspection: no DDL, no migration, no write lock taken against a
   * daemon that is running. It exists for `salidium audit-claims`, and it is the default posture
   * anything diagnostic should have: a command whose whole job is to report on the store has no
   * business creating tables in it, and a read-write handle alongside the live daemon contends for
   * locks on a database the app is actively writing.
   */
  constructor(
    path: string,
    opts: { readOnly?: boolean; pageSize?: number; concurrentWriter?: boolean } = {},
  ) {
    if (opts.concurrentWriter) {
      if (!existsSync(path)) throw new Error(`no store at ${path}`);
      this.db = new DatabaseSync(path);
      try {
        // The owning daemon already installed the schema and WAL. A helper must not re-run DDL or
        // journal negotiation against that live connection; it only verifies compatibility and
        // waits for short writer transactions.
        this.db.exec(
          'PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;',
        );
        this.keepLogSmall();
        registerEventDecoder(this.db);
        rejectNewerSchema(this.db);
        const version = existingSchemaVersion(this.db);
        if (version !== SCHEMA_VERSION)
          throw new Error(
            `concurrent usage worker requires store schema ${SCHEMA_VERSION}, found ${version ?? 'unknown'}`,
          );
      } catch (error) {
        this.db.close();
        throw error;
      }
      this.eventsHaveRowid = eventsTableHasRowid(this.db);
      this.stmts = this.prepareAll();
      return;
    }
    if (opts.readOnly) {
      if (!existsSync(path)) throw new Error(`no store at ${path}`);
      this.db = new DatabaseSync(path, { readOnly: true });
      try {
        // Whoever opens the store first or closes it last holds it alone for a moment.
        this.db.exec('PRAGMA busy_timeout = 1000');
        registerEventDecoder(this.db);
        rejectNewerSchema(this.db);
        const version = existingSchemaVersion(this.db);
        if (version === undefined || version < SCHEMA_VERSION)
          throw new Error(
            `Salidium store schema ${version ?? 'unknown'} requires an offline daemon upgrade to ${SCHEMA_VERSION}`,
          );
      } catch (err) {
        this.db.close();
        throw err;
      }
      this.eventsHaveRowid = eventsTableHasRowid(this.db);
      this.stmts = this.prepareAll();
      return;
    }
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    // Existing stores can predate the private-mode rule. Repair on every read-write open rather
    // than relying on the creation mode, before any new session data is committed.
    chmodSync(path, 0o600);
    let priorVersion: number | undefined;
    let hadLegacyTables = false;
    try {
      registerEventDecoder(this.db);
      rejectNewerSchema(this.db);
      priorVersion = existingSchemaVersion(this.db);
      hadLegacyTables = Boolean(
        this.db
          .prepare("SELECT 1 AS yes FROM sqlite_master WHERE type='table' AND name='events'")
          .get(),
      );
    } catch (err) {
      this.db.close();
      throw err;
    }
    if (!hadLegacyTables) {
      const pageSize = opts.pageSize ?? OPTIMIZED_STORE_PAGE_SIZE;
      if (
        !Number.isInteger(pageSize) ||
        pageSize < 512 ||
        pageSize > 65_536 ||
        (pageSize & (pageSize - 1)) !== 0
      ) {
        this.db.close();
        throw new Error(`invalid SQLite page size: ${pageSize}`);
      }
      this.db.exec(`PRAGMA page_size = ${pageSize}`);
    }
    // The live daemon and its historical-usage worker are two intentional writers. Wait briefly
    // for the other small transaction instead of dropping an ingest/backfill batch on SQLITE_BUSY;
    // the bound also prevents lock contention from turning into an unresponsive process.
    this.db.exec('PRAGMA busy_timeout = 1000;');
    // SQLite otherwise leaves what it deletes readable in the file until the space is used again.
    this.db.exec('PRAGMA secure_delete = ON;');
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON;',
    );
    this.keepLogSmall();
    this.db.exec(DDL);
    this.addPageTables();
    if (priorVersion === undefined && !hadLegacyTables) {
      this.db.exec(SCHEMA_6_DDL);
      this.db.exec(SCHEMA_7_DDL);
      migrateToSchema8(this.db);
    }
    /*
     * The change log is derived, exactly as the state is, so it carries the version of the reducer
     * that wrote it. Without this a version bump invalidated checkpoints (state re-derived) and
     * left every stored session with the entries that the old rules produced, which is a fix that
     * reaches new sessions only. Added by ALTER for stores written before it existed;
     * rows from then carry NULL, which reads as stale and is rewritten on first load.
     */
    try {
      this.db.exec('ALTER TABLE changes ADD COLUMN reducer_version TEXT');
    } catch {
      /* already present */
    }
    if (
      (priorVersion !== undefined && priorVersion < SCHEMA_VERSION) ||
      (priorVersion === undefined && hadLegacyTables)
    ) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if ((priorVersion ?? 0) < 2) migrateToSchema2(this.db);
        if ((priorVersion ?? 0) < 3) migrateToSchema3(this.db);
        if ((priorVersion ?? 0) < 4) migrateToSchema4(this.db);
        if ((priorVersion ?? 0) < 5) migrateToSchema5(this.db);
        if ((priorVersion ?? 0) < 6) migrateToSchema6(this.db);
        if ((priorVersion ?? 0) < 7) migrateToSchema7(this.db);
        if ((priorVersion ?? 0) < 8) migrateToSchema8(this.db);
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* COMMIT itself may have failed after ending the transaction */
        }
        this.db.close();
        throw error;
      }
      // The offline migration can invalidate hundreds of megabytes of old checkpoints. Reclaim
      // the WAL immediately so the first upgraded launch does not temporarily require both the
      // old database and an equally large recovery log.
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    this.eventsHaveRowid = eventsTableHasRowid(this.db);
    this.stmts = this.prepareAll();
    try {
      const schemaVersion = this.stmts.getMeta.get('schema_version') as
        | { value?: string }
        | undefined;
      if (schemaVersion?.value !== String(SCHEMA_VERSION))
        this.stmts.setMeta.run('schema_version', String(SCHEMA_VERSION));
      if (!hadLegacyTables) this.stmts.setMeta.run(PAGES_CLEAN_KEY, new Date().toISOString());
      else
        try {
          this.doubtPages();
        } catch (error) {
          // On a full disk what is stored is still read and shown.
          if (!writeFailure(error)) throw error;
          this.isInDoubt = true;
        }
      if (hasOptimizedStorageLayout(this.db)) {
        const layoutVersion = this.stmts.getMeta.get('storage_layout_version') as
          | { value?: string }
          | undefined;
        if (layoutVersion?.value !== String(STORAGE_LAYOUT_VERSION))
          this.stmts.setMeta.run('storage_layout_version', String(STORAGE_LAYOUT_VERSION));
      }
      this.stmts.pruneFingerprintConflicts.run(MAX_RAW_FINGERPRINT_CONFLICTS - 1);
    } catch (error) {
      if (!writeFailure(error)) throw error;
    }
  }

  /**
   * All of them or none. A store of 0.9.0 lacks them, and on a full disk it is opened without them:
   * then archiving and rows wait for the next start, and everything else is read and shown.
   */
  private addPageTables(): void {
    if (this.pages.has('session_words')) return;
    try {
      this.transaction(() => this.db.exec(PAGE_TABLES_DDL));
    } catch (error) {
      if (!writeFailure(error)) throw error;
    }
  }

  get pages(): PageTables {
    this.pageTables ??= new PageTables(this.db);
    return this.pageTables;
  }

  private prepareAll() {
    return {
      insertEvent: this.db.prepare(
        'INSERT OR IGNORE INTO events (session_id, seq, event_id, ts, kind, agent_id, turn_id, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      insertChange: this.db.prepare(
        'INSERT OR IGNORE INTO changes (session_id, seq, ordinal, ts, facet, summary, epistemic, json, reducer_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      upsertSession: this.db.prepare(`INSERT INTO sessions
          (id, provider, provider_session_id, cwd, repo_root, title, status, started_at,
           last_event_at, ended_at, latest_seq, summary_json, updated_at, internal, activity_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          cwd=excluded.cwd, repo_root=excluded.repo_root, title=excluded.title,
          status=excluded.status, started_at=excluded.started_at,
          last_event_at=excluded.last_event_at, ended_at=excluded.ended_at,
          latest_seq=excluded.latest_seq, summary_json=excluded.summary_json,
          updated_at=excluded.updated_at, internal=excluded.internal,
          activity_at=excluded.activity_at`),
      insertCheckpoint: this.db.prepare(
        'INSERT OR REPLACE INTO checkpoints (session_id, seq, reducer_version, state_json, created_at) VALUES (?, ?, ?, ?, ?)',
      ),
      pruneCheckpoints: this.db.prepare(
        'DELETE FROM checkpoints WHERE session_id = ? AND seq NOT IN (SELECT seq FROM checkpoints WHERE session_id = ? ORDER BY seq DESC LIMIT ?)',
      ),
      latestCheckpoint: this.db.prepare(
        'SELECT seq, reducer_version, state_json FROM checkpoints WHERE session_id = ? AND reducer_version = ? ORDER BY seq DESC LIMIT 1',
      ),
      checkpointAtOrBefore: this.db.prepare(
        'SELECT seq, reducer_version, state_json FROM checkpoints WHERE session_id = ? AND reducer_version = ? AND seq <= ? ORDER BY seq DESC LIMIT 1',
      ),
      deleteCheckpointAtSeq: this.db.prepare(
        'DELETE FROM checkpoints WHERE session_id = ? AND seq = ?',
      ),
      eventsAfter: this.db.prepare(
        'SELECT json FROM events WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?',
      ),
      eventById: this.db.prepare('SELECT json FROM events WHERE session_id = ? AND event_id = ?'),
      existingEventIds: this.db.prepare(`SELECT event_id FROM events
          WHERE session_id = ?
            AND event_id IN (SELECT value FROM json_each(?))`),
      wordsAt: this.db.prepare(`SELECT json FROM events
          WHERE session_id = ?
            AND kind IN ('turn.started', 'agent.message', 'compaction')
            AND ts IN (SELECT value FROM json_each(?))`),
      eventIds: this.db.prepare('SELECT event_id FROM events WHERE session_id = ?'),
      latestSeq: this.db.prepare('SELECT MAX(seq) AS s FROM events WHERE session_id = ?'),
      changesBefore: this.db.prepare(
        'SELECT json FROM changes WHERE session_id = ? AND seq <= ? ORDER BY ts DESC, seq DESC, ordinal DESC LIMIT ?',
      ),
      changesRange: this.db.prepare(
        'SELECT json FROM changes WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY ts ASC, seq ASC, ordinal ASC',
      ),
      /*
       * Salidium's own explainer calls are excluded in SQL, not after the fact, because the limit
       * has to apply to sessions a person might want to read. Explainer sessions can accumulate
       * faster than user sessions, so taking the newest rows and filtering afterward can hide a
       * substantial portion of the user's work.
       *
       * The cap is still right for the default view, but a *query* has to reach the whole store, so
       * matching happens here rather than over whatever page the browser was served.
       *
       * `, id DESC` because SQLite's order among equal timestamps is unspecified: without a
       * tiebreak two fetches of the same query can differ at the LIMIT boundary.
       *
       * Typed search still inspects text, but ordering uses the materialized activity column. The
       * empty/default list has its own statement below and is fully served by the matching index.
       */
      searchSessions: this.db.prepare(
        `SELECT summary_json FROM sessions
           WHERE ${REAL_SESSION}
             AND ${MATCHES_TERMS}
           ORDER BY activity_at DESC, id DESC
           LIMIT ?`,
      ),
      listSessions: this.db.prepare(
        `SELECT summary_json FROM sessions
          WHERE ${REAL_SESSION}
          ORDER BY activity_at DESC, id DESC
          LIMIT ?`,
      ),
      everySession: this.db.prepare(
        `${KNOWN} WHERE ${REAL_SESSION} ORDER BY activity_at DESC, id DESC`,
      ),
      // The plus keeps SQLite from going through all sessions of the person along the other index.
      knownSessions: this.db.prepare(
        `${KNOWN} WHERE id IN (SELECT value FROM json_each(?)) AND +${REAL_SESSION}`,
      ),
      /** The same search predicate, counted rather than windowed: what the list is a window of. */
      countSearchSessions: this.db.prepare(
        `SELECT COUNT(*) AS n FROM sessions WHERE ${REAL_SESSION} AND ${MATCHES_TERMS}`,
      ),
      countUserSessions: this.db.prepare(
        `SELECT COUNT(*) AS n FROM sessions WHERE ${REAL_SESSION}`,
      ),
      session: this.db.prepare('SELECT summary_json FROM sessions WHERE id = ?'),
      sessionExists: this.db.prepare('SELECT 1 AS yes FROM sessions WHERE id = ?'),
      upsertSource:
        this.db.prepare(`INSERT INTO sources (path, session_id, provider, agent_id, inode, byte_offset, line_no, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET session_id=excluded.session_id, provider=excluded.provider, agent_id=excluded.agent_id, inode=excluded.inode, byte_offset=excluded.byte_offset, line_no=excluded.line_no, updated_at=excluded.updated_at`),
      source: this.db.prepare(
        'SELECT path, session_id, provider, agent_id, inode, byte_offset, line_no FROM sources WHERE path = ?',
      ),
      nextReadByOlder: this.db.prepare(
        "SELECT path FROM sources WHERE provider = ? AND path > ? AND updated_at GLOB '*Z' ORDER BY path LIMIT 1",
      ),
      sourcesForSession: this.db.prepare(
        'SELECT path, session_id, provider, agent_id, inode, byte_offset, line_no FROM sources WHERE session_id = ?',
      ),
      deleteEvents: this.db.prepare('DELETE FROM events WHERE session_id = ?'),
      deleteChanges: this.db.prepare('DELETE FROM changes WHERE session_id = ?'),
      deleteCheckpoints: this.db.prepare('DELETE FROM checkpoints WHERE session_id = ?'),
      deleteOtherVersionCheckpoints: this.db.prepare(
        'DELETE FROM checkpoints WHERE session_id = ? AND reducer_version <> ?',
      ),
      sessionsNeedingReplay:
        this.db.prepare(`SELECT id, provider, provider_session_id, cwd, latest_seq
        FROM sessions s
        WHERE ${WORTH_JUDGING_AGAIN}
          AND NOT EXISTS (SELECT 1 FROM checkpoints c WHERE c.session_id = s.id AND c.reducer_version = ?)
        ORDER BY s.internal, s.activity_at DESC, s.id
        LIMIT ?`),
      countSessionsNeedingReplay: this.db.prepare(`SELECT COUNT(*) AS n
        FROM sessions s
        WHERE ${WORTH_JUDGING_AGAIN}
          AND s.id NOT IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM checkpoints c WHERE c.session_id = s.id AND c.reducer_version = ?)`),
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      ),
      deleteSources: this.db.prepare('DELETE FROM sources WHERE session_id = ?'),
      deleteAllSources: this.db.prepare('DELETE FROM sources'),
      allSources: this.db.prepare(
        'SELECT path, session_id, provider, agent_id, inode, byte_offset, line_no FROM sources',
      ),
      countEvents: this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?'),
      upsertUsageMessage: this.db.prepare(`INSERT INTO usage_messages
          (session_id, lane, message_id, seq, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id, lane, message_id) DO UPDATE SET
            seq=excluded.seq,
            input_tokens=excluded.input_tokens,
            output_tokens=excluded.output_tokens,
            cache_read_tokens=excluded.cache_read_tokens,
            cache_write_tokens=excluded.cache_write_tokens
          WHERE excluded.seq > usage_messages.seq`),
      recomputeSessionUsage: this.db.prepare(`INSERT INTO session_usage
          (session_id, messages, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens)
          SELECT session_id, COUNT(*), SUM(input_tokens), SUM(output_tokens),
                 SUM(cache_read_tokens), SUM(cache_write_tokens)
            FROM usage_messages WHERE session_id = ? GROUP BY session_id
          ON CONFLICT(session_id) DO UPDATE SET
            messages=excluded.messages,
            input_tokens=excluded.input_tokens,
            output_tokens=excluded.output_tokens,
            cache_read_tokens=excluded.cache_read_tokens,
            cache_write_tokens=excluded.cache_write_tokens`),
      sessionUsage: this.db.prepare(
        'SELECT messages, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM session_usage WHERE session_id = ?',
      ),
      currentUsageTotals: this.db.prepare(`SELECT
          COALESCE(SUM(u.messages), 0) AS messages,
          COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
          COALESCE(SUM(u.cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(u.cache_write_tokens), 0) AS cache_write_tokens
        FROM session_usage u JOIN sessions s ON s.id = u.session_id
        WHERE s.internal = ?`),
      usageBackfillState: this.db.prepare(`SELECT rowid_cursor, session_cursor, seq_cursor,
          scanned_events, complete FROM usage_backfill_state WHERE singleton = 1`),
      usageBackfillNextSession: this.db.prepare(
        'SELECT id FROM sessions WHERE id > ? ORDER BY id LIMIT 1',
      ),
      usageBackfillPage: this.eventsHaveRowid
        ? this.db.prepare(`SELECT rowid AS rowid_cursor, session_id, seq, json
            FROM events INDEXED BY events_by_kind
            WHERE session_id = ? AND kind = 'agent.usage' AND rowid > ?
            ORDER BY rowid LIMIT ?`)
        : this.db.prepare(`SELECT 0 AS rowid_cursor, session_id, seq, json
            FROM events INDEXED BY events_by_kind
            WHERE session_id = ? AND kind = 'agent.usage' AND seq > ?
            ORDER BY seq LIMIT ?`),
      updateUsageBackfill: this.db.prepare(`UPDATE usage_backfill_state
          SET rowid_cursor = ?, session_cursor = ?, seq_cursor = ?,
              scanned_events = ?, complete = ?
          WHERE singleton = 1`),
      usageRollup: this.db.prepare(
        'SELECT messages, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM usage_rollups WHERE internal = ?',
      ),
      addUsageRollup: this.db.prepare(`INSERT INTO usage_rollups
          (internal, messages, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(internal) DO UPDATE SET
            messages=messages+excluded.messages,
            input_tokens=input_tokens+excluded.input_tokens,
            output_tokens=output_tokens+excluded.output_tokens,
            cache_read_tokens=cache_read_tokens+excluded.cache_read_tokens,
            cache_write_tokens=cache_write_tokens+excluded.cache_write_tokens`),
      agentText: this.db.prepare(
        "SELECT session_id, kind, json FROM events WHERE kind IN ('agent.message','turn.ended') ORDER BY session_id, seq",
      ),
      insertHealthSample: this.db.prepare(`INSERT OR REPLACE INTO operations_health_samples
          (observed_at, queue_files, queue_bytes, store_bytes, active_gaps, total_gaps,
           daemon_state, collection_state, maintenance_phase)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      deleteOldHealthSamples: this.db.prepare(
        'DELETE FROM operations_health_samples WHERE observed_at < ?',
      ),
      pruneHealthSamples: this.db.prepare(`DELETE FROM operations_health_samples
          WHERE observed_at NOT IN (
            SELECT observed_at FROM operations_health_samples ORDER BY observed_at DESC LIMIT ?
          )`),
      healthSamples: this.db.prepare(`SELECT observed_at, queue_files, queue_bytes, store_bytes,
          active_gaps, total_gaps, daemon_state, collection_state, maintenance_phase
          FROM operations_health_samples WHERE observed_at >= ? ORDER BY observed_at ASC LIMIT ?`),
      staleChangeCount: this.db.prepare(
        'SELECT COUNT(*) AS n FROM changes WHERE session_id = ? AND (reducer_version IS NULL OR reducer_version <> ?)',
      ),
      hasChanges: this.db.prepare('SELECT 1 AS yes FROM changes WHERE session_id = ? LIMIT 1'),
      sessionsUpTo: this.db.prepare(
        'SELECT COUNT(CASE WHEN id <= ? THEN 1 END) AS upTo, COUNT(*) AS total FROM sessions',
      ),
      sessionAfter: this.db.prepare(
        `SELECT id, internal, title FROM sessions
          WHERE id > ? AND (updated_at >= ? OR id IN (SELECT value FROM json_each(?)))
          ORDER BY id LIMIT 1`,
      ),
      firstTurns: this.db.prepare(
        `SELECT json FROM events WHERE session_id = ? AND kind = 'turn.started' ORDER BY seq LIMIT 8`,
      ),
      sessionStarts: this.db.prepare(
        `SELECT json FROM events WHERE session_id = ? AND kind = 'session.started' ORDER BY seq`,
      ),
      callsAfter: this.db.prepare(
        `SELECT seq, json FROM events
          WHERE session_id = ? AND kind = 'tool.called' AND seq > ? ORDER BY seq LIMIT ?`,
      ),
      rewriteEvent: this.db.prepare('UPDATE events SET json = ? WHERE session_id = ? AND seq = ?'),
      deleteEvent: this.db.prepare('DELETE FROM events WHERE session_id = ? AND seq = ?'),
      rewriteSessionText: this.db.prepare(
        'UPDATE sessions SET title = ?, summary_json = ? WHERE id = ?',
      ),
      upsertFingerprint: this.db.prepare(`INSERT INTO raw_record_fingerprints
          (path, line, record_hash, captured_at, origin, session_id, event_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id, event_id) DO UPDATE SET
            record_hash=excluded.record_hash,
            captured_at=excluded.captured_at,
            origin=CASE WHEN raw_record_fingerprints.origin = 'ingest' THEN 'ingest' ELSE excluded.origin END,
            session_id=excluded.session_id,
            event_id=excluded.event_id`),
      fingerprint: this.db.prepare(
        'SELECT path, line, record_hash, captured_at, origin, session_id, event_id FROM raw_record_fingerprints WHERE session_id = ? AND event_id = ? AND path = ? AND line = ?',
      ),
      hashesAfter: this.db.prepare(
        `SELECT f.session_id, f.event_id, f.record_hash, e.json
           FROM raw_record_fingerprints f
           LEFT JOIN events e ON e.session_id = f.session_id AND e.event_id = f.event_id
          WHERE (f.session_id, f.event_id) > (?, ?)
          ORDER BY f.session_id, f.event_id LIMIT ?`,
      ),
      deleteFingerprint: this.db.prepare(
        'DELETE FROM raw_record_fingerprints WHERE session_id = ? AND event_id = ?',
      ),
      severalCheckpoints: this.db.prepare(
        `SELECT session_id AS id FROM checkpoints
          WHERE session_id NOT IN (SELECT value FROM json_each(?))
          GROUP BY session_id HAVING COUNT(*) > 1 LIMIT ?`,
      ),
      fingerprintConflict: this.db.prepare(`INSERT INTO raw_fingerprint_conflicts
          (path, line, candidate_hash, captured_at, session_id, event_id, reason)
          VALUES (?, ?, ?, ?, ?, ?, ?)`),
      pruneFingerprintConflicts: this.db.prepare(
        `DELETE FROM raw_fingerprint_conflicts
          WHERE id < COALESCE(
            (SELECT id FROM raw_fingerprint_conflicts ORDER BY id DESC LIMIT 1 OFFSET ?),
            -1
          )`,
      ),
      enqueueReingest: this.db.prepare(`INSERT INTO reingest_jobs
          (path, session_id, provider, agent_id, parser_revision, status, attempts, requested_at, started_at, completed_at, error)
          VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, NULL, NULL, NULL)
          ON CONFLICT(path) DO UPDATE SET
            session_id=excluded.session_id,
            provider=excluded.provider,
            agent_id=excluded.agent_id,
            parser_revision=excluded.parser_revision,
            status='queued',
            attempts=0,
            requested_at=excluded.requested_at,
            started_at=NULL,
            completed_at=NULL,
            error=NULL`),
      reingestJobIdByPath: this.db.prepare('SELECT id FROM reingest_jobs WHERE path = ?'),
      pendingReingest: this.db.prepare(
        "SELECT id, path, session_id, provider, agent_id, parser_revision, status, attempts, requested_at, error FROM reingest_jobs WHERE status IN ('queued', 'running', 'missing', 'failed') ORDER BY requested_at, id",
      ),
      allReingest: this.db.prepare(
        'SELECT id, path, session_id, provider, agent_id, parser_revision, status, attempts, requested_at, error FROM reingest_jobs ORDER BY requested_at, id',
      ),
      startReingest: this.db.prepare(
        "UPDATE reingest_jobs SET status='running', attempts=attempts+1, started_at=?, completed_at=NULL, error=NULL WHERE id = ?",
      ),
      finishReingest: this.db.prepare(
        'UPDATE reingest_jobs SET status=?, completed_at=?, error=? WHERE id = ?',
      ),
      pinSession: this.db.prepare(
        'INSERT OR REPLACE INTO session_pins (session_id, pinned_at) VALUES (?, ?)',
      ),
      unpinSession: this.db.prepare('DELETE FROM session_pins WHERE session_id = ?'),
      pinnedSessionIds: this.db.prepare('SELECT session_id FROM session_pins'),
      tombstone: this.db.prepare(
        'SELECT deleted_at, cutoff, reason FROM session_tombstones WHERE session_id = ?',
      ),
      insertTombstone: this.db.prepare(`INSERT OR REPLACE INTO session_tombstones
          (session_id, deleted_at, cutoff, reason) VALUES (?, ?, ?, ?)`),
      retentionCandidates: this.db.prepare(
        `SELECT s.id, s.title, s.internal, s.last_event_at, s.started_at,
                (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS event_count,
                (SELECT COALESCE(SUM(length(json)), 0) FROM events e WHERE e.session_id = s.id) +
                (SELECT COALESCE(SUM(length(json)), 0) FROM changes c WHERE c.session_id = s.id) +
                (SELECT COALESCE(SUM(length(state_json)), 0) FROM checkpoints p WHERE p.session_id = s.id)
                  AS bytes
           FROM sessions s
          WHERE COALESCE(NULLIF(s.last_event_at, ''), NULLIF(s.started_at, '')) < ?
            AND NOT EXISTS (SELECT 1 FROM session_pins p WHERE p.session_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM json_each(?) x WHERE x.value = s.id)
          ORDER BY COALESCE(NULLIF(s.last_event_at, ''), NULLIF(s.started_at, '')), s.id
          LIMIT ?`,
      ),
      sessionsSince: this.db.prepare('SELECT id FROM sessions WHERE last_event_at >= ?'),
      bytesSince: this.db.prepare(
        `SELECT (SELECT ifnull(sum(octet_length(json)), 0) FROM events
                  WHERE session_id = ?1 AND seq >= ?3 AND seq < ?4 AND ts >= ?2) +
                (SELECT ifnull(sum(octet_length(json)), 0) FROM changes
                  WHERE session_id = ?1 AND seq >= ?3 AND seq < ?4 AND ts >= ?2) AS bytes`,
      ),
      checkpointBytesSince: this.db.prepare(
        `SELECT ifnull(sum(octet_length(state_json)), 0) AS bytes FROM checkpoints
          WHERE session_id = ?1 AND created_at >= ?2`,
      ),
      retentionSources: this.db.prepare(
        `SELECT s.id, src.path, src.inode, src.byte_offset
           FROM sessions s JOIN sources src ON src.session_id = s.id
          WHERE COALESCE(NULLIF(s.last_event_at, ''), NULLIF(s.started_at, '')) < ?
            AND NOT EXISTS (SELECT 1 FROM session_pins p WHERE p.session_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM json_each(?) x WHERE x.value = s.id)`,
      ),
      removedSessions: this.db.prepare(
        `SELECT t.session_id AS id FROM session_tombstones t
          WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = t.session_id)`,
      ),
      deleteFingerprintConflicts: this.db.prepare(
        'DELETE FROM raw_fingerprint_conflicts WHERE session_id IN (SELECT value FROM json_each(?))',
      ),
      deleteSessionUsage: this.db.prepare('DELETE FROM session_usage WHERE session_id = ?'),
      deleteReingestJobs: this.db.prepare('DELETE FROM reingest_jobs WHERE session_id = ?'),
      deleteSessionRetained: this.db.prepare('DELETE FROM sessions WHERE id = ?'),
      deletionCandidatesById: this.db.prepare(
        `SELECT s.id, s.title, s.internal, s.last_event_at, s.started_at,
                (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS event_count,
                (SELECT COALESCE(SUM(length(json)), 0) FROM events e WHERE e.session_id = s.id) +
                (SELECT COALESCE(SUM(length(json)), 0) FROM changes c WHERE c.session_id = s.id) +
                (SELECT COALESCE(SUM(length(state_json)), 0) FROM checkpoints p WHERE p.session_id = s.id)
                  AS bytes
           FROM sessions s
          WHERE s.id = ?`,
      ),
      deletionCandidatesByProject: this.db.prepare(
        `SELECT s.id, s.title, s.internal, s.last_event_at, s.started_at,
                (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS event_count,
                (SELECT COALESCE(SUM(length(json)), 0) FROM events e WHERE e.session_id = s.id) +
                (SELECT COALESCE(SUM(length(json)), 0) FROM changes c WHERE c.session_id = s.id) +
                (SELECT COALESCE(SUM(length(state_json)), 0) FROM checkpoints p WHERE p.session_id = s.id)
                  AS bytes
           FROM sessions s
          WHERE s.internal = 0
            AND COALESCE(NULLIF(s.repo_root, ''), NULLIF(s.cwd, ''), '') = ?
          ORDER BY COALESCE(s.last_event_at, s.started_at), s.id`,
      ),
      deletionCandidatesAll: this.db.prepare(
        `SELECT s.id, s.title, s.internal, s.last_event_at, s.started_at,
                (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS event_count,
                (SELECT COALESCE(SUM(length(json)), 0) FROM events e WHERE e.session_id = s.id) +
                (SELECT COALESCE(SUM(length(json)), 0) FROM changes c WHERE c.session_id = s.id) +
                (SELECT COALESCE(SUM(length(state_json)), 0) FROM checkpoints p WHERE p.session_id = s.id)
                  AS bytes
           FROM sessions s
          ORDER BY COALESCE(s.last_event_at, s.started_at), s.id`,
      ),
      clearUsageRollups: this.db.prepare('DELETE FROM usage_rollups'),
      completeEmptyUsageBackfill: this.db.prepare(
        `UPDATE usage_backfill_state
            SET rowid_cursor = 0, session_cursor = '', seq_cursor = -1, complete = 1
          WHERE singleton = 1`,
      ),
    };
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      // A full disk ends the transaction by itself. Its own error is the one to report.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private immediateTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  insertEvents(events: StoredEvent[]): void {
    const usageSessions = new Set<string>();
    for (const e of events) {
      const inserted = this.stmts.insertEvent.run(
        e.sessionId,
        e.seq,
        e.id,
        e.ts,
        e.kind,
        e.agentId ?? null,
        e.turnId ?? null,
        encodeEventJson(e),
      );
      // The append-only event won the uniqueness check, so its read model may advance. Ignored
      // duplicates must not be allowed to mutate accounting with a conflicting payload.
      if (e.kind !== 'agent.usage' || Number(inserted.changes) === 0) continue;
      this.stmts.upsertUsageMessage.run(
        e.sessionId,
        e.agentId ?? 'main',
        e.messageId,
        e.seq,
        e.inputTokens,
        e.outputTokens,
        e.cacheReadTokens,
        e.cacheWriteTokens,
      );
      usageSessions.add(e.sessionId);
    }
    for (const sessionId of usageSessions) this.stmts.recomputeSessionUsage.run(sessionId);
  }

  insertChanges(changes: SemanticChange[], reducerVersion: string): void {
    for (const c of changes)
      this.stmts.insertChange.run(
        c.sessionId,
        c.seq,
        c.ordinal,
        c.ts,
        c.facet,
        c.summary,
        c.epistemic,
        JSON.stringify(c),
        reducerVersion,
      );
  }

  appendHealthSample(sample: HealthHistorySample, retainAfter: string, maxSamples: number): void {
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 2 || maxSamples > 17_280)
      throw new Error('health history sample limit must be from 2 to 17280');
    this.transaction(() => {
      this.stmts.insertHealthSample.run(
        sample.observedAt,
        sample.queueFiles,
        sample.queueBytes,
        sample.storeBytes,
        sample.activeGaps,
        sample.totalGaps,
        sample.daemonState,
        sample.collectionState,
        sample.maintenancePhase,
      );
      this.stmts.deleteOldHealthSamples.run(retainAfter);
      this.stmts.pruneHealthSamples.run(maxSamples);
    });
  }

  healthSamples(since: string, limit: number): HealthHistorySample[] {
    const bounded = Math.min(Math.max(Math.trunc(limit), 2), 17_280);
    return (
      this.stmts.healthSamples.all(since, bounded) as Array<{
        observed_at: string;
        queue_files: number | null;
        queue_bytes: number | null;
        store_bytes: number | null;
        active_gaps: number;
        total_gaps: number;
        daemon_state: HealthHistorySample['daemonState'];
        collection_state: HealthHistorySample['collectionState'];
        maintenance_phase: string | null;
      }>
    ).map((row) => ({
      observedAt: row.observed_at,
      queueFiles: row.queue_files,
      queueBytes: row.queue_bytes,
      storeBytes: row.store_bytes,
      activeGaps: row.active_gaps,
      totalGaps: row.total_gaps,
      daemonState: row.daemon_state,
      collectionState: row.collection_state,
      maintenancePhase: row.maintenance_phase,
    }));
  }

  /**
   * Whether this session's stored change log was written by a different reducer than the one
   * running. A `NULL` version is a row from before the column existed, and counts as stale.
   */
  changeLogIsStale(sessionId: string, reducerVersion: string): boolean {
    const r = this.stmts.staleChangeCount.get(sessionId, reducerVersion) as
      | { n: number }
      | undefined;
    // A session whose text was cleaned has no change log until its next replay writes one.
    return (r?.n ?? 0) > 0 || this.stmts.hasChanges.get(sessionId) === undefined;
  }

  /** Drops a session's checkpoints, so the next load replays its whole event log. */
  deleteCheckpoints(sessionId: string): void {
    this.stmts.deleteCheckpoints.run(sessionId);
  }

  /** Replaces a session's whole change log in one transaction. */
  replaceChanges(sessionId: string, changes: SemanticChange[], reducerVersion: string): void {
    this.transaction(() => {
      this.stmts.deleteChanges.run(sessionId);
      this.insertChanges(changes, reducerVersion);
    });
  }

  upsertSession(summary: SessionSummary): void {
    if (this.isInDoubt) this.doubtPages();
    const updatedAt = ownTime(new Date().toISOString());
    const internal = isOwnSummary(summary) ? 1 : 0;
    this.stmts.upsertSession.run(
      summary.id,
      summary.provider,
      summary.providerSessionId,
      summary.cwd,
      summary.repoRoot ?? null,
      summary.title ?? null,
      summary.status,
      summary.startedAt ?? null,
      summary.lastEventAt ?? null,
      summary.endedAt ?? null,
      summary.latestSeq,
      JSON.stringify(summary),
      updatedAt,
      internal,
      summary.lastEventAt ?? summary.startedAt ?? '',
    );
  }

  saveCheckpoint(
    sessionId: string,
    seq: number,
    reducerVersion: string,
    state: RunState,
    keep = 6,
  ): void {
    this.atomically(() => this.writeCheckpoint(sessionId, seq, reducerVersion, state, keep));
  }

  /**
   * A checkpoint and the removal of the session's checkpoints from other reducer versions, which
   * no load can read again and which would otherwise stay in the file for good.
   */
  private writeCheckpoint(
    sessionId: string,
    seq: number,
    reducerVersion: string,
    state: RunState,
    keep: number,
  ): void {
    this.stmts.insertCheckpoint.run(
      sessionId,
      seq,
      reducerVersion,
      encodeCheckpoint(state),
      new Date().toISOString(),
    );
    this.stmts.pruneCheckpoints.run(sessionId, sessionId, keep);
    this.stmts.deleteOtherVersionCheckpoints.run(sessionId, reducerVersion);
  }

  /** Runs `fn` in a transaction, or inside the caller's when one is already open. */
  private atomically<T>(fn: () => T): T {
    return this.db.isTransaction ? fn() : this.transaction(fn);
  }

  sessionsNeedingReplay(reducerVersion: string, limit: number): SessionNeedingReplay[] {
    const [own, realOwn] = explainerFolders();
    const rows = this.stmts.sessionsNeedingReplay.all(
      own,
      own,
      realOwn,
      realOwn,
      reducerVersion,
      limit,
    ) as Array<{
      id: string;
      provider: string;
      provider_session_id: string;
      cwd: string | null;
      latest_seq: number;
    }>;
    return rows.map((row) => ({
      sessionId: row.id,
      provider: row.provider,
      providerSessionId: row.provider_session_id,
      cwd: row.cwd ?? '',
      latestSeq: row.latest_seq,
    }));
  }

  countSessionsNeedingReplay(reducerVersion: string, besides: readonly string[] = []): number {
    const [own, realOwn] = explainerFolders();
    const row = this.stmts.countSessionsNeedingReplay.get(
      own,
      own,
      realOwn,
      realOwn,
      JSON.stringify(besides),
      reducerVersion,
    );
    return (row as { n: number }).n;
  }

  replayTotal(reducerVersion: string, remaining: number): number {
    const key = `replay_total:${reducerVersion}`;
    const stored = this.stmts.getMeta.get(key) as { value: string } | undefined;
    const total = stored ? Number(stored.value) : Number.NaN;
    if (Number.isSafeInteger(total) && total >= remaining) return total;
    this.stmts.setMeta.run(key, String(remaining));
    return remaining;
  }

  saveReplayedSession(
    summary: SessionSummary,
    reducerVersion: string,
    state: RunState,
    changes: SemanticChange[],
  ): void {
    this.atomically(() => {
      this.stmts.deleteChanges.run(summary.id);
      this.insertChanges(changes, reducerVersion);
      this.writeCheckpoint(summary.id, summary.latestSeq, reducerVersion, state, 6);
      this.upsertSession(summary);
    });
  }

  keepNewestCheckpoint(sessionId: string): void {
    this.stmts.pruneCheckpoints.run(sessionId, sessionId, 1);
  }

  tidy(options: { sliceMs?: number; loaded?: readonly string[] } = {}): boolean {
    const until = Date.now() + (options.sliceMs ?? Number.POSITIVE_INFINITY);
    const loaded = JSON.stringify(options.loaded ?? []);
    for (let rows: Array<{ id: string }>; ; ) {
      rows = this.stmts.severalCheckpoints.all(loaded, TIDY_ROWS) as Array<{ id: string }>;
      for (const { id } of rows) {
        this.keepNewestCheckpoint(id);
        if (Date.now() >= until) return false;
      }
      if (rows.length < TIDY_ROWS) break;
    }
    while (!this.dropRepeatedHashes()) if (Date.now() >= until) return false;
    return true;
  }

  /**
   * Hash rows that older versions wrote although the event has the same hash itself, two hundred
   * rows at a time and once per store. Its place is saved with each step.
   */
  private dropRepeatedHashes(): boolean {
    const saved = this.stmts.getMeta.get(HASHES_TIDY_KEY) as { value: string } | undefined;
    if (saved?.value === 'done') return true;
    const [sessionId = '', eventId = ''] = saved ? (JSON.parse(saved.value) as string[]) : [];
    const rows = this.stmts.hashesAfter.all(sessionId, eventId, TIDY_ROWS) as Array<{
      session_id: string;
      event_id: string;
      record_hash: string;
      json: EncodedJson | null;
    }>;
    return this.immediateTransaction(() => {
      for (const row of rows)
        if (
          row.json !== null &&
          decodeEventJson(row.json).source.ref?.recordHash === row.record_hash
        )
          this.stmts.deleteFingerprint.run(row.session_id, row.event_id);
      const last = rows.at(-1);
      const done = !last || rows.length < TIDY_ROWS;
      this.stmts.setMeta.run(
        HASHES_TIDY_KEY,
        done ? 'done' : JSON.stringify([last.session_id, last.event_id]),
      );
      return done;
    });
  }

  latestCheckpoint(sessionId: string, reducerVersion: string): CheckpointRow | undefined {
    if (this.notErased().has(sessionId)) return undefined;
    const row = this.stmts.latestCheckpoint.get(sessionId, reducerVersion) as
      | { seq: number; reducer_version: string; state_json: EncodedJson }
      | undefined;
    if (!row) return undefined;
    try {
      return {
        seq: row.seq,
        reducerVersion: row.reducer_version,
        state: decodeCheckpoint(row.state_json),
      };
    } catch {
      // A checkpoint is a cache, never the source of truth. Quarantine a corrupt cache row and let
      // SessionCoordinator replay the event log instead of making the whole daemon unstartable.
      try {
        this.stmts.deleteCheckpointAtSeq.run(sessionId, row.seq);
      } catch {
        /* a read-only inspector still falls back without attempting repair */
      }
      return undefined;
    }
  }

  checkpointAtOrBefore(
    sessionId: string,
    reducerVersion: string,
    seq: number,
  ): CheckpointRow | undefined {
    if (this.notErased().has(sessionId)) return undefined;
    const row = this.stmts.checkpointAtOrBefore.get(sessionId, reducerVersion, seq) as
      | { seq: number; reducer_version: string; state_json: EncodedJson }
      | undefined;
    if (!row) return undefined;
    try {
      return {
        seq: row.seq,
        reducerVersion: row.reducer_version,
        state: decodeCheckpoint(row.state_json),
      };
    } catch {
      try {
        this.stmts.deleteCheckpointAtSeq.run(sessionId, row.seq);
      } catch {
        /* read-only */
      }
      return undefined;
    }
  }

  eventsAfter(
    sessionId: string,
    afterSeq: number,
    untilSeq = Number.MAX_SAFE_INTEGER,
    limit = 100_000,
  ): StoredEvent[] {
    if (this.notErased().has(sessionId)) return [];
    const rows = this.stmts.eventsAfter.all(sessionId, afterSeq, untilSeq, limit) as Array<{
      json: EncodedJson;
    }>;
    return rows.map((r) => decodeEventJson(r.json));
  }

  eventById(sessionId: string, eventId: string): StoredEvent | undefined {
    if (this.notErased().has(sessionId)) return undefined;
    const row = this.stmts.eventById.get(sessionId, eventId) as { json: EncodedJson } | undefined;
    return row ? decodeEventJson(row.json) : undefined;
  }

  existingEventIds(sessionId: string, eventIds: readonly string[]): string[] {
    if (eventIds.length === 0 || this.notErased().has(sessionId)) return [];
    return (
      this.stmts.existingEventIds.all(sessionId, JSON.stringify(eventIds)) as Array<{
        event_id: string;
      }>
    ).map((row) => row.event_id);
  }

  wordsAt(sessionId: string, times: readonly string[]): StoredEvent[] {
    if (times.length === 0 || this.notErased().has(sessionId)) return [];
    const rows = this.stmts.wordsAt.all(sessionId, JSON.stringify(times));
    return (rows as Array<{ json: EncodedJson }>).map(({ json }) => decodeEventJson(json));
  }

  eventIds(sessionId: string): string[] {
    if (this.notErased().has(sessionId)) return [];
    return (this.stmts.eventIds.all(sessionId) as Array<{ event_id: string }>).map(
      (r) => r.event_id,
    );
  }

  latestSeq(sessionId: string): number {
    if (this.notErased().has(sessionId)) return -1;
    const row = this.stmts.latestSeq.get(sessionId) as { s: number | null } | undefined;
    return row?.s ?? -1;
  }

  countEvents(sessionId: string): number {
    if (this.notErased().has(sessionId)) return 0;
    return (this.stmts.countEvents.get(sessionId) as { n: number } | undefined)?.n ?? 0;
  }

  changesBefore(sessionId: string, beforeSeq: number, limit: number): SemanticChange[] {
    if (this.notErased().has(sessionId)) return [];
    const rows = this.stmts.changesBefore.all(sessionId, beforeSeq, limit) as Array<{
      json: string;
    }>;
    return rows.map((r) => JSON.parse(r.json) as SemanticChange).reverse();
  }

  changesRange(sessionId: string, afterSeq: number, untilSeq: number): SemanticChange[] {
    if (this.notErased().has(sessionId)) return [];
    const rows = this.stmts.changesRange.all(sessionId, afterSeq, untilSeq) as Array<{
      json: string;
    }>;
    return rows.map((r) => JSON.parse(r.json) as SemanticChange);
  }

  /**
   * Every agent message and final turn message in the store, oldest first, grouped by session.
   *
   * Purpose-built for `salidium audit-claims`, which has to see the whole store rather than the
   * window the UI has loaded: the API's session list is capped and filtered for a reader, and an
   * audit that silently measures the newest 500 sessions reports a number nobody can act on. It
   * reads only the two text fields the classifier consumes.
   */
  *agentMessagesBySession(): Generator<{ sessionId: string; messages: AuditMessageRow[] }> {
    let current: { sessionId: string; messages: AuditMessageRow[] } | undefined;
    // Streamed a session at a time rather than collected: a store of 40,000 messages is tens of
    // megabytes of prose, and a diagnostic that grows with the user's history is one that stops
    // working for exactly the people with the most to measure.
    for (const row of this.stmts.agentText.iterate()) {
      const r = row as unknown as { session_id: string; kind: string; json: EncodedJson };
      if (this.notErased().has(r.session_id)) continue;
      const e = decodeEventJson(r.json) as StoredEvent & {
        text?: string;
        lastMessage?: string;
        phase?: string;
      };
      const text = r.kind === 'agent.message' ? e.text : e.lastMessage;
      if (!text?.trim()) continue;
      if (current && current.sessionId !== r.session_id) {
        yield current;
        current = undefined;
      }
      if (!current) current = { sessionId: r.session_id, messages: [] };
      current.messages.push({
        text,
        phase: r.kind === 'turn.ended' || e.phase === 'final' ? 'final' : 'commentary',
      });
    }
    if (current) yield current;
  }

  /**
   * The newest `limit` user sessions matching every term, and the size of both sets it came out of.
   *
   * `terms` are already lowercased and non-empty; an empty array matches everything, which is the
   * default view. `matched` and `total` are counted separately rather than taken from a window
   * function over the rows, because `limit` 0 is a real request (the panel asks for the totals
   * alone while it is showing what it already holds), and a window function has no row to hang the
   * count on when no rows come back. Nothing can interleave between the three statements: one
   * writer, one synchronous connection, so they see one state of the store.
   */
  searchSessions(terms: string[], limit = SESSION_PAGE): SessionSearchResult {
    const noSearch = terms.length === 0;
    const bound = JSON.stringify(terms);
    const rows =
      limit <= 0
        ? []
        : noSearch
          ? (this.stmts.listSessions.all(limit) as Array<{ summary_json: string }>)
          : (this.stmts.searchSessions.all(bound, limit) as Array<{ summary_json: string }>);
    const sessions = rows.map((r) => JSON.parse(r.summary_json) as SessionSummary);
    const total = (this.stmts.countUserSessions.get() as { n: number }).n;
    const matched = noSearch
      ? total
      : (this.stmts.countSearchSessions.get(bound) as { n: number }).n;
    return { sessions, matched, total };
  }

  everySession(): KnownSession[] {
    return this.stmts.everySession.all() as unknown as KnownSession[];
  }

  knownSessions(ids: readonly string[]): KnownSession[] {
    return this.stmts.knownSessions.all(JSON.stringify(ids)) as unknown as KnownSession[];
  }

  listSessions(limit = SESSION_PAGE): SessionSummary[] {
    return (this.stmts.listSessions.all(limit) as Array<{ summary_json: string }>).map(
      (r) => JSON.parse(r.summary_json) as SessionSummary,
    );
  }

  usageBackfillProgress(): UsageBackfillProgress {
    const row = this.stmts.usageBackfillState.get() as
      | { scanned_events: number; complete: number }
      | undefined;
    return { complete: row?.complete === 1, scannedEvents: row?.scanned_events ?? 0 };
  }

  /**
   * Advances historical accounting by a small evidence page and commits its cursor with its rows.
   * Each call is deliberately bounded; the daemon yields between calls so health, stop, hooks and
   * browser requests always get an opportunity to run.
   */
  advanceUsageBackfill(batchSize = 200): UsageBackfillProgress {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 2_000)
      throw new Error('usage backfill batch size must be from 1 to 2000');
    type BackfillState = {
      rowid_cursor: number;
      session_cursor: string;
      seq_cursor: number;
      scanned_events: number;
      complete: number;
    };
    type BackfillRow = {
      rowid_cursor: number;
      session_id: string;
      seq: number;
      json: EncodedJson;
    };
    const state = this.stmts.usageBackfillState.get() as BackfillState;
    if (state.complete === 1) return { complete: true, scannedEvents: state.scanned_events };

    let sessionId = state.session_cursor;
    let afterRowid = state.rowid_cursor;
    let afterSeq = state.seq_cursor;
    if (!sessionId || !this.stmts.sessionExists.get(sessionId)) {
      const next = this.stmts.usageBackfillNextSession.get(sessionId) as { id: string } | undefined;
      if (next) {
        sessionId = next.id;
        afterRowid = 0;
        afterSeq = -1;
      }
    }

    // Read one session through the existing (session, kind) index. A global kind scan looks
    // compact but can cross gigabytes of non-usage BLOB pages before finding its next match; this
    // point range is bounded even when the archive ends with one enormous transcript.
    const rows = sessionId
      ? (this.stmts.usageBackfillPage.all(
          sessionId,
          this.eventsHaveRowid ? afterRowid : afterSeq,
          batchSize,
        ) as BackfillRow[])
      : [];
    // The page itself contains only usage evidence and returns its compressed payload in one
    // streaming query. The old form walked every event and then issued one extra lookup for each
    // usage row; on a multi-gigabyte archive that was safe but needlessly turned a one-time
    // accounting migration into hours of random reads.
    const usageRows = rows.flatMap((row) => {
      const event = decodeEventJson(row.json);
      return event.kind === 'agent.usage' ? [{ row, event }] : [];
    });

    return this.immediateTransaction(() => {
      const latest = this.stmts.usageBackfillState.get() as BackfillState;
      const cursorChanged =
        latest.rowid_cursor !== state.rowid_cursor ||
        latest.session_cursor !== state.session_cursor ||
        latest.seq_cursor !== state.seq_cursor;
      // Only one daemon worker normally exists, but an operator can run a diagnostic helper. Its
      // committed page wins; this caller simply reads from the new cursor on its next iteration.
      if (cursorChanged || latest.complete === 1)
        return { complete: latest.complete === 1, scannedEvents: latest.scanned_events };

      const touched = new Set<string>();
      const sessionExists = new Map<string, boolean>();
      for (const { row, event } of usageRows) {
        let exists = sessionExists.get(row.session_id);
        if (exists === undefined) {
          exists = Boolean(this.stmts.sessionExists.get(row.session_id));
          sessionExists.set(row.session_id, exists);
        }
        // Explicit Forget may have removed this session after the page was read. Advancing past its
        // now-deleted evidence is correct; recreating an orphan accounting row is not.
        if (!exists) continue;
        this.stmts.upsertUsageMessage.run(
          row.session_id,
          event.agentId ?? 'main',
          event.messageId,
          row.seq,
          event.inputTokens,
          event.outputTokens,
          event.cacheReadTokens,
          event.cacheWriteTokens,
        );
        touched.add(row.session_id);
      }
      for (const sessionId of touched) this.stmts.recomputeSessionUsage.run(sessionId);

      const last = rows.at(-1);
      let nextSessionId: string | undefined;
      if (sessionId && rows.length < batchSize)
        nextSessionId = (
          this.stmts.usageBackfillNextSession.get(sessionId) as { id: string } | undefined
        )?.id;
      const complete = !sessionId || (rows.length < batchSize && !nextSessionId);
      const scannedEvents = state.scanned_events + rows.length;
      this.stmts.updateUsageBackfill.run(
        nextSessionId ? 0 : (last?.rowid_cursor ?? afterRowid),
        nextSessionId ?? sessionId,
        nextSessionId ? -1 : (last?.seq ?? afterSeq),
        scannedEvents,
        complete ? 1 : 0,
      );
      return { complete, scannedEvents };
    });
  }

  /**
   * What the agent consumed, summed over every session on one side of the internal flag.
   *
   * Read from the store rather than from the coordinators the daemon happens to be holding. The
   * live set starts empty on every start and is evicted after 60 s idle, so a total taken from it
   * reported `undefined` almost always and reset on restart, which for a figure whose whole job
   * is to say what the explainer has cost is the one answer that is never useful.
   *
   * `undefined` when nothing was observed, so the surface can say nothing rather than a confident
   * zero. Tokens are observed; any figure in currency is arithmetic over a price table and belongs
   * to whatever renders it, not here.
   */
  usageTotals(internal: boolean): UsageTotals | undefined {
    if (!this.usageBackfillProgress().complete) return undefined;
    type StoredUsage = {
      messages: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
    };
    const rolled = this.stmts.usageRollup.get(internal ? 1 : 0) as StoredUsage | undefined;
    const current = this.stmts.currentUsageTotals.get(internal ? 1 : 0) as StoredUsage;
    const total: UsageTotals = {
      messages: (rolled?.messages ?? 0) + current.messages,
      inputTokens: (rolled?.input_tokens ?? 0) + current.input_tokens,
      outputTokens: (rolled?.output_tokens ?? 0) + current.output_tokens,
      cacheReadTokens: (rolled?.cache_read_tokens ?? 0) + current.cache_read_tokens,
      cacheWriteTokens: (rolled?.cache_write_tokens ?? 0) + current.cache_write_tokens,
    };
    return total.messages > 0 ? total : undefined;
  }

  getSession(id: string): SessionSummary | undefined {
    const row = this.stmts.session.get(id) as { summary_json: string } | undefined;
    return row ? (JSON.parse(row.summary_json) as SessionSummary) : undefined;
  }

  /**
   * Captures the identity of a provider line even when its event id already exists. This sidecar is
   * what lets a parser upgrade strengthen old evidence without mutating the append-only event.
   */
  recordRawFingerprint(
    event: CanonicalEvent,
    origin: RawRecordFingerprint['origin'] = 'ingest',
  ): boolean {
    const ref = event.source.ref;
    if (!ref?.path || ref.line === undefined || !ref.recordHash) return false;
    const existing = this.eventById(event.sessionId, event.id);
    // Current adapters persist the hash inline for new events. The sidecar exists solely to
    // strengthen an already-durable legacy event; writing before that event exists creates a race
    // where a changed duplicate can replace the hash during write-behind.
    if (!existing) return false;
    // An event with its own hash is never looked up here. Every restart reads the whole file again.
    if (existing.source.ref?.recordHash === ref.recordHash) return true;
    const capturedAt = new Date().toISOString();
    if (!isDeepStrictEqual(comparableEvent(existing), comparableEvent(event))) {
      this.stmts.fingerprintConflict.run(
        ref.path,
        ref.line,
        ref.recordHash,
        capturedAt,
        event.sessionId,
        event.id,
        're-ingested provider record does not match the immutable stored event',
      );
      this.stmts.pruneFingerprintConflicts.run(MAX_RAW_FINGERPRINT_CONFLICTS - 1);
      return false;
    }
    this.stmts.upsertFingerprint.run(
      ref.path,
      ref.line,
      ref.recordHash,
      capturedAt,
      origin,
      event.sessionId,
      event.id,
    );
    return true;
  }

  rawFingerprint(
    sessionId: string,
    eventId: string,
    path: string,
    line: number,
  ): RawRecordFingerprint | undefined {
    const row = this.stmts.fingerprint.get(sessionId, eventId, path, line) as
      | {
          path: string;
          line: number;
          record_hash: string;
          captured_at: string;
          origin: RawRecordFingerprint['origin'];
          session_id: string;
          event_id: string;
        }
      | undefined;
    return row
      ? {
          path: row.path,
          line: row.line,
          recordHash: row.record_hash,
          capturedAt: row.captured_at,
          origin: row.origin,
          sessionId: row.session_id,
          eventId: row.event_id,
        }
      : undefined;
  }

  enqueueReingest(source: SourceCursor, parserRevision = INGEST_PARSER_REVISION): number {
    this.stmts.enqueueReingest.run(
      source.path,
      source.sessionId,
      source.provider,
      source.agentId ?? null,
      parserRevision,
      new Date().toISOString(),
    );
    const row = this.stmts.reingestJobIdByPath.get(source.path) as {
      id: number;
    };
    return row.id;
  }

  pendingReingestJobs(): ReingestJob[] {
    return this.mapReingestJobs(this.stmts.pendingReingest.all());
  }

  reingestJobs(): ReingestJob[] {
    return this.mapReingestJobs(this.stmts.allReingest.all());
  }

  private mapReingestJobs(rows: unknown[]): ReingestJob[] {
    return (
      rows as Array<{
        id: number;
        path: string;
        session_id: string;
        provider: string;
        agent_id: string | null;
        parser_revision: string;
        status: ReingestJob['status'];
        attempts: number;
        requested_at: string;
        error: string | null;
      }>
    ).map((row) => ({
      id: row.id,
      path: row.path,
      sessionId: row.session_id,
      provider: row.provider,
      agentId: row.agent_id ?? undefined,
      parserRevision: row.parser_revision,
      status: row.status,
      attempts: row.attempts,
      requestedAt: row.requested_at,
      error: row.error ?? undefined,
    }));
  }

  startReingestJob(id: number): void {
    this.stmts.startReingest.run(new Date().toISOString(), id);
  }

  finishReingestJob(
    id: number,
    status: Extract<ReingestJob['status'], 'completed' | 'missing' | 'failed'>,
    error?: string,
  ): void {
    this.stmts.finishReingest.run(status, new Date().toISOString(), error ?? null, id);
  }

  retentionPolicy(): RetentionDays {
    const row = this.stmts.getMeta.get('retention_days') as { value?: string } | undefined;
    if (row?.value === '30' || row?.value === '90' || row?.value === '365')
      return Number(row.value) as 30 | 90 | 365;
    return 'forever';
  }

  setRetentionPolicy(policy: RetentionDays): void {
    this.stmts.setMeta.run('retention_days', String(policy));
  }

  retentionAgreement(): 'agreed' | 'changed' | 'unset' {
    const days = this.stmts.getMeta.get('retention_days') as { value?: string } | undefined;
    if (days?.value === undefined) return 'unset';
    const agreed = this.stmts.getMeta.get('retention_agreed') as { value?: string } | undefined;
    return agreed?.value === days.value ? 'agreed' : 'changed';
  }

  retentionStamp(): string | undefined {
    const row = this.stmts.getMeta.get('retention_stamp') as { value?: string } | undefined;
    return row?.value || undefined;
  }

  agreeRetentionPolicy(policy: RetentionDays, stamp?: string): void {
    if (this.retentionPolicy() !== policy || this.retentionAgreement() !== 'agreed') {
      this.setRetentionPolicy(policy);
      this.stmts.setMeta.run('retention_agreed', String(policy));
    } else if (this.retentionStamp() === stamp) return;
    this.stmts.setMeta.run('retention_stamp', stamp ?? '');
  }

  pinSession(sessionId: string, pinned = true): boolean {
    if (!this.getSession(sessionId)) return false;
    if (pinned) this.stmts.pinSession.run(sessionId, new Date().toISOString());
    else this.stmts.unpinSession.run(sessionId);
    return true;
  }

  pinnedSessionIds(): string[] {
    return (this.stmts.pinnedSessionIds.all() as Array<{ session_id: string }>).map(
      (row) => row.session_id,
    );
  }

  isSessionTombstoned(sessionId: string): boolean {
    return this.sessionTombstone(sessionId) !== undefined;
  }

  sessionTombstone(sessionId: string): SessionTombstone | undefined {
    const row = this.stmts.tombstone.get(sessionId) as
      | { deleted_at: string; cutoff: string; reason: string }
      | undefined;
    if (!row) return undefined;
    return {
      deletedAt: row.deleted_at.replace(OWN_ZONE, 'Z'),
      cutoff: row.cutoff,
      expired: row.reason.startsWith('retention:'),
      ...(row.reason === HELPER ? { helper: true as const } : {}),
    };
  }

  refuseHelper(sessionId: string): void {
    const at = new Date().toISOString();
    this.stmts.insertTombstone.run(sessionId, ownTime(at), at, HELPER);
  }

  /**
   * Sessions older than the limit by what was read of them, but used since in a file that was not
   * read again: Salidium was stopped or paused, or the file is older than the history days. They stay,
   * as do those whose agent keeps its files where nothing is now.
   */
  private usedSinceRead(cutoff: string, excludeSessionIds: readonly string[]): string[] {
    const rows = this.stmts.retentionSources.all(
      cutoff,
      JSON.stringify(excludeSessionIds),
    ) as Array<{
      id: string;
      path: string;
      inode: number | null;
      byte_offset: number;
    }>;
    const sources = rows.map(({ id, path, inode, byte_offset: byteOffset }) => ({
      sessionId: id,
      path,
      inode: inode ?? undefined,
      byteOffset,
    }));
    return [...sessionsWithUnreadWork(sources, cutoff)];
  }

  retentionPreview(
    policy: RetentionDays = this.retentionPolicy(),
    now = new Date(),
    limit = Number.MAX_SAFE_INTEGER,
    excludeSessionIds: readonly string[] = [],
  ): RetentionPreview {
    if (policy === 'forever') return { policy, sessions: [], kept: [], eventCount: 0, bytes: 0 };
    const cutoff = new Date(now.getTime() - policy * 24 * 60 * 60_000).toISOString();
    const kept = this.usedSinceRead(cutoff, excludeSessionIds);
    const rows = this.stmts.retentionCandidates.all(
      cutoff,
      JSON.stringify([...excludeSessionIds, ...kept]),
      limit,
    ) as Array<{
      id: string;
      title: string | null;
      last_event_at: string | null;
      started_at: string | null;
      event_count: number;
      bytes: number;
    }>;
    const sessions = rows.map((row) => ({
      id: row.id,
      ...(row.title ? { title: row.title } : {}),
      ...((row.last_event_at ?? row.started_at)
        ? { lastEventAt: row.last_event_at ?? row.started_at ?? undefined }
        : {}),
      eventCount: row.event_count,
      bytes: row.bytes + this.pages.bytesOf(row.id),
    }));
    return {
      policy,
      cutoff,
      sessions,
      kept,
      eventCount: sessions.reduce((sum, row) => sum + row.eventCount, 0),
      bytes: sessions.reduce((sum, row) => sum + row.bytes, 0),
    };
  }

  /** Deletes complete inactive sessions only; sources and tombstones remain as anti-resurrection cursors. */
  applyRetention(
    policy: RetentionDays = this.retentionPolicy(),
    now = new Date(),
    batchSize = 50,
    excludeSessionIds: readonly string[] = [],
  ): RetentionPreview {
    const preview = this.retentionPreview(policy, now, batchSize, excludeSessionIds);
    if (policy === 'forever' || !preview.cutoff) return preview;
    if (!this.usageBackfillProgress().complete)
      throw new Error('historical usage preparation must finish before retention can delete data');
    const cutoff = preview.cutoff;
    const ids = preview.sessions.map((row) => row.id);
    this.transaction(() => {
      for (const row of preview.sessions) {
        const session = this.getSession(row.id);
        const usage = this.stmts.sessionUsage.get(row.id) as
          | {
              messages: number;
              input_tokens: number;
              output_tokens: number;
              cache_read_tokens: number;
              cache_write_tokens: number;
            }
          | undefined;
        if (usage && usage.messages > 0)
          this.stmts.addUsageRollup.run(
            session && isOwnSummary(session) ? 1 : 0,
            usage.messages,
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens,
            usage.cache_write_tokens,
          );
      }
      this.takeOut(ids, now.toISOString(), cutoff, `retention:${policy}`);
    });
    this.toErase(ids);
    return preview;
  }

  /** Explicit Forget is immediate and keeps the same anti-resurrection tombstone as retention. */
  forgetSession(sessionId: string, now = new Date()): boolean {
    if (!this.getSession(sessionId)) return false;
    const at = now.toISOString();
    this.transaction(() => this.takeOut([sessionId], at, at, 'forgotten'));
    this.toErase([sessionId]);
    return true;
  }

  /** Takes sessions out of every list for good. What they recorded follows in `eraseForgotten`. */
  private takeOut(ids: readonly string[], deletedAt: string, cutoff: string, reason: string): void {
    if (this.isInDoubt) this.doubtPages();
    for (const id of ids) {
      this.stmts.insertTombstone.run(id, ownTime(deletedAt), cutoff, reason);
      this.stmts.deleteSessionUsage.run(id);
      this.stmts.deleteReingestJobs.run(id);
      this.stmts.deleteSessionRetained.run(id);
      this.stmts.unpinSession.run(id);
    }
    this.stmts.deleteFingerprintConflicts.run(JSON.stringify(ids));
  }

  /** Only after the commit: a session that is still there must never be in this set. */
  private toErase(ids: readonly string[]): void {
    const left = this.notErased();
    for (const id of ids) left.add(id);
  }

  /** Forgotten sessions of which records are left, because a deletion was stopped in the middle. */
  sessionsNotErased(): string[] {
    return [...this.notErased()];
  }

  /**
   * Removed sessions whose words can still stand in the file, though no record of them is left: a
   * store from before `secure_delete` holds them until it is written anew.
   */
  sessionsInOldPages(): string[] {
    if (this.pagesAreClean()) return [];
    return (this.stmts.removedSessions.all() as Array<{ id: string }>).map(({ id }) => id);
  }

  private notErased(): Set<string> {
    this.unerased ??= new Set(
      (
        this.db
          .prepare(
            `SELECT t.session_id AS id FROM session_tombstones t
              WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = t.session_id)
                AND (${this.erasedByRows()
                  .map(
                    ({ table }) =>
                      `EXISTS (SELECT 1 FROM ${table} r WHERE r.session_id = t.session_id)`,
                  )
                  .join(' OR ')})`,
          )
          .all() as Array<{ id: string }>
      ).map(({ id }) => id),
    );
    return this.unerased;
  }

  private erasedByRows() {
    return ERASED_BY_ROWS.filter(
      ({ table }) => table !== 'session_words' || this.pages.has('session_words'),
    );
  }

  eraseForgotten(options: { sliceMs?: number; sessionId?: string } = {}): boolean {
    const left = this.notErased();
    const until = Date.now() + (options.sliceMs ?? Number.POSITIVE_INFINITY);
    const ids = options.sessionId === undefined ? [...left] : [options.sessionId];
    for (const id of ids) {
      if (!left.has(id)) continue;
      while (!this.eraseSome(id)) if (Date.now() >= until) return false;
      left.delete(id);
      if (Date.now() >= until) break;
    }
    return options.sessionId === undefined ? left.size === 0 : !left.has(options.sessionId);
  }

  /** One small transaction. True when nothing of the session is left. */
  private eraseSome(sessionId: string): boolean {
    return this.immediateTransaction(() => {
      if (this.stmts.sessionExists.get(sessionId)) return true;
      this.eraseRows ??= this.erasedByRows().map(({ table, key, rows }) => ({
        rows,
        statement: this.db.prepare(
          `DELETE FROM ${table} WHERE session_id = ?1 AND (${key}) IN
             (SELECT ${key} FROM ${table} WHERE session_id = ?1 LIMIT ?2)`,
        ),
      }));
      for (const { statement, rows } of this.eraseRows)
        if (Number(statement.run(sessionId, rows).changes) >= rows) return false;
      return true;
    });
  }

  private deletionCandidateRows(
    scope: StorageDeletionScope,
    now: Date,
    excludeSessionIds: readonly string[],
  ): Array<{
    id: string;
    title: string | null;
    internal: number;
    last_event_at: string | null;
    started_at: string | null;
    event_count: number;
    bytes: number;
  }> {
    if (scope.kind === 'session') {
      return this.stmts.deletionCandidatesById.all(scope.sessionId) as Array<{
        id: string;
        title: string | null;
        internal: number;
        last_event_at: string | null;
        started_at: string | null;
        event_count: number;
        bytes: number;
      }>;
    }
    if (scope.kind === 'project') {
      return this.stmts.deletionCandidatesByProject.all(scope.project) as Array<{
        id: string;
        title: string | null;
        internal: number;
        last_event_at: string | null;
        started_at: string | null;
        event_count: number;
        bytes: number;
      }>;
    }
    if (scope.kind === 'all') {
      return this.stmts.deletionCandidatesAll.all() as Array<{
        id: string;
        title: string | null;
        internal: number;
        last_event_at: string | null;
        started_at: string | null;
        event_count: number;
        bytes: number;
      }>;
    }
    return this.stmts.retentionCandidates.all(
      new Date(now.getTime() - scope.days * 24 * 60 * 60_000).toISOString(),
      JSON.stringify(excludeSessionIds),
      Number.MAX_SAFE_INTEGER,
    ) as Array<{
      id: string;
      title: string | null;
      internal: number;
      last_event_at: string | null;
      started_at: string | null;
      event_count: number;
      bytes: number;
    }>;
  }

  /** What a deletion would take, and how many sessions beyond a limit it leaves. */
  private deletionOf(scope: StorageDeletionScope, now: Date, excludeSessionIds: readonly string[]) {
    const kept =
      scope.kind === 'retention'
        ? this.usedSinceRead(
            new Date(now.getTime() - scope.days * 24 * 60 * 60_000).toISOString(),
            excludeSessionIds,
          )
        : [];
    const rows = this.deletionCandidateRows(scope, now, [...excludeSessionIds, ...kept]);
    const summary = this.summarizeDeletionCandidates(scope, rows);
    return { rows, summary: kept.length > 0 ? { ...summary, kept: kept.length } : summary };
  }

  private summarizeDeletionCandidates(
    scope: StorageDeletionScope,
    rows: ReadonlyArray<{
      id: string;
      title: string | null;
      internal?: number;
      last_event_at: string | null;
      started_at: string | null;
      event_count: number;
      bytes: number;
    }>,
  ): StorageDeletionPreview {
    let eventCount = 0;
    let bytes = 0;
    let oldestAt: string | null = null;
    let newestAt: string | null = null;
    let userSessions = 0;
    for (const row of rows) {
      if (!row.internal) userSessions += 1;
      eventCount += Number(row.event_count ?? 0);
      bytes += Number(row.bytes ?? 0) + this.pages.bytesOf(row.id);
      for (const candidate of [row.started_at, row.last_event_at]) {
        const ts = canonicalizeTimestamp(candidate);
        if (!ts) continue;
        if (oldestAt === null || ts < oldestAt) oldestAt = ts;
        if (newestAt === null || ts > newestAt) newestAt = ts;
      }
    }
    return {
      contractVersion: OPERATIONS_CONTRACT_VERSION,
      scope,
      sessions:
        scope.kind === 'session' ? rows.length : userSessions > 0 ? userSessions : rows.length,
      eventCount,
      bytes,
      oldestAt,
      newestAt,
    };
  }

  sessionsSince(since: string): string[] {
    return (this.stmts.sessionsSince.all(since) as { id: string }[]).map(({ id }) => id);
  }

  *bytesSince(sessionId: string, since: string): Iterable<number> {
    const { s: latest } = this.stmts.latestSeq.get(sessionId) as { s: number | null };
    const steps = Math.ceil(((latest ?? -1) + 1) / BYTES_STEP);
    const places = Math.min(steps, BYTES_PLACES);
    for (let place = 0; place < places; place++) {
      const seq = Math.floor(((place + 0.5) * steps) / places) * BYTES_STEP;
      const { bytes } = this.stmts.bytesSince.get(sessionId, since, seq, seq + BYTES_STEP) as {
        bytes: number;
      };
      yield (bytes * steps) / places;
    }
    yield (this.stmts.checkpointBytesSince.get(sessionId, since) as { bytes: number }).bytes;
    yield this.pages.bytesOf(sessionId);
  }

  previewStorageDeletion(
    scope: StorageDeletionScope,
    now = new Date(),
    excludeSessionIds: readonly string[] = [],
  ): StorageDeletionPreview {
    return this.deletionOf(scope, now, excludeSessionIds).summary;
  }

  applyStorageDeletion(
    scope: StorageDeletionScope,
    now = new Date(),
    excludeSessionIds: readonly string[] = [],
    expectedSessions?: number,
  ): AppliedStorageDeletion {
    const applied = this.immediateTransaction((): AppliedStorageDeletion => {
      const { rows, summary } = this.deletionOf(scope, now, excludeSessionIds);
      if (expectedSessions !== undefined && summary.sessions !== expectedSessions) {
        return { status: 'conflict', current: summary };
      }
      if (scope.kind === 'retention' && rows.length > 0 && !this.usageBackfillProgress().complete)
        throw new Error(
          'historical usage preparation must finish before retention can delete data',
        );
      const deletedAt = now.toISOString();
      const cutoff =
        scope.kind === 'retention'
          ? new Date(now.getTime() - scope.days * 24 * 60 * 60_000).toISOString()
          : deletedAt;
      const reason = scope.kind === 'retention' ? `retention:${scope.days}` : 'forgotten';
      if (scope.kind === 'retention') {
        this.setRetentionPolicy(scope.days);
      }
      for (const row of rows) {
        if (scope.kind === 'retention') {
          const session = this.getSession(row.id);
          const usage = this.stmts.sessionUsage.get(row.id) as
            | {
                messages: number;
                input_tokens: number;
                output_tokens: number;
                cache_read_tokens: number;
                cache_write_tokens: number;
              }
            | undefined;
          if (usage && usage.messages > 0)
            this.stmts.addUsageRollup.run(
              session && isOwnSummary(session) ? 1 : 0,
              usage.messages,
              usage.input_tokens,
              usage.output_tokens,
              usage.cache_read_tokens,
              usage.cache_write_tokens,
            );
        }
      }
      this.takeOut(
        rows.map((row) => row.id),
        deletedAt,
        cutoff,
        reason,
      );
      if (scope.kind === 'all') {
        this.stmts.clearUsageRollups.run();
        this.stmts.completeEmptyUsageBackfill.run();
      }
      return {
        status: 'deleted',
        result: {
          contractVersion: OPERATIONS_CONTRACT_VERSION,
          scope,
          removedSessions: summary.sessions,
          removedEvents: summary.eventCount,
          removedBytes: summary.bytes,
          oldestAt: summary.oldestAt,
          newestAt: summary.newestAt,
        },
        removedSessionIds: rows.map((row) => row.id),
        removedUserSessionIds: rows.filter((row) => !row.internal).map((row) => row.id),
      };
    });
    if (applied.status === 'deleted') this.toErase(applied.removedSessionIds);
    return applied;
  }

  /*
   * What the store is made of, measured rather than estimated.
   *
   * Every part here is one pass over a table. The events pass is the expensive one: `length(json)`
   * does not read a blob's payload, but it does read the header of every row, so on a store with
   * 1.3 million events that is a ten second scan and the reason this never runs on the health path
   * or on a timer. The daemon runs it on a worker with its own read-only connection for the same
   * reason it runs usage backfill there: a ten second synchronous scan on the main loop is ten
   * seconds of unanswered hooks.
   *
   * `structure` is deliberately a subtraction. Naming what each index costs needs `dbstat`, which
   * is a further nine to fifteen seconds because it walks every page in the file, and the answer
   * it adds is "your indexes are large" rather than anything a reader can act on. The difference
   * is honest, arrives free, and is labelled as a remainder wherever it is shown.
   */
  storageComposition(projectLimit = 12): StorageComposition {
    const started = Date.now();
    const scalar = (sql: string): number => {
      const row = this.db.prepare(sql).get() as Record<string, unknown> | undefined;
      const value = row ? Object.values(row)[0] : 0;
      return typeof value === 'number' ? value : Number(value ?? 0);
    };
    const pageSize = scalar('PRAGMA page_size');
    const fileBytes = scalar('PRAGMA page_count') * pageSize;
    const reusable = scalar('PRAGMA freelist_count') * pageSize;

    const allSessions = this.db
      .prepare(
        `SELECT id, internal, title, COALESCE(NULLIF(repo_root, ''), NULLIF(cwd, ''), '') AS project FROM sessions`,
      )
      .all() as { id: string; internal: number; title: string | null; project: string }[];
    const sessions = allSessions.filter((row) => !row.internal);
    const projectOf = new Map(sessions.map((row) => [row.id, row.project]));

    const perProject = new Map<string, { sessions: number; bytes: number }>();
    for (const row of sessions) {
      const entry = perProject.get(row.project) ?? { sessions: 0, bytes: 0 };
      entry.sessions += 1;
      perProject.set(row.project, entry);
    }

    let sessionBytes = 0;
    let checkpointBytes = 0;
    const accumulate = (sql: string, into: (bytes: number) => void) => {
      for (const row of this.db.prepare(sql).all() as { id: string; b: number | null }[]) {
        const bytes = Number(row.b ?? 0);
        into(bytes);
        const project = projectOf.get(row.id);
        if (project === undefined) continue;
        const entry = perProject.get(project);
        if (entry) entry.bytes += bytes;
      }
    };
    accumulate(
      'SELECT session_id AS id, SUM(length(json)) AS b FROM events GROUP BY session_id',
      (b) => {
        sessionBytes += b;
      },
    );
    accumulate(
      'SELECT session_id AS id, SUM(length(json)) AS b FROM changes GROUP BY session_id',
      (b) => {
        sessionBytes += b;
      },
    );
    accumulate(
      'SELECT session_id AS id, SUM(length(state_json)) AS b FROM checkpoints GROUP BY session_id',
      (b) => {
        checkpointBytes += b;
      },
    );
    if (this.pages.has('session_words'))
      accumulate(`SELECT id, SUM(b) AS b FROM (${PAGE_BYTES}) GROUP BY id`, (b) => {
        sessionBytes += b;
      });

    /*
     * Provenance is stored as text columns rather than one blob, so its size is the sum of the
     * columns that carry content. `origin` is nullable and an absent one contributes nothing.
     */
    const provenanceBytes = scalar(
      `SELECT COALESCE(SUM(length(session_id) + length(event_id) + length(path)
         + length(record_hash) + length(captured_at) + length(COALESCE(origin, ''))), 0) AS b
       FROM raw_record_fingerprints`,
    );

    const named = sessionBytes + checkpointBytes + provenanceBytes + reusable;
    const ranked = [...perProject.entries()]
      .map(([path, value]) => ({ path, sessions: value.sessions, bytes: value.bytes }))
      .sort((a, b) => b.bytes - a.bytes || b.sessions - a.sessions);

    return {
      contractVersion: OPERATIONS_CONTRACT_VERSION,
      state: 'ready',
      computedAt: new Date(started).toISOString(),
      elapsedMs: Date.now() - started,
      fileBytes,
      sessions: sessions.length,
      parts: [
        { key: 'sessions', bytes: sessionBytes },
        { key: 'checkpoints', bytes: checkpointBytes },
        { key: 'provenance', bytes: provenanceBytes },
        // A store measured while it is being written to can name more than the file holds.
        { key: 'structure', bytes: Math.max(fileBytes - named, 0) },
        { key: 'reusable', bytes: reusable },
      ],
      projects: ranked.slice(0, projectLimit),
      projectsOmitted: Math.max(ranked.length - projectLimit, 0),
      failure: null,
    };
  }

  historyCleaning(): HistoryCleaningRecord | undefined {
    const row = this.stmts.getMeta.get(HISTORY_CLEANING_KEY) as { value: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value) as HistoryCleaningRecord;
    } catch {
      return undefined;
    }
  }

  saveHistoryCleaning(record: HistoryCleaningRecord): void {
    this.stmts.setMeta.run(HISTORY_CLEANING_KEY, JSON.stringify(record));
  }

  sessionsUpTo(id: string): { upTo: number; total: number } {
    const row = this.stmts.sessionsUpTo.get(id) as { upTo: number; total: number };
    return { upTo: row.upTo, total: row.total };
  }

  isEmpty(): boolean {
    if (this.sessionToClean('')) return false;
    return !this.db.prepare('SELECT 1 AS yes FROM events LIMIT 1').get();
  }

  sessionToClean(
    after: string,
    since = '',
    also: readonly string[] = [],
  ): SessionToClean | undefined {
    const row = this.stmts.sessionAfter.get(after, since, JSON.stringify(also)) as
      | { id: string; internal: number; title: string | null }
      | undefined;
    if (!row) return undefined;
    return { sessionId: row.id, own: Boolean(row.internal) && this.isOwnSession(row.id) };
  }

  /**
   * Whether Salidium itself started a session: it ran in the folder of the helpers, and its first
   * prompt opens with the marker. A prompt alone is no proof, since a person can paste it.
   */
  private isOwnSession(sessionId: string): boolean {
    const started = this.stmts.sessionStarts.all(sessionId) as Array<{ json: EncodedJson }>;
    const folders = started.map((row) => {
      const event = decodeEventJson(row.json) as CanonicalEvent;
      return event.kind === 'session.started' ? event.cwd : undefined;
    });
    if (folders.length === 0 || !folders.every(isExplainerFolder)) return false;
    for (const row of this.stmts.firstTurns.all(sessionId) as Array<{ json: EncodedJson }>) {
      const event = decodeEventJson(row.json) as CanonicalEvent;
      if (event.kind === 'turn.started' && event.prompt) return isOwnText(event.prompt);
    }
    return false;
  }

  toolCallsAfter(sessionId: string, afterSeq: number, limit: number): StoredEvent[] {
    const rows = this.stmts.callsAfter.all(sessionId, afterSeq, limit) as Array<{
      seq: number;
      json: EncodedJson;
    }>;
    return rows.map((row) => ({ ...decodeEventJson(row.json), seq: row.seq }) as StoredEvent);
  }

  /**
   * Replaces the text of stored events, and saves how far the pass came, in one transaction. A null
   * event is removed. Nothing but the stored JSON changes: id, order, time and kind are columns.
   */
  rewriteEvents(
    sessionId: string,
    rows: ReadonlyArray<{ seq: number; event: StoredEvent | null }>,
    record: HistoryCleaningRecord,
  ): void {
    this.transaction(() => {
      for (const { seq, event } of rows)
        if (event) this.stmts.rewriteEvent.run(encodeEventJson(event), sessionId, seq);
        else this.stmts.deleteEvent.run(sessionId, seq);
      this.saveHistoryCleaning(record);
    });
  }

  /** Drops what was derived from the old text of a session. Its next replay derives it again. */
  rewriteSessionText(sessionId: string, summary: SessionSummary, record: HistoryCleaningRecord) {
    this.transaction(() => {
      this.stmts.deleteCheckpoints.run(sessionId);
      this.stmts.deleteChanges.run(sessionId);
      this.stmts.rewriteSessionText.run(summary.title ?? null, JSON.stringify(summary), sessionId);
      this.pages.dropDerived(sessionId);
      this.saveHistoryCleaning(record);
    });
  }

  /**
   * Overwrites free pages, whose old contents a store written before `secure_delete` still holds, by
   * filling them with zeros and freeing them again. One call writes about eight megabytes, so a
   * caller can let other work in between. Returns whether every free page is done.
   */
  wipeFreePages(): boolean {
    const number = (sql: string) =>
      Number(Object.values((this.db.prepare(sql).get() ?? {}) as Record<string, unknown>)[0] ?? 0);
    const pageSize = number('PRAGMA page_size');
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${WIPE_TABLE} (id INTEGER PRIMARY KEY, b BLOB)`);
    const fill = this.db.prepare(`INSERT INTO ${WIPE_TABLE} (b) VALUES (zeroblob(?))`);
    for (let written = 0; written < WIPE_SLICE_BYTES; ) {
      const free = number('PRAGMA freelist_count');
      if (free === 0) {
        // The pages now hold zeros. Freeing them needs no second overwrite.
        this.db.exec('PRAGMA secure_delete = OFF');
        try {
          this.db.exec(`DROP TABLE ${WIPE_TABLE}`);
        } finally {
          this.db.exec('PRAGMA secure_delete = ON');
        }
        return true;
      }
      const bytes = Math.max(1, Math.min(free - 1, WIPE_SLICE_BYTES / pageSize)) * pageSize;
      fill.run(bytes);
      written += bytes;
    }
    return false;
  }

  /**
   * SQLite writes the log from its start again only when it holds so many pages, by default 1,000,
   * which is 16 MB with pages of 16 KB. With less free than that the log fills the disk, and then
   * neither a deletion nor any other write succeeds.
   */
  private keepLogSmall(): void {
    const { page_size } = this.db.prepare('PRAGMA page_size').get() as { page_size: number };
    this.db.exec(`PRAGMA wal_autocheckpoint = ${Math.ceil(WRITE_LOG_BYTES / page_size)}`);
  }

  /**
   * Moves everything into the database file and empties the write-ahead log, which otherwise keeps
   * the pages as they were before a deletion. Returns false while a reader still needs the log.
   */
  truncateLog(): boolean {
    if (this.rebuilding) return false;
    this.db.exec('PRAGMA busy_timeout = 50;');
    try {
      const row = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
        | { busy?: number }
        | undefined;
      return row?.busy === 0;
    } catch {
      return false;
    } finally {
      this.db.exec('PRAGMA busy_timeout = 1000;');
    }
  }

  /**
   * Whether every page was written with `secure_delete`. A store from before it also has old bytes
   * inside pages that are in use, where a row once was before the page was split.
   */
  pagesAreClean(): boolean {
    return !this.isInDoubt && this.stmts.getMeta.get(PAGES_CLEAN_KEY) !== undefined;
  }

  /**
   * Version 0.9.0 opens the store too, and leaves what it deletes readable in the pages. It says
   * nothing of itself, but it wrote or removed a session then. This has to be noted before this
   * version writes a session again, since then the row no longer tells.
   */
  private doubtPages(): void {
    if (this.stmts.getMeta.get(PAGES_CLEAN_KEY) === undefined) return;
    const isOfOlder = (table: string, column: string) =>
      this.db.prepare(`SELECT 1 FROM ${table} WHERE ${column} GLOB '*Z' LIMIT 1`).get() !==
      undefined;
    const olderSessionAt = (
      this.db
        .prepare("SELECT MIN(updated_at) AS at FROM sessions WHERE updated_at GLOB '*Z'")
        .get() as { at: string | null } | undefined
    )?.at;
    const hasOlderSession = olderSessionAt != null;
    if (!hasOlderSession && !isOfOlder('session_tombstones', 'deleted_at')) return;
    const record = this.historyCleaning();
    this.atomically(() => {
      this.db.prepare('DELETE FROM meta WHERE key = ?').run(PAGES_CLEAN_KEY);
      if (!record) return;
      const earliest = hasOlderSession ? ownTime(olderSessionAt) : undefined;
      if (record.phase !== 'done') {
        if (
          earliest !== undefined &&
          (record.ownUntil === undefined || earliest < record.ownUntil)
        ) {
          const nextSince =
            record.nextSince === undefined || earliest < record.nextSince
              ? earliest
              : record.nextSince;
          this.saveHistoryCleaning({ ...record, ownUntil: earliest, nextSince });
        }
        return;
      }
      // Keep any session written by 0.9.0 queued even when clock skew puts updated_at behind ownUntil.
      const since = record.ownUntil ?? '';
      if (hasOlderSession) {
        if (earliest !== undefined && since !== '' && earliest < since)
          this.saveHistoryCleaning({ ...record, ownUntil: earliest });
        return;
      }
      // After removals alone the cleaning has no session to read, so only its last part is due again.
      if (this.sessionToClean('', since)) return;
      const ownUntil = new Date().toISOString();
      this.saveHistoryCleaning({ ...record, phase: 'pages', since, ownUntil });
    });
  }

  /** Notes that every page is clean, and that no session was written by an older version since. */
  private trustPages(): void {
    this.stmts.setMeta.run(PAGES_CLEAN_KEY, new Date().toISOString());
    this.isInDoubt = false;
  }

  /** Before the file is written anew, or the longer times would split its full pages again. */
  private ownTimes(): void {
    this.transaction(() => {
      this.doubtPages();
      for (const [table, column] of [
        ['sessions', 'updated_at'],
        ['session_tombstones', 'deleted_at'],
      ])
        this.db
          .prepare(
            `UPDATE ${table} SET ${column} = replace(${column}, 'Z', ?) WHERE ${column} GLOB '*Z'`,
          )
          .run(OWN_ZONE);
    });
  }

  /**
   * Writes the whole file anew, which is what removes those. It takes about two and a half seconds
   * for each gigabyte and nothing else runs meanwhile, so the caller picks the moment. Returns false
   * when there is no room for the two copies this needs, or the store is larger than `maxBytes`.
   */
  rebuildPages(maxBytes = Number.POSITIVE_INFINITY): boolean {
    const path = this.db.location();
    if (path && (statSync(path).size > maxBytes || compactionShortage(path))) return false;
    this.ownTimes();
    this.vacuum();
    this.trustPages();
    return true;
  }

  /** As above, on another thread, so that this one goes on reading and answering. */
  rebuildPagesAside(maxBytes = Number.POSITIVE_INFINITY): Promise<boolean> {
    this.rebuilding ??= this.rebuildAside(maxBytes).finally(() => {
      this.rebuilding = undefined;
    });
    return this.rebuilding;
  }

  private async rebuildAside(maxBytes: number): Promise<boolean> {
    const path = this.db.location();
    if (!path) return this.rebuildPages();
    if (statSync(path).size > maxBytes || compactionShortage(path)) return false;
    this.ownTimes();
    // A write would wait for the other thread, and everything else for that write.
    this.db.exec('PRAGMA busy_timeout = 0');
    try {
      await vacuumAside(path);
    } finally {
      this.db.exec('PRAGMA busy_timeout = 1000');
    }
    this.trustPages();
    return true;
  }

  isRebuilding(): boolean {
    return this.rebuilding !== undefined;
  }

  async whenWritable(): Promise<void> {
    while (this.rebuilding) await this.rebuilding.catch(() => {});
  }

  /** In memory, the temporary copy would take as much of it as the store has bytes. */
  private vacuum(): void {
    this.db.exec('PRAGMA temp_store = FILE');
    try {
      this.db.exec('VACUUM');
    } finally {
      this.db.exec('PRAGMA temp_store = MEMORY');
    }
  }

  /**
   * Leaves nothing of removed sessions in the files, for a command that has the store to itself.
   * The daemon does the same in the background.
   */
  eraseRemoved(): boolean {
    this.eraseForgotten();
    if (!this.pagesAreClean() && !this.rebuildPages()) while (!this.wipeFreePages());
    return this.truncateLog();
  }

  /** Offline space reclamation after bounded cleanup batches. */
  compact(): { beforeBytes: number; afterBytes: number } {
    if (!this.usageBackfillProgress().complete)
      throw new Error('historical usage preparation must finish before compacting the store');
    this.eraseForgotten();
    const path = this.db.location();
    const shortage = path ? compactionShortage(path) : undefined;
    if (shortage) throw new Error(shortage);
    const scalar = (sql: string): number => {
      const row = this.db.prepare(sql).get() as Record<string, unknown> | undefined;
      const value = row ? Object.values(row)[0] : 0;
      return typeof value === 'number' ? value : Number(value ?? 0);
    };
    const fileBytes = () => scalar('PRAGMA page_count') * scalar('PRAGMA page_size');
    const integrity = () => {
      const row = this.db.prepare('PRAGMA integrity_check').get() as
        | Record<string, string>
        | undefined;
      return row ? Object.values(row)[0] : undefined;
    };
    const before = integrity();
    if (before !== 'ok') throw new Error(`refusing to compact a store that failed integrity_check`);
    const beforeBytes = fileBytes();
    this.ownTimes();
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    this.vacuum();
    this.trustPages();
    const after = integrity();
    if (after !== 'ok') throw new Error(`compacted store failed integrity_check`);
    // VACUUM writes the whole new store into the log, which would stay as large beside it.
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const afterBytes = fileBytes();
    return { beforeBytes, afterBytes };
  }

  /**
   * Forgets how far each session file was read, so the next backfill parses it from the start.
   *
   * A file whose inode and size still match its cursor is skipped entirely: that skip is what
   * makes a cold start of several hundred transcripts take milliseconds, and it also means a
   * finished session is frozen with whatever the adapter understood on the day it was first read.
   * When an adapter learns to recognise something new, every session already in the store keeps
   * the old, thinner reading of its own file forever.
   *
   * Re-reading is safe because event ids are deterministic per provider record: everything already
   * ingested dedupes away and only the newly recognised records land. It cannot un-emit an event a
   * previous adapter got wrong, and it cannot help a session whose provider file has since been
   * deleted; both are reported by the command rather than papered over.
   *
   * Returns the number of cursors cleared.
   */
  clearSourceCursors(sessionId?: string): number {
    const stmt = sessionId ? this.stmts.deleteSources : this.stmts.deleteAllSources;
    const info = sessionId ? stmt.run(sessionId) : stmt.run();
    return Number(info.changes ?? 0);
  }

  /** Every tail cursor in the store, for reporting what a re-read would cover. */
  allSources(): SourceCursor[] {
    const rows = this.stmts.allSources.all() as Array<{
      path: string;
      session_id: string;
      provider: string;
      agent_id: string | null;
      inode: number | null;
      byte_offset: number;
      line_no: number;
    }>;
    return rows.map((r) => ({
      path: r.path,
      sessionId: r.session_id,
      provider: r.provider,
      agentId: r.agent_id ?? undefined,
      inode: r.inode ?? undefined,
      byteOffset: r.byte_offset,
      lineNo: r.line_no,
    }));
  }

  nextReadByOlder(provider: string, afterPath: string): SourceCursor | undefined {
    const row = this.stmts.nextReadByOlder.get(provider, afterPath) as { path: string } | undefined;
    return row && this.getSource(row.path);
  }

  /** Cursor rows first; event provenance fills only paths whose cursor was historically lost. */
  reingestSources(): SourceCursor[] {
    const byPath = new Map(this.allSources().map((source) => [source.path, source]));
    for (const source of eventReferencedSources(this.db))
      if (!byPath.has(source.path)) byPath.set(source.path, source);
    return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
  }

  upsertSource(c: SourceCursor): void {
    this.stmts.upsertSource.run(
      c.path,
      c.sessionId,
      c.provider,
      c.agentId ?? null,
      c.inode ?? null,
      c.byteOffset,
      c.lineNo,
      ownTime(new Date().toISOString()),
    );
  }

  getSource(path: string): SourceCursor | undefined {
    const r = this.stmts.source.get(path) as
      | {
          path: string;
          session_id: string;
          provider: string;
          agent_id: string | null;
          inode: number | null;
          byte_offset: number;
          line_no: number;
        }
      | undefined;
    return r
      ? {
          path: r.path,
          sessionId: r.session_id,
          provider: r.provider,
          agentId: r.agent_id ?? undefined,
          inode: r.inode ?? undefined,
          byteOffset: r.byte_offset,
          lineNo: r.line_no,
        }
      : undefined;
  }

  sourcesForSession(sessionId: string): SourceCursor[] {
    const rows = this.stmts.sourcesForSession.all(sessionId) as Array<{
      path: string;
      session_id: string;
      provider: string;
      agent_id: string | null;
      inode: number | null;
      byte_offset: number;
      line_no: number;
    }>;
    return rows.map((r) => ({
      path: r.path,
      sessionId: r.session_id,
      provider: r.provider,
      agentId: r.agent_id ?? undefined,
      inode: r.inode ?? undefined,
      byteOffset: r.byte_offset,
      lineNo: r.line_no,
    }));
  }

  close(): void {
    this.db.close();
  }
}

/** Default authoritative store factory; injected into the daemon at the composition root. */
export const createSqliteStore: SalidiumStoreFactory = (path, options) =>
  new SqliteStore(path, options ?? {});
