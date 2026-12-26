import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  idleData,
  SyntheticOpenCodeStore,
  stepData,
  T0,
  type ToolPart,
  tools,
  userData,
} from '@salidium/adapter-opencode/testing';
import type { SessionPage, StoredEvent } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { HistoryCleaning } from './historyCleaning.ts';

/*
 * `config` says only in `~/.aws` that it holds a secret. No value here is one that a rule knows
 * alone, and each stands once, since a value that was hidden before is known from then on.
 */

const tmp = mkdtempSync(join(tmpdir(), 'salidium-folders-'));
const userHome = join(tmp, 'home');
const home = join(tmp, 'salidium');
const aws = join(userHome, '.aws');
const shop = join(userHome, 'shop');
const other = join(userHome, 'other');
const xdg = join(tmp, 'xdg');
const environment = { XDG_DATA_HOME: xdg, SALIDIUM_EXPLAINER: 'off' };
const before = Object.keys(environment).map((name) => [name, process.env[name]] as const);

type Step =
  | { says: string }
  | { command: string; output: string; folder?: string }
  | { file: string; before: string; after: string }
  | { search: string; found: string }
  /** What a person typed after `!`. */
  | { typed: string; output: string }
  /** A tool of another server is given a command, behind a text for which the adapter cuts it off. */
  | { asked: string; output: string }
  /** From there on the session is in this folder, and perhaps goes on with another model. */
  | { goes: string; model?: string };

/** What an agent does that was started in the folder. */
const THERE: Step[] = [
  { command: 'cat config', output: 'route = mango-Aa1101k' },
  { command: 'cat *', output: 'route = mango-Bb1202k' },
  { command: 'grep -r . .', output: './config:route = mango-Cc1303k' },
  { command: 'echo "route = mango-Dd1404k" > config', output: 'it is mango-Dd1404k' },
  { file: 'config', before: 'route = mango-Ee1505k', after: 'route = mango-Ff1606k' },
  { search: 'route', found: 'config:3:route = mango-Gg1707k' },
  { typed: 'cat config', output: 'route = mango-Rr1010k' },
  { typed: 'ls', output: 'config typed-Ss1011k' },
  { command: 'ls -la', output: 'config  listed-Hh1808k' },
  { command: 'aws s3 ls | head -n 20', output: 'bucket-Ii1909k' },
  { says: 'The story ends.' },
];
/** What one does in a project, with a folder for a command alone. */
const FROM_ELSEWHERE: Step[] = [
  { command: 'cat config', output: 'route = mango-Jj2101k', folder: aws },
  { command: 'cd ../.aws && cat config', output: 'route = mango-Kk2202k' },
  { command: 'cd ../.aws && echo "route = mango-Ll2303k" >> config', output: 'mango-Ll2303k' },
  { command: 'cat config', output: 'listed-Mm2404k' },
  { command: 'ls', output: 'listed-Nn2505k', folder: aws },
  { file: 'config', before: 'route = listed-Oo2606k', after: 'route = listed-Pp2707k' },
  { says: 'The story ends.' },
];
/** What one does whose session goes from folder to folder. */
const MOVING: Step[] = [
  { command: 'cat config', output: 'route = listed-Ww3404k' },
  { search: 'route', found: 'config:3:route = listed-Ab3808k' },
  { goes: aws },
  { command: 'cat config', output: 'route = mango-Xx3505k' },
  { goes: shop },
  { command: 'cat config', output: 'route = listed-Ac3909k' },
  { goes: aws },
  { command: 'cat config', output: 'route = mango-Ad4010k' },
  { command: 'echo "route = mango-Ae4111k" > config', output: 'it is mango-Ae4111k' },
  { file: 'config', before: 'route = mango-Af4212k', after: 'route = mango-Ag4313k' },
  { search: 'route', found: 'config:3:route = mango-Yy3606k' },
  { typed: 'cat config', output: 'route = mango-Zz3707k' },
  { typed: 'echo "route = mango-Aj4616k" > config', output: 'it is mango-Aj4616k' },
  { typed: "cat > config <<'E'\nroute = mango-An5020k\nE", output: '' },
  { asked: 'cat config', output: 'route = mango-Ai4515k' },
  { command: 'ls', output: 'config  listed-Ah4414k' },
  { goes: shop },
  { typed: 'cat config', output: 'route = listed-Al4818k' },
  { command: 'cat config', output: 'route = listed-Am4919k' },
  { says: 'The story ends.' },
];
/** What a person looks up elsewhere, while the work goes on in the project. */
const VISITING: Step[] = [
  { goes: other },
  { typed: 'ls', output: 'b.txt' },
  { goes: aws },
  { typed: 'cat config', output: 'by the mango-lane' },
  { goes: other, model: 'gpt-5.7' },
  { typed: 'cat config', output: 'route = listed-Ap5222k' },
  { goes: shop },
  { file: join(shop, 'src/a.ts'), before: 'a', after: 'b' },
  { says: 'The story ends.' },
];
const givenTo = (command: string) => ({ note: 'x'.repeat(400), command });
const HIDDEN = /mango-\w+/;
const KEPT_THERE = ['listed-Hh1808k', 'bucket-Ii1909k'];
const KEPT_ELSEWHERE = ['listed-Mm2404k', 'listed-Nn2505k', 'listed-Oo2606k', 'listed-Pp2707k'];
const KEPT_MOVING = ['Ww3404k', 'Ab3808k', 'Ac3909k', 'Ah4414k', 'Am4919k'].map(
  (one) => `listed-${one}`,
);

