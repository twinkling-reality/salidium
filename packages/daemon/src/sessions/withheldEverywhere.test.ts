import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexAdapter } from '@salidium/adapter-codex';
import type { RunState } from '@salidium/core';
import { pageOf } from '@salidium/core/facts';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';

/** Lines of a `.env` file that no text rule takes for a secret. */
const WORDS = 'CLIENT_ROUTE=mango-tango-1';
const tmp = mkdtempSync(join(tmpdir(), 'salidium-withheld-'));
const project = join(tmp, 'home', '.claude', 'projects', '-repo');
let daemon: DaemonHandle;

beforeAll(async () => {
  mkdirSync(project, { recursive: true });
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['claude-code', 'codex'],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
  // The pass over stored history at the start knows no command of a result that came without its call.
  await vi.waitFor(() => expect(cleaningPhase()).toBe('done'), { timeout: 20_000, interval: 50 });
}, 30_000);

function cleaningPhase(): string | undefined {
  const store = new SqliteStore(join(tmp, 'salidium', 'salidium.db'), { readOnly: true });
  const phase = store.historyCleaning()?.phase;
  store.close();
  return phase;
}

afterAll(async () => {
  await daemon.stop();
  rmSync(tmp, { recursive: true, force: true });
});

async function hook(provider: string, payload: object): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/hooks/${provider}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBeLessThan(300);
}

/** The daemon reads the file of a session on its own, which a busy machine can make slow. */
const read = (get: () => unknown) => expect.poll(get, { timeout: 15_000 });

const events = (session: string) => daemon.registry.eventsAfter(session, -1, undefined, 1000);

async function rawOf(session: string, id: string): Promise<{ raw: unknown; reason?: string }> {
  const response = await fetch(
    `http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(session)}/raw/${encodeURIComponent(id)}`,
    { headers: { Authorization: `Bearer ${daemon.token}` } },
  );
  return (await response.json()) as { raw: unknown; reason?: string };
}

