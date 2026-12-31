import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { codexAdapter } from '@salidium/adapter-codex';
import { createRedactor, redactEvent } from '@salidium/core';
import type { StoredEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { type EventsInRecord, findRequest, RawRecords } from './rawRecord.ts';

const AT = '2026-08-20T12:00:00.000Z';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-raw-record-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const adapters = { 'claude-code': claudeCodeAdapter, codex: codexAdapter };
const eventsIn: EventsInRecord = (event, line) => {
  const { provider, ref } = event.source;
  const parser = adapters[provider as keyof typeof adapters].createRecordParser({
    sessionId: event.sessionId,
    providerSessionId: 's',
    path: ref?.path ?? '',
    observedAt: event.ts,
  });
  return parser.parseRecord(line, ref?.line ?? 0);
};

/** A request of 9,000 letters. Its middle is `middle`, and it ends with `end`. */
const long = (begin: string, middle: string, end = 'Thank you.') =>
  `${begin} ${'Read this first. '.repeat(260)}${middle}${' And then this.'.repeat(300)} ${end}`;

/** The event as the hook delivers it, with the rules for secrets of today. */
function hooked(provider: keyof typeof adapters, prompt: string, turn = 'p1'): StoredEvent {
  const payload = { hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: '/made-up', prompt };
  const [event] = adapters[provider].parseHookPayload(
    { ...payload, prompt_id: turn, turn_id: turn },
    { receivedAt: AT },
  );
  if (event?.kind !== 'turn.started') throw new Error('no request');
  return { ...redactEvent(event, createRedactor()).event, seq: 0 } as StoredEvent;
}

const requestOf = (event: StoredEvent) => event.kind === 'turn.started' && event.prompt;

const minutes = (n: number) => new Date(Date.parse(AT) + n * 60_000).toISOString();
const claude = (text: string, promptId: string | undefined, at = 0) =>
  JSON.stringify({
    type: 'user',
    uuid: `u${at}`,
    sessionId: 's',
    timestamp: minutes(at),
    ...(promptId ? { promptId } : {}),
    message: { role: 'user', content: text },
  });
const codex = (message: string, at = 0) =>
  JSON.stringify({
    timestamp: minutes(at),
    type: 'event_msg',
    payload: { type: 'user_message', message },
  });
/** What a tool gave back has the type and the names of a request too. */
const printed = (length: number) =>
  JSON.stringify({
    type: 'user',
    userType: 'external',
    message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(length) }] },
    toolUseResult: { stdout: 'x'.repeat(length) },
  });

function file(name: string, lines: string[], end = '\n'): string {
  const path = join(dir, name);
  writeFileSync(path, lines.join('\n') + end);
  return path;
}

