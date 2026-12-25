import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { codexAdapter } from '@salidium/adapter-codex';
import type { RunState } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/*
 * The agent ends its turn, a stop hook of the person sends it back to work in the same turn, and
 * then the person stops it, or it ends once more. Every one of these ends has to be kept.
 */

const ID = '55555555-5555-4555-8555-555555555555';
const AT = Date.parse('2026-08-16T10:00:00.000Z');
const at = (seconds: number) => new Date(AT + seconds * 1000).toISOString();

let home = '';
let store: SqliteStore;
let registry: SessionRegistry;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-turn-'));
  store = new SqliteStore(join(home, 'db'));
  registry = new SessionRegistry(store);
});
afterEach(() => {
  registry.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

const DONE = 'Done.';
const FAILED = 'API Error: 400 messages: a made-up error';
const AGAIN = 'The lint errors are fixed as well.';
const common = { session_id: ID, cwd: '/w/shop' };

/** What is told, by name: a hook tells the names in capitals, the record the others. */
function claude(failed = FAILED) {
  const hook = (name: string, seconds: number, payload: object = {}, arrived = seconds) =>
    claudeCodeAdapter.parseHookPayload(
      { ...common, prompt_id: 'p1', hook_event_name: name, ...payload },
      { receivedAt: at(arrived), run: `1-${seconds}-aa` },
    );
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: `claude-code:${ID}`,
    providerSessionId: ID,
    path: '/t/main.jsonl',
    observedAt: at(0),
  });
  let line = 0;
  const record = (seconds: number, entry: object) => {
    line += 1;
    const named = { cwd: '/w/shop', sessionId: ID, uuid: `u${line}`, timestamp: at(seconds) };
    return parser.parseRecord(JSON.stringify({ ...named, ...entry }), line);
  };
  const user = (seconds: number, content: unknown, more: object = {}) =>
    record(seconds, { type: 'user', promptId: 'p1', message: { role: 'user', content }, ...more });
  const agent = (seconds: number, content: object, stop_reason: string) =>
    record(seconds, {
      type: 'assistant',
      message: { id: `m${seconds}`, role: 'assistant', content: [content], stop_reason },
    });
  const run = { tool_use_id: 'c', tool_name: 'Bash', tool_input: { command: 'pnpm lint' } };
  const ran = { stdout: 'ok', stderr: '', interrupted: false };
  const result = { type: 'tool_result', tool_use_id: 'c', content: 'ok' };
  return {
    ask: [...hook('UserPromptSubmit', 0, { prompt: 'Fix it' }), ...user(0, 'Fix it')],
    e1: agent(9.9, { type: 'text', text: DONE }, 'end_turn'),
    E1: hook('Stop', 10, { last_assistant_message: DONE }),
    late: hook('Stop', 10, { last_assistant_message: DONE }, 21),
    c: [
      ...user(11, 'Stop hook feedback:\nlint fails', { isMeta: true }),
      ...agent(12, { type: 'tool_use', id: 'c', name: 'Bash', input: run.tool_input }, 'tool_use'),
      ...user(14, [result], { toolUseResult: ran }),
    ],
    C: [...hook('PreToolUse', 12, run), ...hook('PostToolUse', 14, { ...run, tool_response: ran })],
    x: user(20, '[Request interrupted by user]'),
    e2: agent(19.9, { type: 'text', text: AGAIN }, 'end_turn'),
    E2: hook('Stop', 20, { last_assistant_message: AGAIN }),
    F: hook('StopFailure', 20, { error: 'unknown', last_assistant_message: failed }),
    K: hook('StopFailure', 20, { error: 'rate_limit' }),
    f: record(19.9, {
      type: 'assistant',
      isApiErrorMessage: true,
      message: { id: 'f', role: 'assistant', content: [{ type: 'text', text: failed }] },
    }),
  };
}
type Told = Partial<Record<string, CanonicalEvent[]>>;

function codex() {
  const hook = (name: string, seconds: number, payload: object = {}) =>
    codexAdapter.parseHookPayload(
      { ...common, turn_id: 'p1', hook_event_name: name, ...payload },
      { receivedAt: at(seconds), run: `1-${seconds}-aa` },
    );
  const parser = codexAdapter.createRecordParser({
    sessionId: `codex:${ID}`,
    providerSessionId: ID,
    path: '/t/rollout.jsonl',
    observedAt: at(0),
  });
  let line = 0;
  const record = (seconds: number, payload: object) => {
    line += 1;
    const entry = { timestamp: at(seconds), type: 'event_msg', payload };
    return parser.parseRecord(JSON.stringify(entry), line);
  };
  const run = { tool_use_id: 'c', tool_name: 'Bash', tool_input: { command: 'pnpm lint' } };
  // The record names no call that sets the steps or that looks at a picture. Only its hooks do.
  const quiet = { tool_use_id: 'q', tool_name: 'view_image', tool_input: { path: 'a.png' } };
  return {
    ask: hook('UserPromptSubmit', 0, { prompt: 'Fix it' }),
    E1: hook('Stop', 10, { last_assistant_message: DONE }),
    C: [
      ...hook('PreToolUse', 12, run),
      ...hook('PostToolUse', 14, { ...run, tool_response: 'ok' }),
    ],
    E2: hook('Stop', 20, { last_assistant_message: AGAIN }),
    late: hook('Stop', 21, { last_assistant_message: DONE }),
    e2: record(20.1, { type: 'task_complete', turn_id: 'p1', last_agent_message: AGAIN }),
    x: record(20, { type: 'turn_aborted', turn_id: 'p1', reason: 'interrupted' }),
    Q: hook('PreToolUse', 20.3, quiet),
    R: hook('PostToolUse', 20.4, { ...quiet, tool_response: 'ok' }),
  };
}

