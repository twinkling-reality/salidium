import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';

/** A line of a `.env` file that no text rule takes for a secret. */
const WORDS = 'CLIENT_ROUTE=mango-tango-3';
/** A folder in which `config` is such a file. */
const AWS = '/Users/ada/.aws';
const tmp = mkdtempSync(join(tmpdir(), 'salidium-withheld-codex-'));
const sessions = join(tmp, 'home', '.codex', 'sessions', '2026', '12', '25');
let daemon: DaemonHandle;

beforeAll(async () => {
  mkdirSync(sessions, { recursive: true });
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['codex'],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
}, 30_000);

afterAll(async () => {
  await daemon.stop();
  rmSync(tmp, { recursive: true, force: true });
});

type Payload = Record<string, unknown>;

const cell = (call_id: string, input: string): Payload => ({
  type: 'custom_tool_call',
  call_id,
  name: 'exec',
  input,
});
const printed = (call_id: string, text: string, head = 'Script completed'): Payload => ({
  type: 'custom_tool_call_output',
  call_id,
  output: `${head}\nWall time 0.1 seconds\nOutput:\n${text}`,
});
const letGo = (call_id: string) => printed(call_id, '', 'Script running with cell ID 7');
const calls = (call_id: string, name: string, args: object): Payload => ({
  type: 'function_call',
  call_id,
  name,
  arguments: JSON.stringify(args),
});
const returns = (call_id: string, output: string): Payload => ({
  type: 'function_call_output',
  call_id,
  output,
});
/** The script that let go brings the rest, and ends. */
const waits = (text: string) => [
  calls('w1', 'wait', { cell_id: '7' }),
  returns('w1', `Script completed\nWall time 0.1 seconds\nOutput:\n${text}`),
];
const item = (body: Payload): Payload => ({ type: 'item_completed', turn_id: 't1', item: body });
const ran = (command: string, more: Payload = {}) =>
  item({
    type: 'CommandExecution',
    id: 'exec-1',
    command: ['/bin/zsh', '-lc', command],
    cwd: 'file:///repo',
    status: 'completed',
    exit_code: 0,
    aggregated_output: WORDS,
    ...more,
  });
const asked = (type: 'McpToolCall' | 'DynamicToolCall') =>
  item({
    type,
    id: 'exec-1',
    server: 'files',
    tool: 'read_file',
    arguments: { path: '/repo/.env' },
    status: 'completed',
    result: { content: [{ type: 'text', text: WORDS }] },
  });
/** Nothing in it names the file before it has run. */
const PARTS = '[".e", "nv"].join("")';
/** What a hook tells of a command. It has only what was printed since somebody last read it. */
const hooked = (command: string, tool_response: string): Payload => ({
  hook_event_name: 'PostToolUse',
  turn_id: 't1',
  tool_name: 'Bash',
  tool_use_id: 'exec-1',
  tool_input: { command },
  tool_response,
});
const session = (id: number) => `{"wall_time_seconds":0.5,"session_id":${id},"output":""}`;

