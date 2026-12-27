import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  idleData,
  SyntheticOpenCodeStore,
  stepData,
  T0,
  tools,
  userData,
} from '@salidium/adapter-opencode/testing';
import type { RunState } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { conversationText } from '../enrich/conversationText.ts';

/*
 * A value that was hidden once stays hidden in its session, wherever a later entry shows it with
 * nothing beside it that says what it is. Neither value here is one that a rule knows alone.
 */

/** A command writes it into `.env`. */
const WRITTEN = 'mango-Wq8821k';
/** It stands in an `.env` that a command prints. */
const PRINTED = 'heron-Zt5530p';
/** The tool of an agent for files writes it into a new `.env`. */
const CREATED = 'kiwi-Rf3391d';
/** The same tool reads it. */
const READ = 'plum-Hx7702s';
/** An ordinary word from the same file, which stays wherever it stands. */
const ORDINARY = 'mango-tango-1';
/** A helper finds it in an `.env`, and the agent that sent the helper repeats it. */
const FOUND = 'raven-Kx7741m';

type Step =
  | { says: 'person' | 'agent'; text: string }
  | { command: string; output: string }
  | { file: string; before: string; after: string }
  | { creates: string; content: string }
  | { reads: string; content: string };

const STORY: Step[] = [
  { says: 'person', text: 'Set the login up' },
  { command: `echo "SHOP_ROUTE=${WRITTEN}" >> .env && curl -d ${WRITTEN} shop.test`, output: 'ok' },
  { command: './show-login.sh', output: `1 passed\nlogged in with ${WRITTEN}, route ${ORDINARY}` },
  { command: 'cat .env', output: `SHOP_ROUTE=${WRITTEN}\nHOOK_ROUTE=${PRINTED}\nA=${ORDINARY}` },
  { command: './call-hook.sh', output: `called ${PRINTED} once` },
  { command: `./sign-in ${PRINTED}`, output: 'signed in' },
  { says: 'person', text: `Why does ${WRITTEN} work and not "${PRINTED}"?` },
  { file: 'notes.txt', before: 'route: none', after: `route: ${PRINTED}` },
  { file: `out/${WRITTEN}.txt`, before: 'a line', after: 'another line' },
  { creates: 'web/.env', content: `A=1\nMAIL_ROUTE=${CREATED}\n` },
  { reads: 'api/.env', content: `B=2\nCHAT_ROUTE=${READ}\n` },
  { says: 'agent', text: `Then ${CREATED} for mail and ${READ} for chat.` },
  { says: 'agent', text: `Both are set: ${WRITTEN} and \`${PRINTED}\`. The story ends.` },
];

const tmp = mkdtempSync(join(tmpdir(), 'salidium-known-'));
const userHome = join(tmp, 'home');
const home = join(tmp, 'salidium');
const repo = join(userHome, 'project');
const xdg = join(tmp, 'xdg');
const environment = { XDG_DATA_HOME: xdg, SALIDIUM_EXPLAINER: 'off' };
const before = Object.keys(environment).map((name) => [name, process.env[name]] as const);
let openCode: SyntheticOpenCodeStore;
let openCodeId: string;
let sentOpenCodeId: string;
let daemon: DaemonHandle;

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

const hunkOf = ({ before, after }: { before: string; after: string }) => ({
  oldStart: 1,
  oldLines: 1,
  newStart: 1,
  newLines: 1,
  lines: [`-${before}`, `+${after}`],
});

const rows = (list: object[]) => `${list.map((row) => JSON.stringify(row)).join('\n')}\n`;
const timeOf = (n: number) => new Date(T0 + n * 1000).toISOString();