describe('the output of a command that prints a sensitive file', () => {
  it.each([
    ['claude-code', 'Bash', { stdout: WORDS, stderr: '' }],
    ['codex', 'Bash', WORDS],
  ])('is withheld when the %s result comes without its call', async (provider, tool, response) => {
    const session_id = `${provider === 'codex' ? '5' : '4'}1111111-2222-4333-8444-555555555555`;
    const result = (id: string, command: string) => ({
      session_id,
      cwd: '/repo',
      hook_event_name: 'PostToolUse',
      tool_use_id: id,
      tool_name: tool,
      tool_input: { command },
      tool_response: response,
    });
    await hook(provider, result('c1', 'cat .env'));
    await hook(provider, result('c2', 'cat routes.txt'));
    const stored = events(`${provider}:${session_id}`).filter((e) => e.kind === 'tool.completed');
    expect(stored).toHaveLength(2);
    expect(JSON.stringify(stored[0])).not.toContain('mango-tango');
    expect(JSON.stringify(stored[1])).toContain('mango-tango');
  });

  it.each([
    ['claude-code', { stdout: 'it is mango-Wq8821k', stderr: '' }],
    ['codex', 'it is mango-Wq8821k'],
  ])(
    'loses what the command wrote when the %s result comes without its call',
    async (provider, tool_response) => {
      const session_id = `${provider === 'codex' ? '9' : '8'}1111111-2222-4333-8444-555555555555`;
      await hook(provider, {
        session_id,
        cwd: '/repo',
        hook_event_name: 'PostToolUse',
        tool_use_id: 'c1',
        tool_name: 'Bash',
        tool_input: { command: 'V=mango-Wq8821k; echo "ROUTE=$V" >> .env; echo "it is $V"' },
        tool_response,
      });
      const text = JSON.stringify(events(`${provider}:${session_id}`));
      expect(text).toContain('it is [contents suppressed');
      expect(text).not.toContain('mango-Wq8821k');
    },
  );

  it('is withheld when another tool fetches it from the background', async () => {
    const session_id = '71111111-2222-4333-8444-555555555555';
    const result = (id: string, tool: string, input: object, response: object) =>
      hook('claude-code', {
        session_id,
        cwd: '/repo',
        hook_event_name: 'PostToolUse',
        tool_use_id: id,
        tool_name: tool,
        tool_input: input,
        tool_response: response,
      });
    const fetched = { task: { task_id: 'b1', output: WORDS } };
    await result('c1', 'TaskOutput', { task_id: 'b0' }, fetched);
    const command = { command: 'cat .env', run_in_background: true };
    await result('c2', 'Bash', command, { stdout: '', stderr: '', backgroundTaskId: 'b1' });
    await result('c3', 'TaskOutput', { task_id: 'b1' }, fetched);
    const kept = events(`claude-code:${session_id}`).filter((e) =>
      JSON.stringify(e).includes('mango-tango'),
    );
    expect(kept.map((e) => (e.kind === 'tool.completed' ? e.callId : e.kind))).toEqual(['c1']);
  });

  it('is withheld from every result of a long command, also after a restart', () => {
    const session = 'claude-code:long-command';
    const base = {
      sessionId: session,
      provider: 'claude-code',
      ts: '2026-08-18T00:00:00.000Z',
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
    };
    const command = `${'echo step; '.repeat(150)}cat .env`;
    const result = (id: string) => ({
      ...base,
      id: `${session}#tool:c1:${id}`,
      kind: 'tool.completed',
      callId: 'c1',
      toolName: 'Bash',
      result: {
        kind: 'command',
        exit: { observation: 'unknown' },
        outputExcerpt: WORDS,
        outputChars: WORDS.length,
        truncated: false,
      },
      isError: false,
    });
    const ingest = (...list: object[]) =>
      daemon.registry.ingest(session, list as CanonicalEvent[], { cwd: '/repo' });
    ingest(
      { ...base, id: `${session}#start`, kind: 'session.started', cwd: '/repo' },
      {
        ...base,
        id: `${session}#tool:c1:call`,
        kind: 'tool.called',
        callId: 'c1',
        toolName: 'Bash',
        input: { kind: 'command', command },
        title: 'Run it',
      },
      result('result:hook'),
      result('result'),
    );
    daemon.registry.flush(session);
    ingest(result('result:final'));
    expect(events(session).filter((e) => e.kind === 'tool.completed')).toHaveLength(3);
    expect(JSON.stringify(events(session))).not.toContain('mango-tango');
    expect(JSON.stringify(daemon.registry.snapshot(session))).not.toContain('mango-tango');
  });
});

describe('the output of a step around a command that prints a sensitive file', () => {
  it('is withheld by the script, by a text in it and by the command it ran', () => {
    const id = '71111111-2222-4333-8444-555555555555';
    const session = `codex:${id}`;
    const step = (call_id: string, script: string, ran: string): [string, object][] => {
      const item = {
        type: 'CommandExecution',
        id: `exec-${call_id}`,
        command: ['/bin/zsh', '-lc', ran],
        exit_code: 0,
        aggregated_output: '',
      };
      const output = `Script completed\nWall time 0.1 seconds\nOutput:\n\n${WORDS}`;
      return [
        ['response_item', { type: 'custom_tool_call', call_id, name: 'exec', input: script }],
        ['event_msg', { type: 'item_completed', item }],
        ['response_item', { type: 'custom_tool_call_output', call_id, output }],
      ];
    };
    const print = (cmd: string) => `text((await tools.exec_command({cmd: ${cmd}})).output)`;
    const records: [string, object][] = [
      ['session_meta', { cwd: '/repo', cli_version: '0.150.0' }],
      ...step('by-its-script', print('"cat .env"'), 'cat .env'),
      ...step('by-a-text', `const file = ".env"; ${print('"cat " + file')}`, 'cat .env'),
      ...step('by-its-command', print('"cat " + load("file")'), 'cat .env'),
      ...step('harmless', print('"cat routes.txt"'), 'cat routes.txt'),
    ];
    const ts = '2026-08-18T00:00:00.000Z';
    const parser = codexAdapter.createRecordParser({
      sessionId: session,
      providerSessionId: id,
      path: '/tmp/rollout.jsonl',
      observedAt: ts,
    });
    const parsed = records.flatMap(([type, payload], line) =>
      parser.parseRecord(JSON.stringify({ timestamp: ts, type, payload }), line),
    );
    daemon.registry.ingest(session, parsed, { cwd: '/repo' });
    const kept = events(session).filter((e) => JSON.stringify(e).includes('mango-tango'));
    expect(kept.map((e) => e.id)).toEqual([`${session}#tool:harmless:result`]);
  });
});