describe('the record of a long request that a hook delivered', () => {
  it('is found by its turn, behind records that are long themselves', async () => {
    const asked = long('Show the price.', 'With the tax of each country.');
    const event = hooked('claude-code', asked);
    expect(event).toMatchObject({ promptTruncated: true });
    expect(event.source.ref?.line).toBeUndefined();
    // Longer than what is read of a file at once, so a line begins in one part and ends in another.
    const answered = { type: 'assistant', userType: 'external', message: { role: 'assistant' } };
    const path = file('s.jsonl', [
      claude('Short', 'p0'),
      printed(150_000),
      JSON.stringify({ ...answered, text: 'x'.repeat(9_000) }),
      '',
      claude(asked, 'p2', 1),
      claude(asked, 'p1', 60),
      claude(asked, 'p3', 0),
    ]);
    const read = vi.fn(eventsIn);
    expect(await findRequest(event, [path], read)).toMatchObject({ path, line: 5 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('is found where the program names no turn: the same words, nearest in time', async () => {
    const asked = long('Show the price.', 'With the tax.');
    const other = long('Show the price.', 'Without the tax of any country.');
    const path = file(
      'rollout.jsonl',
      [codex(asked, -90), codex(other, 0), codex(asked, 1), codex(asked, 45)],
      '',
    );
    const found = await findRequest(hooked('codex', asked), [path], eventsIn);
    expect(found).toMatchObject({ path, line: 2, record: codex(asked, 1) });
    // The last line has no end yet.
    const late = file('late.jsonl', [codex(asked, 1)], '');
    const both = [join(dir, 'gone'), late];
    expect(await findRequest(hooked('codex', asked), both, eventsIn)).toMatchObject({
      path: late,
      line: 0,
    });
  });

  it('is found as an item, which names its turn', async () => {
    const asked = long('Show the price.', 'With the tax.');
    const said = (turn_id: string, type: string, words: string) =>
      JSON.stringify({
        timestamp: AT,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: 's',
          turn_id,
          item: { type, id: `${type}-${turn_id}`, content: [{ type: 'text', text: words }] },
        },
      });
    const path = file('rollout.jsonl', [
      said('p0', 'UserMessage', asked),
      said('p1', 'AgentMessage', asked),
      said('p1', 'UserMessage', asked),
    ]);
    const read = vi.fn(eventsIn);
    expect(await findRequest(hooked('codex', asked), [path], read)).toMatchObject({ line: 2 });
    // The words of the agent are not even parsed.
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('is not the one of an earlier request that differs only where the stored one is cut', async () => {
    const [first, second] = [long('Start it.', 'Port 8080.'), long('Start it.', 'Port 9090.')];
    const event = hooked('claude-code', second, 'p2');
    expect(hooked('claude-code', first)).toMatchObject({ prompt: requestOf(event) });
    const path = file('s.jsonl', [claude(first, 'p1', -2)]);
    expect(await findRequest(event, [path], eventsIn)).toBeUndefined();
    const rollout = file('rollout.jsonl', [codex(first, -0.1)]);
    expect(await findRequest(hooked('codex', second), [rollout], eventsIn)).toBeUndefined();
    // The program can write it a moment before the hook has arrived.
    const own = file('own.jsonl', [codex(first, -2), codex(second, -0.05)]);
    expect(await findRequest(hooked('codex', second), [own], eventsIn)).toMatchObject({ line: 1 });
  });

  it('is found although it was cleaned with other rules at one end', async () => {
    const asked = long('Show the price.', 'With the tax.', 'The word is swordfish.');
    const event = hooked('claude-code', asked);
    if (event.kind !== 'turn.started') throw new Error('no request');
    const cleaned = { ...event, prompt: event.prompt.replace('swordfish', '[redacted]') };
    const path = file('s.jsonl', [claude(asked, 'p1')]);
    for (const word of ['swordfish', 'price'])
      expect(
        await findRequest(
          { ...event, prompt: event.prompt.replace(word, '[redacted]') },
          [path],
          eventsIn,
        ),
        word,
      ).toMatchObject({ path, line: 0 });
    // Another turn with nearly the same words is another request.
    const others = file('t.jsonl', [claude(asked, 'p7')]);
    expect(await findRequest(cleaned, [others], eventsIn)).toBeUndefined();
  });

  it.each([
    ['its turn', 'claude-code', claude],
    ['its words', 'codex', (words: string) => codex(words)],
  ] as const)(
    'is found by %s although a value at both ends is hidden now',
    async (_, by, record) => {
      const value = 'mango-Wq8821k';
      const asked = long(`Take ${value}.`, 'With the tax.', `It is ${value}.`);
      const event = hooked(by, asked);
      const hidden = String(requestOf(event)).replaceAll(value, '[SECRET#1]');
      const path = file('s.jsonl', [record(asked, 'p1')]);
      const found = await findRequest(
        { ...event, prompt: hidden } as StoredEvent,
        [path],
        eventsIn,
      );
      expect(found).toMatchObject({ path, line: 0 });
    },
  );

  it('is not looked for when nothing is missing, and not found in other words', async () => {
    const path = file('s.jsonl', [
      claude(long('Something else.', 'Entirely.', 'Bye.'), 'p1'),
      claude('Show the price.', 'p1'),
    ]);
    const read = vi.fn(eventsIn);
    expect(
      await findRequest(hooked('claude-code', 'Show the price.'), [path], read),
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const event = hooked('claude-code', long('Show the price.', 'With the tax.'));
    expect(await findRequest(event, [path], read)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

it('gives no record of an output with a word that a shell quoted from a sensitive file', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const said = (type: string, uuid: string, content: object[], more = {}) =>
    JSON.stringify({ type, uuid, sessionId: 's', timestamp: AT, message: { content }, ...more });
  const input = { command: 'source .env; npm test' };
  const stderr = '.env: line 3: quiet-herons: command not found';
  const lines = [
    said('assistant', 'a1', [{ type: 'tool_use', id: 't1', name: 'Bash', input }]),
    said('user', 'u1', [{ type: 'tool_result', tool_use_id: 't1', content: stderr }], {
      toolUseResult: { stdout: '', stderr },
    }),
  ];
  const path = file('s.jsonl', lines);
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: 'claude-code:s',
    providerSessionId: 's',
    path,
    observedAt: AT,
  });
  const events = lines.flatMap((line, i) => parser.parseRecord(line, i));
  registry.ingest('claude-code:s', events);
  registry.flush('claude-code:s');
  const result = events.find(({ kind }) => kind === 'tool.completed' || kind === 'tool.failed');
  const found = await records.read('claude-code:s', result?.id ?? '');
  expect(JSON.stringify(found?.event)).toContain('.env: line 3: [contents suppressed] command not');
  expect(found).toMatchObject({
    raw: null,
    reason: 'suppressed: sensitive file contents or credential dump',
  });
  registry.close();
  store.close();
});

it('gives no record of a file that only the folder makes sensitive, which was stored without it', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const text = '<user_shell_command>\n<command>\ncat config\n</command>\n<result>\nroute = mango';
  const line = JSON.stringify({
    timestamp: AT,
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  });
  const recordHash = `sha256:${createHash('sha256').update(line).digest('hex')}`;
  const ref = { path: file('rollout.jsonl', [line]), line: 0, recordHash };
  const shows = async (sessionId: string, cwd: string) => {
    const source = { provider: 'codex', channel: 'rollout' } as const;
    const base = { sessionId, ts: AT, tsSource: 'provider', kind: 'session.updated' } as const;
    registry.ingest(sessionId, [
      { ...base, id: `${sessionId}#a`, source, cwd },
      { ...base, id: `${sessionId}#b`, source: { ...source, ref } },
    ]);
    registry.flush(sessionId);
    return JSON.stringify(await records.read(sessionId, `${sessionId}#b`)).includes('mango');
  };
  expect(await shows('codex:there', '/Users/ada/.aws')).toBe(false);
  expect(await shows('codex:elsewhere', '/Users/ada/shop')).toBe(true);
  registry.close();
  store.close();
});

const [THERE, SHOP] = ['/Users/ada/.aws', '/Users/ada/shop'];
const RUNS = { kind: 'command', command: 'cat config' } as const;
const FINDS = { kind: 'search', query: 'route' } as const;

it.each([
  ['a command in the folder of its session', RUNS, true],
  ['a command in a folder of its own', { ...RUNS, cwd: SHOP }, false],
  ['a search below a sensitive folder', { ...FINDS, path: THERE }, true],
  ['a search below another one', { ...FINDS, path: SHOP }, false],
])('judges the record of a store by the step: %s', async (_, input, isWithheld) => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const commands = input.kind === 'command' ? [input.command] : [];
  const read = () => ({ raw: '{"output":"mango"}', paths: [], commands });
  const storeRecords = { isStoreProvider: () => true, read };
  const records = new RawRecords({ registry, storeRecords });
  const sessionId = 'salidium/opencode:s';
  const ref = { path: join(dir, 'opencode.db'), recordId: 's/m' };
  const source = { provider: 'salidium/opencode', channel: 'transcript', ref } as const;
  const base = { sessionId, ts: AT, tsSource: 'provider', source } as const;
  registry.ingest(sessionId, [
    { ...base, id: `${sessionId}#a`, kind: 'session.updated', cwd: THERE },
    {
      ...base,
      id: `${sessionId}#b`,
      kind: 'tool.called',
      callId: 'c',
      toolName: input.kind === 'command' ? 'shell' : 'grep',
      title: 'A step',
      input,
    },
  ]);
  registry.flush(sessionId);
  const found = await records.read(sessionId, `${sessionId}#b`);
  expect(found?.raw === null).toBe(isWithheld);
  registry.close();
  store.close();
});

it('judges the call of a command by the folder that was stored with it', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  // Nothing reads the record again here, so only what was stored can say it.
  const records = new RawRecords({ registry });
  const part = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat config' } };
  const line = (cwd: string) =>
    JSON.stringify({
      type: 'assistant',
      uuid: cwd,
      sessionId: 's',
      timestamp: AT,
      cwd,
      message: { content: [part] },
    });
  for (const [cwd, isWithheld] of [
    [THERE, true],
    [SHOP, false],
  ] as const) {
    const sessionId = `claude-code:${isWithheld}`;
    const path = file(`${isWithheld}.jsonl`, [line(cwd)]);
    const context = { sessionId, providerSessionId: 's', path, observedAt: AT };
    const events = claudeCodeAdapter.createRecordParser(context).parseRecord(line(cwd), 0);
    registry.ingest(sessionId, events);
    registry.flush(sessionId);
    const called = events.find(({ kind }) => kind === 'tool.called');
    expect((await records.read(sessionId, called?.id ?? ''))?.raw === null).toBe(isWithheld);
  }
  registry.close();
  store.close();
});

it.each([
  ['has no time', '/repo/.env', (line: string) => line, true],
  ['ends in the middle', '/repo/.env', (line: string) => line.slice(0, -9), true],
  ['names another file', '/repo/a.ts', (line: string) => line, false],
])(
  'judges a record that cannot be read by the files in it: %s',
  async (_, path, cut, isWithheld) => {
    const store = new SqliteStore(join(dir, 'salidium.db'));
    const registry = new SessionRegistry(store);
    const records = new RawRecords({ registry, eventsInRecord: eventsIn });
    const input = { file_path: path, content: `ROUTE=mango-tango-1${' '.repeat(5000)}` };
    const content = [{ type: 'tool_use', id: 't1', name: 'Write', input }];
    const line = cut(JSON.stringify({ type: 'assistant', uuid: 'a1', message: { content } }));
    const context = { sessionId: 'claude-code:s', providerSessionId: 's', observedAt: AT };
    const events = claudeCodeAdapter
      .createRecordParser({ ...context, path: file('s.jsonl', [line]) })
      .parseRecord(line, 0);
    expect(events).toMatchObject([{ kind: 'ingest.warning' }]);
    registry.ingest('claude-code:s', events);
    registry.flush('claude-code:s');
    const found = await records.read('claude-code:s', events[0]?.id ?? '');
    expect(JSON.stringify(found).includes('mango-tango')).toBe(!isWithheld);
    registry.close();
    store.close();
  },
);

const GIVES = 'docker login -u me -p "lamp7" && npm test';
const inClaude = (more: object) =>
  JSON.stringify({ uuid: 'a1', sessionId: 's', timestamp: AT, cwd: '/made-up', ...more });
const inCodex = (payload: object) =>
  JSON.stringify({ type: 'response_item', timestamp: AT, payload: { call_id: 't1', ...payload } });
const byCodex = (args: string) =>
  inCodex({ type: 'function_call', name: 'exec_command', arguments: args });
it.each([
  [
    'claude-code',
    'a command',
    inClaude({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: GIVES } }],
      },
    }),
  ],
  [
    'claude-code',
    'the notice that it ended',
    inClaude({
      type: 'user',
      message: {
        role: 'user',
        content: `<task-notification>\n<task-id>b1</task-id>\n<summary>Background command "${GIVES.replaceAll('&', '&amp;')}" completed (exit code 0)</summary>\n</task-notification>`,
      },
    }),
  ],
  [
    'claude-code',
    'a typed one',
    inClaude({
      type: 'user',
      message: {
        role: 'user',
        content: `<bash-input>${GIVES.replaceAll('&', '&amp;')}</bash-input>`,
      },
    }),
  ],
  ['codex', 'a command', byCodex(JSON.stringify({ cmd: GIVES }))],
  // Its signs are written in another way than Codex itself does.
  ['codex', 'no command', byCodex(JSON.stringify({ cmd: GIVES }).replaceAll('&', '\\u0026'))],
  ['codex', 'no command', byCodex(JSON.stringify({ cmd: GIVES }).replace('7', '\\u0037'))],
  [
    'codex',
    'no command',
    inCodex({
      type: 'custom_tool_call',
      name: 'exec',
      input: `await tools.exec_command({ cmd: 'ls' }); await tools.exec_command({ cmd: '${GIVES}' });`,
    }),
  ],
] as const)(
  'shows the record of a command without the password that it gives, also a short one: %s, %s',
  async (provider, what, line) => {
    const store = new SqliteStore(join(dir, 'salidium.db'));
    const registry = new SessionRegistry(store);
    const records = new RawRecords({ registry, eventsInRecord: eventsIn });
    const sessionId = `${provider}:s`;
    const first = provider === 'codex' ? codex('Log in') : claude('Log in', 'p1');
    const path = file('s.jsonl', [first, line]);
    const parser = adapters[provider].createRecordParser({
      sessionId,
      providerSessionId: 's',
      path,
      observedAt: AT,
    });
    registry.ingest(sessionId, [...parser.parseRecord(first, 0), ...parser.parseRecord(line, 1)]);
    registry.flush(sessionId);
    const told = registry.eventsAfter(sessionId, -1).filter(({ source }) => source.ref?.line === 1);
    expect(told).not.toEqual([]);
    expect(JSON.stringify(told)).not.toContain('lamp7');
    for (const { id } of told) {
      const raw = JSON.stringify((await records.read(sessionId, id))?.raw);
      expect(raw).not.toContain('lamp7');
      expect(raw).toMatch(
        what === 'no command'
          ? /^"\[contents suppressed/
          : /docker login -u me -p .{1,6}\[SECRET#1\].{1,6} (?:&amp;&amp;|&&) npm test/,
      );
    }
    registry.close();
    store.close();
  },
);

it('shows the record of a command whose password is a word that stands elsewhere too', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const cmd = 'docker run -e POSTGRES_PASSWORD=lamp lamp:16';
  const line = byCodex(JSON.stringify({ cmd }));
  const context = { sessionId: 'codex:s', providerSessionId: 's', observedAt: AT };
  const parser = codexAdapter.createRecordParser({ ...context, path: file('s.jsonl', [line]) });
  registry.ingest('codex:s', parser.parseRecord(line, 0));
  registry.flush('codex:s');
  const [asked] = registry.eventsAfter('codex:s', -1).filter(({ kind }) => kind === 'tool.called');
  const { raw } = (await records.read('codex:s', asked?.id ?? '')) ?? {};
  expect(raw).toMatchObject({
    payload: { arguments: JSON.stringify({ cmd: cmd.replace('=lamp', '=[SECRET#1]') }) },
  });
  registry.close();
  store.close();
});

it.each([
  [
    'codex',
    'signs in a script',
    (n: number) =>
      inCodex({
        type: 'custom_tool_call',
        name: 'exec',
        input: `tools.exec_command({ cmd: 'ls' }); tools.exec_command({ cmd: '${GIVES}' }); // ${'\\'.repeat(n)}`,
      }),
  ],
  [
    'claude-code',
    'notices of commands',
    (n: number) => {
      const content = `<summary>Background command "${GIVES}" completed</summary>`.repeat(n / 80);
      return inClaude({ type: 'user', message: { role: 'user', content } });
    },
  ],
] as const)(
  'reads a record of %s in a time that grows with its length: %s',
  async (provider, _name, make) => {
    const store = new SqliteStore(join(dir, 'salidium.db'));
    const registry = new SessionRegistry(store);
    const records = new RawRecords({ registry, eventsInRecord: eventsIn });
    const best = async (n: number) => {
      const sessionId = `${provider}:s${n}`;
      const first = provider === 'codex' ? codex('Log in') : claude('Log in', 'p1');
      const path = file(`${n}.jsonl`, [first, make(n)]);
      const context = { sessionId, providerSessionId: `s${n}`, path, observedAt: AT };
      const parser = adapters[provider].createRecordParser(context);
      registry.ingest(sessionId, [
        ...parser.parseRecord(first, 0),
        ...parser.parseRecord(make(n), 1),
      ]);
      registry.flush(sessionId);
      const told = registry.eventsAfter(sessionId, -1).find(({ source }) => source.ref?.line === 1);
      let least = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 3; i++) {
        const from = process.threadCpuUsage();
        const { raw } = (await records.read(sessionId, told?.id ?? '')) ?? {};
        const { user, system } = process.threadCpuUsage(from);
        least = Math.min(least, (user + system) / 1000);
        expect(raw).toMatch(/^\[contents suppressed/);
      }
      return least;
    };
    const short = await best(20_000);
    expect((await best(160_000)) / Math.max(short, 5)).toBeLessThan(18);
    registry.close();
    store.close();
  },
);

it('hides in a record what its session hid, and teaches the session nothing', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const [known, unknown] = ['mango-Wq8821k', 'heron-Zt5530p'];
  const line = JSON.stringify({
    ...JSON.parse(claude(`It is TOKEN=${known} there`, 'p1')),
    slug: known,
    // Nothing of this field is stored.
    requestId: `TOKEN=${unknown}`,
  });
  const path = file('s.jsonl', [line]);
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: 'claude-code:s',
    providerSessionId: 's',
    path,
    observedAt: AT,
  });
  const events = parser.parseRecord(line, 0);
  registry.ingest('claude-code:s', events);
  registry.flush('claude-code:s');
  const asked = events.find(({ kind }) => kind === 'turn.started');
  const { raw } = (await records.read('claude-code:s', asked?.id ?? '')) ?? {};
  expect(raw).toMatchObject({ slug: '[SECRET#1]', requestId: 'TOKEN=[SECRET#2]' });
  expect(registry.knownValues('claude-code:s')?.placesIn(known)).toHaveLength(1);
  expect(registry.knownValues('claude-code:s')?.placesIn(unknown)).toEqual([]);
  registry.close();
  store.close();
});

