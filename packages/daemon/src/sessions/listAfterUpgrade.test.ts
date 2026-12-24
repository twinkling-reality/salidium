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

it('lists a session of a person that an older version stored as our own', async () => {
  home = mkdtempSync(join(tmpdir(), 'salidium-list-'));
  const file = join(home, 'db');
  const id = 'claude-code:about-the-marker';
  const base = (n: number) => ({
    id: `${id}#${n}`,
    sessionId: id,
    ts: `2026-08-18T00:00:0${n}.000Z`,
    tsSource: 'provider' as const,
    source: { provider: 'claude-code' as const, channel: 'transcript' as const },
  });
  let store = new SqliteStore(file);
  let registry = new SessionRegistry(store);
  registry.ingest(id, [
    { ...base(1), kind: 'session.started', cwd: '/repo' },
    { ...base(2), kind: 'turn.started', turnId: 't', prompt: '[salidium-explainer] what is this?' },
  ] as unknown as CanonicalEvent[]);
  registry.close();
  store.close();
  // What 1.15.0 left behind: the mark in the row, and a checkpoint of its own version.
  const db = new DatabaseSync(file);
  db.exec(`UPDATE sessions SET internal = 1, summary_json = json_set(summary_json, '$.internal', json('true'));
           UPDATE checkpoints SET reducer_version = '1.15.0'`);
  db.close();

  store = new SqliteStore(file);
  registry = new SessionRegistry(store);
  const warmup = new HistoryWarmup({
    store,
    log: createLogger('silent'),
    isLive: () => false,
    isPaused: () => false,
  });
  warmup.start();
  await warmup.settled();
  expect(registry.readSession(id)?.summary.internal).toBeFalsy();
  expect(registry.listSessions().map((row) => row.id)).toContain(id);
  registry.close();
  store.close();
});

it('lists the verdict that the page of the same session shows, after an upgrade', async () => {
  home = mkdtempSync(join(tmpdir(), 'salidium-list-'));
  const file = join(home, 'db');
  const id = 'claude-code:judged-again';
  const base = (n: number) => ({
    id: `${id}#${n}`,
    sessionId: id,
    ts: `2026-08-18T00:00:0${n}.000Z`,
    tsSource: 'provider' as const,
    turnId: 't',
    source: { provider: 'claude-code' as const, channel: 'transcript' as const },
  });
  const command = 'npx tsc | head';
  let store = new SqliteStore(file);
  let registry = new SessionRegistry(store);
  registry.ingest(id, [
    { ...base(1), kind: 'session.started', cwd: '/repo' },
    { ...base(2), kind: 'turn.started', prompt: 'Check the types' },
    {
      ...base(3),
      kind: 'tool.called',
      callId: 'c',
      toolName: 'Bash',
      title: command,
      input: { kind: 'command', command },
    },
    {
      ...base(4),
      kind: 'tool.completed',
      callId: 'c',
      toolName: 'Bash',
      result: {
        kind: 'command',
        exit: { observation: 'inferred-success' },
        outputExcerpt: '',
        outputChars: 0,
        truncated: false,
      },
    },
    { ...base(5), kind: 'turn.ended', outcome: 'completed', lastMessage: 'Done.' },
  ] as unknown as CanonicalEvent[]);
  registry.close();
  store.close();
  // What an older version wrote for the same events: a pipe did not hide a result there.
  const db = new DatabaseSync(file);
  db.exec(`UPDATE sessions SET summary_json = json_set(summary_json, '$.trust.state', 'verified');
           UPDATE checkpoints SET reducer_version = '1.15.0'`);
  db.close();

  store = new SqliteStore(file);
  registry = new SessionRegistry(store);
  const warmup = new HistoryWarmup({
    store,
    log: createLogger('silent'),
    isLive: () => false,
    isPaused: () => false,
  });
  warmup.start();
  await warmup.settled();
  const listed = registry.listSessions().find((row) => row.id === id)?.trust?.state;
  expect(registry.readSession(id)?.summary.trust?.state).not.toBe('verified');
  expect(listed).toBe(registry.readSession(id)?.summary.trust?.state);
  registry.close();
  store.close();
});
