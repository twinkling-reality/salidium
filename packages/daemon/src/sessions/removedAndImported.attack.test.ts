import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StoreTailer } from '../ingest/storeTailer.ts';
import { TranscriptTailer } from '../ingest/transcriptTailer.ts';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

let tmp: string;
let store: SqliteStore;
let registry: SessionRegistry;
let tailer: TranscriptTailer;
const calls: string[] = [];

function open(adapter: ProviderAdapter, explainSince?: string): void {
  store = new SqliteStore(join(tmp, 'db.sqlite'));
  registry = new SessionRegistry(store, {
    ...(explainSince ? { explainerCadence: 'turn' as const, explainSince } : {}),
    // A stand-in. No model is called.
    explainSession: async (state) => {
      calls.push(state.sessionId);
      return { status: 'failed' };
    },
  });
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
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-removed-attack-'));
  calls.length = 0;
});
afterEach(() => {
  close();
  rmSync(tmp, { recursive: true, force: true });
});
async function read(file: string, sessionId: string) {
  tailer.track(file);
  await sleep(150);
  return registry.eventsAfter(sessionId, -1);
}
function expire(sessionId: string, adapter: ProviderAdapter): void {
  close();
  open(adapter);
  const row = store.getSession(sessionId);
  if (!row) throw new Error('nothing to expire');
  store.upsertSession({ ...row, status: 'ended', lastEventAt: '2026-08-16T16:00:00.000Z' });
  store.setRetentionPolicy(30);
  expect(registry.applyRetention(new Date('2026-12-01T00:00:00.000Z')).sessions).toHaveLength(1);
}

const thread = '01a00b4a-0000-7000-8000-000000000001';
const codex = (timestamp: string, type: string, payload: unknown) =>
  `${JSON.stringify({ timestamp, type, payload })}\n`;
const codexTurn = (day: string, tag: string) =>
  codex(`${day}T16:00:00.000Z`, 'event_msg', { type: 'task_started', turn_id: `turn-${tag}` }) +
  codex(`${day}T16:00:01.000Z`, 'event_msg', { type: 'user_message', message: `ask ${tag}` }) +
  codex(`${day}T16:00:02.000Z`, 'event_msg', { type: 'agent_message', message: `said ${tag}` }) +
  codex(`${day}T16:00:03.000Z`, 'event_msg', {
    type: 'task_complete',
    turn_id: `turn-${tag}`,
    last_agent_message: `said ${tag}`,
  });