it.each([
  ['claude-code', false],
  ['codex', false],
  ['codex', true],
] as const)(
  'gives no record of an answer to a question that asks for a password: %s, stored earlier: %s',
  async (provider, isOlder) => {
    const store = new SqliteStore(join(dir, 'salidium.db'));
    const registry = new SessionRegistry(store);
    const records = new RawRecords({ registry, eventsInRecord: eventsIn });
    const question = 'What is the admin password?';
    const [typed, input] = ['mango-river-4417-lamp', { questions: [{ id: 'a', question }] }];
    const line = (type: string, uuid: string, content: object[], more = {}) =>
      JSON.stringify({ type, uuid, sessionId: 's', timestamp: AT, message: { content }, ...more });
    const item = (payload: object) =>
      JSON.stringify({
        type: 'response_item',
        timestamp: AT,
        payload: { call_id: 't1', ...payload },
      });
    const lines = {
      'claude-code': [
        line('assistant', 'a1', [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input }]),
        line(
          'user',
          'u1',
          [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: `The user answered: "${question}"="${typed}".`,
            },
          ],
          { toolUseResult: { ...input, answers: { [question]: typed } } },
        ),
      ],
      codex: [
        item({
          type: 'function_call',
          name: 'request_user_input',
          arguments: JSON.stringify(input),
        }),
        item({
          type: 'function_call_output',
          output: JSON.stringify({ answers: { a: { answers: [`user_note: ${typed}`] } } }),
        }),
      ],
    }[provider];
    const sessionId = `${provider}:s`;
    const parser = adapters[provider].createRecordParser({
      sessionId,
      providerSessionId: 's',
      path: file('s.jsonl', lines),
      observedAt: AT,
    });
    const events = lines.flatMap((one, i) => parser.parseRecord(one, i));
    const answer = events.find(({ kind }) => kind === 'tool.completed');
    // An earlier version stored another mark in the place of what was typed.
    if (isOlder && answer?.kind === 'tool.completed')
      answer.result = {
        kind: 'generic',
        excerpt: 'Your answer: [not kept: the question asks for a secret]',
      };
    registry.ingest(sessionId, events);
    registry.flush(sessionId);
    const found = await records.read(sessionId, answer?.id ?? '');
    expect(found?.event.kind).toBe('tool.completed');
    expect(found?.reason).toContain('suppressed');
    expect(JSON.stringify(found)).not.toContain('mango');
    registry.close();
    store.close();
  },
);

