import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claudeCodeAdapter, parseClaudeCodeHookPayload } from '@salidium/adapter-claude-code';
import { parseCodexHookPayload } from '@salidium/adapter-codex';
import { mapMessage } from '@salidium/adapter-opencode';
import {
  idleData,
  SyntheticOpenCodeStore,
  stepData,
  T0,
  tools,
  userData,
} from '@salidium/adapter-opencode/testing';
import type { RunState } from '@salidium/core';
import { createRedactor, KnownValues, redactEvent } from '@salidium/core';
import { pageOf } from '@salidium/core/facts';
import type { CanonicalEvent, ToolInput } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';

/*
 * What an agent reads of a sensitive file, or writes into one, with its own tools for files, and the
 * password that its command gives to a program. Nothing of the file is stored or shown, of the
 * command all but the password is, and the agent can repeat a value nowhere. No rule knows one of
 * these values or lines alone.
 */

/** It stands in every file, and is no value, so nothing but the file itself can bring it anywhere. */
const LINE = '# Anna keeps the way to the shop here';
/** What the agent repeats of it. An ordinary word stays. */
const ORDINARY = 'mango-tango-1';

interface Step {
  does: 'reads' | 'creates' | 'replaces' | 'deletes' | 'fails to edit';
  file: string;
  value: string;
}
const READS: Step = { does: 'reads', file: 'api/.env', value: 'plum-Hx7702s' };
const CREATES: Step = { does: 'creates', file: 'web/.env', value: 'kiwi-Rf3391d' };
const REPLACES: Step = { does: 'replaces', file: 'old/.env', value: 'lemon-Tz4816b' };
const DELETES: Step = { does: 'deletes', file: 'gone/.env', value: 'peach-Vn6027c' };
const FAILS: Step = { does: 'fails to edit', file: 'mail/.env', value: 'grape-Yd9154m' };

/** The password of a command, and one that is too short to be known anywhere else. */
const GIVEN = 'melon-Jc6628w';
const SHORT = 'lamp7';
const commandsWith = (given: string, short: string) => [
  `docker login -u me -p ${given} registry.test && npm test`,
  `mysqladmin -u root password "${short}"`,
];
const COMMANDS = commandsWith(GIVEN, SHORT);

const contentOf = ({ value }: Step) => `${LINE}\nREGION=${ORDINARY}\nMAIL_ROUTE=${value}\n`;
const repeated = (steps: Step[]) =>
  `The region is ${ORDINARY}, the routes are ${[...steps.map(({ value }) => value), GIVEN].join(' and ')}.`;
/** Each tool of Claude Code and OpenCode for one of them, and what Codex does with a patch. */
const WITH_TOOLS = [READS, CREATES, REPLACES, FAILS];
const WITH_PATCHES = [CREATES, DELETES, FAILS];

const tmp = mkdtempSync(join(tmpdir(), 'salidium-file-tools-'));
const userHome = join(tmp, 'home');
const home = join(tmp, 'salidium');
const repo = join(userHome, 'project');
const xdg = join(tmp, 'xdg');
const environment = { XDG_DATA_HOME: xdg, SALIDIUM_EXPLAINER: 'off' };
const before = Object.keys(environment).map((name) => [name, process.env[name]] as const);
let openCode: SyntheticOpenCodeStore;
let daemon: DaemonHandle;

const rows = (list: object[]) => `${list.map((row) => JSON.stringify(row)).join('\n')}\n`;
const timeOf = (n: number) => new Date(T0 + n * 1000).toISOString();

