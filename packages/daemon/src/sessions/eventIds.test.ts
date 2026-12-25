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
const parserOf = (adapter: ProviderAdapter) =>
  adapter.createRecordParser({
    sessionId: sessionOf(adapter),
    providerSessionId: ID,
    path: '/t/record.jsonl',
    observedAt: at(0),
  });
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

/** What a hook tells under an id of its own. It can happen twice, also within one millisecond. */
const NAMED_BY_HOOK: Array<[string, string, object]> = [
  ['Claude Code', 'SessionStart', { source: 'resume' }],
  ['Claude Code', 'UserPromptSubmit', { prompt: 'go on', prompt_id: undefined }],
  ['Claude Code', 'UserPromptSubmit', { prompt: 'and test it' }],
  ['Claude Code', 'UserPromptSubmit', { prompt: '<task-notification>\n<task-id>a</task-id>' }],
  ['Claude Code', 'PermissionRequest', push('main')],
  ['Claude Code', 'Notification', { notification_type: 'agent_needs_input', message: 'Asks' }],
  ['Claude Code', 'SubagentStart', { agent_id: 'a' }],
  ['Claude Code', 'SubagentStop', { agent_id: 'a', last_assistant_message: 'Done.' }],
  ['Claude Code', 'TaskCreated', { task_id: '1', task_subject: 'Write it' }],
  ['Claude Code', 'TaskCompleted', { task_id: '1', task_subject: 'Write it' }],
  ['Claude Code', 'Stop', { last_assistant_message: 'Done.' }],
  ['Claude Code', 'StopFailure', { error: 'rate_limit' }],
  ['Claude Code', 'PostCompact', { trigger: 'auto' }],
  ['Claude Code', 'CwdChanged', { new_cwd: '/w/shop/api' }],
  ['Claude Code', 'SessionEnd', { reason: 'other' }],
  ['Codex', 'SessionStart', { source: 'resume' }],
  ['Codex', 'UserPromptSubmit', { prompt: 'go on', turn_id: undefined }],
  ['Codex', 'UserPromptSubmit', { prompt: 'and test it' }],
  ['Codex', 'PermissionRequest', push('main')],
  ['Codex', 'SubagentStart', { agent_id: 'a' }],
  ['Codex', 'SubagentStop', { agent_id: 'a', last_assistant_message: 'Done.' }],
  ['Codex', 'Stop', { last_assistant_message: 'Done.' }],
  ['Codex', 'PostCompact', { trigger: 'auto' }],
  ['Codex', 'SessionEnd', { reason: 'other' }],
];