it('gives the record of the request or the end that a hook told, and none of another', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const tell = (provider: keyof typeof adapters, told: object[], ...lines: string[]) => {
    const hooks = told.flatMap((payload, i) =>
      adapters[provider].parseHookPayload(
        { session_id: 's', cwd: '/made-up', prompt_id: 'p1', turn_id: 'p1', ...payload },
        { receivedAt: minutes(i), run: `run-${i}` },
      ),
    );
    const path = file(`${provider}.jsonl`, lines);
    const sessionId = `${provider}:s`;
    const parser = adapters[provider].createRecordParser({
      sessionId,
      providerSessionId: 's',
      path,
      observedAt: AT,
    });
    registry.ingest(sessionId, [
      ...hooks,
      ...lines.flatMap((one, i) => parser.parseRecord(one, i)),
    ]);
    registry.flush(sessionId);
    return Promise.all(hooks.map(async ({ id }) => (await records.read(sessionId, id))?.raw));
  };
  const asks = (prompt: string) => ({ hook_event_name: 'UserPromptSubmit', prompt });
  const ends = (words: string) => ({ hook_event_name: 'Stop', last_assistant_message: words });
  const of = (type: string, more: object) =>
    JSON.stringify({ timestamp: AT, type: 'event_msg', payload: { type, turn_id: 'p1', ...more } });
  // The person added the second one while Codex worked on the first.
  const asked = [asks('Show the price.'), asks('With the tax.')];
  const first = codex('Show the price.');
  expect(await tell('codex', asked, of('task_started', {}), first)).toEqual([
    JSON.parse(first),
    null,
  ]);
  const done = of('task_complete', { last_agent_message: 'Done.' });
  expect(await tell('codex', [ends('Not yet.'), ends('Done.')], done)).toEqual([
    null,
    JSON.parse(done),
  ]);
  // The person stopped the agent later. That is the end which has the short name here.
  const stopped = claude('[Request interrupted by user]', 'p1', 2);
  expect(await tell('claude-code', [ends('Done.')], stopped)).toEqual([null]);
  // Its own end has the name of its line behind it.
  const said = { id: 'm1', role: 'assistant', stop_reason: 'end_turn' };
  const [next, over] = ['Not yet.', 'Shown.'].map((text, i) =>
    JSON.stringify({
      type: 'assistant',
      uuid: `said-${i}`,
      timestamp: minutes(4 + i),
      message: { ...said, id: `m${i}`, content: [{ type: 'text', text }] },
    }),
  );
  const both = [ends('Not yet.'), ends('Shown.')].map((one) => ({ ...one, prompt_id: 'p2' }));
  const lines = [claude('Show it.', 'p2', 3), next ?? '', over ?? ''];
  expect(await tell('claude-code', both, ...lines)).toEqual(
    lines.slice(1).map((line) => JSON.parse(line)),
  );
  registry.close();
  store.close();
});