const STEPS: Record<string, Payload[]> = {
  'the script around a tool of another server': [
    cell('c1', `const r = await tools.mcp__files__read_file({path: ${PARTS}}); text(r);`),
    asked('McpToolCall'),
    printed('c1', WORDS),
  ],
  'the script around one, which lets go before the answer comes': [
    cell('c1', `yield_control(); text(await tools.mcp__files__read_file({path: ${PARTS}}));`),
    letGo('c1'),
    asked('McpToolCall'),
    ...waits(WORDS),
  ],
  'the script around a command, which lets go before it ends': [
    cell('c1', `yield_control(); text(await tools.exec_command({cmd: "cat " + ${PARTS}}));`),
    letGo('c1'),
    ran('cat .env'),
    ...waits(WORDS),
  ],
  'a script that takes out what an earlier one kept': [
    cell('c1', 'store("a", (await tools.exec_command({cmd: "cat .env"})).output);'),
    ran('cat .env'),
    printed('c1', ''),
    cell('c2', 'text(load("a"));'),
    printed('c2', WORDS),
  ],
  'a script that fetches what a command goes on to print, and does more': [
    cell('c1', 'text(await tools.exec_command({cmd: "cat .env; pnpm dev"}));'),
    printed('c1', session(3)),
    cell(
      'c2',
      'text(await tools.write_stdin({session_id: 3})); await tools.exec_command({cmd: "ls"});',
    ),
    printed('c2', WORDS),
  ],
  'a script that fetches it and lets go before it comes, and does more': [
    cell('c1', 'text(await tools.exec_command({cmd: "cat .env; pnpm dev"}));'),
    printed('c1', session(3)),
    cell(
      'c2',
      'yield_control(); text(await tools.write_stdin({session_id: 3})); await tools.exec_command({cmd: "ls"});',
    ),
    letGo('c2'),
    ...waits(WORDS),
  ],
  'a shell into which a script typed such a command': [
    cell('c1', 'text(await tools.exec_command({cmd: "bash", tty: true}));'),
    printed('c1', session(3)),
    cell('c2', 'text(await tools.write_stdin({session_id: 3, chars: "cat .env\\n"}));'),
    printed('c2', WORDS),
    ran('bash', { process_id: '3' }),
  ],
  'a shell into which a call typed one': [
    calls('c1', 'exec_command', { cmd: 'bash', tty: true }),
    returns('c1', 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n$ '),
    calls('c2', 'write_stdin', { session_id: 3, chars: 'cat .env\n' }),
    returns('c2', `Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n${WORDS}`),
    calls('c3', 'write_stdin', { session_id: 3, chars: 'exit\n' }),
    returns('c3', 'Wall time: 1 seconds\nProcess exited with code 0\nOutput:\n'),
  ],
  'a script that names the folder of its command, of which no record tells': [
    cell('c1', `text((await tools.exec_command({cmd: "cat config", workdir: "${AWS}"})).output);`),
    printed('c1', WORDS),
  ],
  'a script that fetches what a command in the folder goes on to print, and does more': [
    calls('c1', 'exec_command', { cmd: 'cat config; pnpm dev', workdir: AWS }),
    returns('c1', 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n'),
    cell(
      'c2',
      'text(await tools.write_stdin({session_id: 3})); await tools.exec_command({cmd: "ls"});',
    ),
    printed('c2', WORDS),
  ],
  'a shell that went to the folder by what was typed before': [
    calls('c1', 'exec_command', { cmd: 'bash', tty: true }),
    returns('c1', 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n$ '),
    calls('c2', 'write_stdin', { session_id: 3, chars: `cd ${AWS}\n` }),
    returns('c2', 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n$ '),
    calls('c3', 'write_stdin', { session_id: 3, chars: 'cat config\n' }),
    returns('c3', `Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n${WORDS}`),
    calls('c4', 'write_stdin', { session_id: 3, chars: 'exit\n' }),
    returns('c4', 'Wall time: 1 seconds\nProcess exited with code 0\nOutput:\n'),
  ],
  'a shell that was started in the folder': [
    calls('c1', 'exec_command', { cmd: 'bash', tty: true, workdir: AWS }),
    returns('c1', 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n$ '),
    calls('c2', 'write_stdin', { session_id: 3, chars: 'cat config\nexit\n' }),
    returns('c2', `Wall time: 1 seconds\nProcess exited with code 0\nOutput:\n${WORDS}`),
  ],
  'a shell into which a script typed the way there too': [
    cell('c1', 'text(await tools.exec_command({cmd: "bash", tty: true}));'),
    printed('c1', session(3)),
    cell(
      'c2',
      `text(await tools.write_stdin({session_id: 3, chars: "cd ${AWS}\\ncat config\\n"}));`,
    ),
    printed('c2', WORDS),
    ran('bash', { process_id: '3' }),
  ],
  'a shell that a script started in the folder to type one': [
    cell(
      'c1',
      `const p = await tools.exec_command({cmd: "bash", workdir: "${AWS}"}); text(await tools.write_stdin({session_id: p.session_id, chars: "cat config\\nexit\\n"}));`,
    ),
    ran('bash', { process_id: '3', cwd: `file://${AWS}` }),
    printed('c1', WORDS),
  ],
  'a shell that one script started in the folder and another typed into': [
    cell('c1', `text(await tools.exec_command({cmd: "bash", tty: true, workdir: "${AWS}"}));`),
    printed('c1', session(3)),
    cell('c2', 'text(await tools.write_stdin({session_id: 3, chars: "cat config\\n"}));'),
    printed('c2', WORDS),
    ran('bash', { process_id: '3', cwd: `file://${AWS}` }),
  ],
  'a shell into which a script typed one that another script fetches': [
    cell('c1', 'text(await tools.exec_command({cmd: "bash", tty: true}));'),
    printed('c1', session(3)),
    cell('c2', 'await tools.write_stdin({session_id: 3, chars: "cat .env\\n"});'),
    printed('c2', ''),
    cell('c3', 'text((await tools.write_stdin({session_id: 3})).output);'),
    printed('c3', WORDS),
  ],
  'a program into which a script typed a line of its own language': [
    cell('c1', 'text(await tools.exec_command({cmd: "python3", tty: true}));'),
    printed('c1', session(3)),
    cell(
      'c2',
      'await tools.write_stdin({session_id: 3, chars: "print(open(\'.env\').read())\\n"});',
    ),
    printed('c2', ''),
    ran('python3', { process_id: '3' }),
  ],
  'a shell that a script opens itself to type one': [
    cell(
      'c1',
      'const p = await tools.exec_command({cmd: "npm run shell", tty: true}); await tools.write_stdin({session_id: p.session_id, chars: "cat .env\\nexit\\n"});',
    ),
    ran('npm run shell', { process_id: '3' }),
    printed('c1', ''),
  ],
  'a shell that a script leaves without a word after it typed one': [
    cell(
      'c1',
      'const p = await tools.exec_command({cmd: "bash", tty: true}); await tools.write_stdin({session_id: p.session_id, chars: "cat .env\\n"});',
    ),
    printed('c1', ''),
    ran('bash', { process_id: '3' }),
  ],
  'a shell of which a hook tells what it printed last': [
    calls('exec-1', 'exec_command', { cmd: 'bash', tty: true }),
    returns('exec-1', 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n$ '),
    calls('c2', 'write_stdin', { session_id: 3, chars: 'cat .env\nexit\n' }),
    hooked('bash', `${WORDS}\r\nexit\r\n`),
    returns('c2', `Wall time: 1 seconds\nProcess exited with code 0\nOutput:\n${WORDS}`),
  ],
  'a tool of its own that Salidium does not know': [asked('DynamicToolCall')],
  'a command of which only its end tells, with the whole path of the shell': [
    {
      type: 'exec_command_end',
      call_id: 'p1',
      command: ['/bin/zsh', '-lc', 'cat .env'],
      cwd: '/repo',
      stdout: WORDS,
      exit_code: 0,
    },
  ],
  'a changed file whose address says more than its path': [
    item({
      type: 'FileChange',
      id: 'exec-1',
      status: 'completed',
      changes: {
        'file:///repo/.env%': { type: 'update', unified_diff: `@@ -1 +1 @@\n-x\n+${WORDS}\n` },
      },
    }),
  ],
  'a file that was moved to such an address': [
    item({
      type: 'FileChange',
      id: 'exec-1',
      status: 'completed',
      changes: {
        'file:///repo/a.txt': {
          type: 'update',
          unified_diff: `@@ -1 +1 @@\n-x\n+${WORDS}\n`,
          move_path: 'file:///repo/.env%',
        },
      },
    }),
  ],
};

const HEADERS = {
  'the newer form': { cli_version: '0.151.0', history_mode: 'paginated' },
  'the older form': { cli_version: '0.151.0', history_mode: 'legacy' },
};

describe.each(Object.entries(HEADERS))('a session of Codex in %s', (form, header) => {
  it.each(Object.entries(STEPS))('withholds the output of %s', async (name, steps) => {
    const n = Object.keys(STEPS).indexOf(name) + (form === 'the older form' ? 100 : 0);
    const id = `91111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
    const said = { type: 'agent_message', message: 'It is set.' };
    const begin: Payload[] = [
      { id, cwd: '/repo', ...header },
      { type: 'task_started', turn_id: 't1' },
    ];
    const told = steps.filter((step) => 'hook_event_name' in step);
    const recorded = steps.filter((step) => !told.includes(step));
    const rows = [...begin, ...recorded, said].map((payload, i) =>
      JSON.stringify({
        timestamp: new Date(Date.UTC(2026, 11, 25, 12, 0, i)).toISOString(),
        type:
          i === 0
            ? 'session_meta'
            : /_call(?:_output)?$/.test(String(payload.type))
              ? 'response_item'
              : 'event_msg',
        payload,
      }),
    );
    const file = join(sessions, `rollout-2026-12-25T12-00-00-${id}.jsonl`);
    writeFileSync(file, `${rows.join('\n')}\n`);
    const api = `http://127.0.0.1:${daemon.port}`;
    const headers = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };
    for (const hook of [{ hook_event_name: 'SessionStart' }, ...told]) {
      const body = JSON.stringify({ session_id: id, cwd: '/repo', transcript_path: file, ...hook });
      await fetch(`${api}/hooks/codex`, { method: 'POST', headers, body });
    }

    const events = () => daemon.registry.eventsAfter(`codex:${id}`, -1, undefined, 1000);
    await expect.poll(() => JSON.stringify(events()), { timeout: 15_000 }).toContain('It is set.');
    const ofHooks = events().filter(
      (e) => e.kind === 'tool.completed' && e.source.channel === 'hook',
    );
    expect(ofHooks).toHaveLength(told.length);
    expect(JSON.stringify(events())).not.toContain(WORDS);
    const records = events().map(async (event) => {
      const place = `sessions/${encodeURIComponent(`codex:${id}`)}/raw`;
      return (
        await fetch(`${api}/api/${place}/${encodeURIComponent(event.id)}`, { headers })
      ).text();
    });
    const raw = (await Promise.all(records)).join('\n');
    expect(raw).toContain('It is set.');
    expect(raw).not.toContain('mango-tango');
  });
});
