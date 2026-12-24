import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventBuilder } from '@salidium/core/testing';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon } from '../daemon.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from './sqliteStore.ts';

const ID = 'claude-code:s1';
const TURNS = 8;

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-tidy-'));
  path = join(dir, 'salidium.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function turns(id = ID): CanonicalEvent[][] {
  const b = new EventBuilder(id, '2026-01-01T08:00:00.000Z');
  let line = 0;
  return Array.from({ length: TURNS }, (_, turn) =>
    [
      ...(turn === 0 ? [b.sessionStarted('/repo')] : []),
      b.turnStarted(`Turn ${turn}`),
      ...b.edit(`edit-${turn}`, `/repo/src/${turn}.ts`, 3, 1),
      b.turnEnded(`Done ${turn}`),
    ].map((event) => {
      line += 1;
      const ref = { path: `/provider/${id}.jsonl`, line, recordHash: hash(line) };
      return { ...event, source: { ...event.source, ref } } as CanonicalEvent;
    }),
  );
}

const hash = (line: number) => `sha256:${String(line).padStart(64, '0')}`;

/** Records every turn with a checkpoint after it, as while somebody works in the session. */
function work(registry: SessionRegistry, id = ID): void {
  for (const events of turns(id)) {
    registry.ingest(id, events);
    registry.get(id).checkpoint();
  }
}

function count(sql: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(Object.values(db.prepare(sql).get() ?? {})[0]);
  } finally {
    db.close();
  }
}
const checkpoints = () => count('SELECT COUNT(*) FROM checkpoints');
const hashes = () => count('SELECT COUNT(*) FROM raw_record_fingerprints');

/** What an older version leaves: several checkpoints and a second copy of every hash. */
function olderStore(): void {
  const store = new SqliteStore(path);
  store.keepNewestCheckpoint = () => {};
  const registry = new SessionRegistry(store);
  work(registry);
  registry.close();
  store.close();
  const db = new DatabaseSync(path);
  const row = db.prepare(
    "INSERT INTO raw_record_fingerprints (path, line, record_hash, captured_at, origin, session_id, event_id) VALUES ('/p', ?, ?, '2026-01-01T09:00:00.000Z', 'backfill', ?, ?)",
  );
  for (const { id, source } of turns().flat())
    row.run(source.ref?.line ?? 0, source.ref?.recordHash ?? '', ID, id);
  // The one thing these rows are for: an event from before events had a hash.
  row.run(1, hash(99), ID, 'an event without a hash');
  db.close();
  expect(checkpoints()).toBe(6);
}

describe('what the store does not keep twice', () => {
  it('keeps one checkpoint of a session that is unloaded, and steps back in time as before', () => {
    const store = new SqliteStore(path);
    const registry = new SessionRegistry(store);
    work(registry);
    expect(checkpoints()).toBe(6);
    const latest = store.latestSeq(ID);
    const every = Array.from({ length: latest + 1 }, (_, seq) => seq);
    const before = every.map((seq) => registry.stateAt(ID, seq));
    registry.close();
    expect(checkpoints()).toBe(1);
    const later = new SessionRegistry(store);
    expect(every.map((seq) => later.stateAt(ID, seq))).toEqual(before);
    later.close();
    store.close();
  });

  it('removes what older versions left, a little at a time', () => {
    olderStore();
    const store = new SqliteStore(path);
    // A loaded session keeps its checkpoints.
    while (!store.tidy({ sliceMs: 0, loaded: [ID] }));
    expect(checkpoints()).toBe(6);
    expect(hashes()).toBe(1);
    while (!store.tidy({ sliceMs: 0 }));
    expect(checkpoints()).toBe(1);
    expect(store.latestCheckpoint(ID, 'none')).toBeUndefined();
    expect(count('SELECT MAX(seq) FROM checkpoints')).toBe(store.latestSeq(ID));
    store.close();
  });

  it('is done by the daemon without being asked', async () => {
    olderStore();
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
      await expect.poll(() => [checkpoints(), hashes()], { timeout: 10_000 }).toEqual([1, 1]);
    } finally {
      await daemon.stop();
    }
  });
});