const take = (events: CanonicalEvent[] = []) => {
  const [first] = events;
  if (first) registry.ingest(first.sessionId, events);
  registry.flushAll();
};
const state = (sessionId: string) => registry.snapshot(sessionId)?.state as RunState | undefined;

/** Lets everything reach the daemon in this order. Between two bars the turn is looked at. */
function play(order: string, all: Told, after: () => void = () => {}) {
  const sessionId = all.ask?.[0]?.sessionId ?? '';
  return order.split('|').map((part) => {
    for (const name of part.trim().split(/\s+/)) {
      take(all[name]);
      after();
    }
    const { turns, status } = state(sessionId) ?? { turns: [], status: 'none' };
    expect(turns).toHaveLength(1);
    const { endedAt, outcome, lastMessage } = turns[0] ?? {};
    expect(status === 'working').toBe(endedAt === undefined);
    return endedAt ? `${outcome}: ${lastMessage}` : 'at work';
  });
}
const lines = (sessionId: string, words: string) =>
  registry.changesRange(sessionId, -1, 10_000).filter(({ summary }) => summary.startsWith(words));

const over = `completed: ${DONE}`;
const overAgain = `completed: ${AGAIN}`;
const stopped = `interrupted: ${DONE}`;

const stops: Array<[what: string, order: string, seen: string[]]> = [
  ['the hooks first, each time', 'ask E1 e1 | C c | x', [over, 'at work', stopped]],
  ['the record first, each time', 'ask e1 E1 | c C | x', [over, 'at work', stopped]],
  ['while it only wrote', 'ask E1 e1 | x', [over, stopped]],
  ['the record alone', 'ask e1 | c | x', [over, 'at work', stopped]],
  ['the hook of the end last, out of the spool', 'ask e1 c x | E1', [stopped, stopped]],
  ['the hook of the end last, by a busy daemon', 'ask e1 c x | late', [stopped, stopped]],
  [
    'the record of the end late',
    'ask E1 C | e1 | c | x',
    ['at work', 'at work', 'at work', stopped],
  ],
];
const ends: typeof stops = [
  ['the hooks first, each time', 'ask E1 e1 | C c | E2 e2', [over, 'at work', overAgain]],
  ['the record first, each time', 'ask e1 E1 | c C | e2 E2', [over, 'at work', overAgain]],
  ['the hooks alone', 'ask E1 | C | E2', [over, 'at work', overAgain]],
  ['the record alone', 'ask e1 | c | e2', [over, 'at work', overAgain]],
  ['while it only wrote', 'ask E1 | E2', [over, overAgain]],
  ['both hooks last', 'ask e1 c e2 | E1 E2', [overAgain, overAgain]],
];

