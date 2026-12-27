import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type CanonicalEvent,
  type SessionSummary,
  SessionSummarySchema,
  type StoredEvent,
} from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from './sqliteStore.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temporaryStore() {
  const dir = mkdtempSync(join(tmpdir(), 'salidium-lifecycle-'));
  dirs.push(dir);
  return { dir, path: join(dir, 'store.db'), store: new SqliteStore(join(dir, 'store.db')) };
}

function summary(
  id: string,
  status: SessionSummary['status'] = 'ended',
  at = '2020-01-01T00:00:00.000Z',
): SessionSummary {
  return {
    id,
    provider: 'codex',
    providerSessionId: id.slice(id.indexOf(':') + 1),
    cwd: '/repo',
    title: id,
    status,
    startedAt: at,
    lastEventAt: at,
    ...(status === 'ended' ? { endedAt: at } : {}),
    latestSeq: 0,
    counts: {
      turns: 0,
      toolCalls: 0,
      filesChanged: 0,
      linesAdded: 0,
      linesRemoved: 0,
      reviewOpen: 0,
      remaining: 0,
    },
  };
}

function message(id: string, eventId = `${id}#message`): StoredEvent {
  return {
    id: eventId,
    sessionId: id,
    seq: 0,
    ts: '2020-01-01T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'codex', channel: 'rollout' },
    kind: 'agent.message',
    text: 'evidence',
  };
}