function codexFile(): string {
  const dir = join(tmp, '.codex', 'sessions', '2026', '08', '16');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-08-16T15-57-00-${thread}.jsonl`);
  writeFileSync(
    file,
    codex('2026-08-16T15:57:00.000Z', 'session_meta', {
      id: thread,
      cwd: '/repo/app',
      cli_version: '0.140.0',
      git: { branch: 'old-secret-branch' },
      thread_name: { name: 'old-secret-title' },
    }) +
      codex('2026-08-16T15:57:01.000Z', 'turn_context', { model: 'gpt-5.6', cwd: '/repo/app' }) +
      codexTurn('2026-08-16', 'old'),
  );
  return file;
}

describe('a removed session that comes back', () => {
  const sessionId = `codex:${thread}`;

  it('carries nothing old but its model and its folder', async () => {
    open(codexAdapter);
    const file = codexFile();
    await read(file, sessionId);
    expire(sessionId, codexAdapter);
    appendFileSync(file, codexTurn('2026-12-20', 'new'));
    const events = await read(file, sessionId);
    expect(JSON.stringify(events)).toContain('ask new');
    expect(registry.summaryOf(sessionId)).toMatchObject({ model: 'gpt-5.6', cwd: '/repo/app' });
    expect(JSON.stringify(events)).not.toMatch(/(?:ask|said) old/);
    expect(JSON.stringify([events, registry.summaryOf(sessionId)])).not.toMatch(/old-secret/);
  });

  it('does not come back for work that was done in a pause', async () => {
    open(codexAdapter);
    const file = codexFile();
    await read(file, sessionId);
    expire(sessionId, codexAdapter);
    registry.pausedIntervals = [
      { from: '2026-12-20T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' },
    ];
    appendFileSync(file, codexTurn('2026-12-20', 'paused'));
    expect(await read(file, sessionId)).toEqual([]);
    expect(registry.listSessions()).toEqual([]);
  });
});

describe('a pause and the other providers', () => {
  it('leaves out what Codex dates inside it, and keeps the rest', async () => {
    open(codexAdapter);
    registry.pausedIntervals = [
      { from: '2026-10-01T00:00:00.000Z', to: '2026-10-02T00:00:00.000Z' },
    ];
    const file = codexFile();
    appendFileSync(file, codexTurn('2026-10-01', 'paused') + codexTurn('2026-12-20', 'new'));
    const text = JSON.stringify(await read(file, `codex:${thread}`));
    expect(text).toMatch(/ask old/);
    expect(text).toMatch(/said new/);
    expect(text).not.toMatch(/paused/);
  });

  it('leaves out what OpenCode dates inside it, and keeps the rest', async () => {
    open(claudeCodeAdapter);
    const dir = join(tmp, 'xdg', 'opencode');
    mkdirSync(dir, { recursive: true });
    const opencode = new SyntheticOpenCodeStore(join(dir, 'opencode.db'));
    const native = opencode.session({ directory: '/repo/app', title: 'A title' });
    const turn = (at: number, tag: string) => {
      opencode.message(native, 'user', userData(`ask ${tag}`, at));
      opencode.message(
        native,
        'assistant',
        stepData(at + 2000, [tools.shell(`call_${tag}`, at + 2000, `echo ${tag}`, 0, tag)], {
          finish: 'tool-calls',
        }),
      );
      opencode.message(
        native,
        'assistant',
        stepData(at + 5000, [{ type: 'text', text: `said ${tag}` }]),
      );
      opencode.message(native, 'idle', idleData('succeeded', at + 7000));
    };
    const HOUR = 3_600_000;
    registry.pausedIntervals = [
      {
        from: new Date(T0 + HOUR).toISOString(),
        to: new Date(T0 + 2 * HOUR).toISOString(),
      },
    ];
    turn(T0, 'old');
    turn(T0 + 1.5 * HOUR, 'paused');
    turn(T0 + 3 * HOUR, 'new');
    if (!openCodeProvider.storeSource) throw new Error('OpenCode has no store source');
    const stores = new StoreTailer({
      providers: [{ id: openCodeProvider.adapter.id, source: openCodeProvider.storeSource }],
      registry,
      store,
      log: createLogger('silent'),
      env: { XDG_DATA_HOME: join(tmp, 'xdg') },
      pollIntervalMs: 1_000_000,
    });
    try {
      await stores.start(tmp, 36_500);
      registry.flushAll();
      const id = store.listSessions()[0]?.id ?? '';
      const text = JSON.stringify(registry.eventsAfter(id, -1));
      expect(text).toMatch(/ask old/);
      expect(text).toMatch(/said new/);
      expect(text).not.toMatch(/paused/);
    } finally {
      stores.stop();
      opencode.close();
    }
  });
});

describe('model calls for turns that are read in', () => {
  it('makes none for a turn that ended days before it was read', async () => {
    // The daemon has run since 1 December. On the 24th a folder of sessions from another computer
    // or a second home is added; its turn ended on the 20th.
    open(codexAdapter, '2026-12-01T00:00:00.000Z');
    const file = codexFile();
    expect((await read(file, `codex:${thread}`)).length).toBeGreaterThan(3);
    expect(calls).toEqual([]);
    appendFileSync(file, codexTurn('2026-12-20', 'copied'));
    expect((await read(file, `codex:${thread}`)).length).toBeGreaterThan(6);
    expect(calls).toEqual([]);
  });
});
