import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyEvent, createInitialState, REDUCER_VERSION, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { ROW_VERSION, type SemanticChange, type StoredEvent } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../logging/logger.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import { createSqliteStore } from '../storage/sqliteStore.ts';
import { findSessions } from './findSessions.ts';
import { type Derived, HistoryWarmup } from './historyWarmup.ts';
import { SessionPages } from './sessionPage.ts';
import { SessionRegistry } from './sessionRegistry.ts';
import { WORDS_VERSION } from './sessionWords.ts';
import { WordKeeper } from './wordKeeper.ts';

const OLD = '1.0.0-old';
const quiet = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function storePath(): string {
  const root = mkdtempSync(join(tmpdir(), 'salidium-warmup-'));
  roots.push(root);
  return join(root, 'salidium.db');
}

/**
 * A session as an older Salidium left it: its events, its summary, and a checkpoint and change log
 * from a reducer version that no longer exists, so its next load would replay everything.
 */
function seedOldSession(
  store: SalidiumStore,
  id: string,
  commands: number,
  startIso = '2026-09-01T10:00:00.000Z',
): StoredEvent[] {
  const b = new EventBuilder(`claude-code:${id}`, startIso);
  const events: StoredEvent[] = [b.sessionStarted(), b.turnStarted('Work')];
  for (let i = 0; i < commands; i++)
    events.push(...b.command(`c${i}`, 'pnpm vitest run', ' Tests  1 passed (1)', { exitCode: 0 }));
  events.push(b.turnEnded('Done.'));
  store.insertEvents(events);
  const state = createInitialState({
    sessionId: `claude-code:${id}`,
    provider: 'claude-code',
    providerSessionId: id,
    cwd: '/repo/app',
  });
  const changes: SemanticChange[] = [];
  for (const e of events) changes.push(...applyEvent(state, e));
  store.upsertSession(summarizeSession(state, Date.parse(startIso)));
  store.insertChanges(changes, OLD);
  store.saveCheckpoint(`claude-code:${id}`, state.latestSeq, OLD, state);
  return events;
}

function warmup(
  store: SalidiumStore,
  overrides: Partial<ConstructorParameters<typeof HistoryWarmup>[0]> = {},
) {
  return new HistoryWarmup({
    store,
    log: quiet,
    isLive: () => false,
    isPaused: () => false,
    pausePollMs: 5,
    ...overrides,
  });
}

