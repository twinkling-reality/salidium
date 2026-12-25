import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OperationsOverview } from '@salidium/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { daemonPaths } from '../config/daemonConfig.ts';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import type { SqliteStore } from '../storage/sqliteStore.ts';

let tmp: string;
let daemon: DaemonHandle;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-refuses-'));
  mkdirSync(join(tmp, 'home'));
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
});

afterEach(async () => {
  await daemon.stop();
  rmSync(tmp, { recursive: true, force: true });
});

/** SQLite then answers as on a full disk, and no disk has to be filled for it. */
function limitPages(limit: number): void {
  const { db } = (daemon.registry as unknown as { store: { db: DatabaseSync } }).store;
  db.exec(`PRAGMA max_page_count = ${limit}`);
}

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
}

/** A changed interval is followed by a sample at once. */
async function sample(sampleIntervalSeconds: number): Promise<OperationsOverview> {
  const { revision } = (await overview()).config;
  const changed = await call('/api/operations/config', {
    method: 'PUT',
    headers: { 'If-Match': String(revision) },
    body: JSON.stringify({ health: { sampleIntervalSeconds } }),
  });
  expect(changed.status).toBe(200);
  return overview();
}

const overview = async () => (await (await call('/api/operations')).json()) as OperationsOverview;

function work(n: number): Promise<Response> {
  return call('/hooks/claude-code', {
    method: 'POST',
    body: JSON.stringify({
      session_id: `7f1c4a52-0d5e-4f0c-9d43-6a2b8f1e9c${n + 10}`,
      cwd: join(tmp, 'home'),
      hook_event_name: 'UserPromptSubmit',
      prompt: `Please look at file ${n}. ${'Say what you find in it. '.repeat(40)}`,
    }),
  });
}

it('says at once that nothing can be stored, and that it is over', async () => {
  expect((await overview()).alerts.active).toEqual([]);
  limitPages(1);
  // The pages that are there have some room left.
  let refused = false;
  for (let n = 0; n < 80 && !refused; n += 1) refused = !(await work(n)).ok;
  expect(refused).toBe(true);
  // The next health sample is a quarter of a minute away.
  let said = await overview();
  for (let n = 0; n < 40 && said.alerts.active.length === 0; n += 1) {
    await sleep(50);
    said = await overview();
  }
  expect(said.health.overall).toBe('critical');
  expect(said.alerts.active).toMatchObject([{ severity: 'critical', title: 'The disk is full' }]);

  limitPages(1_000_000);
  daemon.registry.flushAll();
  expect((await overview()).health.overall).toBe('healthy');
  expect((await sample(30)).alerts).toMatchObject({
    active: [],
    recent: [{ state: 'recovered', recoveryTitle: 'Salidium can store again' }],
  });
});

it('finds out also while no agent works, and goes on judging the other alerts', async () => {
  const { store } = daemon.registry as unknown as { store: { appendHealthSample(): void } };
  const append = vi.spyOn(store, 'appendHealthSample').mockImplementation(() => {
    throw Object.assign(new Error('attempt to write a readonly database'), { errcode: 8 });
  });
  const said = await sample(30);
  expect(said.health.overall).toBe('critical');
  expect(said.alerts.active).toMatchObject([{ title: 'Salidium cannot write to its store' }]);
  append.mockRestore();
  expect(await sample(20)).toMatchObject({
    health: { overall: 'healthy' },
    alerts: { active: [] },
  });
});

it('ends as always while another program holds the store', async () => {
  const { db, daemonJson } = daemonPaths(join(tmp, 'salidium'));
  const { store } = daemon.registry as unknown as { store: SqliteStore };
  await expect.poll(() => store.historyCleaning()?.phase).toBe('done');
  const other = new DatabaseSync(db);
  other.exec('BEGIN IMMEDIATE');
  try {
    await daemon.stop();
  } finally {
    other.close();
  }
  expect(existsSync(daemonJson)).toBe(false);
}, 30_000);