const rows = (list: object[]) => `${list.map((row) => JSON.stringify(row)).join('\n')}\n`;
const timeOf = (n: number) => new Date(T0 + n * 1000).toISOString();

function claudeRows(sessionId: string, began: string, steps: Step[], from = 0): object[] {
  let n = from;
  let cwd = began;
  const row = (extra: object) => ({
    cwd,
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
  const agent = (content: object, more = {}) =>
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
      ...more,
    });
  const call = (name: string, input: object, content: string, toolUseResult: object, more = {}) => {
    const id = `toolu_${n}`;
    const result = { type: 'tool_result', tool_use_id: id, content, is_error: false };
    return [
      agent({ type: 'tool_use', id, name, input }, more),
      row({ type: 'user', message: { role: 'user', content: [result] }, toolUseResult, ...more }),
    ];
  };
  return [
    ...(from > 0
      ? []
      : [row({ type: 'user', promptId: 'p1', message: { role: 'user', content: 'Look at it' } })]),
    ...steps.flatMap((step) => {
      if ('goes' in step) {
        cwd = step.goes;
        return [];
      }
      if ('says' in step) return [agent({ type: 'text', text: step.says })];
      if ('command' in step)
        return call(
          'Bash',
          { command: step.command },
          step.output,
          { stdout: step.output, stderr: '', interrupted: false },
          step.folder ? { cwd: step.folder } : {},
        );
      if ('asked' in step)
        return call('mcp__shell__run', givenTo(step.asked), step.output, [
          { type: 'text', text: step.output },
        ]);
      if ('typed' in step)
        return [
          `<bash-input>${step.typed}</bash-input>`,
          `<bash-stdout>${step.output}</bash-stdout><bash-stderr></bash-stderr>`,
        ].map((content) => row({ type: 'user', message: { role: 'user', content } }));
      if ('search' in step)
        return call('Grep', { pattern: step.search, output_mode: 'content' }, step.found, {
          mode: 'content',
          numFiles: 1,
          content: step.found,
        });
      const { file: file_path, before, after } = step;
      const hunk = {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [`-${before}`, `+${after}`],
      };
      return call(
        'Edit',
        { file_path, old_string: before, new_string: after },
        `The file ${file_path} has been updated.`,
        { filePath: file_path, structuredPatch: [hunk], originalFile: before },
      );
    }),
  ];
}

