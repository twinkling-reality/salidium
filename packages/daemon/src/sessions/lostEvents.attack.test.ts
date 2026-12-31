import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, expect, it } from 'vitest';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { HistoryWarmup } from './historyWarmup.ts';
import { SessionRegistry } from './sessionRegistry.ts';

let home = '';
afterEach(() => rmSync(home, { recursive: true, force: true }));

function stored(change: string, cwd: string) {
  home = mkdtempSync(join(tmpdir(), 'salidium-lost-'));
  const file = join(home, 'db');
  const id = 'claude-code:x';
  const base = (n: number) => ({
    id: `${id}#${n}`,
    sessionId: id,
    ts: `2026-08-18T00:00:0${n}.000Z`,
    tsSource: 'provider' as const,
    source: { provider: 'claude-code' as const, channel: 'transcript' as const },
  });
  const old = new SqliteStore(file);
  const registry = new SessionRegistry(old);
  registry.ingest(id, [
    { ...base(1), kind: 'session.started', cwd },
    { ...base(2), kind: 'turn.started', turnId: 't', prompt: '[salidium-explainer] what is this?' },
  ] as unknown as CanonicalEvent[]);
  registry.close();
  old.close();
  const db = new DatabaseSync(file);
  db.exec(`UPDATE sessions SET internal = 1, summary_json = json_set(summary_json, '$.internal', json('true'));
           UPDATE checkpoints SET reducer_version = '1.15.0'; ${change}`);
  db.close();
  const store = new SqliteStore(file);
  const warmup = new HistoryWarmup({
    store,
    log: createLogger('silent'),
    isLive: () => false,
    isPaused: () => false,
  });
  return { id, store, warmup };
}

it('ends when a session in the list has lost its events', async () => {
  const { store, warmup } = stored('DELETE FROM events', '/repo');
  warmup.start();
  const ended = await Promise.race([
    warmup.settled().then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
  ]);
  await warmup.stop();
  store.close();
  expect(ended).toBe(true);
});

it('lists a session of a person whose folder only ends like the one of the helpers', async () => {
  const { id, store, warmup } = stored('', '/Users/sam/code/my-explainer');
  warmup.start();
  await warmup.settled();
  const summary = store.getSession(id);
  store.close();
  expect(summary?.internal).toBeFalsy();
});
