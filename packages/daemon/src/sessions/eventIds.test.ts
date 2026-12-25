import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { codexAdapter } from '@salidium/adapter-codex';
import type { ProviderAdapter } from '@salidium/adapter-kit';
import type { RunState } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { HookIngress } from '../ingest/hookIngress.ts';
import type { TranscriptTailer } from '../ingest/transcriptTailer.ts';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/*
 * The store keeps one event for each id. Two happenings with one id are one event, and the second is
 * lost without a word. One happening with two ids stands on the page twice.
 */

const ID = '33333333-3333-4333-8333-333333333333';
const AT = Date.parse('2026-08-16T10:00:00.000Z');
const at = (seconds: number) => new Date(AT + seconds * 1000).toISOString();

let home = '';
let store: SqliteStore;
let registry: SessionRegistry;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-ids-'));
  store = new SqliteStore(join(home, 'db'));
  registry = new SessionRegistry(store);
});
afterEach(() => {
  registry.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

const sessionOf = ({ id }: ProviderAdapter) => `${id}:${ID}`;
const take = (events: CanonicalEvent[]) => {
  const [first] = events;
  if (first) registry.ingest(first.sessionId, events);
};
/** A hook as the program runs it. `run`: the name of this one run, which only the relay knows. */
const hook = (adapter: ProviderAdapter, name: string, payload: object, when = 0, run?: string) =>
  take(
    adapter.parseHookPayload(
      {
        session_id: ID,
        cwd: '/w/shop',
        prompt_id: 'p1',
        turn_id: 'p1',
        hook_event_name: name,
        ...payload,
      },
      { receivedAt: at(when), ...(run ? { run } : {}) },
    ),
  );
const stored = (adapter: ProviderAdapter, kind: CanonicalEvent['kind']) =>
  store.eventsAfter(sessionOf(adapter), -1).filter((event) => event.kind === kind);
const stateOf = (adapter: ProviderAdapter) => {
  registry.flushAll();
  const state = registry.snapshot(sessionOf(adapter))?.state as RunState | undefined;
  if (!state) throw new Error('no such session');
  return state;
};

const push = (branch: string) => ({
  tool_name: 'Bash',
  tool_input: { command: `git push origin ${branch}`, description: `Push ${branch}` },
});

describe.each([claudeCodeAdapter, codexAdapter])(
  'two requests for a permission ($id)',
  (adapter) => {
    it('are two when they come within one millisecond', () => {
      hook(adapter, 'UserPromptSubmit', { prompt: 'push both' });
      for (const agent_id of ['a', 'b']) {
        hook(adapter, 'SubagentStart', { agent_id, agent_type: 'general-purpose' }, 1);
        hook(
          adapter,
          'PreToolUse',
          { agent_id, tool_use_id: `call-${agent_id}`, ...push(agent_id) },
          2,
        );
      }
      for (const agent_id of ['a', 'b'])
        hook(adapter, 'PermissionRequest', { agent_id, ...push(agent_id) }, 3);

      expect(stateOf(adapter).waits?.map((wait) => wait.agentId)).toEqual(['a', 'b']);
      expect(stored(adapter, 'permission.requested')).toHaveLength(2);

      hook(
        adapter,
        'PostToolUse',
        { agent_id: 'b', tool_use_id: 'call-b', ...push('b'), tool_response: {} },
        9,
      );
      expect(stateOf(adapter).waiting).toMatchObject({ agentId: 'a' });
    });

    it('are two when one agent asks the same twice', () => {
      hook(adapter, 'UserPromptSubmit', { prompt: 'push' });
      for (const tool_use_id of ['one', 'two'])
        hook(adapter, 'PreToolUse', { tool_use_id, ...push('main') }, 1);
      for (let n = 0; n < 2; n++) hook(adapter, 'PermissionRequest', push('main'), 2);
      expect(
        stateOf(adapter)
          .waits?.map((wait) => wait.callId)
          .sort(),
      ).toEqual(['one', 'two']);
    });
  },
);

/** What only a hook tells. No record names it, and two can come within one millisecond. */
const HOOK_ONLY: Array<[string, string, object]> = [
  ['Claude Code', 'SessionStart', { source: 'resume' }],
  ['Claude Code', 'UserPromptSubmit', { prompt: 'go on', prompt_id: undefined }],
  ['Claude Code', 'UserPromptSubmit', { prompt: '<task-notification>\n<task-id>a</task-id>' }],
  ['Claude Code', 'PermissionRequest', push('main')],
  ['Claude Code', 'Notification', { notification_type: 'agent_needs_input', message: 'Asks' }],
  ['Claude Code', 'PostCompact', { trigger: 'auto' }],
  ['Claude Code', 'CwdChanged', { new_cwd: '/w/shop/api' }],
  ['Claude Code', 'SessionEnd', { reason: 'other' }],
  ['Codex', 'SessionStart', { source: 'resume' }],
  ['Codex', 'UserPromptSubmit', { prompt: 'go on', turn_id: undefined }],
  ['Codex', 'PermissionRequest', push('main')],
  ['Codex', 'PostCompact', { trigger: 'auto' }],
  ['Codex', 'SessionEnd', { reason: 'other' }],
];

describe.each(HOOK_ONLY)('what only a hook of %s tells: %s', (program, name, payload) => {
  const adapter = program === 'Codex' ? codexAdapter : claudeCodeAdapter;
  const all = () => store.eventsAfter(sessionOf(adapter), -1);

  it('is two events when it happens twice, also in one millisecond', () => {
    for (const run of ['1-1-aa', '1-2-bb']) hook(adapter, name, payload, 0, run);
    registry.flushAll();
    expect(all()).toHaveLength(2);
  });

  it('is one event when the hook reaches the daemon twice', () => {
    // The relay gave up on its answer, although it came through, and saved the hook for later.
    for (const when of [2, 0]) hook(adapter, name, payload, when, '1-1-aa');
    registry.flushAll();
    expect(all()).toHaveLength(1);
  });
});

describe('the name of a run of a hook', () => {
  const ingress = () =>
    new HookIngress({
      adapters: [claudeCodeAdapter],
      registry,
      tailer: { track() {} } as unknown as TranscriptTailer,
      spoolDir: join(home, 'spool'),
      breakerFile: join(home, 'hooks-off'),
      userHome: home,
      log: createLogger('silent'),
    });
  const asks = { session_id: ID, hook_event_name: 'PermissionRequest', ...push('main') };
  const requests = () => {
    registry.flushAll();
    return stored(claudeCodeAdapter, 'permission.requested').length;
  };
  const save = (name: string, content: unknown) => {
    mkdirSync(join(home, 'spool', 'pending'), { recursive: true });
    writeFileSync(join(home, 'spool', 'pending', name), JSON.stringify(content));
  };

  it('is that of its file, so a request that was answered too late is no second one', () => {
    const hooks = ingress();
    hooks.handle('claude-code', asks, undefined, '1766655000-4242-17');
    save('claude-code_1766655000-4242-17.ready.json', asks);
    hooks.drainSpool();
    expect(requests()).toBe(1);

    save('claude-code_1766655000-4243-18.ready.json', asks);
    hooks.drainSpool();
    expect(requests()).toBe(2);
  });

  it('stays when a daemon that ended in the middle left the file behind', () => {
    save('claude-code_1766655000-4242-17.ready.json', asks);
    ingress().drainSpool();
    save('claude-code_1766655000-4242-17.ready.json.processing', asks);
    ingress().drainSpool();
    expect(requests()).toBe(1);
  });

  it('is made up for a hook that brings none, or one that no relay gives', () => {
    const hooks = ingress();
    for (const name of [undefined, undefined, '../../x', '../../x', ''])
      hooks.handle('claude-code', asks, at(0), name);
    expect(requests()).toBe(5);
    expect(JSON.stringify(stored(claudeCodeAdapter, 'permission.requested'))).not.toContain('../');
  });

  it('is that of the line in the files of the first versions', () => {
    const line = JSON.stringify({ provider: 'claude-code', receivedAt: at(0), payload: asks });
    mkdirSync(join(home, 'spool'), { recursive: true });
    const file = join(home, 'spool', 'claude-code.20260816.jsonl.processing');
    for (let n = 0; n < 2; n++) {
      writeFileSync(file, `${line}\n${line}\n`);
      ingress().drainSpool();
    }
    expect(requests()).toBe(2);
  });
});

describe('a hook on its way through a real daemon', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'salidium-ids-daemon-'));
  let daemon: DaemonHandle;
  beforeAll(async () => {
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
  afterAll(async () => {
    await daemon.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps the name that the relay gave it', async () => {
    const send = (name?: string) =>
      fetch(`http://127.0.0.1:${daemon.port}/hooks/claude-code`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          ...(name ? { 'X-Salidium-Hook': name } : {}),
        },
        body: JSON.stringify({
          session_id: ID,
          hook_event_name: 'PermissionRequest',
          ...push('main'),
        }),
      });
    const accepted = [];
    for (const name of ['1-1-aa', '1-1-aa', '1-2-bb', undefined, undefined])
      accepted.push((await send(name)).headers.get('x-salidium-accepted'));
    expect(accepted).toEqual(['1', '0', '1', '1', '1']);
  });
});
