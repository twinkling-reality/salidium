import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
/** An ordinary word from the same file, which stays wherever it stands. */
const ORDINARY = 'mango-tango-1';

type Step =
  | { says: 'person' | 'agent'; text: string }
  | { command: string; output: string }
  | { file: string; before: string; after: string };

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
const claudeFile = join(userHome, '.claude', 'projects', '-project', `${claudeId}.jsonl`);
function claudeRows(steps: Step[], from = 0): object[] {
  let n = from;
  const row = (extra: object) => ({
    cwd: repo,
    sessionId: claudeId,
    version: '2.1.300',
    gitBranch: 'main',
    userType: 'external',
    entrypoint: 'cli',
    isSidechain: false,
    uuid: `u${++n}`,
    parentUuid: n > 1 ? `u${n - 1}` : null,
    timestamp: timeOf(n),
    ...extra,
  });
  const agent = (...content: object[]) =>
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
        usage: { input_tokens: 2, output_tokens: 10 },
      },
    });
  const call = (name: string, input: object, content: string, toolUseResult: object) => {
    const id = `toolu_${n}`;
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
    return step.says === 'agent'
      ? [agent({ type: 'text', text: step.text })]
      : [row({ type: 'user', promptId: `p${n}`, message: { role: 'user', content: step.text } })];
  });
}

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
    return [
      row('event_msg', {
        type: step.says === 'agent' ? 'agent_message' : 'user_message',
        message: step.text,
      }),
    ];
  });
  return [...opening, ...rest];
}

function tellOpenCode(steps: Step[]): void {
  for (const [n, step] of steps.entries()) {
    const at = T0 + n * 2000;
    if ('says' in step && step.says === 'person') {
      openCode.message(openCodeId, 'user', userData(step.text, at));
      continue;
    }
    const part = () => {
      if ('command' in step) return tools.shell(`call_${n}`, at, step.command, 0, step.output);
      if ('says' in step) return { type: 'text' as const, text: step.text };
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
    openCode.message(openCodeId, 'assistant', stepData(at, [part()], { finish: 'tool-calls' }));
  }
  openCode.message(openCodeId, 'idle', idleData('succeeded', T0 + 60_000));
}

/** The daemon reads the file of a session on its own, which a busy machine can make slow. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

const events = (session: string) => daemon.registry.eventsAfter(session, -1, undefined, 1000);
const told = (session: string) => JSON.stringify(events(session));

beforeAll(async () => {
  Object.assign(process.env, environment);
  for (const folder of [repo, dirname(claudeFile), dirname(codexFile), join(xdg, 'opencode')])
    mkdirSync(folder, { recursive: true });
  writeFileSync(claudeFile, rows(claudeRows(STORY)));
  writeFileSync(codexFile, rows(codexRows(STORY)));
  openCode = new SyntheticOpenCodeStore(join(xdg, 'opencode', 'opencode.db'));
  openCodeId = openCode.session({ directory: repo, title: 'Login', timeCreated: T0 });
  tellOpenCode(STORY);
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
    for (const value of [WRITTEN, PRINTED]) {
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

  it('is learned again after a restart, as soon as the file of the session is read', async () => {
    const session = 'claude-code:known-forgotten';
    const cut = (middle: string) => `Begin of it.\n${middle}\nEnd of it.`;
    const gap = cut('… [30 chars omitted by Salidium] …');
    daemon.registry.ingest(session, entriesOf(session, WRITES, says(gap)));
    const recordOf = () => Promise.resolve({ text: cut('a long text about mangos and so on') });
    expect(await textFor(session, recordOf)).toContain('about mangos');

    await daemon.stop();
    daemon = await start();
    expect(daemon.registry.knownValues(session)).toBeUndefined();
    // Nobody can say any more whether the record of the program shows what was hidden.
    expect(await textFor(session, recordOf)).toContain('30 chars omitted');

    const later: Step[] = [
      { says: 'agent', text: `Again ${WRITTEN} and ${PRINTED}. All is said.` },
    ];
    appendFileSync(claudeFile, rows(claudeRows(later, 100)));
    appendFileSync(codexFile, rows(codexRows(later, 100)));
    for (const id of [`claude-code:${claudeId}`, `codex:${codexId}`]) {
      await until(() => expect(told(id)).toContain('All is said.'));
      expect(told(id)).not.toContain(WRITTEN);
      expect(told(id)).not.toContain(PRINTED);
    }
  }, 40_000);
});