/** From 0.151 on a typed command has a record of its own before the message about it. */
function codexRows(id: string, cwd: string, steps: Step[], version = '0.150.0'): object[] {
  let n = 0;
  let turn = 1;
  let folder = cwd;
  let model = 'gpt-5.6';
  const row = (type: string, payload: object) => ({ timestamp: timeOf(++n), type, payload });
  const ran = (cmd: string, output: string, workdir?: string) =>
    called('exec_command', { cmd, ...(workdir ? { workdir } : {}) }, output);
  const called = (name: string, args: object, output: string) => {
    const call_id = `call_${n}`;
    return [
      row('response_item', {
        type: 'function_call',
        name,
        arguments: JSON.stringify(args),
        call_id,
      }),
      row('response_item', {
        type: 'function_call_output',
        call_id,
        output: `Chunk ID: 0ee593\nWall time: 0.0123 seconds\nProcess exited with code 0\nOriginal token count: 13\nOutput:\n${output}`,
      }),
    ];
  };
  return [
    row('session_meta', { id, cwd, cli_version: version }),
    row('event_msg', { type: 'task_started', turn_id: 'turn1' }),
    row('turn_context', { cwd, turn_id: 'turn1', model: 'gpt-5.6' }),
    row('event_msg', { type: 'user_message', message: 'Look at it' }),
    ...steps.flatMap((step) => {
      if ('goes' in step) {
        folder = step.goes;
        model = step.model ?? model;
        return [
          row('event_msg', { type: 'task_started', turn_id: `turn${++turn}` }),
          row('turn_context', { cwd: folder, turn_id: `turn${turn}`, model }),
        ];
      }
      if ('says' in step) return [row('event_msg', { type: 'agent_message', message: step.says })];
      if ('command' in step) return ran(step.command, step.output, step.folder);
      if ('search' in step) return ran(`rg -n ${step.search}`, step.found);
      if ('typed' in step) {
        const { typed, output } = step;
        const text = `<user_shell_command>\n<command>\n${typed}\n</command>\n<result>\nExit code: 0\nOutput:\n${output}\n</result>\n</user_shell_command>`;
        const content = [{ type: 'input_text', text }];
        const item = {
          ...{ type: 'CommandExecution', id: `typed_${n}`, source: 'user_shell' },
          ...{ command: ['/bin/zsh', '-lc', typed], cwd: `file://${folder}` },
          ...{ status: 'completed', exit_code: 0, aggregated_output: output },
        };
        return [
          ...(version === '0.150.0'
            ? []
            : [row('event_msg', { type: 'item_completed', turn_id: `turn${turn}`, item })]),
          row('response_item', { type: 'message', role: 'user', content }),
        ];
      }
      if ('asked' in step) return called('mcp__shell__run', givenTo(step.asked), step.output);
      const call_id = `call_${n}`;
      const lines = `-${step.before}\n+${step.after}`;
      return [
        row('response_item', {
          type: 'custom_tool_call',
          status: 'completed',
          call_id,
          name: 'apply_patch',
          input: `*** Begin Patch\n*** Update File: ${step.file}\n@@\n${lines}\n*** End Patch`,
        }),
        row('event_msg', {
          type: 'patch_apply_end',
          call_id,
          turn_id: `turn${turn}`,
          stdout: '',
          stderr: '',
          success: true,
          status: 'completed',
          changes: {
            [step.file]: { type: 'update', unified_diff: `@@ -1 +1 @@\n${lines}` },
          },
        }),
      ];
    }),
  ];
}