describe.each(NAMED_BY_HOOK)('what a hook of %s names itself: %s', (program, name, payload) => {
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

describe.each([claudeCodeAdapter, codexAdapter])(
  'what the person adds while the agent works on a request ($id)',
  (adapter) => {
    const secret = `sk-ant-api03-${'aB3'.repeat(31)}AA`;
    const [first, second] = [`Log in with ${secret}`, `No, with ${secret}`];
    const asks = (prompt: string, when: number) =>
      adapter.parseHookPayload(
        {
          session_id: ID,
          prompt_id: 'p1',
          turn_id: 'p1',
          hook_event_name: 'UserPromptSubmit',
          prompt,
        },
        { receivedAt: at(when), run: `1-${when}-aa` },
      );
    const told = () => {
      const parser = parserOf(adapter);
      const line = (n: number, type: string, content: object) =>
        parser.parseRecord(
          JSON.stringify({ timestamp: at(n), uuid: `u${n}`, type, ...content }),
          n,
        );
      const codex = (message: string, n: number) =>
        line(n, 'event_msg', { payload: { type: 'user_message', message } });
      line(0, 'turn_context', { payload: { turn_id: 'p1' } });
      const attachment = { type: 'queued_command', commandMode: 'prompt', prompt: second };
      return {
        H1: asks(first, 1),
        H2: asks(second, 5),
        ...(adapter === codexAdapter
          ? { r1: codex(first, 1), r2: codex(second, 5) }
          : {
              r1: line(1, 'user', { promptId: 'p1', message: { content: first } }),
              r2: line(5, 'attachment', { attachment }),
            }),
      };
    };

    // Each of them was told, or its hook was lost.
    it.each([
      'H1 H2',
      'r1 r2',
      'H1 H2 r1 r2',
      'H1 r1 H2 r2',
      'r1 H1 r2 H2',
      'r1 r2 H1 H2',
      'H1 r1 r2',
      'r1 H2',
      'r1 H2 r2',
      'r1 r2 H2',
    ])('is one message more, also when the daemon starts anew after each step: %s', (order) => {
      const all: Record<string, CanonicalEvent[]> = told();
      for (const name of order.split(' ')) {
        take(all[name] ?? []);
        registry.flushAll();
        registry.close();
        registry = new SessionRegistry(store);
      }
      const { turns } = stateOf(adapter);
      expect(turns.map((turn) => turn.prompt)).toEqual([expect.stringMatching(/^Log in with /)]);
      expect(turns[0]?.added?.map((one) => one.text)).toEqual([
        expect.stringMatching(/^No, with /),
      ]);
      expect(JSON.stringify(store.eventsAfter(sessionOf(adapter), -1))).not.toContain('aB3a');
    });
  },
);

/** The hook and the record can each tell a step with an event of their own, in any order. */
describe('the steps that an agent sets', () => {
  /** The second script sets two lists, and the record tells both of them at its end. */
  const scripts = () => {
    const lists = [
      ['in_progress', 'pending'],
      ['completed', 'in_progress'],
      ['completed', 'completed'],
    ].map(([look, repair]) => [
      { step: 'Look', status: look },
      { step: 'Repair', status: repair },
    ]);
    const parser = parserOf(codexAdapter);
    const script = (n: number, set: object[]) => {
      const input = set.map((plan) => `await tools.update_plan(${JSON.stringify({ plan })});`);
      const output = 'Script completed\nWall time 0.1 seconds\nOutput:\n\n';
      return [
        { type: 'custom_tool_call', call_id: `x${n}`, name: 'exec', input: input.join('\n') },
        { type: 'custom_tool_call_output', call_id: `x${n}`, output },
      ].flatMap((payload, i) => {
        const line = { timestamp: at(n * 5 + i), type: 'response_item', payload };
        return parser.parseRecord(JSON.stringify(line), n * 2 + i);
      });
    };
    return {
      statuses: lists.map((list) => list.map(({ status }) => status)),
      hears: (n: number, seconds: number, id = `exec-${n}`) => {
        const call = { tool_name: 'update_plan', tool_use_id: id };
        hook(codexAdapter, 'PreToolUse', { ...call, tool_input: { plan: lists[n] } }, seconds);
      },
      reads: (n: number) => take(script(n, n === 0 ? lists.slice(0, 1) : lists.slice(1))),
    };
  };
  const shown = () => stateOf(codexAdapter).plan.items.map(({ status }) => status);

  it.each([
    'H0 R0 H1 H2 R2',
    'H0 H1 R0 H2 R2',
    'R0 R2 H0 H1 H2',
    // This one waited in the spool.
    'H0 H2 H1 R0 R2',
  ])('never go back to an older list, set by scripts of Codex: %s', (order) => {
    const { statuses, hears, reads } = scripts();
    let newest = 0;
    for (const name of order.split(' ')) {
      const n = Number(name[1]);
      if (name[0] === 'H') hears(n, n * 5);
      else reads(n);
      newest = Math.max(newest, n);
      expect(shown()).toEqual(statuses[newest]);
    }
  });

  it.each([
    ['before the record', 'H0 H2 late R0 R2'],
    ['between its lines', 'H0 R0 H2 late R2'],
    ['after the record', 'H0 R0 H2 R2 late'],
    ['alone', 'H2 R0 R2 late'],
  ])('are the newest ones when the hook of an older list comes last, %s', (_, order) => {
    const { statuses, hears, reads } = scripts();
    for (const name of order.split(' ')) {
      // The record says 11 for both lists of the second script.
      if (name === 'late') hears(1, 12);
      else if (name[0] === 'H') hears(Number(name[1]), Number(name[1]) * 5 + 1.5);
      else reads(Number(name[1]));
    }
    expect(shown()).toEqual(statuses[2]);
  });

  it('go back to an earlier list when the agent sets that one again', () => {
    const { statuses, hears, reads } = scripts();
    hears(0, 0);
    reads(0);
    hears(2, 10);
    hears(0, 20, 'again');
    expect(shown()).toEqual(statuses[0]);
    reads(2);
    expect(shown()).toEqual(statuses[0]);
  });

  it.each([
    ['only the hook of the making', false],
    ['each hook', true],
  ])('stay done when %s tells later that they were made', (_, isLate) => {
    const calls = [
      ['TaskCreate', { subject: 'Look' }, { task: { id: '1', subject: 'Look' } }],
      ['TaskUpdate', { taskId: '1', status: 'completed' }, { success: true, taskId: '1' }],
    ];
    for (const [tool_name, tool_input, tool_response] of isLate ? calls.toReversed() : calls) {
      const call = { tool_name, tool_use_id: tool_name, tool_input, tool_response };
      hook(claudeCodeAdapter, 'PostToolUse', call, 2);
    }
    for (const [task_id, task_subject] of [
      ['1', 'Look'],
      ['2', 'Repair'],
    ])
      hook(claudeCodeAdapter, 'TaskCreated', { task_id, task_subject }, 1);
    const { items } = stateOf(claudeCodeAdapter).plan;
    expect(items.map(({ text, status }) => `${text}: ${status}`)).toEqual([
      'Look: completed',
      'Repair: pending',
    ]);
  });
});

describe('a request that Claude Code writes down in other words than its hook tells', () => {
  const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } };
  const command =
    '<command-name>/git:commit</command-name>\n<command-args>all of it</command-args>';
  const submitted = (...prompts: string[]) => {
    for (const [n, prompt] of prompts.entries())
      hook(claudeCodeAdapter, 'UserPromptSubmit', { prompt }, n, `1-${n}-aa`);
  };
  const recorded = (...lines: object[]) => {
    const parser = claudeCodeAdapter.createRecordParser({
      sessionId: sessionOf(claudeCodeAdapter),
      providerSessionId: ID,
      path: '/t/record.jsonl',
      observedAt: at(0),
    });
    for (const [n, line] of lines.entries())
      take(parser.parseRecord(JSON.stringify({ timestamp: at(n), uuid: `u${n}`, ...line }), n));
  };
  const long = 'What is it? '.repeat(600);
  const typed = (content: unknown) => ({ type: 'user', promptId: 'p1', message: { content } });

  describe.each([
    ['a picture', 'What is [Image #1]?', [{ type: 'text', text: 'What is [Image #1]?' }, picture]],
    ['the full name of a command', '/commit all of it', command],
    ['less white space before a long text', `\n\n${long}`, long],
  ])('for %s', (_what, prompt, content) => {
    it.each(['hook', 'record'])('is one request when the %s tells it first', (way) => {
      const both = [() => submitted(prompt), () => recorded(typed(content))];
      for (const tell of way === 'hook' ? both : both.reverse()) tell();
      const { turns } = stateOf(claudeCodeAdapter);
      expect(turns).toHaveLength(1);
      expect(turns[0]).not.toHaveProperty('added');
      expect(stored(claudeCodeAdapter, 'turn.started')).toHaveLength(2);
    });
  });

  it('is one message more when it was added with a picture', () => {
    submitted('What is it?', 'And [Image #1]?');
    const prompt = [{ type: 'text', text: 'And [Image #1]?' }, picture];
    recorded(typed('What is it?'), {
      type: 'attachment',
      attachment: { type: 'queued_command', prompt },
    });
    const { turns } = stateOf(claudeCodeAdapter);
    expect(turns.map((turn) => turn.prompt)).toEqual(['What is it?']);
    expect(turns[0]?.added?.map((one) => one.text)).toEqual(['And [Image #1]?']);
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
