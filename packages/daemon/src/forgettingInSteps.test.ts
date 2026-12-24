import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventBuilder } from '@salidium/core/testing';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon } from './daemon.ts';
import { createLogger } from './logging/logger.ts';
import { HistoryWarmup } from './sessions/historyWarmup.ts';
import { SessionRegistry } from './sessions/sessionRegistry.ts';
import { SqliteStore } from './storage/sqliteStore.ts';

const KEPT = 'claude-code:kept';
const FORGOTTEN = ['claude-code:one', 'claude-code:two'];
const ALL = [...FORGOTTEN, KEPT];
const RECORDS = [
  'events',
  'changes',
  'checkpoints',
  'raw_record_fingerprints',
  'usage_messages',
] as const;

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-steps-'));
  path = join(dir, 'salidium.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Three sessions of `messages` messages each, with text that does not compress. */
function record(messages: number, textBytes = 1_000): void {
  const store = new SqliteStore(path);
  const registry = new SessionRegistry(store);
  for (const id of ALL) {
    const b = new EventBuilder(id, '2020-01-01T08:00:00.000Z');
    registry.ingest(id, [
      b.sessionStarted(`/repos/${id === KEPT ? 'kept' : 'gone'}`),
      b.turnStarted('Work'),
      ...Array.from({ length: messages }, () =>
        b.message(randomBytes(textBytes / 2).toString('hex')),
      ),
    ]);
  }
  registry.close();
  store.close();
}

function rows(sessionId: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return RECORDS.reduce(
      (sum, table) =>
        sum +
        Number(
          db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(sessionId)?.n,
        ),
      0,
    );
  } finally {
    db.close();
  }
}

const left = () => FORGOTTEN.reduce((sum, id) => sum + rows(id), 0);