describe('evidence schema migration', () => {
  it('queues a provider file preserved only in event provenance', () => {
    const { path, store } = temporaryStore();
    const sessionId = 'codex:lost-cursor';
    const providerPath = '/provider/source-only-in-event.jsonl';
    store.upsertSession(summary(sessionId));
    store.insertEvents([
      {
        ...message(sessionId),
        agentId: 'subagent-from-record',
        source: {
          provider: 'codex',
          channel: 'rollout',
          ref: { path: providerPath, line: 7 },
        },
      },
    ]);
    store.close();

    const db = new DatabaseSync(path);
    db.prepare('DELETE FROM sources').run();
    db.prepare('DELETE FROM reingest_jobs').run();
    db.prepare("UPDATE meta SET value='4' WHERE key='schema_version'").run();
    db.close();

    const migrated = new SqliteStore(path);
    try {
      expect(migrated.allSources()).toEqual([]);
      expect(migrated.reingestSources()).toMatchObject([
        { path: providerPath, sessionId, provider: 'codex', byteOffset: 0, lineNo: 0 },
      ]);
      expect(migrated.reingestSources()[0]?.agentId).toBeUndefined();
      expect(migrated.pendingReingestJobs()).toMatchObject([
        { path: providerPath, sessionId, provider: 'codex', status: 'queued' },
      ]);
    } finally {
      migrated.close();
    }
  });

  it('does not guess when one event-referenced path ambiguously names two sessions', () => {
    const { path, store } = temporaryStore();
    const providerPath = '/provider/ambiguous.jsonl';
    for (const sessionId of ['codex:first', 'codex:second']) {
      store.upsertSession(summary(sessionId));
      store.insertEvents([
        {
          ...message(sessionId),
          source: {
            provider: 'codex',
            channel: 'rollout',
            ref: { path: providerPath, line: 1 },
          },
        },
      ]);
    }
    store.close();

    const db = new DatabaseSync(path);
    db.prepare('DELETE FROM reingest_jobs').run();
    db.prepare("UPDATE meta SET value='4' WHERE key='schema_version'").run();
    db.close();

    const migrated = new SqliteStore(path);
    try {
      expect(migrated.reingestSources()).toEqual([]);
      expect(migrated.pendingReingestJobs()).toEqual([]);
    } finally {
      migrated.close();
    }
  });

  it('quarantines a historical event whose non-timestamp shape violates the current contract', () => {
    const { path, store } = temporaryStore();
    const sessionId = 'codex:legacy-explanation';
    store.upsertSession(summary(sessionId));
    store.insertEvents([
      {
        id: `${sessionId}#explanation:0`,
        sessionId,
        seq: 0,
        ts: '2020-01-01T00:00:00.000Z',
        tsSource: 'ingest',
        source: { provider: 'codex', channel: 'salidium' },
        kind: 'salidium.explanation',
        basedOnSeq: 0,
        model: 'legacy-model',
        what: { summary: 'Legacy', currently: null },
        why: { summary: 'Legacy', lanes: [], chain: ['Legacy'] },
        how: { summary: 'Legacy', root: null, steps: ['Legacy'] },
        approachChange: { from: 'old', why: 'changed', to: 'new' },
      } as unknown as StoredEvent,
    ]);
    store.close();

    const db = new DatabaseSync(path);
    db.prepare("UPDATE meta SET value='3' WHERE key='schema_version'").run();
    db.close();

    const migrated = new SqliteStore(path);
    try {
      const event = migrated.eventsAfter(sessionId, -1)[0];
      expect(event).toMatchObject({ kind: 'ingest.warning', seq: 0 });
      expect(event?.id).toContain('migration-invalid-shape');
    } finally {
      migrated.close();
    }
  });

  it('drops an incomplete legacy verification cache so list rows remain wire-valid', () => {
    const { path, store } = temporaryStore();
    const sessionId = 'codex:legacy-summary';
    store.upsertSession(summary(sessionId));
    store.close();

    const db = new DatabaseSync(path);
    const legacy = {
      ...summary(sessionId),
      lastVerification: { outcome: 'pass', at: '2020-01-01T00:00:00Z' },
    };
    db.prepare('UPDATE sessions SET summary_json = ? WHERE id = ?').run(
      JSON.stringify(legacy),
      sessionId,
    );
    db.prepare("UPDATE meta SET value='1' WHERE key='schema_version'").run();
    db.close();

    const migrated = new SqliteStore(path);
    try {
      const row = migrated.getSession(sessionId);
      expect(SessionSummarySchema.safeParse(row).success).toBe(true);
      expect(row?.lastVerification).toBeUndefined();
    } finally {
      migrated.close();
    }
  });

  it('keeps sequences contiguous when a legacy Claude hook id already has a :hook row', () => {
    const { path, store } = temporaryStore();
    const sessionId = 'claude-code:legacy';
    store.upsertSession({ ...summary(sessionId), provider: 'claude-code' });
    store.upsertSource({
      path: '/provider/legacy.jsonl',
      sessionId,
      provider: 'claude-code',
      byteOffset: 100,
      lineNo: 2,
    });
    store.close();

    const db = new DatabaseSync(path);
    db.prepare("UPDATE meta SET value='1' WHERE key='schema_version'").run();
    const insert = db.prepare(
      'INSERT INTO events (session_id, seq, event_id, ts, kind, json) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const legacy = {
      id: `${sessionId}#tool:call-1:result`,
      sessionId,
      seq: 0,
      ts: '2020-01-01T00:00:00.000Z',
      tsSource: 'ingest',
      source: { provider: 'claude-code', channel: 'hook' },
      kind: 'tool.completed',
      callId: 'call-1',
      toolName: 'Bash',
      result: { kind: 'generic', excerpt: 'old hook' },
      isError: false,
    };
    const suffixed = { ...legacy, id: `${legacy.id}:hook`, seq: 1 };
    insert.run(sessionId, 0, legacy.id, legacy.ts, legacy.kind, JSON.stringify(legacy));
    insert.run(sessionId, 1, suffixed.id, suffixed.ts, suffixed.kind, JSON.stringify(suffixed));
    db.close();

    const migrated = new SqliteStore(path);
    try {
      const events = migrated.eventsAfter(sessionId, -1);
      expect(events.map((event) => event.seq)).toEqual([0, 1]);
      expect(events[0]).toMatchObject({ kind: 'ingest.warning', seq: 0 });
      expect(events[1]?.id).toBe(`${legacy.id}:hook`);
      expect(migrated.pendingReingestJobs()).toMatchObject([
        { path: '/provider/legacy.jsonl', sessionId, status: 'queued' },
      ]);
    } finally {
      migrated.close();
    }
  });

  it('upgrades location-keyed fingerprints to immutable event identities', () => {
    const { path, store } = temporaryStore();
    store.close();
    const db = new DatabaseSync(path);
    db.exec(`
      DROP INDEX raw_fingerprints_by_location;
      DROP TABLE raw_record_fingerprints;
      CREATE TABLE raw_record_fingerprints (
        path TEXT NOT NULL, line INTEGER NOT NULL, record_hash TEXT NOT NULL,
        captured_at TEXT NOT NULL, origin TEXT NOT NULL, session_id TEXT NOT NULL,
        event_id TEXT NOT NULL, PRIMARY KEY (path, line)
      ) WITHOUT ROWID;
    `);
    db.prepare('INSERT INTO raw_record_fingerprints VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      '/provider/old.jsonl',
      4,
      `sha256:${'c'.repeat(64)}`,
      '2026-08-19T00:00:00.000Z',
      'backfill',
      'codex:old',
      'codex:old#message',
    );
    db.prepare("UPDATE meta SET value='2' WHERE key='schema_version'").run();
    db.close();

    const migrated = new SqliteStore(path);
    try {
      expect(
        migrated.rawFingerprint('codex:old', 'codex:old#message', '/provider/old.jsonl', 4)
          ?.recordHash,
      ).toBe(`sha256:${'c'.repeat(64)}`);
    } finally {
      migrated.close();
    }
  });

  it('migrates a legacy table set with no version and leaves a corrected event id reusable', () => {
    const { path, store } = temporaryStore();
    const sessionId = 'codex:no-meta';
    store.upsertSession(summary(sessionId));
    store.close();

    const db = new DatabaseSync(path);
    db.prepare("DELETE FROM meta WHERE key IN ('schema_version', 'schema_2_migrated_at')").run();
    const bad = {
      ...message(sessionId, `${sessionId}#bad-time`),
      ts: 'not-a-time',
    };
    db.prepare(
      'INSERT INTO events (session_id, seq, event_id, ts, kind, json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(sessionId, 0, bad.id, bad.ts, bad.kind, JSON.stringify(bad));
    db.close();

    const migrated = new SqliteStore(path);
    const registry = new SessionRegistry(migrated);
    try {
      const warning = migrated.eventsAfter(sessionId, -1)[0];
      expect(warning).toMatchObject({ kind: 'ingest.warning', seq: 0 });
      expect(warning?.id).not.toBe(bad.id);
      const corrected = { ...bad, ts: '2020-01-02T00:00:00.000Z' } as CanonicalEvent;
      expect(registry.ingest(sessionId, [corrected])).toBe(1);
      expect(registry.flush(sessionId)).toBe(true);
      expect(migrated.eventById(sessionId, bad.id)?.seq).toBe(1);
    } finally {
      registry.close();
      migrated.close();
    }
  });
});

describe('compaction', () => {
  it('leaves the disk with what it reports, while the store stays open', () => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-compact-'));
    const path = join(home, 'salidium.db');
    const store = new SqliteStore(path);
    try {
      (store as unknown as { db: DatabaseSync }).db.exec(`
        WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 200)
        INSERT INTO meta (key, value) SELECT 'note-' || n, hex(zeroblob(2000)) FROM rows;`);
      const { afterBytes } = store.compact();
      expect(statSync(path).size + statSync(`${path}-wal`).size).toBe(afterBytes);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the write log', () => {
  // On a nearly full disk it would take the room that a deletion needs, and then no write succeeds.
  it.each([4_096, 16_384])('is used again after 2 MB with pages of %i bytes', (pageSize) => {
    const { dir } = temporaryStore();
    const path = join(dir, 'paged.db');
    const store = new SqliteStore(path, { pageSize });
    const worker = new SqliteStore(path, { concurrentWriter: true });
    try {
      for (const { db } of [store, worker] as unknown as { db: DatabaseSync }[])
        expect(db.prepare('PRAGMA wal_autocheckpoint').get()).toEqual({
          wal_autocheckpoint: (2 * 1_024 * 1_024) / pageSize,
        });
    } finally {
      worker.close();
      store.close();
    }
  });

  it('stays small while much is stored', () => {
    const { path, store } = temporaryStore();
    try {
      for (let batch = 0; batch < 60; batch++)
        store.insertEvents(
          Array.from({ length: 20 }, (_, n) => ({
            ...message('codex:much', `codex:much#${batch}-${n}`),
            seq: batch * 20 + n,
            text: randomBytes(6_000).toString('base64'),
          })),
        );
      expect(statSync(path).size).toBeGreaterThan(5_000_000);
      expect(statSync(`${path}-wal`).size).toBeLessThan(4_000_000);
    } finally {
      store.close();
    }
  });
});

describe('a write that fails', () => {
  it('reports its own error when SQLite has already ended the transaction, as on a full disk', () => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-full-'));
    const store = new SqliteStore(join(home, 'salidium.db'));
    try {
      expect(() =>
        store.transaction(() => {
          (store as unknown as { db: DatabaseSync }).db.exec('ROLLBACK');
          throw new Error('database or disk is full');
        }),
      ).toThrow('database or disk is full');
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('raw fingerprint backfill', () => {
  it('enriches an identical immutable event and rejects a changed payload', () => {
    const { store } = temporaryStore();
    const sessionId = 'codex:fingerprint';
    const path = '/provider/session.jsonl';
    const stored = {
      ...message(sessionId),
      source: { provider: 'codex' as const, channel: 'rollout' as const, ref: { path, line: 3 } },
    };
    store.insertEvents([stored]);
    const hashA = `sha256:${'a'.repeat(64)}`;
    const same = {
      ...stored,
      source: { ...stored.source, ref: { ...stored.source.ref, recordHash: hashA } },
    };
    delete (same as { seq?: number }).seq;
    expect(store.recordRawFingerprint(same as CanonicalEvent, 'backfill')).toBe(true);
    expect(store.rawFingerprint(sessionId, stored.id, path, 3)?.recordHash).toBe(hashA);

    const changed = {
      ...same,
      text: 'different provider payload',
      source: {
        ...same.source,
        ref: { ...same.source.ref, recordHash: `sha256:${'b'.repeat(64)}` },
      },
    };
    expect(store.recordRawFingerprint(changed as CanonicalEvent, 'backfill')).toBe(false);
    expect(store.rawFingerprint(sessionId, stored.id, path, 3)?.recordHash).toBe(hashA);

    // The file of an archived Codex session moves, and its records stay what they are.
    const moved = {
      ...same,
      source: { ...same.source, ref: { ...same.source.ref, path: '/provider/archived/s.jsonl' } },
    };
    expect(store.recordRawFingerprint(moved as CanonicalEvent, 'backfill')).toBe(true);

    const next = {
      ...same,
      id: `${sessionId}#message-after-rotation`,
      text: 'new record at a reused file line',
      source: {
        ...same.source,
        ref: { ...same.source.ref, recordHash: `sha256:${'d'.repeat(64)}` },
      },
    };
    const { recordHash: _nextHash, ...nextRefWithoutHash } = next.source.ref;
    store.insertEvents([
      {
        ...next,
        seq: 1,
        source: { ...next.source, ref: nextRefWithoutHash },
      } as StoredEvent,
    ]);
    expect(store.recordRawFingerprint(next as CanonicalEvent, 'backfill')).toBe(true);
    expect(store.rawFingerprint(sessionId, stored.id, path, 3)?.recordHash).toBe(hashA);
    expect(store.rawFingerprint(sessionId, next.id, path, 3)?.recordHash).toBe(
      `sha256:${'d'.repeat(64)}`,
    );
    store.close();
  });
});

it('keeps no second copy of a hash that the event carries itself', () => {
  const { store } = temporaryStore();
  const event = message('codex:own-hash');
  const ref = (letter: string) => ({
    path: '/provider/s.jsonl',
    line: 3,
    recordHash: `sha256:${letter.repeat(64)}`,
  });
  const from = (letter: string, text = 'the words') => ({
    ...event,
    text,
    source: { provider: 'codex', channel: 'rollout', ref: ref(letter) },
  });
  store.insertEvents([from('a') as StoredEvent]);
  const read = (letter: string, text?: string) =>
    store.recordRawFingerprint(from(letter, text) as CanonicalEvent);
  expect(read('a')).toBe(true);
  // The same line read by a later version, which takes more from it.
  expect(read('a', 'the words, all of them')).toBe(true);
  const { db } = store as unknown as { db: DatabaseSync };
  const rows = (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
  const kept = () => [rows('raw_record_fingerprints'), rows('raw_fingerprint_conflicts')];
  expect(kept()).toEqual([0, 0]);
  expect(read('b', 'other words')).toBe(false);
  expect(kept()).toEqual([0, 1]);
  store.close();
});

describe('session-granular retention', () => {
  it('previews and removes only old unpinned sessions that are not live, while preserving cursors', () => {
    const { store } = temporaryStore();
    const expired = 'codex:expired';
    const working = 'codex:working';
    const pinned = 'codex:pinned';
    const live = 'codex:live';
    for (const [id, status] of [
      [expired, 'ended'],
      [working, 'working'],
      [pinned, 'ended'],
      [live, 'ended'],
    ] as const) {
      store.upsertSession(summary(id, status));
      store.insertEvents([message(id)]);
    }
    store.insertEvents([
      {
        id: `${expired}#usage`,
        sessionId: expired,
        seq: 1,
        ts: '2020-01-01T00:00:01.000Z',
        tsSource: 'provider',
        source: { provider: 'codex', channel: 'rollout' },
        kind: 'agent.usage',
        messageId: 'response-1',
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
      },
    ]);
    store.upsertSource({
      path: '/provider/expired.jsonl',
      sessionId: expired,
      provider: 'codex',
      byteOffset: 10,
      lineNo: 1,
    });
    store.pinSession(pinned);
    store.setRetentionPolicy(30);
    const registry = new SessionRegistry(store);
    const removedIds: string[] = [];
    registry.subscribeRemovals((id) => removedIds.push(id));
    registry.snapshot(live);
    try {
      const usageBefore = store.usageTotals(false);
      const preview = store.retentionPreview(30, new Date('2026-08-19T00:00:00.000Z'));
      // An agent that was killed says "working" for good. The time of its last event counts.
      expect(preview.sessions.map((row) => row.id)).toEqual([expired, live, working]);

      const removed = registry.applyRetention(new Date('2026-08-19T00:00:00.000Z'));
      expect(removed.sessions.map((row) => row.id)).toEqual([expired, working]);
      expect(removedIds).toEqual([expired, working]);
      expect(store.getSession(expired)).toBeUndefined();
      expect(store.getSource('/provider/expired.jsonl')).toBeDefined();
      expect(store.isSessionTombstoned(expired)).toBe(true);
      expect(registry.ingest(expired, [message(expired) as CanonicalEvent])).toBe(0);
      expect(store.getSession(working)).toBeUndefined();
      expect(store.getSession(pinned)).toBeDefined();
      expect(store.getSession(live)).toBeDefined();
      expect(store.usageTotals(false)).toEqual(usageBefore);
    } finally {
      registry.close();
      store.close();
    }
  });

  it('explicit Forget tombstones a session instead of deleting its anti-resurrection cursor', () => {
    const { store } = temporaryStore();
    const sessionId = 'codex:forgotten';
    const path = '/provider/forgotten.jsonl';
    store.upsertSession(summary(sessionId));
    store.insertEvents([message(sessionId)]);
    store.upsertSource({
      path,
      sessionId,
      provider: 'codex',
      byteOffset: 10,
      lineNo: 1,
    });
    const registry = new SessionRegistry(store);
    registry.forget(sessionId);
    try {
      expect(store.getSession(sessionId)).toBeUndefined();
      expect(store.getSource(path)).toBeDefined();
      expect(store.isSessionTombstoned(sessionId)).toBe(true);
      expect(registry.ingest(sessionId, [message(sessionId) as CanonicalEvent])).toBe(0);
    } finally {
      registry.close();
      store.close();
    }
  });

  it('previews and deletes project and all scopes with expectedSessions conflict checks, tombstones, and removal notifications', () => {
    const { store } = temporaryStore();
    const alpha1 = 'codex:alpha-1';
    const alpha2 = 'codex:alpha-2';
    const beta1 = 'codex:beta-1';
    const internal1 = 'codex:internal-1';
    for (const [id, cwd, ts, internal] of [
      [alpha1, '/repo/alpha', '2026-01-01T00:00:00.000Z', false],
      [alpha2, '/repo/alpha', '2026-01-05T00:00:00.000Z', false],
      [beta1, '/repo/beta', '2026-02-01T00:00:00.000Z', false],
      [internal1, '/repo/alpha', '2026-01-06T00:00:00.000Z', true],
    ] as const) {
      store.upsertSession({
        ...summary(id),
        cwd,
        internal,
        startedAt: ts,
        lastEventAt: ts,
      });
      store.insertEvents([{ ...message(id), ts }]);
      store.upsertSource({
        path: `/provider/${id}.jsonl`,
        sessionId: id,
        provider: 'codex',
        byteOffset: 42,
        lineNo: 1,
      });
    }

    const registry = new SessionRegistry(store);
    const removedIds: string[] = [];
    registry.subscribeRemovals((id) => removedIds.push(id));
    try {
      const projectPreview = registry.previewDeletion({ kind: 'project', project: '/repo/alpha' });
      expect(projectPreview.sessions).toBe(2);
      expect(projectPreview.eventCount).toBe(2);
      expect(projectPreview.bytes).toBeGreaterThan(0);
      expect(projectPreview.oldestAt).toBe('2026-01-01T00:00:00.000Z');
      expect(projectPreview.newestAt).toBe('2026-01-05T00:00:00.000Z');

      const conflict = registry.deleteSessions({ kind: 'project', project: '/repo/alpha' }, 99);
      expect(conflict.status).toBe('conflict');
      expect(store.getSession(alpha1)).toBeDefined();

      const appliedProject = registry.deleteSessions(
        { kind: 'project', project: '/repo/alpha' },
        2,
      );
      expect(appliedProject.status).toBe('deleted');
      if (appliedProject.status === 'deleted') {
        expect(appliedProject.result.removedSessions).toBe(2);
      }
      expect(removedIds).toEqual([alpha1, alpha2]);
      expect(store.getSession(alpha1)).toBeUndefined();
      expect(store.getSession(alpha2)).toBeUndefined();
      expect(store.getSession(beta1)).toBeDefined();
      expect(store.isSessionTombstoned(alpha1)).toBe(true);
      expect(store.isSessionTombstoned(alpha2)).toBe(true);
      expect(store.getSource(`/provider/${alpha1}.jsonl`)).toBeDefined();

      const allPreview = registry.previewDeletion({ kind: 'all' });
      expect(allPreview.sessions).toBe(1);
      const appliedAll = registry.deleteSessions({ kind: 'all' }, 1);
      expect(appliedAll.status).toBe('deleted');
      if (appliedAll.status === 'deleted') {
        expect(appliedAll.result.removedSessions).toBe(1);
      }
      expect(removedIds).toEqual([alpha1, alpha2, beta1]);
      expect(store.listSessions()).toEqual([]);
      expect(store.getSession(internal1)).toBeUndefined();
      expect(store.isSessionTombstoned(beta1)).toBe(true);
      expect(store.isSessionTombstoned(internal1)).toBe(true);
      expect(store.getSource(`/provider/${beta1}.jsonl`)).toBeDefined();

      const compacted = store.compact();
      expect(compacted.beforeBytes).toBeGreaterThan(0);
      expect(compacted.afterBytes).toBeGreaterThan(0);
      expect(compacted.afterBytes).toBeLessThanOrEqual(compacted.beforeBytes);
    } finally {
      registry.close();
      store.close();
    }
  });
});

describe('store reliability and upgrade invariants', () => {
  it('skips redundant meta version writes when reopening an up-to-date store', () => {
    const { path, store } = temporaryStore();
    store.close();
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TRIGGER block_meta_version_update BEFORE UPDATE ON meta
      WHEN NEW.key IN ('schema_version', 'storage_layout_version')
      BEGIN SELECT RAISE(ABORT, 'redundant meta write'); END;
    `);
    db.close();
    const reopened = new SqliteStore(path);
    reopened.close();
  });

  it('uses BEGIN IMMEDIATE in transaction so concurrent writes cannot cause SQLITE_BUSY_SNAPSHOT', () => {
    const { path, store } = temporaryStore();
    const other = new SqliteStore(path, { concurrentWriter: true });
    (other as unknown as { db: DatabaseSync }).db.exec('PRAGMA busy_timeout = 0;');
    try {
      store.upsertSession(summary('codex:t1'));
      let otherErr: unknown;
      store.transaction(() => {
        store.getSession('codex:t1');
        // With deferred BEGIN, another writer can commit here and trigger errcode 517 on upgrade.
        // With BEGIN IMMEDIATE, this transaction already owns the write lock.
        try {
          other.setRetentionPolicy(90);
        } catch (err) {
          otherErr = err;
        }
        store.upsertSession({ ...summary('codex:t1'), title: 'updated' });
      });
      expect(otherErr).toMatchObject({ errcode: 5 });
      expect(store.getSession('codex:t1')?.title).toBe('updated');
    } finally {
      other.close();
      store.close();
    }
  });

  it('hides unerased rows of a forgotten session from every store read method', () => {
    const { store } = temporaryStore();
    const id = 'codex:forgotten-read';
    const ts = '2026-12-01T00:00:10.000Z';
    try {
      store.upsertSession(summary(id));
      store.insertEvents([
        { ...message(id, `${id}#m1`), ts },
        {
          id: `${id}#t1`,
          sessionId: id,
          seq: 1,
          ts,
          tsSource: 'provider',
          source: { provider: 'codex', channel: 'rollout' },
          kind: 'turn.started',
          turnId: 't1',
          prompt: 'secret prompt',
        },
      ]);
      store.insertChanges(
        [
          {
            sessionId: id,
            seq: 0,
            ordinal: 0,
            ts,
            facet: 'why',
            summary: 'secret change',
            epistemic: 'reported',
            refs: [`${id}#m1`],
          },
        ],
        'v-test',
      );
      store.saveCheckpoint(id, 1, 'v-test', {
        sessionId: id,
        provider: 'codex',
        providerSessionId: 'forgotten-read',
        cwd: '/repo',
        status: 'ended',
        latestSeq: 1,
        turns: [],
        files: {},
        toolCalls: {},
        verifications: [],
        reviewItems: [],
        approaches: [],
        counters: {
          turns: 0,
          toolCalls: 0,
          commands: 0,
          filesChanged: 0,
          linesAdded: 0,
          linesRemoved: 0,
          reviewOpen: 0,
          remaining: 0,
        },
      } as never);
      expect(store.forgetSession(id)).toBe(true);
      expect(store.checkpointAtOrBefore(id, 'v-test', 1)).toBeUndefined();
      expect(store.changesBefore(id, 1, 10)).toEqual([]);
      expect(store.eventIds(id)).toEqual([]);
      expect(store.existingEventIds(id, [`${id}#m1`])).toEqual([]);
      expect(store.countEvents(id)).toBe(0);
      expect(store.wordsAt(id, [ts])).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('does not delete rows with empty-string timestamps during retention', () => {
    const { path, store } = temporaryStore();
    try {
      store.upsertSession(summary('codex:empty-ts'));
      store.insertEvents([message('codex:empty-ts')]);
      const db = new DatabaseSync(path);
      db.prepare("UPDATE sessions SET last_event_at = '', started_at = '' WHERE id = ?").run(
        'codex:empty-ts',
      );
      db.close();
      const preview = store.retentionPreview(30, new Date('2026-12-27T00:00:00.000Z'));
      expect(preview.sessions).toEqual([]);
      const deleted = store.applyStorageDeletion(
        { kind: 'retention', days: 30 },
        new Date('2026-12-27T00:00:00.000Z'),
      );
      expect(deleted.status).toBe('deleted');
      if (deleted.status === 'deleted') expect(deleted.removedSessionIds).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('re-judges misclassified internal sessions in non-Salidium explainer folders', () => {
    const { store } = temporaryStore();
    try {
      store.upsertSession({
        ...summary('codex:user-explainer'),
        cwd: '/Users/alice/projects/explainer',
        internal: true,
      });
      store.upsertSession({
        ...summary('codex:salidium-explainer'),
        cwd: '/Users/alice/.salidium/explainer',
        internal: true,
      });
      expect(store.sessionsNeedingReplay('9.9.9', 10).map((row) => row.sessionId)).toEqual([
        'codex:user-explainer',
      ]);
      expect(store.countSessionsNeedingReplay('9.9.9')).toBe(1);
    } finally {
      store.close();
    }
  });

  it('excludes internal sessions under the realpath of explainerFolder from replay', () => {
    const { dir, store } = temporaryStore();
    const realHome = join(dir, 'real-home');
    const linkHome = join(dir, 'link-home');
    mkdirSync(join(realHome, 'explainer'), { recursive: true });
    symlinkSync(realHome, linkHome);
    const prevHome = process.env.SALIDIUM_HOME;
    process.env.SALIDIUM_HOME = linkHome;
    try {
      store.upsertSession({
        ...summary('codex:real-explainer'),
        cwd: join(realpathSync(realHome), 'explainer'),
        internal: true,
      });
      store.upsertSession({
        ...summary('codex:user-explainer'),
        cwd: '/Users/alice/projects/explainer',
        internal: true,
      });
      expect(store.sessionsNeedingReplay('9.9.9', 10).map((row) => row.sessionId)).toEqual([
        'codex:user-explainer',
      ]);
      expect(store.countSessionsNeedingReplay('9.9.9')).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.SALIDIUM_HOME;
      else process.env.SALIDIUM_HOME = prevHome;
      store.close();
    }
  });

  it('keeps older Z-marked sessions queued for cleaning even behind ownUntil', () => {
    const { path, store } = temporaryStore();
    store.saveHistoryCleaning({
      redactionVersion: '1',
      phase: 'done',
      afterSession: '',
      changedSessions: 0,
      changedEvents: 0,
      failedSessions: 0,
      failed: [],
      ownUntil: '2026-12-26T10:00:00.000Z',
    });
    store.upsertSession(summary('codex:rolled-back'));
    store.close();

    const db = new DatabaseSync(path);
    db.prepare("UPDATE sessions SET updated_at = '2026-12-26T09:59:59.000Z' WHERE id = ?").run(
      'codex:rolled-back',
    );
    db.close();

    const reopened = new SqliteStore(path);
    try {
      const record = reopened.historyCleaning();
      expect(record?.phase).toBe('done');
      expect(reopened.sessionToClean('', record?.ownUntil ?? '')?.sessionId).toBe(
        'codex:rolled-back',
      );
    } finally {
      reopened.close();
    }
  });
});
