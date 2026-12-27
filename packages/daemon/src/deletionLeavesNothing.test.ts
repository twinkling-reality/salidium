import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventBuilder } from '@salidium/core/testing';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { findSessions } from './sessions/findSessions.ts';
import { SessionRegistry } from './sessions/sessionRegistry.ts';
import { sessionWords } from './sessions/sessionWords.ts';
import { decodeCheckpointValue, decodeEventJsonValue } from './storage/sqliteEncoding.ts';
import { SqliteStore } from './storage/sqliteStore.ts';

/*
 * Deleting a session promises that what was recorded is gone, not that the session stopped being
 * listed. The session row and the recorded prompts, output and diffs live in different tables, so
 * a delete that loses one statement still empties the list and still reports success. These read
 * the database file afterwards, every table and every column in it, so a table added later is
 * covered without anyone remembering this test.
 */
const DOOMED = 'claude-code:doomed';
const NEIGHBOUR = 'claude-code:neighbour';

/** What deletion keeps on purpose, so that an old provider file cannot bring the session back. */
const KEPT = new Set(['session_tombstones', 'sources']);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function recordedSession(id: string, canary: string): CanonicalEvent[] {
  const b = new EventBuilder(id, '2020-01-01T08:00:00.000Z');
  const usage: CanonicalEvent = {
    id: `${id}#usage`,
    sessionId: id,
    ts: '2020-01-01T08:01:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind: 'agent.usage',
    messageId: 'response-1',
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
  };
  const events: CanonicalEvent[] = [
    b.sessionStarted(`/repos/${id.split(':')[1]}`),
    b.turnStarted(`Prompt ${canary}`),
    b.message(`Answer ${canary}`),
    ...b.edit('edit-1', `/repos/${id.split(':')[1]}/src/${canary}.ts`, 3, 1),
    ...b.command('command-1', `echo ${canary}`, `output ${canary}`, { exitCode: 0 }),
    usage,
    b.turnEnded(`Finished ${canary}`),
  ];
  return events.map((event, line) => ({
    ...event,
    source: {
      ...event.source,
      ref: {
        path: `/provider/${id}.jsonl`,
        line: line + 1,
        recordHash: `sha256:${String(line).padStart(64, '0')}`,
      },
    },
  }));
}

function withoutHash(event: CanonicalEvent): CanonicalEvent {
  const { recordHash: _hash, ...ref } = event.source.ref ?? {};
  return { ...event, source: { ...event.source, ref } };
}

/** A column as it was before storage: events and checkpoints are compressed past a certain size. */
function stored(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!(value instanceof Uint8Array)) return '';
  return decodeEventJsonValue(value) + decodeCheckpointValue(value);
}

/** Rows per table that belong to a session, and the tables whose text still holds its canary. */
function traces(path: string, sessionId: string, canary: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => String(row.name));
    const rows: Record<string, number> = {};
    const text: string[] = [];
    for (const table of tables) {
      const all = db.prepare(`SELECT * FROM "${table}"`).all();
      const own = all.filter(
        (row) => row.session_id === sessionId || (table === 'sessions' && row.id === sessionId),
      );
      if (own.length > 0) rows[table] = own.length;
      if (all.some((row) => Object.values(row).some((value) => stored(value).includes(canary))))
        text.push(table);
    }
    return { rows, text };
  } finally {
    db.close();
  }
}

