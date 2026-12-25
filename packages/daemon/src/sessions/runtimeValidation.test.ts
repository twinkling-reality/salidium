import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionCoordinator } from './sessionCoordinator.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SessionCoordinator runtime validation', () => {
  it('stores one deterministic warning without partially reducing a malformed event', () => {
    const dir = mkdtempSync(join(tmpdir(), 'salidium-validation-'));
    dirs.push(dir);
    const path = join(dir, 'db.sqlite');
    const sessionId = 'claude-code:malformed';
    const listener = { onEvents() {}, onSummary() {} };
    const malformed = {
      id: 'provider-record-1',
      sessionId,
      ts: '2026-08-16T10:30:00.000Z',
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
      kind: 'git.snapshot',
      repoRoot: '/repo',
      dirty: null,
    } as unknown as CanonicalEvent;

    let store = new SqliteStore(path);
    let coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'malformed',
      store,
      listener,
      options: { explain: false },
    });
    expect(coordinator.ingest([malformed])).toBe(1);
    expect(coordinator.state.counters.ingestWarnings).toBe(1);
    expect(coordinator.state.git.dirtyCount).toBeUndefined();
    coordinator.close();
    expect(store.eventsAfter(sessionId, -1)).toEqual([
      expect.objectContaining({ kind: 'ingest.warning', seq: 0 }),
    ]);
    expect(store.eventsAfter(sessionId, -1)[0]?.id).not.toBe(malformed.id);
    store.close();

    store = new SqliteStore(path);
    coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'malformed',
      store,
      listener,
      options: { explain: false },
    });
    expect(coordinator.state.counters.ingestWarnings).toBe(1);
    expect(coordinator.ingest([malformed])).toBe(0);
    expect(coordinator.state.latestSeq).toBe(0);
    expect(store.countEvents(sessionId)).toBe(1);
    const corrected = { ...malformed, dirty: [] } as unknown as CanonicalEvent;
    expect(coordinator.ingest([corrected])).toBe(1);
    expect(coordinator.state.latestSeq).toBe(1);
    coordinator.flush();
    expect(store.countEvents(sessionId)).toBe(2);
    coordinator.close();
    store.close();
  });

  it('builds a valid deterministic warning envelope for an arbitrary object', () => {
    const dir = mkdtempSync(join(tmpdir(), 'salidium-validation-'));
    dirs.push(dir);
    const store = new SqliteStore(join(dir, 'db.sqlite'));
    const sessionId = 'codex:arbitrary';
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'codex',
      providerSessionId: 'arbitrary',
      store,
      listener: { onEvents() {}, onSummary() {} },
      options: { explain: false },
    });
    const arbitrary = { unexpected: ['shape'], nested: { value: 42 } } as unknown as CanonicalEvent;

    expect(coordinator.ingest([arbitrary])).toBe(1);
    const warning = coordinator.state.counters.ingestWarnings;
    coordinator.flush();
    const stored = store.eventsAfter(sessionId, -1)[0];
    expect(stored).toMatchObject({
      sessionId,
      tsSource: 'ingest',
      source: { provider: 'codex', channel: 'salidium' },
      kind: 'ingest.warning',
      code: 'malformed-record',
    });
    expect(stored?.id).toMatch(/^codex:arbitrary#ingest:warning:runtime:[0-9a-f]{32}$/);
    expect(Number.isNaN(Date.parse(stored?.ts ?? ''))).toBe(false);
    expect(warning).toBe(1);
    expect(coordinator.ingest([arbitrary])).toBe(0);
    expect(store.countEvents(sessionId)).toBe(1);

    coordinator.close();
    store.close();
  });
});