describe('session history warm-up after a reducer upgrade', () => {
  it('re-derives every stale session as its first load would, and drops the old checkpoints', async () => {
    const store = createSqliteStore(storePath());
    const a = seedOldSession(store, 'a', 3);
    seedOldSession(store, 'b', 2);
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(2);
    const w = warmup(store);
    w.start();
    await w.settled();
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(0);
    const checkpoint = store.latestCheckpoint('claude-code:a', REDUCER_VERSION);
    expect(checkpoint?.seq).toBe(a.at(-1)?.seq);
    expect(checkpoint?.state.counters.commands).toBe(3);
    // No checkpoint of the old reducer is left to sit unreadable in the file.
    expect(store.latestCheckpoint('claude-code:a', OLD)).toBeUndefined();
    expect(store.changeLogIsStale('claude-code:a', REDUCER_VERSION)).toBe(false);
    expect(w.progress()).toBeNull();
    store.close();
  });

  it('newest activity first, and resumes across a restart with the same total', async () => {
    const path = storePath();
    let store = createSqliteStore(path);
    seedOldSession(store, 'older', 1, '2026-08-01T10:00:00.000Z');
    seedOldSession(store, 'newer', 1, '2026-09-20T10:00:00.000Z');
    seedOldSession(store, 'middle', 1, '2026-09-01T10:00:00.000Z');
    // Stop after the first session is stored, as a daemon stop would.
    const first = warmup(store, {
      isPaused: () => (store.countSessionsNeedingReplay?.(REDUCER_VERSION) ?? 0) < 3,
    });
    first.start();
    for (
      let i = 0;
      i < 200 && (store.countSessionsNeedingReplay?.(REDUCER_VERSION) ?? 0) === 3;
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    await first.stop();
    expect(store.latestCheckpoint('claude-code:newer', REDUCER_VERSION)).toBeDefined();
    expect(store.latestCheckpoint('claude-code:older', REDUCER_VERSION)).toBeUndefined();
    store.close();

    store = createSqliteStore(path);
    const second = warmup(store, { isPaused: () => false });
    second.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(second.progress()).toMatchObject({ total: 3 });
    await second.settled();
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(0);
    store.close();
  });

  it('leaves a session someone opened to that open, and writes nothing half-done for it', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'open', 2);
    seedOldSession(store, 'closed', 2);
    const w = warmup(store, { isLive: (id) => id === 'claude-code:open' });
    w.start();
    for (
      let i = 0;
      i < 200 && store.latestCheckpoint('claude-code:closed', REDUCER_VERSION) === undefined;
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    await w.stop();
    expect(store.latestCheckpoint('claude-code:closed', REDUCER_VERSION)).toBeDefined();
    expect(store.latestCheckpoint('claude-code:open', REDUCER_VERSION)).toBeUndefined();
    store.close();
  });

  it('never holds the event loop for more than one slice of a large session', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'large', 3000); // over 6,000 events
    const counted = store as SalidiumStore & { eventsAfter: SalidiumStore['eventsAfter'] };
    const eventsAfter = counted.eventsAfter.bind(store);
    let sinceYield = 0;
    let largest = 0;
    let slices = 0;
    counted.eventsAfter = (...args) => {
      const page = eventsAfter(...args);
      sinceYield += page.length;
      largest = Math.max(largest, sinceYield);
      return page;
    };
    const w = warmup(store, {
      sliceEvents: 1000,
      sliceMs: 60_000,
      yieldToLoop: async () => {
        slices += 1;
        sinceYield = 0;
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    w.start();
    await w.settled();
    expect(largest).toBeLessThanOrEqual(1000);
    expect(slices).toBeGreaterThanOrEqual(6);
    expect(
      store.latestCheckpoint('claude-code:large', REDUCER_VERSION)?.state.counters.commands,
    ).toBe(3000);
    store.close();
  }, 90_000);

  it('waits out a pause, saying so, and continues', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'held', 1);
    let paused = true;
    const w = warmup(store, { isPaused: () => paused });
    w.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.progress()).toMatchObject({ state: 'paused', updated: 0, total: 1 });
    expect(store.latestCheckpoint('claude-code:held', REDUCER_VERSION)).toBeUndefined();
    paused = false;
    await w.settled();
    expect(store.latestCheckpoint('claude-code:held', REDUCER_VERSION)).toBeDefined();
    store.close();
  });

  it('does not search the whole list again after every session', async () => {
    const store = createSqliteStore(storePath());
    for (let i = 0; i < 30; i++) seedOldSession(store, `s${i}`, 1);
    const search = vi.spyOn(store, 'sessionsNeedingReplay');
    const w = warmup(store);
    w.start();
    await w.settled();
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(0);
    expect(search.mock.calls.length).toBeLessThan(4);
    store.close();
  });

  it('counts a long list no more often than about a hundred times', async () => {
    const all = Array.from({ length: 10_000 }, (_, i) => ({
      sessionId: `claude-code:s${i}`,
      provider: 'claude-code',
      providerSessionId: `s${i}`,
    }));
    // Rows without events are done as soon as their last event is asked for.
    const done = new Set<string>();
    const left = () => all.slice(done.size);
    const count = vi.fn(() => left().length);
    const store = {
      countSessionsNeedingReplay: count,
      replayTotal: () => all.length,
      sessionsNeedingReplay: (_: string, limit: number) => left().slice(0, limit),
      saveReplayedSession: () => {},
      latestSeq: (id: string) => {
        done.add(id);
        return -1;
      },
      eventsAfter: () => [],
    };
    const w = warmup(store as unknown as SalidiumStore);
    w.start();
    await w.settled();
    expect(done.size).toBe(all.length);
    // The last fifty are counted one by one.
    expect(count.mock.calls.length).toBeLessThan(160);
  });

  it('goes on past any number of newer sessions that are open', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'old', 1, '2026-08-01T10:00:00.000Z');
    for (let i = 0; i < 20; i++) seedOldSession(store, `open${i}`, 1);
    const w = warmup(store, { isLive: (id) => id.includes('open'), sessionsAtOnce: 4 });
    w.start();
    await w.settled();
    expect(store.latestCheckpoint('claude-code:old', REDUCER_VERSION)).toBeDefined();
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(20);
    store.close();
  });

  it('waits while the disk is full, and then renews every session', async () => {
    const store = createSqliteStore(storePath());
    for (const id of ['a', 'b', 'c']) seedOldSession(store, id, 40);
    const { db } = store as unknown as { db: DatabaseSync };
    const save = store.saveReplayedSession?.bind(store);
    let full = true;
    store.saveReplayedSession = (...replayed) => {
      // SQLite then answers as on a full disk, and no disk has to be filled for it.
      db.exec(`PRAGMA max_page_count = ${full ? 1 : 1_000_000}`);
      if (full) db.exec("INSERT INTO meta VALUES ('no room', zeroblob(10000000))");
      save?.(...replayed);
    };
    const read = vi.spyOn(store, 'eventsAfter');
    const w = warmup(store, { fullPollMs: 5 });
    w.start();
    await expect.poll(() => w.progress()).toMatchObject({ state: 'paused', updated: 0, total: 3 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(w.progress()).toMatchObject({ state: 'paused', updated: 0, total: 3 });
    // The one it stands at is not worked out again for each try, and no other is begun.
    expect(new Set(read.mock.calls.map(([id]) => id)).size).toBe(1);
    expect(read.mock.calls.length).toBeLessThan(5);

    full = false;
    await w.settled();
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(0);
    store.close();
  });

  it('neither loads a session for retention nor asks for an explanation', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'ancient', 1, '2024-01-01T10:00:00.000Z');
    let explanations = 0;
    const registry = new SessionRegistry(store, {
      explainerCadence: 'turn',
      explainSession: async () => {
        explanations += 1;
        return { status: 'failed' } as never;
      },
    });
    const w = warmup(store, { isLive: (id) => registry.peek(id) !== undefined });
    w.start();
    await w.settled();
    expect(registry.peek('claude-code:ancient')).toBeUndefined();
    expect(explanations).toBe(0);
    // Retention still sees it as an inactive session and removes it.
    store.setRetentionPolicy(30);
    const removed = registry.applyRetention(new Date('2026-10-02T00:00:00.000Z'));
    expect(removed.sessions.map((s) => s.id)).toContain('claude-code:ancient');
    registry.close();
    store.close();
  });

  it('drops a session’s older-reducer checkpoints whenever a current one is written', () => {
    const store = createSqliteStore(storePath());
    const events = seedOldSession(store, 'loaded', 1);
    const state = store.latestCheckpoint('claude-code:loaded', OLD)?.state;
    if (!state) throw new Error('seeded checkpoint missing');
    store.saveCheckpoint('claude-code:loaded', events.at(-1)?.seq ?? 0, REDUCER_VERSION, state);
    expect(store.latestCheckpoint('claude-code:loaded', OLD)).toBeUndefined();
    expect(store.latestCheckpoint('claude-code:loaded', REDUCER_VERSION)).toBeDefined();
    store.close();
  });
});