it('gives the whole record of such a request, cleaned, and none that is not of this session', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  // Put together here, so that no file holds something that looks like a key.
  const letters = createHash('sha512').update('made up').digest('base64url');
  const key = ['sk', 'ant', 'api03', letters].join('-');
  const asked = long('Show the price.', `With the tax. The key is ${key}.`);
  const { seq: _, ...event } = hooked('claude-code', asked);
  registry.ingest(event.sessionId, [event]);
  registry.flush(event.sessionId);
  const stored = registry.eventById(event.sessionId, event.id);
  if (!stored) throw new Error('not stored');
  const nothing = {
    event: stored,
    raw: null,
    reason: 'no provider record (hook or derived event)',
  };
  expect(await records.read(event.sessionId, event.id)).toEqual(nothing);
  expect(await records.recordOf(stored)).toBeUndefined();

  const path = file('s.jsonl', [claude('Short', 'p0'), claude(asked, 'p1')]);
  // The file of another session holds the same words.
  expect(await records.read(event.sessionId, event.id)).toEqual(nothing);
  store.upsertSource({
    path,
    sessionId: event.sessionId,
    provider: 'claude-code',
    inode: 1,
    byteOffset: 0,
    lineNo: 2,
  });
  const found = await records.read(event.sessionId, event.id);
  expect(found).toMatchObject({ event: stored, path, line: 1 });
  expect(await records.recordOf(stored)).toEqual(found?.raw);
  const text = JSON.stringify(found?.raw);
  expect(text).toContain('With the tax. The key is ');
  expect(text).not.toContain(key);
  expect(await records.read(event.sessionId, 'nothing')).toBeUndefined();

  // The program writes its file anew while the request is looked for.
  const slow = new RawRecords({
    registry,
    eventsInRecord: (one, line) => {
      file('s.jsonl', [claude('Short', 'p0'), claude('Another request entirely', 'p9')]);
      return eventsIn(one, line);
    },
  });
  expect(await slow.read(event.sessionId, event.id)).toEqual(found);

  // The middle, which the stored request lacks, holds what is withheld everywhere else.
  const patch = ['*** Begin Patch', '*** Update File: .env', '+PORT=1', '*** End Patch'].join('\n');
  const pasted = long('Look at this.', `\n${patch}\n`);
  const { seq: __, ...second } = hooked('claude-code', pasted, 'p2');
  registry.ingest(second.sessionId, [second]);
  registry.flush(second.sessionId);
  file('s.jsonl', [claude('Short', 'p0'), claude(asked, 'p1'), claude(pasted, 'p2')]);
  expect(await records.read(second.sessionId, second.id)).toMatchObject({
    raw: null,
    reason: 'suppressed: sensitive file contents or credential dump',
  });
  registry.close();
  store.close();
});

