import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInitialState, type RunState, summarizeSession } from '@salidium/core';
import type { CanonicalEvent, StoredEvent } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROMPT } from '../enrich/explainer.ts';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { HistoryCleaning } from './historyCleaning.ts';
import { SessionRegistry } from './sessionRegistry.ts';

const TOKEN = `hvs.${'Zk3Qp9Lm2Xv7Rt5Wc8Yb'.repeat(3)}`;
const log = createLogger({ level: 'silent' } as never);
const homes: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function events(name: string, texts: { prompt?: string; reply?: string }[]): CanonicalEvent[] {
  const sessionId = `claude-code:${name}`;
  let n = 0;
  const base = () => ({
    id: `${sessionId}#e${++n}`,
    sessionId,
    ts: new Date(Date.UTC(2026, 7, 18, 0, 0, n)).toISOString(),
    tsSource: 'provider' as const,
    source: { provider: 'claude-code' as const, channel: 'transcript' as const },
  });
  return [
    { ...base(), kind: 'session.started', cwd: '/repo' },
    ...texts.map((text, i) =>
      text.prompt !== undefined
        ? { ...base(), kind: 'turn.started', turnId: `t${i}`, prompt: text.prompt }
        : { ...base(), kind: 'agent.message', text: text.reply, phase: 'commentary' },
    ),
  ] as unknown as CanonicalEvent[];
}

/**
 * Writes events as an older version leaves them: without the current rules, and with the time of their
 * summary as 0.9.0 wrote it.
 */
function storeOld(store: SqliteStore, list: CanonicalEvent[]): void {
  const id = list[0]?.sessionId ?? '';
  store.insertEvents(list.map((event, seq) => ({ ...event, seq }) as StoredEvent));
  store.upsertSession(summarizeSession(createInitialState(seed(id)), Date.now()));
  const registry = new SessionRegistry(store);
  const state = registry.snapshot(id)?.state as RunState;
  registry.close();
  store.upsertSession(summarizeSession(state, Date.now()));
  const db = new DatabaseSync(join(homes.at(-1) ?? '', 'salidium.db'));
  db.prepare(
    "UPDATE sessions SET updated_at = replace(updated_at, '+00:00', 'Z') WHERE id = ?",
  ).run(id);
  db.close();
}

function seed(sessionId: string) {
  return { sessionId, provider: 'claude-code' as const, providerSessionId: sessionId.slice(12) };
}

function storeWith(lists: CanonicalEvent[][]): SqliteStore {
  const home = mkdtempSync(join(tmpdir(), 'salidium-cleaning-attack-'));
  homes.push(home);
  const store = new SqliteStore(join(home, 'salidium.db'));
  for (const list of lists) storeOld(store, list);
  return store;
}

async function clean(store: SqliteStore): Promise<void> {
  const cleaning = new HistoryCleaning({
    store,
    log,
    isPaused: () => false,
    isQuiet: () => true,
    release: () => true,
  });
  cleaning.start();
  await cleaning.settled();
}

const WORK = [
  { prompt: 'Read the forty files of this project' },
  { reply: 'I read forty files and found two bugs' },
  { prompt: 'Why does the prompt start with [salidium-explainer], and can we rename it?' },
  { reply: 'It marks the sessions that Salidium starts itself' },
  { prompt: 'Now fix the first bug' },
  { reply: 'Fixed' },
];

describe('cleaning stored history never loses work', () => {
  it('keeps the events of a person who only asks about the marker of Salidium', async () => {
    const list = events('person', WORK);
    const store = storeWith([list]);
    await clean(store);
    const kept = store.eventsAfter('claude-code:person', -1);
    store.close();
    expect(kept.map((event) => event.id)).toEqual(list.map((event) => event.id));
    expect(JSON.stringify(kept)).toContain('found two bugs');
  });

  /*
   * Every call of Salidium runs in the `explainer` folder of its home, since the first release. These
   * sessions ran in the repository of a person.
   */
  it.each([
    ['asks about the marker in the first words', '[salidium-explainer] shows up in my list, why?'],
    ['asks after a blank line', '\n  [salidium-explainer] what is it?'],
    ['pastes the whole prompt to improve it', `${PROMPT}\n{"evidence":1}`],
  ])('keeps the events of a person who %s', async (_name, prompt) => {
    const list = events('starts', [{ prompt }, ...WORK.slice(1)]);
    const store = storeWith([list]);
    await clean(store);
    const kept = store.eventsAfter('claude-code:starts', -1);
    store.close();
    expect(kept.map((event) => event.id)).toEqual(list.map((event) => event.id));
    expect(JSON.stringify(kept)).toContain('found two bugs');
  });

  it('cleans a session again at the next start when it could not be cleaned', async () => {
    const store = storeWith([
      events('first', [{ prompt: `Use ${TOKEN}` }]),
      events('second', [{ prompt: `Use ${TOKEN}` }]),
    ]);
    const rewrite = store.rewriteEvents.bind(store);
    store.rewriteEvents = () => {
      throw new Error('disk I/O error');
    };
    await clean(store);
    store.rewriteEvents = rewrite;
    await clean(store);
    const left = ['first', 'second'].filter((name) =>
      JSON.stringify(store.eventsAfter(`claude-code:${name}`, -1)).includes(TOKEN),
    );
    store.close();
    expect(left).toEqual([]);
  });

  it('cleans what an older version recorded after the cleaning was done', async () => {
    // All of it in the same millisecond, as it happens on a fast computer.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 7, 18) });
    const store = storeWith([events('first', [{ prompt: 'Nothing special' }])]);
    await clean(store);
    // Going back to 0.9.0 for a day, and then forward again.
    const id = 'claude-code:later';
    storeOld(store, events('later', [{ prompt: `Use ${TOKEN}` }]));
    await clean(store);
    const text = JSON.stringify(store.eventsAfter(id, -1));
    store.close();
    expect(text).not.toContain(TOKEN);
  });
});

describe('recording a session in which a person names the marker', () => {
  it('goes on recording the work', () => {
    const store = storeWith([]);
    const registry = new SessionRegistry(store);
    for (const event of events('person', WORK)) registry.ingest('claude-code:person', [event]);
    registry.close();
    const kinds = store.eventsAfter('claude-code:person', -1).map((event) => event.kind);
    const text = JSON.stringify(store.eventsAfter('claude-code:person', -1));
    store.close();
    expect(kinds.filter((kind) => kind === 'agent.message')).toHaveLength(3);
    expect(text).toContain('Now fix the first bug');
  });
});
