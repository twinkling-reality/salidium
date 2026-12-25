import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { REDUCER_VERSION } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type { Found } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { pauseCollection, readCollectionPause } from '../ingest/collectionState.ts';
import { TranscriptTailer } from '../ingest/transcriptTailer.ts';
import type { HistoryCleaningRecord } from '../storage/salidiumStore.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

let tmp: string;
let daemon: DaemonHandle | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await daemon?.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const IDS = ['a', 'b', 'c', 'd'].map((name) => `claude-code:${name}`);

/** A store as version 0.9.0 leaves it, with some sessions of yesterday. Returns its path. */
function oldStore(ofYesterday: string[] = []): string {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-read-first-'));
  mkdirSync(join(tmp, 'home'));
  mkdirSync(join(tmp, 'salidium'));
  const path = join(tmp, 'salidium', 'salidium.db');
  const store = new SqliteStore(path);
  const registry = new SessionRegistry(store);
  for (const id of IDS) {
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const b = new EventBuilder(
      id,
      ofYesterday.includes(id) ? yesterday : '2026-09-01T10:00:00.000Z',
    );
    registry.ingest(id, [b.sessionStarted(), b.turnStarted('Work'), b.turnEnded('Done.')]);
  }
  registry.close();
  store.close();
  renewedBy('1.15.0', IDS);
  return path;
}

function renewedBy(reducerVersion: string, ids: string[]): void {
  const db = new DatabaseSync(join(tmp, 'salidium', 'salidium.db'));
  const set = db.prepare('UPDATE checkpoints SET reducer_version = ? WHERE session_id = ?');
  for (const id of ids) set.run(reducerVersion, id);
  db.close();
}

/** Starts Salidium on the store. The first reading goes on until the returned function is called. */
async function start(historyUpdateWaitMs?: number): Promise<() => void> {
  let hasRead = () => {};
  vi.spyOn(TranscriptTailer.prototype, 'start').mockReturnValue(
    new Promise((resolve) => {
      hasRead = resolve;
    }),
  );
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 30,
    logLevel: 'silent',
    ...(historyUpdateWaitMs === undefined ? {} : { historyUpdateWaitMs }),
  });
  return hasRead;
}

function store(): SqliteStore {
  if (!daemon) throw new Error('Salidium was not started');
  return (daemon.registry as unknown as { store: SqliteStore }).store;
}
const update = () => daemon?.operationsSnapshot().historyUpdate;
const isUpToDate = () =>
  expect
    .poll(() => [update(), store().countSessionsNeedingReplay(REDUCER_VERSION)], {
      timeout: 10_000,
      interval: 50,
    })
    .toEqual([null, 0]);

it('reads the new work of the agents before it works through the stored history', async () => {
  oldStore();
  const hasRead = await start();
  await sleep(300);
  expect(store().historyCleaning()).toMatchObject({ phase: 'sessions', afterSession: '' });
  expect(update()).toMatchObject({ state: 'running', sessionsUpdated: 0, sessionsTotal: 4 });

  hasRead();
  await isUpToDate();
  expect(store().historyCleaning()?.afterSession).toBe(IDS.at(-1));
}, 20_000);

it('finds the words of all old sessions once they are up to date', async () => {
  const path = oldStore(IDS.slice(2));
  const find = async () => {
    const answer = await fetch(`http://127.0.0.1:${daemon?.port}/api/sessions/find?q=done`, {
      headers: { Authorization: `Bearer ${daemon?.token}` },
    });
    return (await answer.json()) as Found;
  };
  const hasRead = await start();
  // Names are searched from the beginning on, and the answer says what is not read yet.
  expect(await find()).toMatchObject({ hits: [], waiting: IDS.length });
  // One is in memory when its turn comes, because somebody looks at it.
  const [opened = ''] = IDS;
  daemon?.registry.snapshot(opened);
  expect(daemon?.registry.peek(opened)).toBeDefined();
  hasRead();
  await expect.poll(async () => (await find()).waiting, { timeout: 15_000 }).toBe(0);
  const { of, part, hits } = await find();
  expect([of, part, hits.length]).toEqual([IDS.length, 0, IDS.length]);
  expect(hits[0]).toMatchObject({ in: 'answer', text: 'Done.' });

  // As if other rules had made them: at the next start they are made again.
  await daemon?.stop();
  const db = new DatabaseSync(path);
  db.exec("UPDATE meta SET value = '0' WHERE key = 'words_version'");
  db.exec("UPDATE session_words SET words = 'done by other rules'");
  db.close();
  const hasReadAgain = await start();
  expect(await find()).toMatchObject({ hits: [], waiting: IDS.length });
  hasReadAgain();
  await expect.poll(async () => (await find()).waiting, { timeout: 15_000 }).toBe(0);
  expect((await find()).hits.map((hit) => hit.text)).toEqual(IDS.map(() => 'Done.'));
}, 45_000);