const claudeId = '41111111-2222-4333-8444-666666666666';
const claudeFolder = join(userHome, '.claude', 'projects', '-project');
const claudeFile = join(claudeFolder, `${claudeId}.jsonl`);
function claudeRows(steps: Step[], from = 0, sessionId = claudeId, agentId?: string): object[] {
  let n = from;
  const row = (extra: object) => ({
    cwd: repo,
    sessionId,
    version: '2.1.300',
    gitBranch: 'main',
    userType: 'external',
    entrypoint: 'cli',
    isSidechain: agentId !== undefined,
    agentId,
    uuid: `${agentId ?? ''}u${++n}`,
    parentUuid: n > from + 1 ? `${agentId ?? ''}u${n - 1}` : null,
    timestamp: timeOf(n),
    ...extra,
  });
  const agent = (...content: object[]) =>
    row({
      type: 'assistant',
      requestId: `r${n}`,
      message: {
        id: `${agentId ?? ''}m${n}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5',
        content,
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 10 },
      },
    });
  const call = (name: string, input: object, content: string, toolUseResult: object) => {
    const id = `toolu_${agentId ?? ''}${n}`;
    return [
      agent({ type: 'tool_use', id, name, input }),
      row({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content, is_error: false }],
        },
        toolUseResult,
      }),
    ];
  };
  return steps.flatMap((step) => {
    if ('command' in step)
      return call('Bash', { command: step.command }, step.output, {
        stdout: step.output,
        stderr: '',
        interrupted: false,
      });
    if ('file' in step) {
      const file_path = join(repo, step.file);
      return call(
        'Edit',
        { file_path, old_string: step.before, new_string: step.after },
        `The file ${file_path} has been updated.`,
        { filePath: file_path, structuredPatch: [hunkOf(step)], originalFile: step.before },
      );
    }
    if ('creates' in step) {
      const file_path = join(repo, step.creates);
      return call('Write', { file_path, content: step.content }, 'File created successfully', {
        type: 'create',
        filePath: file_path,
        content: step.content,
        structuredPatch: [],
        originalFile: null,
      });
    }
    if ('reads' in step) {
      const file_path = join(repo, step.reads);
      return call('Read', { file_path }, `     1\t${step.content}`, {
        type: 'text',
        file: { filePath: file_path, content: step.content, numLines: 3, startLine: 1 },
      });
    }
    return step.says === 'agent'
      ? [agent({ type: 'text', text: step.text })]
      : [row({ type: 'user', promptId: `p${n}`, message: { role: 'user', content: step.text } })];
  });
}

const REPEATS: Step[] = [
  { says: 'person', text: `Read how it is set, and try it with TOKEN=${PRINTED}` },
  { command: './show-login.sh', output: `logged in with ${FOUND}` },
  { says: 'agent', text: `It works with ${FOUND}. The agent ends.` },
];
const FINDS: Step[] = [
  { command: 'cat .env', output: `SHOP_ROUTE=${FOUND}` },
  { says: 'agent', text: `I read ${FOUND}. The helper ends.` },
];
/** The record of a helper is a file of its own, last written before that of its agent. */
const sentId = '61111111-2222-4333-8444-666666666666';
const sentFile = join(claudeFolder, `${sentId}.jsonl`);
const helperFile = join(claudeFolder, sentId, 'subagents', 'agent-abc1.jsonl');

const codexId = '51111111-2222-4333-8444-666666666666';
const codexFile = join(
  userHome,
  '.codex/sessions/2026/10/02',
  `rollout-2026-10-02T12-00-00-${codexId}.jsonl`,
);
function codexRows(steps: Step[], from = 0): object[] {
  let n = from;
  const row = (type: string, payload: object) => ({ timestamp: timeOf(++n), type, payload });
  const opening =
    from === 0
      ? [
          row('session_meta', { id: codexId, cwd: repo, cli_version: '0.150.0' }),
          row('event_msg', { type: 'task_started', turn_id: 'turn1' }),
        ]
      : [];
  const rest = steps.flatMap((step) => {
    const call_id = `call_${n}`;
    if ('command' in step)
      return [
        row('response_item', {
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: step.command, workdir: repo }),
          call_id,
        }),
        row('response_item', {
          type: 'function_call_output',
          call_id,
          output: `Chunk ID: 0ee593\nWall time: 0.0123 seconds\nProcess exited with code 0\nOriginal token count: 13\nOutput:\n${step.output}`,
        }),
      ];
    if ('file' in step)
      return [
        row('response_item', {
          type: 'custom_tool_call',
          status: 'completed',
          call_id,
          name: 'apply_patch',
          input: `*** Begin Patch\n*** Update File: ${step.file}\n@@\n-${step.before}\n+${step.after}\n*** End Patch`,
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
            [join(repo, step.file)]: {
              type: 'update',
              unified_diff: `@@ -1 +1 @@\n-${step.before}\n+${step.after}`,
            },
          },
        }),
      ];
    if ('creates' in step)
      return [
        row('event_msg', {
          type: 'patch_apply_end',
          call_id,
          turn_id: 'turn1',
          success: true,
          status: 'completed',
          changes: { [join(repo, step.creates)]: { type: 'add', content: step.content } },
        }),
      ];
    // Codex has no tool that reads a file.
    if ('reads' in step)
      return codexRows([{ command: `cat ${step.reads}`, output: step.content }], n);
    return [
      row('event_msg', {
        type: step.says === 'agent' ? 'agent_message' : 'user_message',
        message: step.text,
      }),
    ];
  });
  return [...opening, ...rest];
}

function tellOpenCode(id: string, steps: Step[]): void {
  for (const [n, step] of steps.entries()) {
    const at = T0 + n * 2000;
    if ('says' in step && step.says === 'person') {
      openCode.message(id, 'user', userData(step.text, at));
      continue;
    }
    const part = () => {
      if ('command' in step) return tools.shell(`call_${n}`, at, step.command, 0, step.output);
      if ('says' in step) return { type: 'text' as const, text: step.text };
      if ('creates' in step)
        return tools.write(
          `call_${n}`,
          at,
          join(repo, step.creates),
          step.creates,
          step.content,
          true,
        );
      if ('reads' in step) return tools.read(`call_${n}`, at, join(repo, step.reads), step.content);
      const edit = tools.edit(`call_${n}`, at, join(repo, step.file), step.file);
      Object.assign(edit.state, {
        input: {
          path: join(repo, step.file),
          oldString: step.before,
          newString: step.after,
        },
        metadata: {
          files: [
            {
              file: step.file,
              patch: `--- ${step.file}\n+++ ${step.file}\n@@ -1,1 +1,1 @@\n-${step.before}\n+${step.after}\n`,
              status: 'modified',
              additions: 1,
              deletions: 1,
            },
          ],
          truncated: false,
        },
      });
      return edit;
    };
    openCode.message(id, 'assistant', stepData(at, [part()], { finish: 'tool-calls' }));
  }
  openCode.message(id, 'idle', idleData('succeeded', T0 + 60_000));
}

/** The daemon reads the file of a session on its own, which a busy machine can make slow. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

const events = (session: string) => daemon.registry.eventsAfter(session, -1, undefined, 1000);
const told = (session: string) => JSON.stringify(events(session));

beforeAll(async () => {
  Object.assign(process.env, environment);
  for (const folder of [repo, dirname(helperFile), dirname(codexFile), join(xdg, 'opencode')])
    mkdirSync(folder, { recursive: true });
  writeFileSync(claudeFile, rows(claudeRows(STORY)));
  writeFileSync(codexFile, rows(codexRows(STORY)));
  writeFileSync(helperFile, rows(claudeRows(FINDS, 0, sentId, 'abc1')));
  writeFileSync(sentFile, rows(claudeRows(REPEATS, 0, sentId)));
  const { mtimeMs } = statSync(sentFile);
  utimesSync(helperFile, new Date(mtimeMs - 60_000), new Date(mtimeMs - 60_000));
  openCode = new SyntheticOpenCodeStore(join(xdg, 'opencode', 'opencode.db'));
  openCodeId = openCode.session({
    directory: repo,
    title: `Login with ${PRINTED}`,
    timeCreated: T0,
  });
  tellOpenCode(openCodeId, STORY);
  sentOpenCodeId = openCode.session({
    directory: repo,
    title: `Log in with ${FOUND}`,
    timeCreated: T0,
  });
  const helper = openCode.session({
    directory: repo,
    title: 'Read how it is set',
    parentId: sentOpenCodeId,
    timeCreated: T0,
  });
  tellOpenCode(sentOpenCodeId, REPEATS);
  tellOpenCode(helper, FINDS);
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

const sessions = {
  'Claude Code': () => `claude-code:${claudeId}`,
  Codex: () => `codex:${codexId}`,
  OpenCode: () => `salidium/opencode:${openCodeId}`,
};

describe.each(Object.entries(sessions))('a value that was hidden once in %s', (_, idOf) => {
  beforeAll(async () => {
    await until(() => expect(told(idOf())).toContain('The story ends.'));
  }, 30_000);

  const eventsWith = (value: string) =>
    events(idOf())
      .filter((event) => JSON.stringify(event).includes(value))
      .map((event) => JSON.stringify(event));

  it('is hidden in every entry behind it, and an ordinary word is not', () => {
    expect(eventsWith(WRITTEN)).toEqual([]);
    expect(eventsWith(PRINTED)).toEqual([]);
    expect(eventsWith(CREATED)).toEqual([]);
    expect(eventsWith(READ)).toEqual([]);
    const text = told(idOf());
    expect(text).toContain(`, route ${ORDINARY}`);
    for (const kept of [
      '1 passed',
      'logged in with [SECRET#',
      'called [SECRET#',
      'Why does [SECRET#',
    ])
      expect(text).toContain(kept);
    expect(text).toMatch(/route: \[SECRET#\d+\]/);
    expect(text).toMatch(/Both are set: \[SECRET#\d+\] and `\[SECRET#\d+\]`/);
    expect(text).toMatch(/out\/\[SECRET#\d+\]\.txt/);
  });

  it('is in no state, no row of the list and no word of the search', async () => {
    const shown = JSON.stringify(daemon.registry.snapshot(idOf()));
    expect(shown).toContain('The story ends.');
    const store = new DatabaseSync(join(home, 'salidium.db'), { readOnly: true });
    const words = () =>
      JSON.stringify(store.prepare('SELECT * FROM session_words WHERE session_id = ?').all(idOf()));
    await until(() => expect(words()).toContain('Set the login up'));
    for (const value of [WRITTEN, PRINTED, CREATED, READ]) {
      expect(shown).not.toContain(value);
      expect(words()).not.toContain(value);
    }
    store.close();
  });

  it('is not in the original record of an entry', async () => {
    const answers = await Promise.all(
      events(idOf()).map(async ({ id }) => {
        const response = await fetch(
          `http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(idOf())}/raw/${encodeURIComponent(id)}`,
          { headers: { Authorization: `Bearer ${daemon.token}` } },
        );
        return response.text();
      }),
    );
    const shown = answers.join('\n');
    expect(shown).toContain('The story ends.');
    expect(shown).toContain('logged in with [SECRET#');
    expect(shown).not.toContain(WRITTEN);
    expect(shown).not.toContain(PRINTED);
    expect(shown).not.toContain(CREATED);
    expect(shown).not.toContain(READ);
  });
});

describe.each([
  ['Claude Code', () => `claude-code:${sentId}`],
  ['OpenCode', () => `salidium/opencode:${sentOpenCodeId}`],
])('a value that a helper found, in a session of %s that was there before the start', (_, idOf) => {
  it('is hidden where the agent repeats it, also in the title', async () => {
    await until(() => {
      expect(told(idOf())).toContain('The agent ends.');
      expect(told(idOf())).toContain('The helper ends.');
    });
    // Each has a number of its own, whatever was read first.
    expect(told(idOf())).toMatch(/try it with TOKEN=\[SECRET#1\]/);
    expect(told(idOf())).toMatch(/It works with \[SECRET#2\]/);
    expect(told(idOf())).not.toContain(FOUND);
    expect(JSON.stringify(daemon.registry.snapshot(idOf()))).not.toContain(FOUND);
  });
});

/** Entries as an adapter hands them over, each with a number for its id. */
function entriesOf(session: string, ...entries: object[]): CanonicalEvent[] {
  return entries.map((entry, n) => ({
    id: `${session}#${n}`,
    sessionId: session,
    ts: timeOf(n),
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    ...entry,
  })) as unknown as CanonicalEvent[];
}
const says = (text: string) => ({ kind: 'agent.message', text });
const runs = (command: string) => ({
  kind: 'tool.called',
  callId: 'c1',
  toolName: 'Bash',
  title: 'Run it',
  input: { kind: 'command', command },
});
const WRITES = runs(`echo "SHOP_ROUTE=${WRITTEN}" >> .env`);

async function textFor(session: string, recordOf?: () => Promise<unknown>): Promise<string> {
  let text = '';
  const { registry } = daemon;
  await conversationText(
    (...which) => registry.eventsAfter(session, ...which),
    async (part) => {
      text += part;
    },
    { known: registry.knownValues(session), recordOf },
  );
  return text;
}

describe('what a session knows of its hidden values', () => {
  it('is the same whether its entries come one by one or all together', () => {
    const texts = ['one', 'all'].map((way) => {
      const session = `claude-code:known-${way}`;
      const entries = entriesOf(session, says(`first ${WRITTEN}`), WRITES, says(`then ${WRITTEN}`));
      for (const some of way === 'all' ? [entries] : entries.map((entry) => [entry]))
        daemon.registry.ingest(session, some);
      return told(session).replaceAll(session, '');
    });
    expect(texts[0]).toBe(texts[1]);
    // What stands before the entry that says what it is was stored, and stays.
    expect(texts[0]).toContain(`first ${WRITTEN}`);
    expect(texts[0]).toContain('then [SECRET#1]');
  });

  it('comes also from entries that are read ahead, as the output of a command in the background', () => {
    const session = 'claude-code:known-ahead';
    const called = (callId: string, toolName: string, input: object) => ({
      kind: 'tool.called',
      callId,
      toolName,
      title: 'Run it',
      input,
    });
    const excerpt = `SHOP_ROUTE=${WRITTEN}`;
    const ahead = entriesOf(
      session,
      called('c1', 'Bash', { kind: 'command', command: 'cat .env', background: true }),
      called('c2', 'TaskOutput', { kind: 'other', name: 'TaskOutput' }),
      {
        kind: 'tool.completed',
        callId: 'c2',
        toolName: 'TaskOutput',
        isError: false,
        result: { kind: 'generic', excerpt },
      },
    );
    daemon.registry.teacher(session)(ahead);
    daemon.registry.ingest(session, entriesOf(session, says(`It is ${WRITTEN}.`)));
    expect(events(session)).toEqual([expect.objectContaining({ text: 'It is [SECRET#1].' })]);
  });

  it('keeps its number while a long file of a helper is read ahead in pieces', () => {
    const session = 'claude-code:known-pieces';
    const { registry } = daemon;
    const teach = registry.teacher(session);
    const [first, second, ...pieces] = entriesOf(
      session,
      ...[says(`TOKEN=${WRITTEN}`), says(`It is ${WRITTEN}.`)],
      ...[says('TOKEN=raven-Kx7741m'), says('TOKEN=robin-Jd6402p')],
    ) as [CanonicalEvent, CanonicalEvent, ...CanonicalEvent[]];
    teach(pieces.slice(0, 1));
    registry.ingest(session, [first]);
    teach(pieces.slice(1));
    registry.ingest(session, [second]);
    expect(told(session)).toContain('TOKEN=[SECRET#1]');
    expect(told(session)).toContain('It is [SECRET#1].');
  });

  it('is not left out of the text for another agent, also where it stood before', async () => {
    const session = 'claude-code:known-asked';
    daemon.registry.ingest(session, entriesOf(session, says(`first ${WRITTEN}`), WRITES));
    expect(told(session)).toContain(WRITTEN);
    const text = await textFor(session);
    expect(text).toContain('first [SECRET#1]');
    expect(text).not.toContain(WRITTEN);
  });

  it('goes on when the session is unloaded, and ends when it is deleted', async () => {
    const session = 'claude-code:known-unloaded';
    const [first, second, third] = entriesOf(session, WRITES, says(WRITTEN), says(`${WRITTEN}.`));
    const { registry } = daemon;
    registry.ingest(session, [first as CanonicalEvent, second as CanonicalEvent]);
    expect(registry.release(session)).toBe(true);
    registry.ingest(session, [third as CanonicalEvent]);
    expect(told(session)).not.toContain(WRITTEN);
    expect(registry.knownValues(session)?.placesIn(WRITTEN)).toHaveLength(1);
    registry.forget(session);
    expect(registry.knownValues(session)).toBeUndefined();
  });

  it('is forgotten when some hundred other sessions came, unless the session is loaded', () => {
    const { registry } = daemon;
    const nth = (n: number) => `claude-code:known-nth-${n}`;
    for (let n = 0; n < 510; n++) {
      registry.ingest(nth(n), entriesOf(nth(n), WRITES));
      if (n > 0) registry.release(nth(n));
    }
    expect(registry.knownValues(nth(1))).toBeUndefined();
    for (const n of [0, 100, 509])
      expect(registry.knownValues(nth(n))?.placesIn(WRITTEN)).toHaveLength(1);
    for (let n = 0; n < 510; n++) registry.forget(nth(n));
  });

  /** The files of a session below `out/`. */
  const outs = (id: string) => {
    const state = daemon.registry.snapshot(id)?.state as RunState | undefined;
    return Object.keys(state?.files ?? {}).filter((path) => path.includes('out/'));
  };
  const written = (before: string, after: string): Step => ({
    file: `out/${WRITTEN}.txt`,
    before,
    after,
  });

  it('is learned again after a restart, as soon as the file of the session is read', async () => {
    const session = 'claude-code:known-forgotten';
    const cut = (middle: string) => `Begin of it.\n${middle}\nEnd of it.`;
    const gap = cut('… [30 chars omitted by Salidium] …');
    daemon.registry.ingest(session, entriesOf(session, WRITES, says(gap)));
    const older = 'claude-code:known-older';
    const [began, one, two, write, name] = entriesOf(
      older,
      { kind: 'session.started', cwd: '/Users/anna/dev/Shop2Go4U' },
      says(`TOKEN=${WRITTEN}`),
      says(`TOKEN=${PRINTED}`),
      runs('echo "APP_PASSWORD=Shop2Go4U" >> .env'),
      says('Go to Shop2Go4U.'),
    ) as [CanonicalEvent, CanonicalEvent, CanonicalEvent, CanonicalEvent, CanonicalEvent];
    const ref = { path: '/made-up/a.jsonl', line: 2 };
    daemon.registry.ingest(older, [began, one, { ...two, source: { ...two.source, ref } }]);
    const recordOf = () => Promise.resolve({ text: cut('a long text about mangos and so on') });
    expect(await textFor(session, recordOf)).toContain('about mangos');

    await daemon.stop();
    daemon = await start();
    expect(daemon.registry.knownValues(session)).toBeUndefined();
    // Nobody can say any more whether the record of the program shows what was hidden.
    expect(await textFor(session, recordOf)).toContain('30 chars omitted');
    daemon.registry.ingest(session, entriesOf(session, WRITES));
    expect(await textFor(session, recordOf)).toContain('30 chars omitted');

    // The hash of a record is taken for an entry without one when the record says the same.
    const source = { ...two.source, ref: { ...ref, recordHash: `sha256:${'a'.repeat(64)}` } };
    daemon.registry.ingest(older, [{ ...two, source }, write, name]);
    expect(daemon.registry.rawFingerprint(older, two.id, ref.path, ref.line)).toBeDefined();
    // The folder of the session is known before its file is read again.
    expect(told(older)).toContain('Go to Shop2Go4U.');

    const later: Step[] = [
      written('another line', 'a third line'),
      { says: 'agent', text: `Again ${WRITTEN} and ${PRINTED}. All is said.` },
    ];
    appendFileSync(claudeFile, rows(claudeRows(later, 100)));
    appendFileSync(codexFile, rows(codexRows(later, 100)));
    for (const id of [`claude-code:${claudeId}`, `codex:${codexId}`]) {
      await until(() => expect(told(id)).toContain('All is said.'));
      expect(told(id)).not.toContain(WRITTEN);
      expect(told(id)).not.toContain(PRINTED);
      // The number is the one that it had before, so this is still one file.
      expect(outs(id)).toEqual([expect.stringMatching(/out\/\[SECRET#\d+\]\.txt$/)]);
    }
  }, 40_000);

  it('is learned again also from the file of a helper, which nothing was added to', async () => {
    const id = `claude-code:${sentId}`;
    const later: Step[] = [{ says: 'agent', text: `Again ${FOUND}. All is said.` }];
    appendFileSync(sentFile, rows(claudeRows(later, 100, sentId)));
    await until(() => expect(told(id)).toContain('All is said.'));
    expect(told(id)).toMatch(/Again \[SECRET#\d+\]\. All is said/);
  }, 40_000);

  it('names one file as before when a session goes on that was unloaded', async () => {
    const id = `claude-code:${claudeId}`;
    const before = outs(id);
    await until(() => expect(daemon.registry.release(id)).toBe(true));
    const later: Step[] = [
      written('a third line', 'a fourth line'),
      { says: 'agent', text: 'It went on.' },
    ];
    appendFileSync(claudeFile, rows(claudeRows(later, 200)));
    await until(() => expect(told(id)).toContain('It went on.'));
    expect(before).toHaveLength(1);
    expect(outs(id)).toEqual(before);
  }, 40_000);
});
