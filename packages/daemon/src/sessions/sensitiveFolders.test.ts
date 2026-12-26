import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import type { StoredEvent } from '@salidium/protocol';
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
const xdg = join(tmp, 'xdg');
const environment = { XDG_DATA_HOME: xdg, SALIDIUM_EXPLAINER: 'off' };
const before = Object.keys(environment).map((name) => [name, process.env[name]] as const);

type Step =
  | { says: string }
  | { command: string; output: string; folder?: string }
  | { file: string; before: string; after: string }
  | { search: string; found: string }
  /** What a person typed after `!`, which only Claude Code records with what it printed. */
  | { typed: string; output: string };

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
const HIDDEN = /mango-\w+/;
const KEPT_THERE = ['listed-Hh1808k', 'bucket-Ii1909k'];
const KEPT_ELSEWHERE = ['listed-Mm2404k', 'listed-Nn2505k', 'listed-Oo2606k', 'listed-Pp2707k'];

const rows = (list: object[]) => `${list.map((row) => JSON.stringify(row)).join('\n')}\n`;
const timeOf = (n: number) => new Date(T0 + n * 1000).toISOString();

function claudeRows(sessionId: string, cwd: string, steps: Step[]): object[] {
  let n = 0;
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
    row({ type: 'user', promptId: 'p1', message: { role: 'user', content: 'Look at it' } }),
    ...steps.flatMap((step) => {
      if ('says' in step) return [agent({ type: 'text', text: step.says })];
      if ('command' in step)
        return call(
          'Bash',
          { command: step.command },
          step.output,
          { stdout: step.output, stderr: '', interrupted: false },
          step.folder ? { cwd: step.folder } : {},
        );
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

function codexRows(id: string, cwd: string, steps: Step[]): object[] {
  let n = 0;
  const row = (type: string, payload: object) => ({ timestamp: timeOf(++n), type, payload });
  const ran = (cmd: string, output: string, workdir?: string) => {
    const call_id = `call_${n}`;
    return [
      row('response_item', {
        type: 'function_call',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd, ...(workdir ? { workdir } : {}) }),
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
    row('session_meta', { id, cwd, cli_version: '0.150.0' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn1' }),
    row('event_msg', { type: 'user_message', message: 'Look at it' }),
    ...steps.flatMap((step) => {
      if ('says' in step) return [row('event_msg', { type: 'agent_message', message: step.says })];
      if ('command' in step) return ran(step.command, step.output, step.folder);
      if ('search' in step) return ran(`rg -n ${step.search}`, step.found);
      if ('typed' in step) return [];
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
          turn_id: 'turn1',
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
    if ('typed' in step) continue;
    const at = T0 + (n + 1) * 2000;
    const part = (): ToolPart | { type: 'text'; text: string } => {
      if ('says' in step) return { type: 'text', text: step.says };
      if ('command' in step) {
        const shell = tools.shell(`call_${n}`, at, step.command, 0, step.output);
        if (step.folder) Object.assign(shell.state.input as object, { workdir: step.folder });
        return shell;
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
  codexThere: '51111111-2222-4333-8444-777777777777',
  codexElsewhere: '52111111-2222-4333-8444-777777777777',
  openCodeThere: '',
  openCodeElsewhere: '',
};

beforeAll(async () => {
  Object.assign(process.env, environment);
  const write = (path: string, list: object[]) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows(list));
  };
  const claude = (id: string) => join(userHome, '.claude', 'projects', '-made-up', `${id}.jsonl`);
  const codex = (id: string) =>
    join(userHome, '.codex/sessions/2026/10/02', `rollout-2026-10-02T12-00-00-${id}.jsonl`);
  write(claude(ids.claudeThere), claudeRows(ids.claudeThere, aws, THERE));
  write(claude(ids.claudeElsewhere), claudeRows(ids.claudeElsewhere, shop, FROM_ELSEWHERE));
  write(codex(ids.codexThere), codexRows(ids.codexThere, aws, THERE));
  write(codex(ids.codexElsewhere), codexRows(ids.codexElsewhere, shop, FROM_ELSEWHERE));
  for (const folder of [aws, shop, join(xdg, 'opencode')]) mkdirSync(folder, { recursive: true });
  openCode = new SyntheticOpenCodeStore(join(xdg, 'opencode', 'opencode.db'));
  ids.openCodeThere = openCodeSession(aws, THERE);
  ids.openCodeElsewhere = openCodeSession(shop, FROM_ELSEWHERE);
  daemon = await startDaemon({
    home,
    userHome,
    port: 0,
    providers: ['claude-code', 'codex', 'salidium/opencode'] as never,
    gitEnrichment: false,
    historyDays: 36_500,
    logLevel: 'silent',
  });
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

describe.each([
  ['Claude Code, started there', () => `claude-code:${ids.claudeThere}`, KEPT_THERE],
  ['Codex, started there', () => `codex:${ids.codexThere}`, KEPT_THERE],
  ['OpenCode, started there', () => `salidium/opencode:${ids.openCodeThere}`, KEPT_THERE],
  ['Claude Code, from a project', () => `claude-code:${ids.claudeElsewhere}`, KEPT_ELSEWHERE],
  ['Codex, from a project', () => `codex:${ids.codexElsewhere}`, KEPT_ELSEWHERE],
  ['OpenCode, from a project', () => `salidium/opencode:${ids.openCodeElsewhere}`, KEPT_ELSEWHERE],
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
    store.close();
  });

  it('is not in the original record of an entry', async () => {
    const shown: string[] = [];
    for (const { id } of events(idOf())) {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(idOf())}/raw/${encodeURIComponent(id)}`,
        { headers: { Authorization: `Bearer ${daemon.token}` } },
      );
      shown.push(await response.text());
    }
    expect(shown.join('\n')).toContain('The story ends.');
    for (const text of shown) expect(text).not.toMatch(HIDDEN);
  });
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
  const ran = (n: number, command: string, output: string) => {
    const call = { callId: `c${n}`, toolName: 'exec_command' };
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
  const store = new SqliteStore(join(tmp, 'older.db'));
  store.insertEvents([
    entry(0, { kind: 'session.started', cwd: aws }),
    ...ran(1, 'cat config', 'route = mango-Tt3101k'),
    ...ran(3, 'echo "route = mango-Uu3202k" > config', ''),
    ...ran(5, 'ls', 'listed-Vv3303k'),
  ] as unknown as StoredEvent[]);
  store.upsertSession({
    id,
    provider: 'codex',
    providerSessionId: 'older',
    cwd: aws,
    status: 'ended',
    latestSeq: 6,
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
