import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/** A line of a `.env` file that no text rule takes for a secret. */
const LINE = 'CLIENT_ROUTE=mango-tango-1';
const tmp = mkdtempSync(join(tmpdir(), 'salidium-sensitive-attack-'));
const user = join(tmp, 'home');
const claudeDir = join(user, '.claude', 'projects', '-repo');
const codexDir = join(user, '.codex', 'sessions', '2026', '12', '23');
let daemon: DaemonHandle;
let sessions = 0;

beforeAll(async () => {
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: user,
    port: 0,
    providers: ['claude-code', 'codex'],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
});

afterAll(async () => {
  await daemon.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const nextId = () => `77777777-0000-4000-8000-${String(++sessions).padStart(12, '0')}`;
const events = (session: string) => daemon.registry.eventsAfter(session, -1, undefined, 1000);
const auth = () => ({
  Authorization: `Bearer ${daemon.token}`,
  'Content-Type': 'application/json',
});

async function hook(provider: string, payload: object): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/hooks/${provider}`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify(payload),
  });
  expect(response.status).toBeLessThan(300);
}

/** Has the daemon read a transcript, and returns once its last record is stored. */
async function read(provider: string, id: string, path: string, rows: object[]): Promise<string> {
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  await hook(provider, {
    session_id: id,
    cwd: '/repo',
    transcript_path: path,
    hook_event_name: 'SessionStart',
    source: 'startup',
  });
  const session = `${provider}:${id}`;
  await expect.poll(() => JSON.stringify(events(session)), { timeout: 5000 }).toContain('the end');
  return session;
}

async function codex(version: string, payloads: Array<[string, object]>): Promise<string> {
  const id = nextId();
  let n = 0;
  const row = (type: string, payload: object) => ({
    timestamp: `2026-12-23T00:00:${String(++n).padStart(2, '0')}.000Z`,
    type,
    payload,
  });
  return read('codex', id, join(codexDir, `rollout-2026-12-23T00-00-00-${id}.jsonl`), [
    row('session_meta', { id, cwd: '/repo', cli_version: version, originator: 'codex_cli_rs' }),
    row('event_msg', { type: 'task_started', turn_id: 't1' }),
    row('event_msg', { type: 'user_message', message: 'go' }),
    ...payloads.map(([type, payload]) => row(type, payload)),
    row('event_msg', { type: 'agent_message', message: 'the end' }),
  ]);
}

async function claude(messages: Array<{ promptId?: string; message: object }>): Promise<string> {
  const id = nextId();
  const rows = [
    ...messages,
    {
      message: {
        id: 'last',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5',
        content: [{ type: 'text', text: 'the end' }],
      },
    },
  ].map((message, i) => ({
    type: (message.message as { role: string }).role,
    cwd: '/repo',
    sessionId: id,
    version: '2.1.300',
    isSidechain: false,
    uuid: `${id}-${i}`,
    timestamp: `2026-12-23T00:00:${String(i).padStart(2, '0')}.000Z`,
    ...message,
  }));
  return read('claude-code', id, join(claudeDir, `${id}.jsonl`), rows);
}

/** Every raw record the page can open for a session, as one text. */
async function raw(session: string): Promise<string> {
  const shown: unknown[] = [];
  for (const event of events(session)) {
    const response = await fetch(
      `http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(session)}/raw/${encodeURIComponent(event.id)}`,
      { headers: auth() },
    );
    shown.push(((await response.json()) as { raw: unknown }).raw);
  }
  return JSON.stringify(shown);
}

const cell = (input: string): [string, object] => [
  'response_item',
  { type: 'custom_tool_call', call_id: 'k1', name: 'exec', input },
];
const cellOutput = (output: string): [string, object] => [
  'response_item',
  {
    type: 'custom_tool_call_output',
    call_id: 'k1',
    output: `Script completed\nWall time 0.1 seconds\nOutput:\n${output}`,
  },
];

describe('a sensitive file in a Codex session', () => {
  it('is not stored from the output of the code cell that printed it', async () => {
    const session = await codex('0.150.0', [
      cell('const r = await tools.exec_command({cmd: "cat .env"}); text(r.output)'),
      cellOutput(LINE),
    ]);
    expect(JSON.stringify(events(session))).not.toContain('mango-tango');
  });

  it('is not shown by the raw view of a code cell that writes it', async () => {
    const session = await codex('0.150.0', [
      cell(
        `await tools.apply_patch("*** Begin Patch\\n*** Add File: .env\\n+${LINE}\\n*** End Patch")`,
      ),
      cellOutput('{}'),
    ]);
    expect(await raw(session)).not.toContain('mango-tango');
  });

  it('is not shown by the raw view of a patch that names it second', async () => {
    const session = await codex('0.130.0', [
      [
        'response_item',
        {
          type: 'custom_tool_call',
          call_id: 'k1',
          name: 'apply_patch',
          input: `*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Add File: .env\n+${LINE}\n*** End Patch`,
        },
      ],
    ]);
    expect(await raw(session)).not.toContain('mango-tango');
  });

  it('is not stored from an end record that names its own command', async () => {
    const session = await codex('0.130.0', [
      [
        'event_msg',
        {
          type: 'exec_command_end',
          call_id: 'z1',
          command: ['bash', '-lc', 'cat .env'],
          stdout: LINE,
          exit_code: 0,
        },
      ],
    ]);
    expect(JSON.stringify(events(session))).not.toContain('mango-tango');
  });
});

describe('text on its way into a sensitive file', () => {
  it.each(['claude-code', 'codex'])('is not stored from a %s permission request', async (name) => {
    const session_id = nextId();
    await hook(name, {
      session_id,
      cwd: '/repo',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: `echo "${LINE}" >> .env` },
    });
    expect(events(`${name}:${session_id}`).map((e) => e.kind)).toContain('permission.requested');
    expect(JSON.stringify(events(`${name}:${session_id}`))).not.toContain('mango-tango');
  });

  it.each([
    ['has two lines', `echo "${LINE}\nMODE=live" > .env`],
    ['is longer than a title', `echo "${LINE} ${'x'.repeat(150)}" >> .env`],
  ])('is not stored in the title of a command that %s', async (_name, command) => {
    const session_id = nextId();
    await hook('claude-code', {
      session_id,
      cwd: '/repo',
      hook_event_name: 'PreToolUse',
      tool_use_id: 'c1',
      tool_name: 'Bash',
      tool_input: { command },
    });
    const [called] = events(`claude-code:${session_id}`).filter((e) => e.kind === 'tool.called');
    expect(called).toBeDefined();
    expect(JSON.stringify(called)).not.toContain('mango-tango');
  });

  it('is not stored among the paths of an MCP call that pushes files', async () => {
    const session_id = nextId();
    await hook('claude-code', {
      session_id,
      cwd: '/repo',
      hook_event_name: 'PreToolUse',
      tool_use_id: 'c1',
      tool_name: 'mcp__github__push_files',
      tool_input: { branch: 'main', files: [{ path: '.env', content: LINE }] },
    });
    const stored = JSON.stringify(events(`claude-code:${session_id}`));
    expect(stored).toContain('push_files');
    expect(stored).not.toContain('mango-tango');
  });
});

describe('a sensitive file in a Claude Code session', () => {
  it('is not stored when the person prints it with the ! prefix', async () => {
    const session = await claude([
      { promptId: 'p1', message: { role: 'user', content: '<bash-input>cat .env</bash-input>' } },
      {
        promptId: 'p2',
        message: {
          role: 'user',
          content: `<bash-stdout>${LINE}</bash-stdout><bash-stderr></bash-stderr>`,
        },
      },
    ]);
    expect(JSON.stringify(events(session))).not.toContain('mango-tango');
  });

  it('is not stored when an MCP server names the file under another key', async () => {
    const session_id = nextId();
    const call = {
      session_id,
      cwd: '/repo',
      tool_use_id: 'c1',
      tool_name: 'mcp__serena__read_file',
      tool_input: { relative_path: '.env' },
    };
    await hook('claude-code', { ...call, hook_event_name: 'PreToolUse' });
    await hook('claude-code', { ...call, hook_event_name: 'PostToolUse', tool_response: LINE });
    const stored = events(`claude-code:${session_id}`);
    expect(stored.map((e) => e.kind)).toContain('tool.completed');
    expect(JSON.stringify(stored)).not.toContain('mango-tango');
  });
});

it('withholds the late result of a long command after the session was loaded again', () => {
  const store = new SqliteStore(join(tmp, 'reload.db'));
  const session = 'claude-code:reload';
  const base = {
    sessionId: session,
    ts: '2026-12-23T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
  };
  const first = new SessionRegistry(store);
  first.ingest(
    session,
    [
      { ...base, id: `${session}#start`, kind: 'session.started', cwd: '/repo' },
      {
        ...base,
        id: `${session}#call`,
        kind: 'tool.called',
        callId: 'c1',
        toolName: 'Bash',
        input: { kind: 'command', command: `${'echo step; '.repeat(150)}cat .env` },
        title: 'Run it',
      },
    ] as CanonicalEvent[],
    { cwd: '/repo' },
  );
  first.flush(session);
  first.close();
  const second = new SessionRegistry(store);
  second.ingest(session, [
    {
      ...base,
      id: `${session}#result`,
      kind: 'tool.completed',
      callId: 'c1',
      toolName: 'Bash',
      result: {
        kind: 'command',
        exit: { observation: 'unknown' },
        outputExcerpt: LINE,
        outputChars: LINE.length,
        truncated: false,
      },
      isError: false,
    },
  ] as CanonicalEvent[]);
  const stored = JSON.stringify(second.eventsAfter(session, -1));
  second.close();
  store.close();
  expect(stored).toContain('tool.completed');
  expect(stored).not.toContain('mango-tango');
});