it('goes on during a pause, which only holds the recording of new work', async () => {
  oldStore(IDS.slice(2));
  pauseCollection(join(tmp, 'salidium'));
  (await start())();
  await isUpToDate();
  expect(IDS.filter((id) => !store().pages.row(id))).toEqual([]);
  expect(readCollectionPause(join(tmp, 'salidium'))).toMatchObject({ reason: 'manual' });
}, 20_000);

it('makes the rows of the last days before it cleans a session, and never counts back', async () => {
  const recent = IDS.slice(2);
  oldStore(recent);
  const hasRead = await start();
  const counts: number[] = [];
  const count = () => counts.push(update()?.sessionsUpdated ?? IDS.length);
  /** Which sessions had a row when the first one was cleaned. */
  let withRow: string[] | undefined;
  const { saveHistoryCleaning, saveReplayedSession } = SqliteStore.prototype;
  vi.spyOn(store(), 'saveReplayedSession').mockImplementation((...of) => {
    saveReplayedSession.apply(store(), of);
    count();
  });
  vi.spyOn(store(), 'saveHistoryCleaning').mockImplementation((record) => {
    saveHistoryCleaning.call(store(), record);
    if (record.afterSession) withRow ??= IDS.filter((id) => store().pages.row(id));
    count();
  });
  hasRead();
  await isUpToDate();
  expect(withRow).toEqual(recent);
  expect(counts).toEqual(counts.toSorted((a, b) => a - b));
  expect(counts[0]).toBeLessThan(IDS.length);
}, 20_000);