describe('forgetting in steps', () => {
  it('needs little space beside the store, however much is forgotten', () => {
    record(1);
    const store = new SqliteStore(path);
    for (const id of FORGOTTEN) {
      const b = new EventBuilder(id, '2020-01-01T09:00:00.000Z');
      for (let batch = 0; batch < 28; batch++)
        store.insertEvents(
          Array.from({ length: 50 }, (_, n) => ({
            ...b.message(randomBytes(12_000).toString('base64')),
            id: `bulk-${batch}-${n}`,
            seq: 10 + batch * 50 + n,
          })),
        );
    }
    store.truncateLog();
    try {
      const applied = store.applyStorageDeletion({ kind: 'project', project: '/repos/gone' });
      if (applied.status !== 'deleted') throw new Error('not deleted');
      expect(applied.result.removedBytes).toBeGreaterThan(30_000_000);
      expect(store.eraseForgotten()).toBe(true);
      expect(statSync(`${path}-wal`).size).toBeLessThan(5_000_000);
    } finally {
      store.close();
    }
    expect(left()).toBe(0);
  });

  it('goes on after a stop in the middle, and what is not forgotten stays whole', () => {
    record(1_500);
    const kept = rows(KEPT);
    const store = new SqliteStore(path);
    store.applyStorageDeletion({ kind: 'project', project: '/repos/gone' });
    expect(store.eraseForgotten({ sliceMs: 0 })).toBe(false);
    // Nobody finds or reads the rest.
    expect(store.listSessions().map(({ id }) => id)).toEqual([KEPT]);
    for (const id of FORGOTTEN) {
      expect(store.eventsAfter(id, -1)).toEqual([]);
      expect(store.changesRange(id, -1, 1_000_000)).toEqual([]);
    }
    store.close();
    expect(left()).toBeGreaterThan(0);

    const later = new SqliteStore(path);
    for (const id of FORGOTTEN) expect(later.eventsAfter(id, -1)).toEqual([]);
    expect(later.eraseForgotten()).toBe(true);
    expect(later.eventsAfter(KEPT, -1)).toHaveLength(1_502);
    later.close();
    expect(left()).toBe(0);
    expect(rows(KEPT)).toBe(kept);
  });

  it('lets other work run in between', async () => {
    record(3_000);
    const store = new SqliteStore(path);
    const eraseForgotten = store.eraseForgotten.bind(store);
    store.eraseForgotten = (options) => eraseForgotten({ ...options, sliceMs: 0 });
    const registry = new SessionRegistry(store);
    let turns = 0;
    let counting = true;
    const count = () => {
      turns += 1;
      if (counting) setImmediate(count);
    };
    setImmediate(count);
    registry.deleteSessions({ kind: 'project', project: '/repos/gone' });
    expect(await registry.eraseForgotten()).toBe(true);
    counting = false;
    expect(turns).toBeGreaterThan(20);
    registry.close();
    store.close();
    expect(left()).toBe(0);
  });

  it('starts an expired session again without what the limit removed', () => {
    record(1_500);
    const [id] = FORGOTTEN as [string];
    const store = new SqliteStore(path);
    const registry = new SessionRegistry(store);
    store.setRetentionPolicy(30);
    store.pinSession(KEPT);
    registry.applyRetention(new Date('2026-01-01T00:00:00.000Z'));
    const b = new EventBuilder(id, '2026-01-02T08:00:00.000Z');
    registry.ingest(id, [b.sessionStarted('/repos/gone'), b.turnStarted('Back again')]);
    registry.flush(id);
    expect(store.eraseForgotten()).toBe(true);
    expect(store.eventsAfter(id, -1).map(({ ts }) => ts.slice(0, 4))).toEqual(['2026', '2026']);
    registry.close();
    store.close();
  });

  it('keeps the opening of a resumed session for the next try when erasing fails', () => {
    record(1_500);
    const [id] = FORGOTTEN as [string];
    const store = new SqliteStore(path);
    const registry = new SessionRegistry(store);
    store.setRetentionPolicy(30);
    store.pinSession(KEPT);
    registry.applyRetention(new Date('2026-01-01T00:00:00.000Z'));
    const old = new EventBuilder(id, '2020-01-01T08:00:00.000Z');
    registry.ingest(id, [old.sessionStarted('/repos/gone')]);
    const b = new EventBuilder(id, '2026-01-02T08:00:00.000Z');
    const model = { ...b.message('m'), id: 'model', kind: 'session.updated', model: 'opus' };
    registry.ingest(id, [model as unknown as CanonicalEvent]);
    const work = [b.turnStarted('Back again')];

    const eraseForgotten = store.eraseForgotten.bind(store);
    store.eraseForgotten = () => {
      throw new Error('database is locked');
    };
    expect(() => registry.ingest(id, work)).toThrow('database is locked');
    store.eraseForgotten = eraseForgotten;
    registry.ingest(id, work);
    registry.flush(id);
    expect(store.eventsAfter(id, -1).map(({ kind }) => kind)).toEqual([
      'session.started',
      'session.updated',
      'turn.started',
    ]);
    expect(store.getSession(id)?.cwd).toBe('/repos/gone');
    registry.close();
    store.close();
  });

  it('does not bring a session back that is forgotten while its history is replayed', async () => {
    record(300);
    const db = new DatabaseSync(path);
    db.exec('DELETE FROM checkpoints');
    db.close();
    const store = new SqliteStore(path);
    const registry = new SessionRegistry(store);
    const toForget = new Set(FORGOTTEN);
    let replayed = '';
    const eventsAfter = store.eventsAfter.bind(store);
    store.eventsAfter = (id, ...rest) => {
      replayed = id;
      return eventsAfter(id, ...rest);
    };
    const warmup = new HistoryWarmup({
      store,
      log: createLogger('silent'),
      isLive: () => false,
      isPaused: () => false,
      // One slice reads all of a session, and it goes before the result is written.
      sliceEvents: 302,
      sliceMs: 60_000,
      yieldToLoop: async () => {
        if (toForget.delete(replayed)) registry.forget(replayed);
      },
    });
    warmup.start();
    await warmup.settled();
    expect(store.listSessions().map(({ id }) => id)).toEqual([KEPT]);
    expect(await registry.eraseForgotten()).toBe(true);
    registry.close();
    store.close();
    expect(left()).toBe(0);
  });

  it('is finished by the next daemon', async () => {
    record(1_500);
    const store = new SqliteStore(path);
    store.applyStorageDeletion({ kind: 'project', project: '/repos/gone' });
    store.close();
    expect(left()).toBeGreaterThan(0);
    const daemon = await startDaemon({
      home: dir,
      userHome: join(dir, 'home'),
      port: 0,
      providers: ['claude-code'],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    try {
      await expect.poll(left).toBe(0);
    } finally {
      await daemon.stop();
    }
    expect(rows(KEPT)).toBeGreaterThan(1_500);
  });

  it('says when a part of one deleted session is left', async () => {
    record(20);
    const daemon = await startDaemon({
      home: dir,
      userHome: join(dir, 'home'),
      port: 0,
      providers: ['claude-code'],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    const forget = async (id: string) => {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(id)}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${daemon.token}` } },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const erase = vi.spyOn(daemon.registry, 'eraseForgotten');
    try {
      expect(await forget('claude-code:one')).toEqual({ ok: true });
      erase.mockRejectedValue(new Error('database or disk is full'));
      expect(await forget('claude-code:two')).toEqual({
        ok: true,
        leftBehind: [expect.stringContaining('the rest of what was recorded')],
      });
    } finally {
      erase.mockRestore();
      await daemon.stop();
    }
  });
});
