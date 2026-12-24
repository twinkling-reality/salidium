import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startDaemon } from '../daemon.ts';
import { createLogger } from '../logging/logger.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { TranscriptTailer } from './transcriptTailer.ts';

const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
let root: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-damaged-'));
  project = join(root, 'user', '.claude', 'projects', '-repo');
  mkdirSync(project, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const says = (n: number) =>
  `${JSON.stringify({
    uuid: `u${n}`,
    sessionId: ID,
    cwd: '/repo',
    timestamp: new Date(Date.now() - 3_600_000 + n * 1000).toISOString(),
    type: 'user',
    promptId: `p${n}`,
    message: { role: 'user', content: `ask ${n} ${'x'.repeat(300)}` },
  })}\n`;

it('reads a file no more at each sweep once the store is damaged', async () => {
  const file = join(project, `${ID}.jsonl`);
  writeFileSync(file, says(1));
  const store = new SqliteStore(join(root, 'db.sqlite'));
  const registry = new SessionRegistry(store);
  const tailer = new TranscriptTailer({
    adapters: [claudeCodeAdapter],
    registry,
    store,
    log: createLogger('silent'),
  });
  let reads = 0;
  registry.ingest = () => {
    reads += 1;
    throw Object.assign(new Error('database disk image is malformed'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 11,
    });
  };
  for (let n = 2; n < 12; n++) {
    tailer.track(file);
    await sleep(20);
    appendFileSync(file, says(n));
  }
  tailer.stop();
  registry.close();
  store.close();
  expect(reads).toBe(1);
});

it('is critical when a part far inside the store is damaged', async () => {
  const home = join(root, 'home');
  const file = join(project, `${ID}.jsonl`);
  writeFileSync(file, Array.from({ length: 1500 }, (_, n) => says(n)).join(''));
  const run = () =>
    startDaemon({
      home,
      userHome: join(root, 'user'),
      port: 0,
      providers: ['claude-code'],
      gitEnrichment: false,
      historyDays: 30,
      logLevel: 'silent',
    });
  const first = await run();
  const id = `claude-code:${ID}`;
  await expect
    .poll(() => first.registry.eventsAfter(id, -1).length, { timeout: 20_000 })
    .toBeGreaterThan(1500);
  expect(first.operationsSnapshot().overall).not.toBe('critical');
  await first.stop();

  const db = join(home, 'salidium.db');
  const { size } = statSync(db);
  const from = Math.floor(size / 2 / 4096) * 4096;
  const fd = openSync(db, 'r+');
  writeSync(fd, Buffer.alloc(size - from, 0xa5), 0, size - from, from);
  closeSync(fd);

  const second = await run();
  try {
    expect(() => second.registry.eventsAfter(id, -1)).toThrow(/malformed/);
    await expect
      .poll(() => second.operationsSnapshot(), { timeout: 20_000 })
      .toMatchObject({ overall: 'critical', store: { integrity: 'failed' } });
  } finally {
    await second.stop();
  }
}, 60_000);