let openCode: SyntheticOpenCodeStore;
function openCodeSession(directory: string, steps: Step[]): string {
  const id = openCode.session({ directory, title: 'Look at it', timeCreated: T0 });
  openCode.message(id, 'user', userData('Look at it', T0));
  for (const [n, step] of steps.entries()) {
    const at = T0 + (n + 1) * 2000;
    if ('typed' in step) {
      openCode.message(id, 'shell', {
        time: { created: at, completed: at + 500 },
        command: step.typed,
        status: 'completed',
        exit: 0,
        output: { output: step.output, cursor: 0, size: 0, truncated: false },
      });
      continue;
    }
    if ('goes' in step) {
      const data = { location: { directory: step.goes }, time: { created: at } };
      openCode.message(id, 'location-switched', data);
      continue;
    }
    const part = (): ToolPart | { type: 'text'; text: string } => {
      if ('says' in step) return { type: 'text', text: step.says };
      if ('command' in step) {
        const shell = tools.shell(`call_${n}`, at, step.command, 0, step.output);
        if (step.folder) Object.assign(shell.state.input as object, { workdir: step.folder });
        return shell;
      }
      if ('asked' in step) {
        const asked = tools.shell(`call_${n}`, at, '', 0, step.output);
        Object.assign(asked, { name: 'shell_run' });
        Object.assign(asked.state, { input: givenTo(step.asked), metadata: {} });
        return asked;
      }
      if ('search' in step) {
        const grep = tools.shell(`call_${n}`, at, '', 0, `Found 1 matches\n${step.found}`);
        Object.assign(grep, { name: 'grep' });
        Object.assign(grep.state, { input: { pattern: step.search }, metadata: { matches: 1 } });
        return grep;
      }
      const edit = tools.edit(`call_${n}`, at, step.file, step.file);
      const patch = `--- ${step.file}\n+++ ${step.file}\n@@ -1,1 +1,1 @@\n-${step.before}\n+${step.after}\n`;
      Object.assign(edit.state, {
        input: { path: step.file, oldString: step.before, newString: step.after },
        metadata: {
          files: [{ file: step.file, patch, status: 'modified', additions: 1, deletions: 1 }],
          truncated: false,
        },
      });
      return edit;
    };
    openCode.message(id, 'assistant', stepData(at, [part()], { finish: 'tool-calls' }));
  }
  openCode.message(id, 'idle', idleData('succeeded', T0 + 60_000));
  return id;
}

let daemon: DaemonHandle;
const ids = {
  claudeThere: '41111111-2222-4333-8444-777777777777',
  claudeElsewhere: '42111111-2222-4333-8444-777777777777',
  claudeMoving: '43111111-2222-4333-8444-777777777777',
  claudeLive: '44111111-2222-4333-8444-777777777777',
  codexThere: '51111111-2222-4333-8444-777777777777',
  codexElsewhere: '52111111-2222-4333-8444-777777777777',
  codexMoving: '53111111-2222-4333-8444-777777777777',
  codexLive: '54111111-2222-4333-8444-777777777777',
  claudeVisiting: '45111111-2222-4333-8444-777777777777',
  codexVisiting: '55111111-2222-4333-8444-777777777777',
  codexVisitingItems: '56111111-2222-4333-8444-777777777777',
  openCodeThere: '',
  openCodeElsewhere: '',
  openCodeMoving: '',
  openCodeVisiting: '',
};
const claude = (id: string) => join(userHome, '.claude', 'projects', '-made-up', `${id}.jsonl`);
const codex = (id: string) =>
  join(userHome, '.codex/sessions/2026/10/02', `rollout-2026-10-02T12-00-00-${id}.jsonl`);
const start = () =>
  startDaemon({
    home,
    userHome,
    port: 0,
    providers: ['claude-code', 'codex', 'salidium/opencode'] as never,
    gitEnrichment: false,
    historyDays: 36_500,
    logLevel: 'silent',
  });

beforeAll(async () => {
  Object.assign(process.env, environment);
  const write = (path: string, list: object[]) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows(list));
  };
  write(claude(ids.claudeThere), claudeRows(ids.claudeThere, aws, THERE));
  write(claude(ids.claudeElsewhere), claudeRows(ids.claudeElsewhere, shop, FROM_ELSEWHERE));
  write(claude(ids.claudeMoving), claudeRows(ids.claudeMoving, shop, MOVING));
  write(codex(ids.codexMoving), codexRows(ids.codexMoving, shop, MOVING));
  write(codex(ids.codexThere), codexRows(ids.codexThere, aws, THERE));
  write(codex(ids.codexElsewhere), codexRows(ids.codexElsewhere, shop, FROM_ELSEWHERE));
  write(claude(ids.claudeVisiting), claudeRows(ids.claudeVisiting, shop, VISITING));
  write(codex(ids.codexVisiting), codexRows(ids.codexVisiting, shop, VISITING));
  const { codexVisitingItems } = ids;
  write(codex(codexVisitingItems), codexRows(codexVisitingItems, shop, VISITING, '0.151.0'));
  for (const folder of [aws, shop, other, join(xdg, 'opencode')])
    mkdirSync(folder, { recursive: true });
  openCode = new SyntheticOpenCodeStore(join(xdg, 'opencode', 'opencode.db'));
  ids.openCodeThere = openCodeSession(aws, THERE);
  ids.openCodeElsewhere = openCodeSession(shop, FROM_ELSEWHERE);
  ids.openCodeMoving = openCodeSession(shop, MOVING);
  ids.openCodeVisiting = openCodeSession(shop, VISITING);
  daemon = await start();
}, 30_000);