describe('session history warm-up and live sessions', () => {
  it('yields between small sessions and stops once only open sessions remain', async () => {
    const store = createSqliteStore(storePath());
    for (const id of ['s1', 's2', 's3', 's4', 'open']) seedOldSession(store, id, 1);
    let yields = 0;
    const w = warmup(store, {
      isLive: (id) => id === 'claude-code:open',
      yieldToLoop: async () => {
        yields += 1;
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    w.start();
    await w.settled();
    expect(yields).toBeGreaterThanOrEqual(4);
    // The open session is its coordinator's to checkpoint; the work ends rather than waiting on it.
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(1);
    expect(w.progress()).toBeNull();
    store.close();
  });
});

describe('the rows of the session list and the words for the search', () => {
  const NOW = Date.parse('2026-09-21T10:00:00.000Z');
  const ALL = ['newest', 'recent', 'old', 'oldest'].map((name) => `claude-code:${name}`);

  /** Two sessions of the last 14 days and two from before. */
  function seeded(before?: (store: SalidiumStore) => void) {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'oldest', 2, '2026-07-01T10:00:00.000Z');
    seedOldSession(store, 'old', 2, '2026-08-01T10:00:00.000Z');
    seedOldSession(store, 'recent', 2, '2026-09-10T10:00:00.000Z');
    seedOldSession(store, 'newest', 2, '2026-09-20T10:00:00.000Z');
    before?.(store);
    const registry = new SessionRegistry(store, { now: () => NOW });
    const pages = new SessionPages(registry, { now: () => NOW });
    const words = new WordKeeper(registry);
    const row: Derived = { make: (state) => pages.renewRow(state) };
    const make = (more: Parameters<typeof warmup>[1] = {}) =>
      warmup(store, {
        now: () => NOW,
        row,
        words: { make: (state) => void words.write(state) },
        ...more,
      });
    return { store, registry, pages, words, make };
  }
  const withRow = (store: SalidiumStore) =>
    ALL.filter((id) => store.pages.row(id)?.v === ROW_VERSION);
  /** Those whose words know all of their entries. */
  const withWords = (store: SalidiumStore) =>
    ALL.filter((id) => store.pages.words(id)?.seq === store.latestSeq(id));

  it('come first for the last 14 days, and for all others when the work begins again', async () => {
    const { store, make } = seeded();
    const w = make();
    await w.startRecent();
    expect(withRow(store)).toEqual(ALL.slice(0, 2));
    expect(withWords(store)).toEqual(ALL.slice(0, 2));
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(2);
    expect(w.progress()).toMatchObject({ updated: 2, total: 4 });
    w.start();
    await w.settled();
    expect(withRow(store)).toEqual(ALL);
    expect(withWords(store)).toEqual(ALL);
    expect(store.pages.words(ALL[3] ?? '')?.words).toContain('pnpm vitest run');
    expect(w.progress()).toBeNull();
    const { json, seq } = store.pages.row(ALL[0] ?? '') ?? {};
    expect(seq).toBe(store.latestSeq(ALL[0] ?? ''));
    expect(JSON.parse(json ?? '{}')).toMatchObject({ state: 'answered', known: 'runs' });
    store.close();
  });

  it('are made again for a session that was cleaned after that and opened again', async () => {
    const { store, make } = seeded();
    const w = make();
    await w.startRecent();
    const [cleaned = ''] = ALL;
    // It keeps its checkpoint, as when somebody opens it, so it is not read anew.
    store.pages.dropDerived(cleaned);
    w.start();
    await w.settled();
    expect(withRow(store)).toEqual(ALL);
    expect(withWords(store)).toEqual(ALL);
    store.close();
  });

  it('take a minute at most of the time before the other work, and not while that is paused', async () => {
    const { store, make } = seeded();
    let time = NOW;
    let paused = 3;
    const w = make({
      now: () => time,
      // Pauses do not count, and each session takes most of a minute.
      isPaused: () => {
        if (paused > 0) time += 10 * 60_000;
        return paused-- > 0;
      },
      row: {
        make: ({ sessionId, latestSeq }) => {
          time += 61_000;
          store.pages.writeRow(sessionId, { v: ROW_VERSION, seq: latestSeq, json: '{}' });
        },
      },
    });
    await w.startRecent();
    expect(withRow(store)).toEqual(ALL.slice(0, 1));
    expect(withWords(store)).toEqual(ALL.slice(0, 1));
    store.close();
  });

  it('are made again for another version of the row, and no result is read for it', async () => {
    const { store, make } = seeded();
    const first = make();
    first.start();
    await first.settled();
    const rows = ALL.map((id) => store.pages.row(id));
    for (const id of ALL)
      store.pages.writeRow(id, { v: ROW_VERSION + 1, seq: store.latestSeq(id), json: '{}' });
    const read = vi.spyOn(store, 'eventsAfter');
    const said = vi.spyOn(store.pages, 'said');
    const wrote = vi.spyOn(store.pages, 'writeWords');
    const again = make();
    again.start();
    await again.settled();
    expect(ALL.map((id) => store.pages.row(id))).toEqual(rows);
    // The words are as they were, so nobody writes them again.
    expect(wrote).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    // What was asked, said and called, once for each.
    expect(said).toHaveBeenCalledTimes(ALL.length);
    store.close();
  });

  describe('when the store holds words that other rules made', () => {
    const KEY = 'words_version';
    const path = () => join(roots.at(-1) ?? '', 'salidium.db');
    /** As another version left the store: with its words, and with its number or without one. */
    async function other(number: string | undefined, more = 0) {
      const { store, registry, words, make } = seeded();
      const first = make();
      first.start();
      await first.settled();
      for (let i = 0; i < more; i += 1) seedOldSession(store, `more-${i}`, 1);
      for (const { id } of store.everySession())
        store.pages.writeWords(id, { seq: store.latestSeq(id), words: 'zeppelin' });
      onFile((db) => {
        if (number === undefined) db.prepare('DELETE FROM meta WHERE key = ?').run(KEY);
        else db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(number, KEY);
      });
      words.close();
      registry.close();
      store.close();
    }
    function onFile<T>(use: (db: DatabaseSync) => T): T {
      const db = new DatabaseSync(path());
      try {
        return use(db);
      } finally {
        db.close();
      }
    }
    const inFile = () =>
      onFile((db) => ({
        number: db.prepare('SELECT value FROM meta WHERE key = ?').get(KEY)?.value,
        old: db.prepare("SELECT count(*) AS n FROM session_words WHERE words = 'zeppelin'").get()
          ?.n,
      }));
    /** The next start on the same store. */
    function next(more: Parameters<typeof warmup>[1] = {}) {
      const store = createSqliteStore(path());
      const registry = new SessionRegistry(store, { now: () => NOW });
      const words = new WordKeeper(registry);
      const wrote = vi.spyOn(store.pages, 'writeWords');
      const work = warmup(store, {
        now: () => NOW,
        words: {
          make: (state) => void words.write(state),
          dropOther: () => words.dropOther(),
        },
        ...more,
      });
      const find = (typed: string) => findSessions(registry.toSearch(), typed);
      return { store, registry, words, wrote, work, find, close: () => store.close() };
    }

    it.each([['0'], ['2'], [undefined]])(
      'makes them anew once (the number is %s)',
      async (number) => {
        await other(number);
        const { store, wrote, work, find, close } = next();
        // Nobody gets the old ones, and each session is found by its name.
        expect(await find('zeppelin')).toMatchObject({ hits: [], of: 0, waiting: ALL.length });
        expect((await find('oldest'))?.hits).toMatchObject([{ id: ALL[3] }]);
        expect(withWords(store)).toEqual([]);
        work.start();
        await work.settled();
        expect(withWords(store)).toEqual(ALL);
        expect(wrote).toHaveBeenCalledTimes(ALL.length);
        expect(await find('zeppelin')).toMatchObject({ hits: [], of: ALL.length, waiting: 0 });
        expect((await find('vitest'))?.hits).toHaveLength(ALL.length);
        expect(inFile()).toEqual({ number: String(WORDS_VERSION), old: 0 });
        close();

        const later = next();
        expect(withWords(later.store)).toEqual(ALL);
        later.work.start();
        await later.work.settled();
        expect(later.wrote).not.toHaveBeenCalled();
        later.close();
      },
    );

    it('drops a few at a time, and goes on after a stop in the middle', async () => {
      await other('0', 60);
      let turns = 0;
      const first = next({
        yieldToLoop: async () => {
          turns += 1;
          if (turns === 2) void first.work.stop();
        },
      });
      first.work.start();
      await first.work.settled();
      expect(first.wrote).not.toHaveBeenCalled();
      expect(inFile()).toEqual({ number: '0', old: 24 });
      expect(await first.find('zeppelin')).toMatchObject({ hits: [], waiting: 64 });
      first.close();

      const second = next();
      second.work.start();
      await second.work.settled();
      expect(await second.find('zeppelin')).toMatchObject({ hits: [], of: 64, waiting: 0 });
      expect(inFile()).toEqual({ number: String(WORDS_VERSION), old: 0 });
      second.close();
    });

    it('waits for a full disk, and makes those of a request that ended meanwhile', async () => {
      await other('0');
      const { store, registry, words, work, find, close } = next({ fullPollMs: 1 });
      const drop = store.pages.dropOtherWords.bind(store.pages);
      const [id = ''] = ALL;
      const full = Object.assign(new Error('database or disk is full'), { errcode: 13 });
      vi.spyOn(store.pages, 'dropOtherWords')
        .mockImplementationOnce(() => {
          const state = registry.readSession(id, { keep: false })?.state;
          if (state) words.write(state);
          expect(store.pages.words(id)).toBeUndefined();
          throw full;
        })
        .mockImplementation(drop);
      work.start();
      await work.settled();
      expect(withWords(store)).toEqual(ALL);
      expect(await find('zeppelin')).toMatchObject({ hits: [], of: ALL.length, waiting: 0 });
      close();
    });

    it('makes those of the last days too when they are dropped only in the second run', async () => {
      await other('0');
      // All are read anew, as after an update that brings new rules for both.
      onFile((db) => db.exec('DELETE FROM checkpoints'));
      const { store, work, close } = next();
      vi.spyOn(store.pages, 'dropOtherWords').mockImplementationOnce(() => {
        throw new Error('no such luck');
      });
      await work.startRecent();
      expect(withWords(store)).toEqual([]);
      work.start();
      await work.settled();
      expect(withWords(store)).toEqual(ALL);
      close();
    });

    it('goes on with the rest when they cannot be dropped at all', async () => {
      await other('0');
      const log = { ...quiet, warn: vi.fn() };
      const { store, registry, work, find, close } = next({
        log,
        row: { make: (state) => new SessionPages(registry).renewRow(state) },
      });
      onFile((db) => db.exec('DELETE FROM session_rows'));
      vi.spyOn(store.pages, 'dropOtherWords').mockImplementation(() => {
        throw new Error('no such luck');
      });
      work.start();
      await work.settled();
      expect(withRow(store)).toEqual(ALL);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(await find('zeppelin')).toMatchObject({ hits: [], waiting: ALL.length });
      close();
    });

    it('notes the number at once in a store without words', () => {
      const store = createSqliteStore(storePath());
      expect(inFile().number).toBeUndefined();
      new WordKeeper(new SessionRegistry(store)).close();
      expect(inFile().number).toBe(String(WORDS_VERSION));
      store.close();
    });
  });

  it('are made again when the session knows more, with only the entries that came since', async () => {
    const { store, make } = seeded();
    const first = make();
    first.start();
    await first.settled();
    const [id = ''] = ALL;
    const b = new EventBuilder(id, '2026-09-20T12:00:00.000Z');
    const seq = store.latestSeq(id) + 1;
    b.turnStarted('Work');
    const later = { ...b.turnStarted('One more thing'), seq };
    store.insertEvents([later]);
    const summary = store.getSession(id);
    if (summary) store.upsertSession({ ...summary, latestSeq: seq, lastEventAt: later.ts });
    const read = vi.spyOn(store, 'eventsAfter');
    const again = make();
    again.start();
    await again.settled();
    expect(store.pages.row(id)?.seq).toBe(seq);
    expect(store.pages.words(id)).toMatchObject({
      seq,
      words: expect.stringContaining('One more thing'),
    });
    expect(JSON.parse(store.pages.row(id)?.json ?? '{}')).toMatchObject({ requests: 2 });
    // Once for the row and once for the words.
    expect(read.mock.calls).toEqual([
      [id, seq - 1],
      [id, seq - 1],
    ]);
    store.close();
  });

  it('come one at a time, and never together with the renewal of a session', async () => {
    const { store, pages, words, make } = seeded();
    const slices: string[][] = [[]];
    const note = (what: string) => slices.at(-1)?.push(what);
    const save = store.saveReplayedSession?.bind(store);
    vi.spyOn(store as Required<SalidiumStore>, 'saveReplayedSession').mockImplementation(
      (...given) => {
        note('save');
        save?.(...given);
      },
    );
    const options = {
      yieldToLoop: async () => {
        slices.push([]);
      },
      row: {
        make: (state) => {
          note('row');
          pages.renewRow(state);
        },
      },
      words: {
        make: (state) => {
          note('words');
          words.write(state);
        },
      },
    } satisfies Parameters<typeof make>[0];
    const first = make(options);
    first.start();
    await first.settled();
    for (const id of ALL) store.pages.dropDerived(id);
    const again = make(options);
    again.start();
    await again.settled();
    const work = slices.filter((slice) => slice.length > 0);
    expect(work.flat().sort()).toEqual([
      ...Array(8).fill('row'),
      ...Array(4).fill('save'),
      ...Array(8).fill('words'),
    ]);
    // The list is waited for more than the search.
    expect(work.flat().slice(-8)).toEqual([...Array(4).fill('row'), ...Array(4).fill('words')]);
    expect(work.every((slice) => slice.length === 1)).toBe(true);
    store.close();
  });

  it('are left to a session that somebody works in, and end when nothing more can be made', async () => {
    const { store, make } = seeded();
    const warned = vi.fn();
    const w = make({
      isLive: (id) => id === ALL[0],
      log: { ...quiet, warn: warned } as unknown as Logger,
      row: {
        make: () => {
          throw new Error('no row');
        },
      },
      words: {
        make: () => {
          throw new Error('no words');
        },
      },
      sessionsAtOnce: 1,
    });
    w.start();
    await w.settled();
    expect(withRow(store)).toEqual([]);
    expect(withWords(store)).toEqual([]);
    expect(warned).toHaveBeenCalledTimes(6);
    store.close();
  });

  it('are made in memory for a session that somebody opened meanwhile', async () => {
    const { store, registry, pages, words, make } = seeded();
    const [, open = ''] = ALL;
    registry.get(open);
    pages.follow();
    const row = vi.fn((id: string) => pages.renewRowLater(id));
    const ofWords = vi.fn((id: string) => words.writeLater(id));
    const w = make({
      isLive: (id) => registry.peek(id) !== undefined,
      row: { make: (state) => pages.renewRow(state), makeLive: row },
      words: { make: (state) => void words.write(state), makeLive: ofWords },
      sessionsAtOnce: 1,
    });
    w.start();
    await w.settled();
    expect(row.mock.calls).toEqual([[open]]);
    expect(ofWords.mock.calls).toEqual([[open]]);
    await expect.poll(() => [withRow(store), withWords(store)]).toEqual([ALL, ALL]);
    pages.close();
    words.close();
    registry.close();
    store.close();
  });

  it('wait, as the renewal does, while another program holds the store', async () => {
    const { store, registry, make } = seeded();
    const locked = () => {
      throw Object.assign(new Error('database is locked'), { errcode: 5 });
    };
    vi.spyOn(store as Required<SalidiumStore>, 'saveReplayedSession').mockImplementationOnce(
      locked,
    );
    vi.spyOn(store.pages, 'writeRow').mockImplementationOnce(locked);
    vi.spyOn(store.pages, 'writeWords').mockImplementationOnce(locked);
    const warned = vi.fn();
    const w = make({
      onUnreadable: (id) => registry.setUnreadable(id),
      log: { ...quiet, warn: warned } as unknown as Logger,
    });
    w.start();
    await w.settled();
    expect(store.countSessionsNeedingReplay?.(REDUCER_VERSION)).toBe(0);
    expect(withRow(store)).toEqual(ALL);
    expect(withWords(store)).toEqual(ALL);
    expect(ALL.filter((id) => registry.isUnreadable(id))).toEqual([]);
    expect(warned).not.toHaveBeenCalled();
    store.close();
  });

  it('say of a session that its record cannot be read, and do not count it as waiting', async () => {
    const [damaged = ''] = ALL.slice(1);
    let events: StoredEvent[] = [];
    const { store, registry, make } = seeded((own) => {
      events = own.eventsAfter(damaged, -1);
      const { db } = own as unknown as { db: DatabaseSync };
      db.prepare('UPDATE events SET json = ? WHERE session_id = ?').run('{', damaged);
    });
    expect(registry.countUnread()).toBe(4);
    const w = make({ onUnreadable: (id) => registry.setUnreadable(id) });
    w.start();
    await w.settled();
    expect(registry.countUnread()).toBe(0);
    expect(ALL.filter((id) => registry.isUnreadable(id))).toEqual([damaged]);
    expect(withRow(store)).toEqual(ALL.filter((id) => id !== damaged));
    // Repaired since. It opens, and then nothing says any more that it cannot be read.
    const { db } = store as unknown as { db: DatabaseSync };
    db.prepare('DELETE FROM events WHERE session_id = ?').run(damaged);
    store.insertEvents(events);
    registry.readSession(damaged);
    expect(registry.isUnreadable(damaged)).toBe(false);
    registry.close();
    store.close();
  });

  it('do not count a session as waiting that was given up and then read for a page', async () => {
    const [refused = '', lost = ''] = ALL;
    const { store, registry, make } = seeded((own) => {
      const { db } = own as unknown as { db: DatabaseSync };
      db.prepare('DELETE FROM events WHERE session_id = ?').run(lost);
    });
    const replayed = store as Required<SalidiumStore>;
    const { saveReplayedSession } = replayed;
    vi.spyOn(replayed, 'saveReplayedSession').mockImplementation((...given) => {
      if (given[0].id === refused)
        throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
      saveReplayedSession.apply(replayed, given);
    });
    const w = make({ onUnreadable: (id) => registry.setUnreadable(id) });
    w.start();
    await w.settled();
    const told = () => [registry.countUnread(), ...ALL.filter((id) => registry.isUnreadable(id))];
    expect(told()).toEqual([0, refused, lost]);
    for (const id of [refused, lost]) registry.readSession(id);
    // One opens. Of the other there is still nothing to read.
    expect(told()).toEqual([0, lost]);
    registry.close();
    store.close();
  });

  it('retries transient SQLITE_BUSY and SQLITE_FULL read errors during warm() without marking unreadable', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'busy', 2);
    const latestSeq = store.latestSeq.bind(store);
    const eventsAfter = store.eventsAfter.bind(store);
    let busyOnce = true;
    let fullOnce = true;
    vi.spyOn(store, 'latestSeq').mockImplementation((id) => {
      if (fullOnce && id === 'claude-code:busy') {
        fullOnce = false;
        throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
      }
      return latestSeq(id);
    });
    vi.spyOn(store, 'eventsAfter').mockImplementation((...args) => {
      if (busyOnce && args[0] === 'claude-code:busy') {
        busyOnce = false;
        throw Object.assign(new Error('database is locked'), { errcode: 5 });
      }
      return eventsAfter(...args);
    });
    const unreadable = vi.fn();
    const w = warmup(store, { onUnreadable: unreadable, fullPollMs: 5 });
    w.start();
    await w.settled();
    expect(unreadable).not.toHaveBeenCalled();
    expect(store.latestCheckpoint('claude-code:busy', REDUCER_VERSION)).toBeDefined();
    store.close();
  });

  it('marks a session unreadable when words generation throws a non-transient error', async () => {
    const { store, registry, make } = seeded();
    const first = make();
    first.start();
    await first.settled();
    const [target = ''] = ALL;
    store.pages.dropDerived(target);
    const w = make({
      onUnreadable: (id) => registry.setUnreadable(id),
      words: {
        make: (state) => {
          if (state.sessionId === target) throw new Error('corrupt event payload');
        },
      },
    });
    w.start();
    await w.settled();
    expect(registry.isUnreadable(target)).toBe(true);
    expect(await findSessions(registry.toSearch(), 'nonexistent-term')).toMatchObject({
      waiting: 0,
    });
    registry.close();
    store.close();
  });
});

