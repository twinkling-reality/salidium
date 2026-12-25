import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { EventBuilder } from '@salidium/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { TranscriptTailer } from '../ingest/transcriptTailer.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

let tmp: string;
let daemon: DaemonHandle | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await daemon?.stop();
  rmSync(tmp, { recursive: true, force: true });
});

it('reads the new work of the agents before it works through the stored history', async () => {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-read-first-'));
  const home = join(tmp, 'salidium');
  mkdirSync(join(tmp, 'home'));
  mkdirSync(home);
  const id = 'claude-code:stored';
  const b = new EventBuilder(id, '2026-09-01T10:00:00.000Z');
  let store = new SqliteStore(join(home, 'salidium.db'));
  const registry = new SessionRegistry(store);
  registry.ingest(id, [b.sessionStarted(), b.turnStarted('Work'), b.turnEnded('Done.')]);
  registry.close();
  store.close();
  const db = new DatabaseSync(join(home, 'salidium.db'));
  db.exec("UPDATE checkpoints SET reducer_version = '1.15.0'");
  db.close();

  let hasRead = () => {};
  vi.spyOn(TranscriptTailer.prototype, 'start').mockReturnValue(
    new Promise((resolve) => {
      hasRead = resolve;
    }),
  );
  daemon = await startDaemon({
    home,
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 30,
    logLevel: 'silent',
  });
  ({ store } = daemon.registry as unknown as { store: SqliteStore });
  await sleep(300);
  expect(store.historyCleaning()).toMatchObject({ phase: 'sessions', afterSession: '' });
  const update = () => daemon?.operationsSnapshot().historyUpdate;
  expect(update()).toMatchObject({ state: 'running', sessionsUpdated: 0, sessionsTotal: 1 });

  hasRead();
  await expect
    .poll(() => store.historyCleaning()?.afterSession, { timeout: 10_000, interval: 50 })
    .toBe(id);
  await expect.poll(update, { timeout: 10_000, interval: 50 }).toBeNull();
}, 20_000);
