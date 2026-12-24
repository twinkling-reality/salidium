import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { buildSyntheticTranscript } from '@salidium/adapter-claude-code/testing';
import { codexAdapter } from '@salidium/adapter-codex';
import type { ProviderAdapter } from '@salidium/adapter-kit';
import { openCodeProvider } from '@salidium/adapter-opencode';
import {
  idleData,
  SyntheticOpenCodeStore,
  stepData,
  T0,
  tools,
  userData,
} from '@salidium/adapter-opencode/testing';
import type { RunState } from '@salidium/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSyntheticRollout } from '../../../adapters/codex/src/testing/syntheticRollout.ts';
import { StoreTailer } from '../ingest/storeTailer.ts';
import { TranscriptTailer } from '../ingest/transcriptTailer.ts';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

const DAY = 24 * 60 * 60_000;
let tmp: string;
let store: SqliteStore;
let registry: SessionRegistry;
let tailer: TranscriptTailer;
let reported: string[];

function open(adapter: ProviderAdapter): void {
  store = new SqliteStore(join(tmp, 'db.sqlite'));
  registry = new SessionRegistry(store);
  reported = [];
  registry.onForgottenActivity = (id) => reported.push(id);
  tailer = new TranscriptTailer({
    adapters: [adapter],
    registry,
    store,
    log: createLogger('silent'),
  });
}
function close(): void {
  tailer.stop();
  registry.close();
  store.close();
}
async function read(file: string, sessionId: string) {
  tailer.track(file);
  await sleep(150);
  return registry.eventsAfter(sessionId, -1);
}
/** What the hourly sweep does to a session that is no longer in memory. */
function expire(
  sessionId: string,
  now: Date,
  adapter: ProviderAdapter,
  stores?: StoreTailer,
): void {
  close();
  open(adapter);
  if (stores) registry.hasReadDatabase = (path) => stores.hasRead(path);
  const row = store.getSession(sessionId);
  if (!row) throw new Error('nothing to expire');
  const last = registry
    .eventsAfter(sessionId, -1)
    .filter((event) => event.tsSource === 'provider')
    .reduce((max, event) => (event.ts > max ? event.ts : max), '');
  store.upsertSession({ ...row, status: 'ended', lastEventAt: last });
  store.setRetentionPolicy(30);
  const removed = registry.applyRetention(now);
  expect(removed.sessions.map((session) => session.id)).toEqual([sessionId]);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-resumed-providers-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('Codex', () => {
  const { threadId, lines } = buildSyntheticRollout();
  const sessionId = `codex:${threadId}`;
  const before = `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`;
  // The same thread goes on in December: same model and folder, new turns and calls, no new header.
  const after = `${before
    .trim()
    .split('\n')
    .filter((line) => !line.includes('"type":"session_meta"'))
    .join('\n')}\n`
    .replaceAll('2026-08-16T', '2026-12-20T')
    .replaceAll('01a00b4a-d81e', '02b00b4a-d81e')
    .replaceAll('01a00b4c-4a10', '02b00b4c-4a10')
    .replaceAll('call_', 'call_later')
    .replaceAll('msg_', 'msg_later');
  let file: string;
  beforeEach(() => {
    const dir = join(tmp, '.codex', 'sessions', '2026', '08', '16');
    mkdirSync(dir, { recursive: true });
    file = join(dir, `rollout-2026-08-16T15-57-00-${threadId}.jsonl`);
    writeFileSync(file, before);
    open(codexAdapter);
  });
  afterEach(close);

  it('records only the later work of a session that retention removed', async () => {
    expect((await read(file, sessionId)).length).toBeGreaterThan(10);
    expire(sessionId, new Date('2026-12-01T00:00:00.000Z'), codexAdapter);
    expect(await read(file, sessionId)).toEqual([]);
    appendFileSync(file, after);
    const events = await read(file, sessionId);
    expect(events.length).toBeGreaterThan(10);
    expect(events.filter((e) => e.ts < '2026-12-01').map((e) => e.kind)).toEqual([
      'session.started',
    ]);
    expect((registry.snapshot(sessionId)?.state as RunState | undefined)?.cwd).toBe('/repo/app');
  });

  it('knows the model of a session that goes on after retention removed the old part', async () => {
    await read(file, sessionId);
    expect(registry.summaryOf(sessionId)?.model).toBe('gpt-5.6');
    expire(sessionId, new Date('2026-12-01T00:00:00.000Z'), codexAdapter);
    appendFileSync(file, after);
    expect((await read(file, sessionId)).length).toBeGreaterThan(10);
    expect(registry.summaryOf(sessionId)?.model).toBe('gpt-5.6');
  });

  it('goes on without the branch and the title of the part that retention removed', async () => {
    const [head = '', ...rest] = before.split('\n');
    const { payload, ...record } = JSON.parse(head);
    const opening = { git: { branch: 'old-branch' }, thread_name: { name: 'old-title' } };
    const line = JSON.stringify({ ...record, payload: { ...payload, ...opening } });
    writeFileSync(file, [line, ...rest].join('\n'));
    expect(JSON.stringify(await read(file, sessionId))).toMatch(/old-branch.*old-title/);
    expire(sessionId, new Date('2026-12-01T00:00:00.000Z'), codexAdapter);
    appendFileSync(file, after);
    const kept = [await read(file, sessionId), registry.summaryOf(sessionId)];
    expect(JSON.stringify(kept)).not.toMatch(/old-(?:branch|title)/);
  });

  it('does not bring a removed session back for work that a pause leaves out', async () => {
    await read(file, sessionId);
    expire(sessionId, new Date('2026-12-01T00:00:00.000Z'), codexAdapter);
    registry.pausedIntervals = [
      { from: '2026-12-20T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' },
    ];
    appendFileSync(file, after);
    expect(await read(file, sessionId)).toEqual([]);
    expect(registry.listSessions()).toEqual([]);
  });

  it('keeps out all of a forgotten session, before and after it goes on', async () => {
    await read(file, sessionId);
    registry.forget(sessionId);
    appendFileSync(file, after.replaceAll('2026-12-20T', '2126-12-20T'));
    expect(await read(file, sessionId)).toEqual([]);
    close();
    open(codexAdapter);
    store.clearSourceCursors(sessionId);
    expect(await read(file, sessionId)).toEqual([]);
    expect(reported).toEqual([sessionId]);
    expect(store.getSession(sessionId)).toBeUndefined();
  });
});

describe('OpenCode', () => {
  let opencode: SyntheticOpenCodeStore;
  let native: string;
  let sessionId: string;
  let stores: StoreTailer;
  const env = () => ({ XDG_DATA_HOME: join(tmp, 'xdg') });
  const openStores = () => {
    open(claudeCodeAdapter);
    if (!openCodeProvider.storeSource) throw new Error('OpenCode has no store source');
    stores = new StoreTailer({
      providers: [{ id: openCodeProvider.adapter.id, source: openCodeProvider.storeSource }],
      registry,
      store,
      log: createLogger('silent'),
      env: env(),
      pollIntervalMs: 1_000_000,
    });
  };
  const closeStores = () => {
    stores.stop();
    close();
  };
  const poll = async () => {
    await stores.start(tmp, 36_500);
    await stores.pollNow();
    registry.flushAll();
    return sessionId ? registry.eventsAfter(sessionId, -1) : [];
  };
  const turn = (at: number, tag: string) => {
    opencode.message(native, 'user', userData(`Ask ${tag}`, at));
    opencode.message(
      native,
      'assistant',
      stepData(at + 2000, [tools.shell(`call_${tag}`, at + 2000, 'npm test', 0, `out ${tag}`)], {
        finish: 'tool-calls',
      }),
    );
    opencode.message(
      native,
      'assistant',
      stepData(at + 5000, [{ type: 'text', text: `Done ${tag}` }]),
    );
    opencode.message(native, 'idle', idleData('succeeded', at + 7000));
    opencode.setTitle(native, 'A synthetic title', at + 7000);
  };
  beforeEach(async () => {
    const dir = join(tmp, 'xdg', 'opencode');
    mkdirSync(dir, { recursive: true });
    opencode = new SyntheticOpenCodeStore(join(dir, 'opencode.db'));
    native = opencode.session({ directory: '/repo/app', title: 'A synthetic title' });
    turn(T0, 'old');
    sessionId = '';
    openStores();
    await poll();
    sessionId = store.listSessions()[0]?.id ?? '';
    expect(sessionId).not.toBe('');
    expect(registry.eventsAfter(sessionId, -1).length).toBeGreaterThan(5);
  });
  afterEach(() => {
    closeStores();
    opencode.close();
  });
  const expireStores = () => {
    stores.stop();
    expire(sessionId, new Date(T0 + 60 * DAY), claudeCodeAdapter, stores);
    closeStores();
    openStores();
  };

  it('records only the later work of a session that retention removed', async () => {
    expireStores();
    expect(await poll()).toEqual([]);
    turn(T0 + 70 * DAY, 'new');
    const events = await poll();
    expect(JSON.stringify(events)).toContain('Done new');
    expect(JSON.stringify(events)).not.toMatch(/(?:Ask|Done|out) old/);
    expect((registry.snapshot(sessionId)?.state as RunState | undefined)?.cwd).toBe('/repo/app');
  });

  it('does not bring a removed session back because its title or its row was touched', async () => {
    expireStores();
    opencode.setTitle(native, 'A synthetic title', T0 + 70 * DAY);
    opencode.exec('UPDATE event_sequence SET seq = seq + 1 WHERE aggregate_id = ?', native);
    expect(await poll()).toEqual([]);
    expect(store.getSession(sessionId)).toBeUndefined();
  });

  it('keeps out all of a forgotten session, before and after it goes on', async () => {
    registry.forget(sessionId);
    turn(Date.now() + 70 * DAY, 'new');
    expect(await poll()).toEqual([]);
    closeStores();
    openStores();
    store.clearSourceCursors(sessionId);
    expect(await poll()).toEqual([]);
    expect(store.getSession(sessionId)).toBeUndefined();
    expect(reported).toEqual([sessionId]);
  });
});

describe('Claude Code', () => {
  const { sessionId: native, lines } = buildSyntheticTranscript({ cwd: '/repo/app' });
  const sessionId = `claude-code:${native}`;
  const before = `${lines.join('\n')}\n`;
  const later = (day: string, tag: string) =>
    before
      .replaceAll('2026-08-16T', `${day}T`)
      .replaceAll('aaaaaaaa-', `${tag}${tag}${tag}${tag}${tag}${tag}${tag}${tag}-`)
      .replaceAll('toolu_01', `toolu_${tag}`)
      .replaceAll('"uuid":"', `"uuid":"${tag}-`)
      .replaceAll('"parentUuid":"', `"parentUuid":"${tag}-`)
      .replaceAll('"msg_', `"msg_${tag}_`);
  let file: string;
  beforeEach(() => {
    const dir = join(tmp, '.claude', 'projects', '-repo-app');
    mkdirSync(dir, { recursive: true });
    file = join(dir, `${native}.jsonl`);
    writeFileSync(file, before);
    open(claudeCodeAdapter);
  });
  afterEach(close);

  it('keeps out a session that was removed, resumed, recorded again and then forgotten', async () => {
    await read(file, sessionId);
    expire(sessionId, new Date('2026-12-01T00:00:00.000Z'), claudeCodeAdapter);
    appendFileSync(file, later('2026-12-20', 'b'));
    expect((await read(file, sessionId)).length).toBeGreaterThan(10);
    registry.forget(sessionId);
    appendFileSync(file, later('2126-12-20', 'c'));
    for (let i = 0; i < 2; i++) {
      close();
      open(claudeCodeAdapter);
      store.clearSourceCursors(sessionId);
      expect(await read(file, sessionId)).toEqual([]);
      expect(store.getSession(sessionId)).toBeUndefined();
    }
  });

  it('records later work written line by line exactly as when the file is read in one go', async () => {
    await read(file, sessionId);
    expire(sessionId, new Date('2026-12-01T00:00:00.000Z'), claudeCodeAdapter);
    for (const line of later('2026-12-20', 'b').trim().split('\n')) {
      appendFileSync(file, `${line}\n`);
      tailer.track(file);
      await sleep(12);
    }
    const live = (await read(file, sessionId)).map((e) => e.id);
    close();
    rmSync(join(tmp, 'db.sqlite'));
    open(claudeCodeAdapter);
    const whole = (await read(file, sessionId))
      .filter((e) => e.ts > '2026-12-01' && e.tsSource === 'provider')
      .map((e) => e.id);
    expect(live.filter((id) => !whole.includes(id)).length).toBeLessThanOrEqual(1);
    expect(whole.filter((id) => !live.includes(id))).toEqual([]);
  });

  it('recovers work that 0.9.0 skipped in a session its retention had removed', async () => {
    await read(file, sessionId);
    expire(sessionId, new Date('2026-12-01T00:00:00.000Z'), claudeCodeAdapter);
    // 0.9.0 read the later part, dropped every event of it, and saved a cursor at the end.
    appendFileSync(file, later('2026-12-20', 'b'));
    const size = Buffer.byteLength(before) + Buffer.byteLength(later('2026-12-20', 'b'));
    const cursor = store.getSource(file);
    if (!cursor) throw new Error('no cursor');
    store.upsertSource({ ...cursor, byteOffset: size, lineNo: lines.length * 2 });
    close();
    open(claudeCodeAdapter);
    await tailer.start(tmp, 36_500);
    // The start alone has to do it: nothing touches this file again.
    expect(registry.eventsAfter(sessionId, -1).length).toBeGreaterThan(10);
  });
});