/** A call of Claude Code, and what came of it. */
function claudeCall(step: Step) {
  const { does, value } = step;
  const file_path = join(repo, step.file);
  const content = contentOf(step);
  switch (does) {
    case 'reads':
      return {
        name: 'Read',
        input: { file_path },
        text: content.replace(/^/gm, '     1\t'),
        result: { type: 'text', file: { filePath: file_path, content, numLines: 3, startLine: 1 } },
      };
    case 'fails to edit': {
      const old_string = `${LINE}\nMAIL_ROUTE=`;
      const error = `String to replace not found in file.\nString: ${old_string}`;
      return {
        name: 'Edit',
        input: { file_path, old_string, new_string: `${LINE}\nMAIL_ROUTE=${value}` },
        text: `<tool_use_error>${error}</tool_use_error>`,
        result: `Error: ${error}`,
        error,
      };
    }
    default:
      return {
        name: 'Write',
        input: { file_path, content },
        text: `File ${does === 'creates' ? 'created' : 'updated'} successfully at: ${file_path}`,
        result: {
          type: does === 'creates' ? 'create' : 'update',
          filePath: file_path,
          content,
          // Of a larger file Claude Code writes down no lines.
          structuredPatch: [],
          originalFile: null,
        },
      };
  }
}

function claudeRows(sessionId: string): object[] {
  let n = 0;
  const row = (extra: object) => ({
    cwd: repo,
    sessionId,
    version: '2.1.300',
    userType: 'external',
    entrypoint: 'cli',
    isSidechain: false,
    uuid: `u${++n}`,
    parentUuid: n > 1 ? `u${n - 1}` : null,
    timestamp: timeOf(n),
    ...extra,
  });
  const agent = (content: object) =>
    row({
      type: 'assistant',
      requestId: `r${n}`,
      message: {
        id: `m${n}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5',
        content: [content],
        stop_reason: 'tool_use',
        usage: { input_tokens: 2, output_tokens: 10 },
      },
    });
  return [
    row({ type: 'user', promptId: 'p1', message: { role: 'user', content: 'Set it up' } }),
    ...WITH_TOOLS.flatMap((step) => {
      const { name, input, text: content, result, error } = claudeCall(step);
      const id = `toolu_${n}`;
      const said = { type: 'tool_result', tool_use_id: id, content, is_error: error !== undefined };
      return [
        agent({ type: 'tool_use', id, name, input }),
        row({ type: 'user', message: { role: 'user', content: [said] }, toolUseResult: result }),
      ];
    }),
    ...COMMANDS.flatMap((command) => {
      const id = `toolu_${n}`;
      const said = { type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false };
      return [
        agent({ type: 'tool_use', id, name: 'Bash', input: { command } }),
        row({
          type: 'user',
          message: { role: 'user', content: [said] },
          toolUseResult: { stdout: 'ok', stderr: '', interrupted: false },
        }),
      ];
    }),
    // A record that cannot be read, since nobody can say when it was.
    {
      ...agent({
        type: 'tool_use',
        id: 'toolu_x',
        name: 'Write',
        input: claudeCall(CREATES).input,
      }),
      timestamp: LINE,
    },
    agent({ type: 'text', text: repeated(WITH_TOOLS) }),
  ];
}

const patchOf = (step: Step): string[] => {
  const lines = contentOf(step).trimEnd().split('\n');
  if (step.does === 'deletes') return [`*** Delete File: ${step.file}`];
  if (step.does === 'creates')
    return [`*** Add File: ${step.file}`, ...lines.map((line) => `+${line}`)];
  return [`*** Update File: ${step.file}`, '@@', `-${LINE}`, ...lines.map((line) => `+${line}`)];
};
const patchText = (step: Step) =>
  ['*** Begin Patch', ...patchOf(step), '*** End Patch', ''].join('\n');
const refusalOf = ({ file }: Step) =>
  `apply_patch verification failed: Failed to find expected lines in ${join(repo, file)}:\n${LINE}`;

function codexRows(id: string): object[] {
  let n = 0;
  const row = (type: string, payload: object) => ({ timestamp: timeOf(++n), type, payload });
  return [
    row('session_meta', { id, cwd: repo, cli_version: '0.150.0' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn1' }),
    row('event_msg', { type: 'user_message', message: 'Set it up' }),
    ...WITH_PATCHES.flatMap((step) => {
      const call_id = `call_${n}`;
      const type = step.does === 'creates' ? 'add' : 'delete';
      return [
        row('response_item', {
          type: 'custom_tool_call',
          call_id,
          name: 'apply_patch',
          input: patchText(step),
        }),
        step.does === 'fails to edit'
          ? row('response_item', {
              type: 'custom_tool_call_output',
              call_id,
              output: refusalOf(step),
            })
          : row('event_msg', {
              type: 'patch_apply_end',
              call_id,
              turn_id: 'turn1',
              success: true,
              status: 'completed',
              changes: { [join(repo, step.file)]: { type, content: contentOf(step) } },
            }),
      ];
    }),
    ...COMMANDS.flatMap((cmd) => {
      const call_id = `call_${n}`;
      const call = { name: 'exec_command', arguments: JSON.stringify({ cmd, workdir: repo }) };
      const output = 'Process exited with code 0\nOutput:\nok';
      return [
        row('response_item', { type: 'function_call', call_id, ...call }),
        row('response_item', { type: 'function_call_output', call_id, output }),
      ];
    }),
    {
      ...row('response_item', {
        type: 'custom_tool_call',
        call_id: 'call_x',
        name: 'apply_patch',
        input: patchText(CREATES),
      }),
      timestamp: LINE,
    },
    row('event_msg', { type: 'agent_message', message: repeated(WITH_PATCHES) }),
  ];
}

function tellOpenCode(id: string): void {
  const parts = WITH_TOOLS.map((step, n) => {
    const at = T0 + n * 2000;
    const path = join(repo, step.file);
    const content = contentOf(step);
    if (step.does === 'reads') {
      const lines = content.trimEnd().split('\n');
      return tools.read(
        `call_${n}`,
        at,
        path,
        lines.map((line, i) => `${i + 1}: ${line}`).join('\n'),
      );
    }
    if (step.does === 'fails to edit')
      return tools.failed(
        `call_${n}`,
        at,
        'edit',
        { path, oldString: LINE, newString: content },
        { type: 'error', message: `Could not find oldString in the file: ${LINE}` },
      );
    return tools.write(`call_${n}`, at, path, step.file, content, step.does === 'creates');
  });
  openCode.message(id, 'user', userData('Set it up', T0));
  for (const [n, part] of [
    ...parts,
    ...COMMANDS.map((command, n) => tools.shell(`run_${n}`, T0 + 9000, command, 0, 'ok')),
    { type: 'text' as const, text: repeated(WITH_TOOLS) },
  ].entries())
    openCode.message(id, 'assistant', stepData(T0 + n * 2000, [part], { finish: 'tool-calls' }));
  // One that cannot be read, since no date can hold its time.
  openCode.message(id, 'assistant', stepData(1e300, parts, { finish: 'tool-calls' }));
  openCode.message(id, 'idle', idleData('succeeded', T0 + 60_000));
}

async function hook(provider: string, body: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/hooks/${provider}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
    body,
  });
  return response.text();
}

/** The hooks of a session, and what the daemon answered. */
async function tellByHooks(provider: string, session_id: string): Promise<string> {
  const answers: string[] = [];
  const say = async (hook_event_name: string, more: object) => {
    const body = JSON.stringify({ session_id, cwd: repo, hook_event_name, turn_id: 't1', ...more });
    answers.push(await hook(provider, body));
  };
  await say('SessionStart', { source: 'startup' });
  const isCodex = provider === 'codex';
  const steps = isCodex ? WITH_PATCHES.filter(({ does }) => does !== 'deletes') : WITH_TOOLS;
  for (const [n, step] of steps.entries()) {
    const { name, input, result, error } = claudeCall(step);
    const call = {
      tool_use_id: `c${n}`,
      tool_name: isCodex ? 'apply_patch' : name,
      tool_input: isCodex ? { command: patchText(step) } : input,
    };
    await say('PreToolUse', call);
    if (isCodex)
      await say('PostToolUse', {
        ...call,
        tool_response: error === undefined ? 'Success.' : refusalOf(step),
      });
    else if (error !== undefined) await say('PostToolUseFailure', { ...call, error });
    else await say('PostToolUse', { ...call, tool_response: result });
  }
  for (const [n, command] of COMMANDS.entries()) {
    const call = { tool_use_id: `r${n}`, tool_name: 'Bash', tool_input: { command } };
    await say('PreToolUse', call);
    await say('PermissionRequest', call);
    await say('PostToolUse', { ...call, tool_response: isCodex ? 'ok' : { stdout: 'ok' } });
  }
  await say('UserPromptSubmit', { prompt: repeated(steps) });
  // One that ends in the middle, and one that is none.
  answers.push(await hook(provider, JSON.stringify({ session_id, tool_input: LINE }).slice(0, -4)));
  answers.push(await hook(provider, JSON.stringify(LINE)));
  return answers.join('\n');
}

const claudeId = (n: number) => `4${n}111111-2222-4333-8444-777777777777`;
const codexId = (n: number) => `5${n}111111-2222-4333-8444-777777777777`;
const claudeFile = (id: string) => join(userHome, '.claude', 'projects', '-project', `${id}.jsonl`);
const codexFile = (id: string) =>
  join(userHome, '.codex/sessions/2026/10/02', `rollout-2026-10-02T12-00-00-${id}.jsonl`);
const newOpenCode = () =>
  openCode.session({ directory: repo, title: 'Set it up', timeCreated: T0 });
let imported: string;
let grown: string;
let answers = '';

/** The daemon reads the file of a session on its own, which a busy machine can make slow. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 50 });
const events = (session: string) => daemon.registry.eventsAfter(session, -1, undefined, 1000);

beforeAll(async () => {
  Object.assign(process.env, environment);
  const files = [
    [claudeFile(claudeId(1)), claudeRows(claudeId(1))],
    [claudeFile(claudeId(2)), claudeRows(claudeId(2))],
    [codexFile(codexId(1)), codexRows(codexId(1))],
    [codexFile(codexId(2)), codexRows(codexId(2))],
  ] as const;
  for (const folder of [repo, join(xdg, 'opencode'), ...files.map(([file]) => dirname(file))])
    mkdirSync(folder, { recursive: true });
  openCode = new SyntheticOpenCodeStore(join(xdg, 'opencode', 'opencode.db'));
  imported = newOpenCode();
  tellOpenCode(imported);
  for (const [n, [file, list]] of files.entries())
    writeFileSync(file, rows(n % 2 === 0 ? list : list.slice(0, 1)));
  daemon = await startDaemon({
    home,
    userHome,
    port: 0,
    providers: ['claude-code', 'codex', 'salidium/opencode'] as never,
    gitEnrichment: false,
    historyDays: 36_500,
    logLevel: 'debug',
  });
  for (const [n, [file, list]] of files.entries())
    if (n % 2 === 1) appendFileSync(file, rows(list.slice(1)));
  grown = newOpenCode();
  tellOpenCode(grown);
  answers += await tellByHooks('claude-code', claudeId(3));
  answers += await tellByHooks('codex', codexId(3));
}, 40_000);

afterAll(async () => {
  openCode.close();
  for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

const VALUES = [...[...WITH_TOOLS, DELETES].map(({ value }) => value), GIVEN, SHORT];
/** What of the files and the passwords a text shows. */
const shownIn = (text: string) => [LINE, ...VALUES].filter((one) => text.includes(one));

describe.each([
  ['Claude Code, from a record that was there', () => `claude-code:${claudeId(1)}`],
  ['Claude Code, from a record that grows', () => `claude-code:${claudeId(2)}`],
  ['Claude Code, from its hooks', () => `claude-code:${claudeId(3)}`],
  ['Codex, from a record that was there', () => `codex:${codexId(1)}`],
  ['Codex, from a record that grows', () => `codex:${codexId(2)}`],
  ['Codex, from its hooks', () => `codex:${codexId(3)}`],
  ['OpenCode, from a store that was there', () => `salidium/opencode:${imported}`],
  ['OpenCode, from a store that grows', () => `salidium/opencode:${grown}`],
])('a sensitive file and a password in the tools of %s', (name, idOf) => {
  beforeAll(async () => {
    await until(() => expect(JSON.stringify(events(idOf()))).toContain(`region is ${ORDINARY}`));
  }, 30_000);

  it('teaches which values are hidden, and none of it is in an entry or on the page', () => {
    const stored = events(idOf());
    const isUnread = stored.some(({ kind }) => kind === 'ingest.warning');
    expect(isUnread).toBe(!name.endsWith('hooks'));
    expect(shownIn(JSON.stringify(stored))).toEqual([]);
    expect(JSON.stringify(stored)).toMatch(/the routes are \[SECRET#\d+\] and \[SECRET#\d+\]/);
    const ran = stored.flatMap((event) =>
      event.kind === 'tool.called' && event.input.kind === 'command' ? [event.input.command] : [],
    );
    expect(ran.map((command) => command.replace(/#\d+/, ''))).toEqual(
      commandsWith('[SECRET]', '[SECRET]'),
    );
    const { state } = daemon.registry.snapshot(idOf()) ?? {};
    const page = pageOf(state as RunState, T0 + 100_000, { ends: undefined });
    expect(shownIn(JSON.stringify([state, page]))).toEqual([]);
    expect(page.files.list.map(({ path }) => path).join(' ')).toContain('.env');
  });

  it('is not in the original record of an entry', async () => {
    const shown = await Promise.all(
      events(idOf()).map(async ({ id }) => {
        const response = await fetch(
          `http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(idOf())}/raw/${encodeURIComponent(id)}`,
          { headers: { Authorization: `Bearer ${daemon.token}` } },
        );
        return response.text();
      }),
    );
    expect(shownIn(shown.join('\n'))).toEqual([]);
  });
});

describe('an entry with such a text that cannot be read', () => {
  it('is told without it', () => {
    const session = 'claude-code:file-tools-malformed';
    const entry = {
      id: `${session}#1`,
      sessionId: session,
      ts: LINE,
      source: { provider: 'claude-code', channel: 'transcript' },
      kind: 'tool.called',
      callId: 'c1',
      toolName: 'Write',
      title: 'Write .env',
      input: { kind: 'fileWrite', path: '.env' },
    };
    const wrong = [
      { ...entry, withheld: contentOf(CREATES) },
      { ...entry, id: `${session}#2`, ts: timeOf(1), withheld: [contentOf(CREATES)] },
    ];
    daemon.registry.ingest(session, wrong as unknown as CanonicalEvent[]);
    expect(events(session).map(({ kind }) => kind)).toEqual(['ingest.warning', 'ingest.warning']);
    expect(shownIn(JSON.stringify(events(session)))).toEqual([]);
  });
});