describe('a session that somebody waits for', () => {
  const slices = { sliceEvents: 20, now: () => 0 };

  it('is brought up to date in slices while other work runs, and once for all who ask', async () => {
    const store = createSqliteStore(storePath());
    const events = seedOldSession(store, 'long', 100);
    const registry = new SessionRegistry(store);
    let turns = 0;
    const work = warmup(store, {
      ...slices,
      // Its turn has not come: the cleaning of the whole history is under way.
      isPaused: () => true,
      yieldToLoop: async () => {
        turns += 1;
      },
    });
    registry.bringUp = (id) => work.bringUp(id);
    const id = 'claude-code:long';
    await Promise.all([registry.ready(id), registry.ready(id)]);
    expect(turns).toBeGreaterThanOrEqual(Math.floor(events.length / 20));
    expect(turns).toBeLessThan((2 * events.length) / 20);
    const fromStore = vi.spyOn(store, 'eventsAfter');
    expect(registry.readSession(id)?.state.latestSeq).toBe(events.at(-1)?.seq);
    expect(fromStore).not.toHaveBeenCalled();
    await registry.ready(id);
    expect(fromStore).not.toHaveBeenCalled();
    registry.close();
    store.close();
  });

  it('is begun again when its texts are changed meanwhile, so no old text is kept', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'long', 100);
    const id = 'claude-code:long';
    const saved = vi.spyOn(store, 'saveReplayedSession');
    let turns = 0;
    const work: HistoryWarmup = warmup(store, {
      ...slices,
      yieldToLoop: async () => {
        turns += 1;
        if (turns !== 5) return;
        expect(saved).not.toHaveBeenCalled();
        work.outdate(id);
      },
    });
    await work.bringUp(id);
    expect(turns).toBeGreaterThanOrEqual(5 + 10);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(store.pages.isRead(id, REDUCER_VERSION)).toBe(true);
    store.close();
  });

  it.each(['one', 'two'])('comes before what is read in the background: %s', async (asked) => {
    const store = createSqliteStore(storePath());
    for (const id of ['one', 'two']) seedOldSession(store, id, 100);
    const saved = vi.spyOn(store, 'saveReplayedSession');
    let turns = 0;
    let ready: Promise<void> | undefined;
    const work: HistoryWarmup = warmup(store, {
      ...slices,
      pausePollMs: 1,
      yieldToLoop: async () => {
        turns += 1;
        if (turns === 1) ready = work.bringUp(`claude-code:${asked}`);
      },
    });
    work.start();
    await work.settled();
    await ready;
    const order = saved.mock.calls.map(([summary]) => summary.id);
    expect(order[0]).toBe(`claude-code:${asked}`);
    // Each is stored once, also the one that was being read when somebody asked for it.
    expect([...order].sort()).toEqual(['claude-code:one', 'claude-code:two']);
    store.close();
  });

  it('comes before short ones in the background too, and is found by its words after that', async () => {
    const store = createSqliteStore(storePath());
    for (const id of ['long', 'short', 'shorter'])
      seedOldSession(store, id, id === 'long' ? 100 : 3);
    const saved = vi.spyOn(store, 'saveReplayedSession');
    const words = vi.fn();
    const work = warmup(store, { ...slices, pausePollMs: 1, words: { make: words } });
    const ready = work.bringUp('claude-code:long');
    work.start();
    await work.settled();
    await ready;
    expect(saved.mock.calls[0]?.[0].id).toBe('claude-code:long');
    expect(words.mock.calls.map(([state]) => state.id ?? state.sessionId).sort()).toEqual([
      'claude-code:long',
      'claude-code:short',
      'claude-code:shorter',
    ]);
    store.close();
  });

  it('waits for a program that holds the store, and does not say so any more after that', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'one', 3);
    seedOldSession(store, 'two', 3);
    vi.spyOn(store, 'saveReplayedSession').mockImplementationOnce(() => {
      throw Object.assign(new Error('database is locked'), { errcode: 5 });
    });
    const work = warmup(store);
    work.count();
    const ready = work.bringUp('claude-code:one');
    await expect.poll(() => work.progress()?.state, { interval: 1 }).toBe('paused');
    await ready;
    expect(store.pages.isRead('claude-code:one', REDUCER_VERSION)).toBe(true);
    expect(work.progress()?.state).toBe('running');
    store.close();
  });

  it('is left as it is when an agent works in it', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'one', 3);
    await warmup(store, { isLive: () => true }).bringUp('claude-code:one');
    expect(store.pages.isRead('claude-code:one', REDUCER_VERSION)).toBe(false);
    store.close();
  });

  it('lets nobody read on when Salidium stops', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'one', 100);
    const registry = new SessionRegistry(store);
    let stopping: Promise<void> | undefined;
    const work: HistoryWarmup = warmup(store, {
      ...slices,
      yieldToLoop: async () => {
        stopping ??= work.stop();
      },
    });
    registry.bringUp = (id) => work.bringUp(id);
    await expect(registry.ready('claude-code:one')).rejects.toThrow('Salidium is stopping.');
    await stopping;
    expect(store.pages.isRead('claude-code:one', REDUCER_VERSION)).toBe(false);
    registry.close();
    store.close();
  });

  it('waits for the end of maintenance, and is not read in one piece meanwhile', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'one', 3);
    let isClosed = true;
    const read = vi.spyOn(store, 'eventsAfter');
    const work = warmup(store, { isClosed: () => isClosed, pausePollMs: 5 });
    const ready = work.bringUp('claude-code:one');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(read).not.toHaveBeenCalled();
    isClosed = false;
    await ready;
    expect(store.pages.isRead('claude-code:one', REDUCER_VERSION)).toBe(true);
    store.close();
  });

  it('does not wait for room on a full disk', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'one', 3);
    vi.spyOn(store, 'saveReplayedSession').mockImplementation(() => {
      throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
    });
    await warmup(store).bringUp('claude-code:one');
    expect(store.pages.isRead('claude-code:one', REDUCER_VERSION)).toBe(false);
    store.close();
  });

  it('has its turn in the background after its texts were changed at every try', async () => {
    const store = createSqliteStore(storePath());
    seedOldSession(store, 'one', 100);
    const id = 'claude-code:one';
    let isChanging = true;
    const work: HistoryWarmup = warmup(store, {
      ...slices,
      yieldToLoop: async () => {
        if (isChanging) work.outdate(id);
      },
    });
    await work.bringUp(id);
    expect(store.pages.isRead(id, REDUCER_VERSION)).toBe(false);
    isChanging = false;
    work.start();
    await work.settled();
    expect(store.pages.isRead(id, REDUCER_VERSION)).toBe(true);
    store.close();
  });
});