it('cleans short passwords in Codex exec_command_end parsed_cmd[].cmd', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const first = codex('Log in');
  const line = JSON.stringify({
    type: 'event_msg',
    timestamp: AT,
    payload: {
      type: 'exec_command_end',
      call_id: 't1',
      command: ['/bin/bash', '-lc', 'echo ok; docker login -u me -p lamp7 registry.test'],
      parsed_cmd: [{ type: 'unknown', cmd: 'docker login -u me -p lamp7 registry.test' }],
      exit_code: 0,
      aggregated_output: 'ok',
    },
  });
  const path = file('s.jsonl', [first, line]);
  const parser = codexAdapter.createRecordParser({
    sessionId: 'codex:s',
    providerSessionId: 's',
    path,
    observedAt: AT,
  });
  registry.ingest('codex:s', [...parser.parseRecord(first, 0), ...parser.parseRecord(line, 1)]);
  registry.flush('codex:s');
  const told = registry.eventsAfter('codex:s', -1).filter(({ source }) => source.ref?.line === 1);
  expect(told.length).toBeGreaterThan(0);
  for (const { id } of told) {
    const found = await records.read('codex:s', id);
    expect(JSON.stringify(found?.raw)).not.toContain('lamp7');
  }
  registry.close();
  store.close();
});