afterAll(async () => {
  await daemon.stop();
  openCode.close();
  for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** The daemon reads the file of a session on its own, which a busy machine can make slow. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 50 });
const events = (session: string) => daemon.registry.eventsAfter(session, -1, undefined, 1000);
const told = (session: string) => JSON.stringify(events(session));
const fetched = async (path: string): Promise<unknown> => {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/${path}`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  return response.json();
};
/** The original record of each entry, as the page asks for it. */
async function originals(session: string): Promise<string[]> {
  const shown: string[] = [];
  for (const { id } of events(session))
    shown.push(
      JSON.stringify(await fetched(`${encodeURIComponent(session)}/raw/${encodeURIComponent(id)}`)),
    );
  return shown;
}

it.each([
  ['Claude Code', () => `claude-code:${ids.claudeVisiting}`],
  ['Codex', () => `codex:${ids.codexVisiting}`],
  ['Codex with items', () => `codex:${ids.codexVisitingItems}`],
  ['OpenCode', () => `salidium/opencode:${ids.openCodeVisiting}`],
])('a command that a person types elsewhere moves no session of %s', async (_, idOf) => {
  await until(() => expect(told(idOf())).toContain('The story ends.'));
  const { cwd, project, files } = (await fetched(
    `${encodeURIComponent(idOf())}/page`,
  )) as SessionPage;
  expect([cwd, project, files.list.map(({ path }) => path)]).toEqual([shop, 'shop', ['src/a.ts']]);
});

describe.each([
  ['Claude Code, started there', () => `claude-code:${ids.claudeThere}`, KEPT_THERE],
  ['Codex, started there', () => `codex:${ids.codexThere}`, KEPT_THERE],
  ['OpenCode, started there', () => `salidium/opencode:${ids.openCodeThere}`, KEPT_THERE],
  ['Claude Code, from a project', () => `claude-code:${ids.claudeElsewhere}`, KEPT_ELSEWHERE],
  ['Codex, from a project', () => `codex:${ids.codexElsewhere}`, KEPT_ELSEWHERE],
  ['OpenCode, from a project', () => `salidium/opencode:${ids.openCodeElsewhere}`, KEPT_ELSEWHERE],
  ['Claude Code, going there', () => `claude-code:${ids.claudeMoving}`, KEPT_MOVING],
  ['Codex, going there', () => `codex:${ids.codexMoving}`, KEPT_MOVING],
  ['OpenCode, going there', () => `salidium/opencode:${ids.openCodeMoving}`, KEPT_MOVING],
  ['Claude Code, visiting it', () => `claude-code:${ids.claudeVisiting}`, []],
  ['Codex, visiting it', () => `codex:${ids.codexVisiting}`, []],
  ['Codex with items, visiting it', () => `codex:${ids.codexVisitingItems}`, []],
  ['OpenCode, visiting it', () => `salidium/opencode:${ids.openCodeVisiting}`, []],
])('a file that only its folder makes sensitive, in %s', (_, idOf, kept) => {
  beforeAll(async () => {
    await until(() => expect(told(idOf())).toContain('The story ends.'));
  }, 30_000);

  it('is in no entry, and what else the folder shows stays', () => {
    for (const event of events(idOf())) expect(JSON.stringify(event)).not.toMatch(HIDDEN);
    for (const text of kept) expect(told(idOf())).toContain(text);
  });

  it('is in no state, no row of the list and no word of the search', async () => {
    expect(JSON.stringify(daemon.registry.snapshot(idOf()))).not.toMatch(HIDDEN);
    const store = new DatabaseSync(join(home, 'salidium.db'), { readOnly: true });
    const words = () =>
      JSON.stringify(store.prepare('SELECT * FROM session_words WHERE session_id = ?').all(idOf()));
    await until(() => expect(words()).toContain('Look at it'));
    expect(words()).not.toMatch(HIDDEN);
    for (const text of kept.filter((one) => /-(?:Ac|Ww)/.test(one)))
      expect(words()).toContain(text);
    store.close();
  });

  it('is not in the original record of an entry', async () => {
    const shown = await originals(idOf());
    expect(shown.join('\n')).toContain('The story ends.');
    for (const text of shown) expect(text).not.toMatch(HIDDEN);
  });
});

describe('and while the session goes on', () => {
  const hook = async (provider: string, payload: object) => {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/hooks/${provider}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(response.ok).toBe(true);
  };
  const isHidden = async (session: string) => {
    expect(told(session)).not.toMatch(HIDDEN);
    expect(JSON.stringify(daemon.registry.snapshot(session))).not.toMatch(HIDDEN);
    expect((await originals(session)).join('\n')).not.toMatch(HIDDEN);
  };

  it('is in nothing that the hooks of Claude Code tell, also after a new start', async () => {
    const [id, session] = [ids.claudeLive, `claude-code:${ids.claudeLive}`];
    const tell = (cwd: string, name: string, more: object) =>
      hook('claude-code', {
        session_id: id,
        transcript_path: claude(id),
        prompt_id: 'p1',
        hook_event_name: name,
        cwd,
        ...more,
      });
    const bash = async (n: number, command: string, stdout: string, after = aws) => {
      const call = { tool_name: 'Bash', tool_input: { command }, tool_use_id: `toolu_h${n}` };
      await tell(aws, 'PreToolUse', call);
      await tell(aws, 'PermissionRequest', { ...call, tool_use_id: undefined });
      await tell(after, 'PostToolUse', { ...call, tool_response: { stdout, stderr: '' } });
    };
    const ask = async (n: number, text: string) => {
      const tool_input = givenTo('cat config');
      const call = { tool_name: 'mcp__shell__run', tool_input, tool_use_id: `toolu_h${n}` };
      await tell(aws, 'PreToolUse', call);
      await tell(aws, 'PostToolUse', { ...call, tool_response: [{ type: 'text', text }] });
    };
    const grep = async (n: number, content: string) => {
      const tool_input = { pattern: 'route', output_mode: 'content' };
      const call = { tool_name: 'Grep', tool_input, tool_use_id: `toolu_h${n}` };
      await tell(aws, 'PreToolUse', call);
      await tell(aws, 'PostToolUse', { ...call, tool_response: { mode: 'content', content } });
    };
    writeFileSync(
      claude(id),
      rows(claudeRows(id, shop, [{ command: 'cat config', output: 'route = listed-Ba5001k' }])),
    );
    await tell(shop, 'SessionStart', { source: 'startup' });
    await bash(1, 'cat config', 'route = mango-Bb5102k');
    await bash(2, 'cat config; cd ~/shop', 'route = mango-Bc5203k', shop);
    await bash(3, 'echo "route = mango-Bd5304k" > config', '');
    await grep(4, 'config:3:route = mango-Be5405k');
    await ask(7, 'route = mango-Bj5910k');
    await until(() => expect(told(session)).toContain('listed-Ba5001k'));
    await daemon.stop();
    daemon = await start();
    await bash(5, 'cat config', 'route = mango-Bf5506k');
    await grep(6, 'config:3:route = mango-Bg5607k');
    const more: Step[] = [
      { search: 'route', found: 'config:3:route = mango-Bh5708k' },
      { typed: 'cat config', output: 'route = mango-Bi5809k' },
      { says: 'The story ends.' },
    ];
    appendFileSync(claude(id), rows(claudeRows(id, aws, more, 50)));
    await until(() => expect(told(session)).toContain('The story ends.'));
    await isHidden(session);
  }, 60_000);

  it('is in nothing that the hooks of Codex tell, where only the call names the folder', async () => {
    const [id, session] = [ids.codexLive, `codex:${ids.codexLive}`];
    const steps = [
      { command: 'cat config', output: 'route = mango-Ca6101k', folder: aws },
      { command: 'echo "route = mango-Cb6202k" > config', output: '', folder: '../.aws' },
      { command: 'ls', output: 'config  listed-Cc6303k', folder: aws },
      { command: 'cat config', output: 'route = listed-Cd6404k' },
    ];
    const list = codexRows(id, shop, [...steps, { says: 'The story ends.' }]);
    const tell = (name: string, more: object) =>
      hook('codex', {
        session_id: id,
        transcript_path: codex(id),
        cwd: shop,
        turn_id: 'turn1',
        hook_event_name: name,
        ...more,
      });
    const write = (count: number) => appendFileSync(codex(id), rows(list.splice(0, count)));
    write(4);
    await tell('SessionStart', { source: 'startup' });
    for (const { command, output } of steps) {
      const [{ payload }] = list as [{ payload: { call_id: string } }];
      const call = { tool_name: 'Bash', tool_input: { command }, tool_use_id: payload.call_id };
      // Codex writes the call into its record first, and its result after the hooks have run.
      write(1);
      await tell('PreToolUse', call);
      await tell('PermissionRequest', { ...call, tool_use_id: undefined });
      await tell('PostToolUse', { ...call, tool_response: output });
      write(1);
    }
    write(1);
    await until(() => expect(told(session)).toContain('The story ends.'));
    await isHidden(session);
    const byHooks = events(session).filter(({ source }) => source.channel === 'hook');
    for (const text of ['listed-Cc6303k', 'listed-Cd6404k'])
      expect(JSON.stringify(byHooks)).toContain(text);
  }, 30_000);
});

it('is taken out of a session that an older version stored', async () => {
  const id = 'codex:older';
  const entry = (n: number, more: object) => ({
    id: `${id}#${n}`,
    seq: n,
    sessionId: id,
    provider: 'codex',
    ts: timeOf(n),
    tsSource: 'provider',
    source: { provider: 'codex', channel: 'rollout' },
    ...more,
  });
  const ran = (n: number, command: string, output: string, more = {}) => {
    const call = { callId: `c${n}`, toolName: 'exec_command', ...more };
    const exit = { observation: 'explicit', code: 0 };
    const result = {
      kind: 'command',
      exit,
      outputExcerpt: output,
      outputChars: output.length,
      truncated: false,
    };
    return [
      entry(n, {
        ...call,
        kind: 'tool.called',
        title: 'Run it',
        input: { kind: 'command', command },
      }),
      entry(n + 1, { ...call, kind: 'tool.completed', result, isError: false }),
    ];
  };
  // The step around a command shows what that printed, and can be told before it.
  const cell = { callId: 'c7', toolName: 'exec' };
  const around = [
    entry(7, {
      ...cell,
      kind: 'tool.called',
      title: 'Code cell',
      input: { kind: 'other', summary: 'text(await run(pick()))' },
    }),
    entry(8, {
      ...cell,
      kind: 'tool.completed',
      result: { kind: 'generic', excerpt: 'route = mango-Ao5121k' },
      isError: false,
    }),
  ];
  const store = new SqliteStore(join(tmp, 'older.db'));
  store.insertEvents([
    entry(0, { kind: 'session.started', cwd: aws }),
    ...ran(1, 'cat config', 'route = mango-Tt3101k'),
    ...ran(3, 'echo "route = mango-Uu3202k" > config', ''),
    ...ran(5, 'ls', 'listed-Vv3303k'),
    ...around,
    ...ran(9, 'cat config', 'route = mango-Ak4717k', { parentCallId: 'c7' }),
  ] as unknown as StoredEvent[]);
  store.upsertSession({
    id,
    provider: 'codex',
    providerSessionId: 'older',
    cwd: aws,
    status: 'ended',
    latestSeq: 10,
    counts: {},
  } as never);
  const cleaning = new HistoryCleaning({
    store,
    log: createLogger({ level: 'silent' } as never),
    isPaused: () => false,
    isQuiet: () => true,
    release: () => true,
  });
  cleaning.start();
  await cleaning.settled();
  const text = JSON.stringify(store.eventsAfter(id, -1));
  store.close();
  expect(text).not.toMatch(HIDDEN);
  expect(text).toContain('listed-Vv3303k');
});
