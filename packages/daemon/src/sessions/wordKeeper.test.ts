import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { OWN_SESSION_TITLE, REDUCER_VERSION } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';
import { WordKeeper } from './wordKeeper.ts';

const ID = 'claude-code:test';
const MINUTE = 60_000;
/** What a coordinator holds back is told by then. */
const SOON = 2_000;
const NOW = Date.parse('2026-09-01T10:00:00.000Z');

let folder: string;
let store: SqliteStore;
let registry: SessionRegistry;
let keeper: WordKeeper;
let b: EventBuilder;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  folder = mkdtempSync(join(tmpdir(), 'salidium-word-keeper-'));
  store = new SqliteStore(join(folder, 'salidium.db'));
  registry = new SessionRegistry(store, { now: Date.now });
  keeper = new WordKeeper(registry, Date.now);
  b = new EventBuilder(ID, new Date(NOW).toISOString());
});
afterEach(() => {
  keeper.close();
  registry.close();
  store.close();
  vi.useRealTimers();
  rmSync(folder, { recursive: true, force: true });
});

const comes = (...events: Array<CanonicalEvent | CanonicalEvent[]>) =>
  registry.ingest(
    ID,
    events.flat().map((event) => ({ ...event, ts: new Date().toISOString() })),
  );
const words = () => store.pages.words(ID)?.words;
const isWhole = () => store.pages.words(ID)?.seq === store.latestSeq(ID);
const wrote = () => vi.spyOn(store.pages, 'writeWords');

it('writes the words at the end of a request, and none while the agent is at work', () => {
  const writes = wrote();
  comes(b.sessionStarted(), b.turnStarted('Paint the harbour'));
  for (let i = 0; i < 480; i += 1) {
    comes(b.command(`c${i}`, `echo step-${i}`, 'ok', { exitCode: 0 }));
    vi.advanceTimersByTime(MINUTE);
  }
  expect(writes).not.toHaveBeenCalled();
  comes(b.turnEnded('It is blue now.'));
  vi.advanceTimersByTime(SOON);
  expect(words()).toMatch(/Paint the harbour.*It is blue now\..*echo step-479/s);
  expect(isWhole()).toBe(true);
  expect(writes).toHaveBeenCalledTimes(1);
});

it('writes once a minute at most, and what comes after an end too', () => {
  const writes = wrote();
  comes(b.sessionStarted());
  for (let i = 0; i < 60; i += 1) {
    comes(b.turnStarted(`Request ${i}`), b.turnEnded(`Answer ${i}`));
    vi.advanceTimersByTime(1_000);
  }
  expect(writes).toHaveBeenCalledTimes(1);
  // The request that goes on does not put off the words of those before it.
  comes(b.turnStarted('One that takes long'));
  vi.advanceTimersByTime(1_000);
  expect(writes).toHaveBeenCalledTimes(2);
  expect(words()).toContain('Answer 59');
  comes(b.turnEnded('Over'));
  vi.advanceTimersByTime(MINUTE);
  comes(b.command('late', 'echo came-late', 'ok', { exitCode: 0 }));
  // A command says that the agent is at work, so its words wait until it is silent.
  vi.advanceTimersByTime(15 * MINUTE + SOON);
  expect(isWhole()).toBe(true);
  expect(words()).toContain('came-late');
  // Nothing new, so nothing is written, also when the session is spoken of again.
  const before = writes.mock.calls.length;
  keeper.writeLater(ID);
  vi.advanceTimersByTime(60 * MINUTE);
  expect(writes).toHaveBeenCalledTimes(before);
});

it('writes the words of an agent that ended without saying so', () => {
  comes(b.sessionStarted(), b.turnStarted('Paint the harbour'));
  vi.advanceTimersByTime(14 * MINUTE);
  comes(b.command('c1', 'echo last-step', 'ok', { exitCode: 0 }));
  vi.advanceTimersByTime(14 * MINUTE);
  expect(words()).toBeUndefined();
  vi.advanceTimersByTime(MINUTE + SOON);
  expect(words()).toContain('last-step');
});

it('tries again as long as the store takes no writes, and gives up a record that cannot be read', () => {
  const locked = Object.assign(new Error('database is locked'), { errcode: 5 });
  const writes = wrote().mockImplementationOnce(() => {
    throw locked;
  });
  comes(b.sessionStarted(), b.turnStarted('Paint the harbour'), b.turnEnded('Done.'));
  vi.advanceTimersByTime(SOON);
  expect(words()).toBeUndefined();
  vi.advanceTimersByTime(MINUTE);
  expect(words()).toContain('Paint the harbour');
  // The last entries wait for the disk, and the words for them.
  const flush = vi.spyOn(registry, 'flush').mockReturnValueOnce(false);
  comes(b.turnStarted('And the pier'), b.turnEnded('Done.'));
  vi.advanceTimersByTime(MINUTE);
  expect(flush).toHaveBeenCalled();
  expect(words()).not.toContain('And the pier');
  vi.advanceTimersByTime(MINUTE);
  expect(words()).toContain('And the pier');

  const read = vi.spyOn(registry, 'readSession').mockImplementation(() => {
    throw new Error('Unexpected end of JSON input');
  });
  writes.mockClear();
  comes(b.turnStarted('Once more'), b.turnEnded('Done.'));
  vi.advanceTimersByTime(60 * MINUTE);
  // Once for each time that the session is spoken of.
  expect(read.mock.calls.length).toBeLessThan(4);
  expect(writes).not.toHaveBeenCalled();
});

it('writes nothing of a session that is deleted, nor of a helper of Salidium', () => {
  comes(b.sessionStarted(), b.turnStarted('Paint the harbour'), b.turnEnded('Done.'));
  registry.forget(ID);
  vi.advanceTimersByTime(60 * MINUTE);
  const own = new EventBuilder('claude-code:own', new Date(NOW).toISOString());
  registry.ingest('claude-code:own', [
    own.sessionStarted('/made-up/explainer'),
    own.turnStarted(`${OWN_SESSION_TITLE} Explain`),
    own.turnEnded('Done.'),
  ]);
  vi.advanceTimersByTime(60 * MINUTE);
  const { db } = store as unknown as { db: DatabaseSync };
  expect(db.prepare('SELECT session_id FROM session_words').all()).toEqual([]);
});

it('does not look for a session any more that was deleted while its agent was at work', () => {
  comes(b.sessionStarted(), b.turnStarted('Paint the harbour'));
  vi.advanceTimersByTime(SOON);
  const read = vi.spyOn(registry, 'readSession');
  registry.forget(ID);
  vi.advanceTimersByTime(60 * MINUTE);
  expect(read).not.toHaveBeenCalled();
});

it('leaves to the next start what a stop left unwritten', () => {
  comes(b.sessionStarted(), b.turnStarted('Paint the harbour'), b.turnEnded('Done.'));
  keeper.close();
  registry.flushAll();
  vi.advanceTimersByTime(60 * MINUTE);
  expect(words()).toBeUndefined();
  registry.close();
  expect(store.pages.withoutWords(REDUCER_VERSION, 10)).toEqual([ID]);
});