it.each([
  [
    'template variable',
    'const p = "lamp7"; const r = await tools.exec_command({ cmd: `docker login -u me -p ${p} registry.test` });',
    true,
  ],
  [
    'concatenation',
    'await tools.exec_command({ cmd: "docker login -u me -p " + "lamp7" + " registry.test" });',
    true,
  ],
  [
    'harmless template',
    'const name = "token_expires"; const r = await tools.exec_command({ cmd: `cargo test --test login ${name}` });',
    false,
  ],
  [
    'env variable template',
    'await tools.exec_command({ cmd: `docker login -u me -p ${process.env.DOCKER_PASSWORD} registry.test` });',
    false,
  ],
  [
    'mysql-password template',
    'const p = "lamp7"; await tools.exec_command({ cmd: `mysql -uroot -p${p} shop` });',
    true,
  ],
  [
    'mysql-password concatenation',
    'const p = "lamp7"; await tools.exec_command({ cmd: "mysql -uroot -p" + p + " shop" });',
    true,
  ],
  [
    'command-password curl template',
    'const p = "lamp7"; await tools.exec_command({ cmd: `curl -u me:${p} https://a.test` });',
    true,
  ],
  [
    'generic-secret PGPASSWORD template',
    'const p = "lamp7"; await tools.exec_command({ cmd: `PGPASSWORD=${p} psql -h db.test shop` });',
    true,
  ],
  [
    'generic-secret MYSQL_PWD template',
    'const p = "lamp7"; await tools.exec_command({ cmd: `MYSQL_PWD=${p} mysql -u root shop` });',
    true,
  ],
  [
    'url-credentials template',
    'const p = "lamp7"; await tools.exec_command({ cmd: `psql postgres://me:${p}@db.test/shop` });',
    true,
  ],
  [
    'bearer-header template',
    'const p = "lamp7"; await tools.exec_command({ cmd: `curl -H "Authorization: Bearer ${p}" https://api.test` });',
    true,
  ],
  [
    'generic-secret export API_KEY template',
    'const p = "lamp7"; await tools.exec_command({ cmd: `export API_KEY=${p}` });',
    true,
  ],
  [
    'regex literal with single quote before template',
    'const r = /a\'b/; const p = "lamp7"; await tools.exec_command({ cmd: `docker login -u me -p ${p}` });',
    true,
  ],
  [
    'regex literal with double quote before template',
    'const r = /"/; const p = "lamp7"; await tools.exec_command({ cmd: `docker login -u me -p ${p}` });',
    true,
  ],
  [
    'regex literal with slash in class before template',
    'const r = /a[/\'"]b/; const p = "lamp7"; await tools.exec_command({ cmd: `docker login -u me -p ${p}` });',
    true,
  ],
  [
    'array join with variable',
    'const p = "lamp7"; await tools.exec_command({ cmd: ["docker", "login", "-u", "me", "-p", p].join(" ") });',
    true,
  ],
  [
    'string += accumulation with literal',
    'let c = "docker login -u me -p "; c += "lamp7"; await tools.exec_command({ cmd: c });',
    true,
  ],
  [
    'string += accumulation with variable',
    'const p = "lamp7"; let c = "docker login -u me -p "; c += p; await tools.exec_command({ cmd: c });',
    true,
  ],
  [
    'parenthesized variable concatenation',
    'const p = "lamp7"; await tools.exec_command({ cmd: "docker login -u me -p " + (p) });',
    true,
  ],
  [
    'local env object binding',
    'const env = { PW: "lamp7" }; await tools.exec_command({ cmd: `docker login -u me -p ${env.PW} reg.test` });',
    true,
  ],
  [
    'console.log string concatenation',
    'const msg = "works"; console.log("docker login -p " + msg);',
    false,
  ],
  ['env.PW template reference', 'const cmd = `docker login -u me -p ${env.PW} reg.test`;', false],
  [
    '--no-password flag template',
    'const x = "on"; await tools.exec_command({ cmd: `--no-password=${x}` });',
    false,
  ],
  [
    'node --token flag template',
    'const x = "abc"; await tools.exec_command({ cmd: `node --token=${x}` });',
    true,
  ],
  [
    'array join with template in element 0',
    'const p = "lamp7"; await tools.exec_command({ cmd: [`docker login -u me -p ${p}`].join(" ") });',
    true,
  ],
  [
    'array join with template in element 0 and trailing element',
    'const p = "lamp7"; await tools.exec_command({ cmd: [`docker login -u me -p ${p}`, "reg.test"].join(" ") });',
    true,
  ],
  [
    'const env = process.env with space',
    'const env = process.env; const cmd = `docker login -u me -p ${env.PW} reg.test`;',
    false,
  ],
  [
    'destructured env binding',
    'const { env } = { env: { PW: "lamp7" } }; await tools.exec_command({ cmd: `docker login -u me -p ${env.PW}` });',
    true,
  ],
  [
    'arrow parameter env binding',
    '((env) => tools.exec_command({ cmd: `docker login -u me -p ${env.PW}` }))({ PW: "lamp7" });',
    true,
  ],
  [
    'for-of loop env binding',
    'for (const env of [{ PW: "lamp7" }]) { await tools.exec_command({ cmd: `docker login -u me -p ${env.PW}` }); }',
    true,
  ],
  [
    'FIFO eviction of appended secret variable',
    `const p = "lamp7"; let c = "docker login -u me -p "; c += p; ${Array.from({ length: 65 }, (_, n) => `let v${n} = "a";`).join(' ')}`,
    true,
  ],
  [
    '+= env.PW concatenated with variable',
    'const p = "lamp7"; let c = "docker login -u me -p "; c += env.PW + p;',
    true,
  ],
  [
    '+= env.PW concatenated with literal',
    'let c = "docker login -u me -p "; c += env.PW + "lamp7";',
    true,
  ],
  [
    '+= env.PW concatenated with trailing argument',
    'let c = "docker login -u me -p "; c += env.PW + " reg.test";',
    false,
  ],
  [
    'regex literal after if paren',
    'if (x) /a\'b/.test(y); const p = "lamp7"; await tools.exec_command({ cmd: `docker login -u me -p ${p}` });',
    true,
  ],
  [
    'regex literal after for paren',
    'for (;x;) /\'/.test(y); const p = "lamp7"; await tools.exec_command({ cmd: `docker login -u me -p ${p}` });',
    true,
  ],
  [
    'regex literal after while paren',
    'while (x) /\'/.test(y); const p = "lamp7"; await tools.exec_command({ cmd: `docker login -u me -p ${p}` });',
    true,
  ],
  [
    'division after property named return',
    'const r = obj.return / 2; const z = /a\'b/; const p = "lamp7"; await tools.exec_command({ cmd: `docker login -u me -p ${p}` });',
    true,
  ],
])(
  'judges Codex custom_tool_call scripts with dynamic command arguments: %s',
  async (_, script, shouldWithhold) => {
    const store = new SqliteStore(join(dir, 'salidium.db'));
    const registry = new SessionRegistry(store);
    const records = new RawRecords({ registry, eventsInRecord: eventsIn });
    const first = codex('Run script');
    const line = inCodex({ type: 'custom_tool_call', name: 'exec', input: script });
    const path = file('s.jsonl', [first, line]);
    const parser = codexAdapter.createRecordParser({
      sessionId: 'codex:s',
      providerSessionId: 's',
      path,
      observedAt: AT,
    });
    registry.ingest('codex:s', [...parser.parseRecord(first, 0), ...parser.parseRecord(line, 1)]);
    registry.flush('codex:s');
    const told = registry.eventsAfter('codex:s', -1).filter(({ source }) => source.ref?.line === 1);
    expect(told.length).toBeGreaterThan(0);
    for (const { id } of told) {
      const found = await records.read('codex:s', id);
      if (shouldWithhold) {
        expect(found?.raw).toBeNull();
        expect(found?.reason).toContain('suppressed');
      } else {
        expect(found?.raw).not.toBeNull();
      }
    }
    registry.close();
    store.close();
  },
);