describe('a turn that went on after its end was told', () => {
  it.each(stops)('is stopped when the person stops it: %s', (_, order, seen) => {
    const all = claude();
    expect(play(order, all)).toEqual(seen);
    const id = `claude-code:${ID}`;
    expect(state(id)?.issues.filter(({ kind }) => kind === 'interrupted')).toHaveLength(1);
    expect(lines(id, 'Turn interrupted')).toHaveLength(1);
    expect(lines(id, 'Turn complete').length).toBeLessThanOrEqual(1);
  });

  it.each(ends)('has its last account when it ends again: %s', (_, order, seen) => {
    expect(play(order, claude())).toEqual(seen);
    expect(lines(`claude-code:${ID}`, 'Turn complete').length).toBeLessThanOrEqual(2);
  });

  it.each([...stops, ...ends])('is the same when all is read twice: %s', (_, order, seen) => {
    const all = claude();
    const id = `claude-code:${ID}`;
    play(order, all);
    const count = store.eventsAfter(id, -1).length;
    expect(play(order, all).at(-1)).toBe(seen.at(-1));
    expect(store.eventsAfter(id, -1)).toHaveLength(count);
  });

  it.each([...stops, ...ends])(
    'is the same when the daemon starts anew at each step: %s',
    (_, order, seen) => {
      const again = () => {
        registry.close();
        registry = new SessionRegistry(store);
      };
      expect(play(order, claude(), again)).toEqual(seen);
    },
  );

  // There a stop had the id that the hook of an earlier end of the turn had taken.
  it.each([
    ['is not told twice', 'ask e1 c x', stopped, 0],
    ['is told when it was lost', 'ask E1 e1 C c x', stopped, 1],
    ['is told when it came after the update', 'ask E1 e1 C c', stopped, 1],
  ])('is a stop that %s in a store of version 0.9.0', (_, order, seen, more) => {
    const all = claude();
    const id = `claude-code:${ID}`;
    const E1 = all.E1.map((end) => ({ ...end, id: `${id}#turn:p1:end` }));
    // It kept the first of two events with one id.
    const told = order.split(' ').flatMap((name) => ({ ...all, E1 })[name as keyof Told] ?? []);
    const known = new Set<string>();
    take(told.filter((event) => !known.has(event.id) && known.add(event.id)));
    const before = store.eventsAfter(id, -1).map((event) => event.id);
    registry.close();
    registry = new SessionRegistry(store);
    // The record is read again from its beginning, a hook is not.
    const [, asked] = all.ask;
    const again = { ...all, ask: asked ? [asked] : [] };
    for (let time = 0; time < 2; time++) expect(play('ask e1 c x', again)).toEqual([seen]);
    const ids = store.eventsAfter(id, -1).map((event) => event.id);
    expect(ids.slice(0, before.length)).toEqual(before);
    expect(ids).toHaveLength(before.length + more);
  });

  it.each([
    ['Claude Code', 'ask E1 e1', claude],
    ['Claude Code', 'ask e1 E1', claude],
    ['Codex', 'ask E2 e2', codex],
  ] as const)('ends once when a secret was cut out of both accounts: %s, %s', (_, order, tell) => {
    const words = `The key is sk-ant-api03-${'aB3'.repeat(31)}AA.`;
    const all: Told = tell();
    const withSecret = (event: CanonicalEvent): CanonicalEvent => {
      if (event.kind === 'turn.ended') return { ...event, lastMessage: words };
      return event.kind === 'agent.message' ? { ...event, text: words } : event;
    };
    const names = order.split(' ').slice(1);
    for (const name of names) all[name] = all[name]?.map(withSecret);
    const [seen] = play(order, all, () => {
      registry.close();
      registry = new SessionRegistry(store);
    });
    const id = all.ask?.[0]?.sessionId ?? '';
    expect(seen).toMatch(/^completed: The key is \S*\[[A-Z_]+#1\]\.$/);
    expect(lines(id, 'Turn complete')).toHaveLength(1);
    expect(state(id)?.claims).toHaveLength(1);
  });

  it('ends with an error after its end was told', () => {
    expect(play('ask E1 | C | F', claude())).toEqual([over, 'at work', `failed: ${DONE}`]);
  });

  it.each([
    ['F f', FAILED],
    ['f F', FAILED],
    ['F', FAILED],
    // Without those words the hook tells only which kind of error it was.
    ['K', 'rate_limit'],
  ])('ends with what the program said of an error: %s', (order, error) => {
    play(`ask ${order}`, claude());
    expect(state(`claude-code:${ID}`)?.turns[0]).toMatchObject({ outcome: 'failed', error });
  });

  it('tells a long error by the hook as the record does', () => {
    const { F, f } = claude(`${FAILED} ${'and so on '.repeat(40)}`);
    const errors = [...F, ...f].flatMap((e) => (e.kind === 'turn.ended' ? [e.error] : []));
    expect(errors).toEqual([errors[0], errors[0]]);
    expect(errors[0]).toContain('omitted by Salidium');
  });

  it.each([
    ['its hooks alone', 'ask E1 | C | E2', [over, 'at work', overAgain]],
    ['its hooks and its record', 'ask E1 | C | E2 e2', [over, 'at work', overAgain]],
    ['a stop', 'ask E1 | C | x', [over, 'at work', stopped]],
  ])('is told right by Codex too: %s', (_, order, seen) => {
    expect(play(order, codex())).toEqual(seen);
  });

  // Codex writes the end of a turn once, after all of its work. A hook can be seconds late.
  const stoppedAgain = `interrupted: ${AGAIN}`;
  it.each([
    ['a call after both ends', 'ask E2 e2 | Q | R', [overAgain, overAgain, overAgain]],
    ['a call between the ends', 'ask E2 Q | e2 | R', ['at work', overAgain, overAgain]],
    ['a call before the record of the end', 'ask E2 Q R | e2', ['at work', overAgain]],
    ['a call after a stop', 'ask E1 C x | Q', [stopped, stopped]],
    ['its first end after the last', 'ask C late | e2', [over, overAgain]],
    ['its end before the record of a stop', 'ask E2 | x', [overAgain, stoppedAgain]],
    [
      'its end after the record of a stop',
      'ask C x | E2',
      ['interrupted: undefined', stoppedAgain],
    ],
  ])(
    'is over for good when the record of Codex says so, and a hook is late with %s',
    (_, order, seen) => {
      expect(play(order, codex())).toEqual(seen);
    },
  );
});