it('leaves nothing of such a file in an answer to a hook or in a file of Salidium', async () => {
  expect(shownIn(answers)).toEqual([]);
  await daemon.stop();
  const files = readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  expect(files.some((file) => file.endsWith('salidium.db'))).toBe(true);
  const showing = files.filter((file) => shownIn(readFileSync(file, 'latin1')).length > 0);
  expect(showing).toEqual([]);
});

describe('failed edits and patch errors teach known values and keep adapter withheld guards', () => {
  const learnedFrom = (eventsList: CanonicalEvent[], probe: string) => {
    const known = new KnownValues();
    const redactor = createRedactor(0, known);
    const inputs = new Map<string, ToolInput>();
    for (const event of eventsList) {
      if (event.kind === 'tool.called') inputs.set(event.callId, event.input);
      redactEvent(event, redactor, {
        inputForCall: (id) => inputs.get(id),
      });
    }
    return redactor.redact(`repeated ${probe}`).text;
  };

  it('learns from Claude Code transcript tool_result errors on sensitive files', () => {
    const secret = 'E8rT2vY5cM9kP3qW';
    const parser = claudeCodeAdapter.createRecordParser({
      sessionId: 'claude-code:err-cc',
      providerSessionId: 'err-cc',
      path: '/made-up/err.jsonl',
      observedAt: timeOf(0),
    });
    const base = {
      cwd: '/work',
      sessionId: 'err-cc',
      version: '2.1.300',
      userType: 'external',
      isSidechain: false,
      timestamp: timeOf(0),
    };
    const evs = [
      ...parser.parseRecord(
        JSON.stringify({
          ...base,
          uuid: 'u1',
          type: 'assistant',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'c1',
                name: 'Edit',
                input: { file_path: '.env', old_string: 'A=1', new_string: 'A=2' },
              },
            ],
          },
        }),
        0,
      ),
      ...parser.parseRecord(
        JSON.stringify({
          ...base,
          uuid: 'u2',
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'c1',
                is_error: true,
                content: `File has been modified; MAIL_ROUTE=${secret}`,
              },
            ],
          },
        }),
        1,
      ),
    ];
    expect(learnedFrom(evs, secret)).not.toContain(secret);
  });

  it('learns from Claude Code PostToolUseFailure errors on sensitive files', () => {
    const secret = 'F4gL8pQ2wX6zB9mN';
    const evs = parseClaudeCodeHookPayload(
      {
        hook_event_name: 'PostToolUseFailure',
        session_id: 'err-cc-hook',
        cwd: '/work',
        tool_use_id: 'c1',
        tool_name: 'Edit',
        tool_input: { file_path: '.env', old_string: 'A=1', new_string: 'A=2' },
        error: `Mismatch; file currently contains MAIL_ROUTE=${secret}`,
      },
      { receivedAt: timeOf(0) },
    );
    expect(learnedFrom(evs, secret)).not.toContain(secret);
  });

  it('learns from OpenCode edit errors on sensitive files', () => {
    const secret = 'Z2xC6vB9nM4kJ7hG';
    const evs = mapMessage(
      {
        sessionId: 'opencode:oc-err',
        observedAt: timeOf(0),
        storePath: '/made-up/opencode.db',
        session: {
          id: 'oc-err',
          directory: '/work',
          title: 'err',
          timeCreated: T0,
          timeUpdated: T0,
        },
      },
      {
        id: 'm2',
        sessionId: 'oc-err',
        seq: 2,
        type: 'assistant',
        timeCreated: T0 + 10,
        timeUpdated: T0 + 20,
        size: 0,
        data: JSON.stringify({
          time: { created: T0 + 10, completed: T0 + 20 },
          finish: 'stop',
          content: [
            {
              type: 'tool',
              id: 't1',
              name: 'edit',
              time: { created: T0 + 10, completed: T0 + 20 },
              state: {
                status: 'error',
                input: { path: '.env', oldString: 'A=1', newString: 'A=2' },
                error: { message: `Could not match; saw MAIL_ROUTE=${secret}` },
              },
            },
          ],
        }),
      },
      {},
    );
    expect(learnedFrom(evs, secret)).not.toContain(secret);
  });

  it('learns from Codex PostToolUse apply_patch failure responses on sensitive files', () => {
    const secret = 'M3pQ7rT9vW2xY6zA';
    const evs = parseCodexHookPayload(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'err-cx-hook',
        cwd: '/work',
        tool_use_id: 'c1',
        tool_name: 'apply_patch',
        tool_input: {
          command: '*** Begin Patch\n*** Update File: .env\n@@\n-A=1\n+A=2\n*** End Patch',
        },
        tool_response: `apply_patch verification failed: Failed to find expected lines in /work/.env:\nMAIL_ROUTE=${secret}`,
      },
      { receivedAt: timeOf(0) },
    );
    expect(learnedFrom(evs, secret)).not.toContain(secret);
  });

  it('learns values that appear only in Claude Code originalFile', () => {
    const secret = 'K7mN3pQ9rT2vW5xZ';
    const parser = claudeCodeAdapter.createRecordParser({
      sessionId: 'claude-code:orig-file',
      providerSessionId: 'orig-file',
      path: '/made-up/orig.jsonl',
      observedAt: timeOf(0),
    });
    const base = {
      cwd: '/work',
      sessionId: 'orig-file',
      version: '2.1.300',
      userType: 'external',
      isSidechain: false,
      timestamp: timeOf(0),
    };
    const evs = [
      ...parser.parseRecord(
        JSON.stringify({
          ...base,
          uuid: 'u1',
          type: 'assistant',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'c1',
                name: 'Write',
                input: { file_path: '/work/.env', content: 'A=2\n' },
              },
            ],
          },
        }),
        0,
      ),
      ...parser.parseRecord(
        JSON.stringify({
          ...base,
          uuid: 'u2',
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }],
          },
          toolUseResult: {
            type: 'update',
            filePath: '/work/.env',
            content: 'A=2\n',
            originalFile: `MAIL_ROUTE=${secret}\n`,
            structuredPatch: [],
          },
        }),
        1,
      ),
    ];
    expect(learnedFrom(evs, secret)).not.toContain(secret);
  });

  it('uses session cwd when Claude Code Read returns a relative path in a sensitive folder', () => {
    const secret = 'P2rT6vX9zB4dF8hJ';
    const parser = claudeCodeAdapter.createRecordParser({
      sessionId: 'claude-code:rel-cwd',
      providerSessionId: 'rel-cwd',
      path: '/made-up/rel.jsonl',
      observedAt: timeOf(0),
    });
    const base = {
      cwd: '/home/anna/.aws',
      sessionId: 'rel-cwd',
      version: '2.1.300',
      userType: 'external',
      isSidechain: false,
      timestamp: timeOf(0),
    };
    const evs = [
      ...parser.parseRecord(
        JSON.stringify({
          ...base,
          uuid: 'u1',
          type: 'assistant',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'config' } }],
          },
        }),
        0,
      ),
      ...parser.parseRecord(
        JSON.stringify({
          ...base,
          uuid: 'u2',
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'c1', content: `1\tMAIL_ROUTE=${secret}` },
            ],
          },
          toolUseResult: {
            type: 'text',
            file: {
              filePath: 'config',
              content: `MAIL_ROUTE=${secret}`,
              numLines: 1,
              startLine: 1,
            },
          },
        }),
        1,
      ),
    ];
    expect(learnedFrom(evs, secret)).not.toContain(secret);
  });

  it('carries withheld on Codex PreToolUse apply_patch hooks for sensitive files', () => {
    const secret = 'Q5sU8wY2aC6eG9iK';
    const evs = parseCodexHookPayload(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'pre-patch',
        cwd: '/work',
        tool_use_id: 'c1',
        tool_name: 'apply_patch',
        tool_input: {
          command: `*** Begin Patch\n*** Add File: .env\n+MAIL_ROUTE=${secret}\n*** End Patch`,
        },
      },
      { receivedAt: timeOf(0) },
    );
    expect(evs[0]?.withheld).toContain(secret);
  });

  it('carries withheld on OpenCode patch tool calls for sensitive files', () => {
    const secret = 'R9tV3xZ7bD1fH5jL';
    const evs = mapMessage(
      {
        sessionId: 'opencode:oc-patch',
        observedAt: timeOf(0),
        storePath: '/made-up/opencode.db',
        session: {
          id: 'oc-patch',
          directory: '/work',
          title: 'patch',
          timeCreated: T0,
          timeUpdated: T0,
        },
      },
      {
        id: 'm1',
        sessionId: 'oc-patch',
        seq: 1,
        type: 'assistant',
        timeCreated: T0 + 10,
        timeUpdated: T0 + 20,
        size: 0,
        data: JSON.stringify({
          time: { created: T0 + 10, completed: T0 + 20 },
          finish: 'stop',
          content: [
            {
              type: 'tool',
              id: 't1',
              name: 'patch',
              time: { created: T0 + 10, completed: T0 + 20 },
              state: {
                status: 'running',
                input: {
                  patchText: `*** Begin Patch\n*** Add File: .env\n+MAIL_ROUTE=${secret}\n*** End Patch`,
                },
              },
            },
          ],
        }),
      },
      {},
    );
    const called = evs.find((e) => e.kind === 'tool.called');
    expect(called?.withheld).toContain(secret);
  });
});