it('cleans a short password repeated in command description or OpenCode title', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const first = claude('Log in', 'p1');
  const line = inClaude({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id: 't1',
          name: 'Bash',
          input: {
            command: 'docker login -u me -p lamp7 registry.test',
            description: 'Login using lamp7',
          },
        },
      ],
    },
  });
  const path = file('s.jsonl', [first, line]);
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: 'claude-code:s',
    providerSessionId: 's',
    path,
    observedAt: AT,
  });
  registry.ingest('claude-code:s', [
    ...parser.parseRecord(first, 0),
    ...parser.parseRecord(line, 1),
  ]);
  registry.flush('claude-code:s');
  const told = registry
    .eventsAfter('claude-code:s', -1)
    .filter(({ source }) => source.ref?.line === 1);
  expect(JSON.stringify(told)).not.toContain('lamp7');
  for (const { id } of told) {
    const found = await records.read('claude-code:s', id);
    expect(JSON.stringify(found?.raw)).not.toContain('lamp7');
  }
  registry.close();
  store.close();

  // OpenCode store record with state.title repeating the short password.
  const ocStore = new SqliteStore(join(dir, 'oc.db'));
  const ocRegistry = new SessionRegistry(ocStore);
  const ocRecords = new RawRecords({
    registry: ocRegistry,
    storeRecords: {
      isStoreProvider: (p) => p === 'salidium/opencode',
      read: () => ({
        raw: JSON.stringify({
          type: 'tool',
          state: {
            input: { command: 'docker login -u me -p lamp7 registry.test' },
            title: 'Run login with lamp7',
          },
        }),
        paths: [],
        commands: ['docker login -u me -p lamp7 registry.test'],
      }),
    },
  });
  ocRegistry.ingest('salidium/opencode:s', [
    {
      id: 'salidium/opencode:s:1',
      sessionId: 'salidium/opencode:s',
      ts: AT,
      tsSource: 'provider',
      source: {
        provider: 'salidium/opencode',
        channel: 'transcript',
        ref: { path: '/made-up/oc.db', recordId: 'm1' },
      },
      kind: 'tool.called',
      callId: 'c1',
      toolName: 'shell',
      title: 'Run login with lamp7',
      input: { kind: 'command', command: 'docker login -u me -p lamp7 registry.test' },
    },
  ]);
  ocRegistry.flush('salidium/opencode:s');
  const ocEvent = ocRegistry.eventById('salidium/opencode:s', 'salidium/opencode:s:1');
  expect(JSON.stringify(ocEvent)).not.toContain('lamp7');
  const ocFound = await ocRecords.read('salidium/opencode:s', 'salidium/opencode:s:1');
  expect(JSON.stringify(ocFound?.raw)).not.toContain('lamp7');
  ocRegistry.close();
  ocStore.close();
});

it.each([
  ['unquoted path', '{broken json /work/.env MAIL_ROUTE=Q8wE2rT5yU9iO3pA'],
  ['hash anchor', '{broken /work/.env#L1 MAIL_ROUTE=Q8wE2rT5yU9iO3pA'],
  ['query string', '{broken /work/.env?raw=1 MAIL_ROUTE=Q8wE2rT5yU9iO3pA'],
  ['backtick delimiter', '{broken `/work/.env` MAIL_ROUTE=Q8wE2rT5yU9iO3pA'],
  ['unicode escaped slash', '{broken \\u002fwork\\u002f.env MAIL_ROUTE=Q8wE2rT5yU9iO3pA'],
])('withholds an unreadable record that names a sensitive file: %s', async (_, line) => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const context = { sessionId: 'claude-code:s', providerSessionId: 's', observedAt: AT };
  const events = claudeCodeAdapter
    .createRecordParser({ ...context, path: file('s.jsonl', [line]) })
    .parseRecord(line, 0);
  registry.ingest('claude-code:s', events);
  registry.flush('claude-code:s');
  const found = await records.read('claude-code:s', events[0]?.id ?? '');
  expect(found?.raw).toBeNull();
  expect(JSON.stringify(found)).not.toContain('Q8wE2rT5yU9iO3pA');
  registry.close();
  store.close();
});

it('keeps literal $& intact when replacing a redacted command in a raw record', async () => {
  const store = new SqliteStore(join(dir, 'salidium.db'));
  const registry = new SessionRegistry(store);
  const records = new RawRecords({ registry, eventsInRecord: eventsIn });
  const command = "echo '$&' && docker login -u me -p lamp7 registry.test";
  const first = claude('Log in', 'p1');
  const line = inClaude({
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }],
    },
  });
  const path = file('s.jsonl', [first, line]);
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: 'claude-code:s',
    providerSessionId: 's',
    path,
    observedAt: AT,
  });
  registry.ingest('claude-code:s', [
    ...parser.parseRecord(first, 0),
    ...parser.parseRecord(line, 1),
  ]);
  registry.flush('claude-code:s');
  const told = registry
    .eventsAfter('claude-code:s', -1)
    .filter(({ kind }) => kind === 'tool.called');
  const found = await records.read('claude-code:s', told[0]?.id ?? '');
  expect(JSON.stringify(found?.raw)).toContain("echo '$&' && docker login -u me -p [SECRET#1]");
  registry.close();
  store.close();
});