describe('what today’s rules withhold', () => {
  const ID = IDS[3] as string;
  const WORD = 'plum-harbor-41';

  /** Such a word in a session of yesterday, as 0.9.0 stored it: printed from a file with secrets. */
  function planted(): void {
    const old = new SqliteStore(oldStore([ID]));
    const b = new EventBuilder(ID, new Date(Date.now() - 60_000).toISOString());
    const printed = `NAME=${WORD}\nTests  1 failed (1)`;
    const events = b.command('c1', 'cat .env && npx vitest run', printed, { exitCode: 1 });
    old.insertEvents(events.map((event, i) => ({ ...event, seq: 3 + i })));
    old.close();
  }
  async function page(): Promise<string> {
    const { port, token } = daemon as DaemonHandle;
    const url = `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(ID)}/page`;
    return (await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).text();
  }
  async function isGone(): Promise<void> {
    await isUpToDate();
    expect(await page()).toContain('Tests');
    expect(await page()).not.toContain(WORD);
    expect(store().pages.row(ID)?.json).toContain('vitest');
    expect(store().pages.row(ID)?.json).not.toContain(WORD);
    expect(JSON.stringify(store().eventsAfter(ID, -1))).not.toContain(WORD);
  }

  it('is gone from a page that was open before the cleaning', async () => {
    planted();
    const hasRead = await start();
    expect(await page()).toContain(WORD);
    // An open page asks again when it hears of its session.
    const asked: Promise<string>[] = [];
    const happened: string[] = [];
    daemon?.registry.subscribeAnnouncements(({ id }) => {
      if (id !== ID) return;
      happened.push('told');
      if (happened.includes('cleaned')) asked.push(page());
    });
    const { rewriteSessionText, saveReplayedSession } = SqliteStore.prototype;
    vi.spyOn(store(), 'rewriteSessionText').mockImplementation((...of) => {
      rewriteSessionText.apply(store(), of);
      happened.push('cleaned');
    });
    vi.spyOn(store(), 'saveReplayedSession').mockImplementation((...of) => {
      saveReplayedSession.apply(store(), of);
      happened.push('renewed');
    });
    hasRead();
    await isGone();
    // It hears of it at once, and not only when the session is renewed after all others.
    const cleaned = happened.indexOf('cleaned');
    expect(happened.slice(cleaned, cleaned + 3)).toEqual(['cleaned', 'told', 'renewed']);
    for (const shown of await Promise.all(asked)) {
      expect(shown).toContain('Tests');
      expect(shown).not.toContain(WORD);
    }
  }, 20_000);

  it('is gone from an open page also when another program held the store meanwhile', async () => {
    planted();
    const hasRead = await start();
    expect(await page()).toContain(WORD);
    const { rewriteSessionText } = SqliteStore.prototype;
    let tries = 0;
    const held = vi.spyOn(store(), 'rewriteSessionText').mockImplementation((...of) => {
      tries += 1;
      if (tries === 1) throw Object.assign(new Error('database is locked'), { errcode: 5 });
      rewriteSessionText.apply(store(), of);
    });
    daemon?.registry.subscribeAnnouncements(({ id }) => {
      if (id === ID) void page();
    });
    hasRead();
    await expect.poll(() => tries, { timeout: 10_000 }).toBe(1);
    await page();
    await isGone();
    expect(held).toHaveBeenCalledTimes(2);
  }, 20_000);

  it('is gone after a stop before the cleaning began', async () => {
    planted();
    await start();
    await daemon?.stop();
    (await start())();
    await isGone();
  }, 20_000);
});

it('reads it first also when only the sessions are left to renew', async () => {
  oldStore();
  (await start())();
  await isUpToDate();
  await daemon?.stop();
  renewedBy('1.15.0', IDS);

  const hasRead = await start();
  await sleep(300);
  expect(store().countSessionsNeedingReplay(REDUCER_VERSION)).toBe(4);
  expect(update()).toMatchObject({ state: 'running', sessionsTotal: 4 });

  hasRead();
  await isUpToDate();
}, 20_000);

it('begins with the update after a while, also when the reading never ends', async () => {
  oldStore();
  await start(500);
  await sleep(200);
  expect(store().historyCleaning()).toMatchObject({ phase: 'sessions', afterSession: '' });
  await isUpToDate();
}, 20_000);

describe('a restart in the second half of an update', () => {
  /** Every session was cleaned, and one of the four is renewed. */
  async function stoppedInTheSecondHalf(change: (record: HistoryCleaningRecord) => object) {
    const path = oldStore();
    (await start())();
    await isUpToDate();
    await daemon?.stop();
    renewedBy('1.15.0', IDS.slice(1));
    const stored = new SqliteStore(path);
    const record = stored.historyCleaning();
    if (!record) throw new Error('the stored text was not cleaned');
    stored.saveHistoryCleaning({ ...record, ...change(record) });
    stored.close();
  }

  it.each([
    ['after a stop', () => ({})],
    ['after a crash', () => ({ ownUntil: '2026-01-01T00:00:00.000Z' })],
    ['before the file was written anew', () => ({ phase: 'pages' as const })],
  ])(
    'counts on %s',
    async (_, change) => {
      await stoppedInTheSecondHalf(change);
      const hasRead = await start();
      expect(update()).toMatchObject({ state: 'running', sessionsUpdated: 2, sessionsTotal: 4 });
      hasRead();
      await isUpToDate();
    },
    20_000,
  );

  it('counts from its start what a later version renews without a new pass over the text', async () => {
    await stoppedInTheSecondHalf(() => ({ renewalTo: '1.15.0' }));
    await start();
    expect(update()).toMatchObject({ sessionsUpdated: 1, sessionsTotal: 4 });
  }, 20_000);
});