describe('deleting a session', () => {
  const ways: Record<string, (registry: SessionRegistry, store: SqliteStore) => void> = {
    'forgetting it': (registry) => registry.forget(DOOMED),
    'deleting its project': (registry) => {
      const applied = registry.deleteSessions({ kind: 'project', project: '/repos/doomed' });
      expect(applied.status).toBe('deleted');
    },
    'deleting it by id': (registry) => {
      const applied = registry.deleteSessions({ kind: 'session', sessionId: DOOMED });
      expect(applied.status).toBe('deleted');
    },
    'letting retention expire it': (registry, store) => {
      store.pinSession(NEIGHBOUR);
      store.setRetentionPolicy(30);
      registry.applyRetention(new Date('2026-01-01T00:00:00.000Z'));
    },
  };

  for (const [name, remove] of Object.entries(ways))
    it(`leaves none of what was recorded after ${name}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'salidium-deletion-'));
      dirs.push(dir);
      const path = join(dir, 'store.db');
      const seeded = new SqliteStore(path);
      const recording = new SessionRegistry(seeded);
      for (const [id, canary] of [
        [DOOMED, 'canarydoomed'],
        [NEIGHBOUR, 'canaryneighbour'],
      ] as const) {
        const events = recordedSession(id, canary);
        recording.ingest(id, events.map(withoutHash));
        // An older version recorded no hash. Read a second time, the last line changed: that is what
        // records fingerprints and conflicts.
        recording.flush(id);
        recording.ingest(id, [
          ...events.slice(0, -1),
          { ...(events.at(-1) as CanonicalEvent), ts: '2020-01-02T00:00:00.000Z' },
        ]);
        seeded.upsertSource({
          path: `/provider/${id}.jsonl`,
          sessionId: id,
          provider: 'claude-code',
          byteOffset: 10,
          lineNo: 1,
        });
        const jobId = seeded.enqueueReingest({
          path: `/provider/${canary}.jsonl`,
          sessionId: id,
          provider: 'claude-code',
          byteOffset: 10,
          lineNo: 1,
        });
        seeded.startReingestJob(jobId);
        seeded.finishReingestJob(jobId, 'failed', `failed reading ${canary}`);
        const state = recording.readSession(id)?.state;
        if (!state) throw new Error(`${id} was not recorded`);
        const { pages } = recording;
        recording.flush(id);
        expect(pages.writeWords(id, sessionWords(state))).toBe(true);
        expect(pages.writeRow(id, { v: 1, seq: 1, json: `{"last":"${canary}"}` })).toBe(true);
        const answer = { turnId: 't1', seq: 1, at: '2020-01-02T00:00:00.000Z', seconds: 1 };
        pages.writeAnswer(id, { ...answer, program: 'codex', text: canary, rules: 1 });
        pages.putAway(id, answer.at, undefined);
      }
      recording.close();
      seeded.close();

      const before = traces(path, DOOMED, 'canarydoomed');
      expect(Object.keys(before.rows)).toEqual(
        expect.arrayContaining([
          'sessions',
          'events',
          'changes',
          'checkpoints',
          'raw_record_fingerprints',
          'raw_fingerprint_conflicts',
          'usage_messages',
          'session_usage',
          'session_words',
          'session_rows',
          'session_answers',
          'session_put_away',
          'reingest_jobs',
        ]),
      );
      expect(before.text).toEqual(
        expect.arrayContaining([
          'sessions',
          'events',
          'changes',
          'checkpoints',
          'session_words',
          'reingest_jobs',
        ]),
      );
      const neighbour = traces(path, NEIGHBOUR, 'canaryneighbour');

      const removing = new SqliteStore(path);
      const doomed = new SessionRegistry(removing);
      const search = (registry: SessionRegistry) =>
        findSessions(registry.toSearch(), 'canarydoomed');
      expect(await search(doomed)).toMatchObject({ hits: [{ id: DOOMED }] });
      remove(doomed, removing);
      // It ends before anything is erased. No search finds it from here on, and the next start erases.
      expect(await search(doomed)).toMatchObject({ hits: [], waiting: 0 });
      expect(doomed.pages.writeWords(DOOMED, { seq: 99, words: 'canarydoomed' })).toBe(false);
      doomed.close();
      removing.close();
      expect(traces(path, DOOMED, 'canarydoomed').text).toContain('session_words');
      const store = new SqliteStore(path);
      const registry = new SessionRegistry(store);
      expect(await search(registry)).toMatchObject({ hits: [], waiting: 0 });
      expect(await registry.eraseForgotten()).toBe(true);
      registry.close();
      store.close();

      const after = traces(path, DOOMED, 'canarydoomed');
      expect(Object.keys(after.rows).filter((table) => !KEPT.has(table))).toEqual([]);
      expect(after.text).toEqual([]);
      const kept = traces(path, NEIGHBOUR, 'canaryneighbour');
      expect(kept.rows).toMatchObject(neighbour.rows);
      expect(kept.text).toEqual(neighbour.text);
    });
});