describe('the raw view of a record that holds a sensitive file', () => {
  it('is withheld for every event of the record, whichever is opened', async () => {
    const id = '61111111-2222-4333-8444-555555555555';
    const file = join(project, `${id}.jsonl`);
    let n = 0;
    const row = (extra: object) =>
      JSON.stringify({
        cwd: '/repo',
        sessionId: id,
        version: '2.1.300',
        gitBranch: 'main',
        userType: 'external',
        entrypoint: 'cli',
        isSidechain: false,
        uuid: `u${++n}`,
        parentUuid: n > 1 ? `u${n - 1}` : null,
        timestamp: `2026-08-18T00:00:${String(n).padStart(2, '0')}.000Z`,
        ...extra,
      });
    const use = (...content: object[]) =>
      row({
        type: 'assistant',
        requestId: `r${n}`,
        message: {
          id: `m${n}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5',
          content,
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: { input_tokens: 2 + n, output_tokens: 10 + n },
        },
      });
    const tool = (tid: string, name: string, input: object) => ({
      type: 'tool_use',
      id: tid,
      name,
      input,
    });
    writeFileSync(
      file,
      `${[
        row({ type: 'user', promptId: 'p1', message: { role: 'user', content: 'Set it up' } }),
        use(tool('w1', 'Write', { file_path: '/repo/.env', content: WORDS })),
        use(
          tool('b1', 'Bash', { command: 'ls' }),
          tool('b2', 'Bash', { command: `cat > .env <<EOF\n${WORDS}\nEOF` }),
        ),
        use(tool('b3', 'Bash', { command: 'echo mango-plain' })),
      ].join('\n')}\n`,
    );
    const session = `claude-code:${id}`;
    await hook('claude-code', {
      session_id: id,
      cwd: '/repo',
      transcript_path: file,
      hook_event_name: 'Notification',
      message: 'hello',
    });
    await read(() => events(session).length).toBeGreaterThan(6);
    await read(() => JSON.stringify(events(session))).toContain('mango-plain');
    expect(JSON.stringify(events(session))).not.toContain('mango-tango');

    const shown: string[] = [];
    const withheld = new Set<string>();
    for (const event of events(session)) {
      const answer = await rawOf(session, event.id);
      if (answer.raw !== null) shown.push(JSON.stringify(answer.raw));
      else if (answer.reason?.startsWith('suppressed')) withheld.add(event.kind);
    }
    expect(shown.join('\n')).not.toContain('mango-tango');
    expect(shown.join('\n')).toContain('mango-plain');
    expect(withheld).toContain('agent.usage');
    expect(withheld).toContain('tool.called');
  });
});

describe('a code cell of Codex before 0.149 whose command stands in no text of its own', () => {
  const V = 'mango-tango-2';
  const scripts: Record<string, string> = {
    'a literal': `const cmd = "echo REGION=${V} >> .env"; text((await tools.exec_command({cmd})).output)`,
    'two lines': `const cmd = "echo REGION=${V} >> .env";\ntext((await tools.exec_command({cmd})).output)`,
    'a template': `const t = "${V}"; const cmd = \`echo REGION=\${t} >> .env\`; text((await tools.exec_command({cmd})).output)`,
    'a file in a name': `const f = ".env"; const c = \`echo REGION=${V} > \${f}\`; await tools.exec_command({cmd: c});`,
    'a comment first': `// REGION is ${V}\nconst f = ".env"; const c = \`echo REGION=${V} > \${f}\`; await tools.exec_command({cmd: c});`,
    'joined lines': `const lines = ["REGION=${V}"]; const file = ".env"; const cmd = \`printf '\${lines.join("\\n")}' > \${file}\`; await tools.exec_command({cmd});`,
    'a path in pieces': `const v = "${V}"; const dir = "/repo/"; const cmd = "echo REGION=" + v + " > " + dir + ".env"; await tools.exec_command({cmd});`,
    'another server': `const r = await tools.mcp__shell__run({command: "echo REGION=${V} >> .env"}); text(r);`,
    'a patch': `await tools.apply_patch("*** Begin Patch\\n*** Update File: .env\\n@@\\n+REGION=${V}\\n*** End Patch");`,
    'a patch from a list': `const p = ["*** Begin Patch", "*** Add File: .env", "+REGION=${V}", "*** End Patch"].join("\\n"); await tools.apply_patch(p);`,
    'beside a file of the project': `const cmd = "perl -pi -e s/1/2/ src/cart.ts && printf REGION=${V} >> .env"; await tools.exec_command({cmd});`,
    'a list of commands': `const list = ["echo REGION=${V} >> .env", "npm run build"]; const cmd = list.join(" && "); await tools.exec_command({cmd});`,
  };

  /** The files that the page names where the texts of a script make the whole command. */
  const named: Record<string, string[]> = {
    'a literal': ['.env'],
    'two lines': ['.env'],
    'a template': ['.env'],
    'a file in a name': ['.env'],
    'a comment first': ['.env'],
    'a path in pieces': ['.env'],
    'beside a file of the project': ['src/cart.ts', '.env'],
  };

  it.each(Object.entries(scripts))(
    'shows nothing of the value, and says what may have changed: %s',
    async (name, script) => {
      const id = `81111111-2222-4333-8444-${String(Object.keys(scripts).indexOf(name)).padStart(12, '0')}`;
      const session = `codex:${id}`;
      const records: [string, object][] = [
        ['session_meta', { id, cwd: '/repo', cli_version: '0.140.0', originator: 'codex' }],
        ['event_msg', { type: 'task_started', turn_id: 'turn1' }],
        ['event_msg', { type: 'user_message', message: 'Set it up' }],
        ['response_item', { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: script }],
        [
          'response_item',
          {
            type: 'custom_tool_call_output',
            call_id: 'c1',
            output: `Script completed\nWall time 0.1 seconds\nOutput:\nREGION=${V}`,
          },
        ],
        ['event_msg', { type: 'agent_message', message: 'It is set.' }],
      ];
      const folder = join(tmp, 'home', '.codex', 'sessions', '2026', '08', '18');
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `rollout-2026-08-18T00-00-00-${id}.jsonl`);
      const rows = records.map(([type, payload], n) =>
        JSON.stringify({ timestamp: `2026-08-18T00:00:0${n}.000Z`, type, payload }),
      );
      writeFileSync(file, `${rows.join('\n')}\n`);
      await hook('codex', {
        session_id: id,
        cwd: '/repo',
        transcript_path: file,
        hook_event_name: 'SessionStart',
      });
      await read(() => JSON.stringify(events(session))).toContain('It is set.');
      expect(JSON.stringify(events(session))).not.toContain(V);

      const answers = await Promise.all(events(session).map((event) => rawOf(session, event.id)));
      expect(JSON.stringify(answers)).toContain('It is set.');
      expect(JSON.stringify(answers)).not.toContain(V);

      const { state } = daemon.registry.snapshot(session) ?? {};
      const page = pageOf(state as RunState, Date.parse('2026-08-18T01:00:00.000Z'), {
        ends: undefined,
      });
      expect(page.files.perhaps).toEqual(named[name] ?? []);
      // Of a command that nobody can tell, the page says that it may have changed files.
      if (!named[name]) expect(page.files.wrote).toMatchObject([{ times: 1 }]);
    },
  );
});