describe('the id of the warning about an event that does not fit', () => {
  const sessionId = 'claude-code:malformed';
  const malformed = (repoRoot: string) =>
    ({
      id: `${sessionId}#git:snapshot:3`,
      sessionId,
      ts: '2026-08-16T10:30:00.000Z',
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
      kind: 'git.snapshot',
      repoRoot,
      dirty: null,
    }) as unknown as CanonicalEvent;
  const open = (store: SqliteStore) =>
    SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'malformed',
      store,
      listener: { onEvents() {}, onSummary() {} },
      options: { explain: false },
    });

  it('names the event, or what the warning says, and nothing else that was in the event', () => {
    const dir = mkdtempSync(join(tmpdir(), 'salidium-validation-'));
    dirs.push(dir);
    const store = new SqliteStore(join(dir, 'db.sqlite'));
    const coordinator = open(store);
    expect(coordinator.ingest([malformed('/mango'), malformed('/apple')])).toBe(1);
    // Of one without an id the warning says what is missing, and not what is there.
    const nameless = (word: string, ts?: string) => ({ word, ts }) as unknown as CanonicalEvent;
    expect(coordinator.ingest([nameless('mango'), nameless('apple')])).toBe(1);
    // It says when, so that the next one is another.
    const [ten, eleven] = ['2026-08-16T10:00:00.000Z', '2026-08-16T11:00:00.000Z'];
    expect(coordinator.ingest([nameless('mango', ten), nameless('apple', ten)])).toBe(1);
    expect(coordinator.ingest([nameless('mango', eleven)])).toBe(1);
    coordinator.close();
    expect(store.eventsAfter(sessionId, -1).map((event) => event.id)).toEqual([
      `${sessionId}#ingest:warning:runtime:git:snapshot:3`,
      ...Array(3).fill(expect.stringMatching(/#ingest:warning:runtime:[0-9a-f]{32}$/)),
    ]);
    store.close();
  });

  it('stays what version 0.9.0 made of it, when that is stored', () => {
    const dir = mkdtempSync(join(tmpdir(), 'salidium-validation-'));
    dirs.push(dir);
    const store = new SqliteStore(join(dir, 'db.sqlite'));
    let coordinator = open(store);
    coordinator.ingest([
      {
        // The first letters of a digest of the whole event.
        id: `${sessionId}#ingest:warning:runtime:8072df4f4cf0e990eae5dd6eabefc915`,
        sessionId,
        ts: '2026-08-16T10:30:00.000Z',
        tsSource: 'ingest',
        source: { provider: 'claude-code', channel: 'transcript' },
        kind: 'ingest.warning',
        code: 'malformed-record',
        detail: 'invalid git.snapshot: dirty Invalid input: expected array, received null',
      },
    ]);
    coordinator.close();
    coordinator = open(store);
    expect(coordinator.ingest([malformed('/repo')])).toBe(0);
    expect(coordinator.ingest([malformed('/another')])).toBe(1);
    coordinator.close();
    store.close();
  });
});

describe('SessionCoordinator with the hash of a provider line', () => {
  it('looks for the stored event only when the line was read before', () => {
    const dir = mkdtempSync(join(tmpdir(), 'salidium-hashes-'));
    dirs.push(dir);
    const store = new SqliteStore(join(dir, 'db.sqlite'));
    const sessionId = 'claude-code:hashes';
    const lines = (...numbers: number[]) =>
      numbers.map(
        (n): CanonicalEvent => ({
          id: `${sessionId}#msg:${n}`,
          sessionId,
          ts: `2026-08-16T10:30:0${n}.000Z`,
          tsSource: 'provider',
          source: {
            provider: 'claude-code',
            channel: 'transcript',
            ref: { path: '/s.jsonl', line: n, recordHash: `sha256:${String(n).repeat(64)}` },
          },
          kind: 'agent.message',
          text: `line ${n}`,
        }),
      );
    const open = () =>
      SessionCoordinator.load({
        sessionId,
        provider: 'claude-code',
        providerSessionId: 'hashes',
        store,
        listener: { onEvents() {}, onSummary() {} },
        options: { explain: false },
      });
    const asked = vi.spyOn(store, 'eventById');
    const looked = () => asked.mock.calls.splice(0).map(([, id]) => id.at(-1));
    let coordinator = open();
    expect(coordinator.ingest(lines(1, 2, 3, 2))).toBe(3);
    expect(looked()).toEqual(['2']);
    coordinator.close();
    // After a restart the whole file is read again.
    coordinator = open();
    expect(coordinator.ingest(lines(1, 2, 3, 4))).toBe(1);
    expect(looked()).toEqual(['1', '2', '3']);
    coordinator.close();
    store.close();
  });
});

describe('SessionCoordinator when a fingerprint cannot be written', () => {
  it('stores the new events around it and writes it with a later flush', () => {
    const dir = mkdtempSync(join(tmpdir(), 'salidium-fingerprint-'));
    dirs.push(dir);
    const store = new SqliteStore(join(dir, 'db.sqlite'));
    const sessionId = 'claude-code:fingerprint';
    const event = (n: number): CanonicalEvent => ({
      id: `${sessionId}#msg:${n}`,
      sessionId,
      ts: `2026-08-16T10:30:0${n}.000Z`,
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
      kind: 'agent.message',
      text: `line ${n}`,
    });
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'fingerprint',
      store,
      listener: { onEvents() {}, onSummary() {} },
      options: { explain: false },
    });
    coordinator.ingest([event(1)]);
    expect(coordinator.flush()).toBe(true);

    let locked = true;
    const written: string[] = [];
    store.recordRawFingerprint = (candidate) => {
      if (candidate.id !== event(1).id) return false;
      if (locked) throw new Error('database is locked');
      written.push(candidate.id);
      return true;
    };
    expect(coordinator.ingest([event(2), event(1), event(3)])).toBe(2);
    // Unfinished, so a caller must not save a cursor past these lines yet.
    expect(coordinator.flush()).toBe(false);
    expect(store.eventsAfter(sessionId, -1).map((stored) => stored.id)).toEqual(
      [1, 2, 3].map((n) => event(n).id),
    );
    locked = false;
    expect(coordinator.flush()).toBe(true);
    expect(written).toEqual([event(1).id]);
    coordinator.close();
    store.close();
  });
});
