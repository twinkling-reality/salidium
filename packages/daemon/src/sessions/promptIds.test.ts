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
 * Claude Code gives each request a prompt id, but not all that comes under one belongs to that
 * request. Each case here was seen in sessions of the real program.
 */

const ID = '55555555-5555-4555-8555-555555555555';
const SESSION = `claude-code:${ID}`;
const at = (seconds: number) =>
  new Date(Date.parse('2026-12-25T11:00:00.000Z') + seconds * 1000).toISOString();

let home = '';
let store: SqliteStore;
let registry: SessionRegistry;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-prompts-'));
  store = new SqliteStore(join(home, 'db'));
  registry = new SessionRegistry(store);
});
afterEach(() => {
  registry.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

const take = (events: CanonicalEvent[]) => {
  registry.ingest(SESSION, events);
  registry.flushAll();
  registry.close();
  registry = new SessionRegistry(store);
};
const turns = () =>
  ((registry.snapshot(SESSION)?.state as RunState | undefined)?.turns ?? []).map((turn) => ({
    id: turn.id,
    asked: [turn.prompt, ...(turn.added ?? []).map((one) => one.text)],
    calls: turn.activityIds,
    ended: `${turn.outcome}: ${turn.lastMessage}`,
  }));

/** A request, a command and an answer. The turn: only a newer version writes it down. */
const request = (n: number, content: unknown, promptId: string, turnPromptId?: string) => {
  const line = (second: number, record: object) => ({
    uuid: `u${n}-${second}`,
    timestamp: at(n * 60 + second),
    cwd: '/w/shop',
    ...record,
  });
  const input = { command: `npm run step${n}` };
  return [
    line(0, { type: 'user', promptId, turnPromptId, message: { content } }),
    line(1, {
      type: 'assistant',
      message: { id: `m${n}`, content: [{ type: 'tool_use', id: `c${n}`, name: 'Bash', input }] },
    }),
    line(2, {
      type: 'user',
      promptId,
      message: { content: [{ type: 'tool_result', tool_use_id: `c${n}`, content: 'ok' }] },
      toolUseResult: { stdout: 'ok', stderr: '' },
    }),
    line(3, {
      type: 'assistant',
      message: {
        id: `n${n}`,
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `Step ${n} is done.` }],
      },
    }),
  ];
};
const read = (lines: object[]) => {
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: SESSION,
    providerSessionId: ID,
    path: '/t/record.jsonl',
    observedAt: at(0),
  });
  return lines.flatMap((line, n) => parser.parseRecord(JSON.stringify(line), n));
};
const hook = (promptId: string, second: number, hook_event_name: string, payload: object) =>
  claudeCodeAdapter.parseHookPayload(
    { session_id: ID, prompt_id: promptId, cwd: '/w/shop', hook_event_name, ...payload },
    { receivedAt: at(second), run: `1-${second}-aa` },
  );
const asks = (promptId: string, second: number, prompt: string) =>
  hook(promptId, second, 'UserPromptSubmit', { prompt });
const calls = (promptId: string, n: number) => {
  const call = {
    tool_name: 'Bash',
    tool_use_id: `c${n}`,
    tool_input: { command: `npm run step${n}` },
  };
  const tool_response = { stdout: 'ok', stderr: '' };
  return [
    ...hook(promptId, n * 60 + 1, 'PreToolUse', call),
    ...hook(promptId, n * 60 + 2, 'PostToolUse', { ...call, tool_response }),
  ];
};
const ends = (promptId: string, n: number) =>
  hook(promptId, n * 60 + 3, 'Stop', { last_assistant_message: `Step ${n} is done.` });
const turn = (n: number, id: string, prompt: string) => ({
  id,
  asked: [prompt],
  calls: [`c${n}`],
  ended: `completed: Step ${n} is done.`,
});

const STOPPED = '[Request interrupted by user]';

const named = [
  ...request(1, 'Allow longer labels', 'new', 'first'),
  ...request(2, 'Test it', 'new', 'second'),
  ...request(3, 'Commit it', 'new', 'new'),
];
const unnamed = [
  ...request(1, 'Allow longer labels', 'new'),
  ...request(2, 'Test it', 'new'),
  ...request(3, 'Commit it', 'new'),
];

/*
 * A session that goes on in a copy (`--fork-session`) begins with all that was asked before. Each of
 * these lines has the prompt id of the first new request, the copied ones too. Since 2.1.346 a
 * request also names its own turn.
 */
describe('a session that was forked from another', () => {
  // They run only for what is new in this session.
  const [first, rest] = [asks('new', 180, 'Commit it'), [...calls('new', 3), ...ends('new', 3)]];
  const hooks = () => [...first, ...rest];
  it.each<[string, () => CanonicalEvent[][]]>([
    ['the record alone', () => [read(named)]],
    ['the hooks first', () => [hooks(), read(named)]],
    ['the record first', () => [read(named), hooks()]],
    ['the record in between', () => [first, read(named), rest]],
  ])('has a turn for each request: %s', (_order, parts) => {
    for (const part of parts()) take(part);
    expect(turns()).toEqual([
      turn(1, 'first', 'Allow longer labels'),
      turn(2, 'second', 'Test it'),
      turn(3, 'new', 'Commit it'),
    ]);
  });

  it.each<[string, () => CanonicalEvent[][]]>([
    ['the record alone', () => [read(unnamed)]],
    ['the hooks first', () => [hooks(), read(unnamed)]],
    ['the record first', () => [read(unnamed), hooks()]],
  ])('loses no request where nothing names its turn: %s', (_order, parts) => {
    for (const part of parts()) take(part);
    const [one, ...others] = turns();
    expect(others).toEqual([]);
    expect(one?.asked.toSorted()).toEqual(['Allow longer labels', 'Commit it', 'Test it']);
    expect(one).toMatchObject({ calls: expect.arrayContaining(['c1', 'c2', 'c3']) });
    expect(one?.ended).toBe('completed: Step 3 is done.');
  });

  // Nothing names the turn there, so all is one turn. The person stopped one request of it.
  it.each([
    ['the first', 1],
    ['a later one', 2],
  ])('has the answer to its last request when %s was stopped', (_, stopped) => {
    const lines = [1, 2, 3].flatMap((n) => {
      const [asked, call, , answer] = request(n, `Request ${n}`, 'new');
      const stop = { type: 'user', promptId: 'new', message: { content: STOPPED } };
      return [asked ?? {}, (n === stopped ? { ...call, ...stop } : answer) ?? {}];
    });
    const seen = lines.map((_line, n) => {
      take(read(lines.slice(0, n + 1)));
      const { asked, ended } = turns()[0] ?? {};
      return [asked?.length, ended];
    });
    const over = (n: number) => `completed: Step ${n} is done.`;
    const said = stopped === 1 ? 'undefined' : 'Step 1 is done.';
    expect(seen).toEqual([
      [1, 'undefined: undefined'],
      [1, stopped === 1 ? 'interrupted: undefined' : over(1)],
      [2, `undefined: ${said}`],
      [2, stopped === 2 ? `interrupted: ${said}` : over(2)],
      [3, `undefined: Step ${stopped === 1 ? 2 : 1} is done.`],
      [3, over(3)],
    ]);
  });

  describe('that 0.9.0 recorded', () => {
    /** As it named them: each request after the prompt id alone, and so only the first was kept. */
    const former = (events: CanonicalEvent[]) =>
      events.map((event) => ({
        ...event,
        ...(event.turnId ? { turnId: 'new' } : {}),
        ...(event.kind === 'turn.started' ? { id: `${SESSION}#turn:new:start` } : {}),
      })) as CanonicalEvent[];
    const goesOn = request(4, 'Push it', 'later', 'later');

    it.each([
      ['over', named],
      // Or the program was closed in the middle of it.
      ['at work', named.slice(0, -1)],
    ])('gets the requests that were lost when its record is read again: %s', (_, lines) => {
      take(former(read(lines)));
      expect(turns().map(({ asked }) => asked)).toEqual([['Allow longer labels']]);
      take(read(lines));
      // Their work stands under the first one, so a turn of their own would never end.
      const all = {
        id: 'new',
        asked: ['Allow longer labels', 'Test it', 'Commit it'],
        calls: ['c1', 'c2', 'c3'],
      };
      expect(turns()).toMatchObject([all]);
      take(read([...named, ...goesOn]));
      const ended = 'completed: Step 3 is done.';
      expect(turns()).toEqual([{ ...all, ended }, turn(4, 'later', 'Push it')]);
    });

    it('gets a request that was answered in words alone', () => {
      const asked = request(2, 'Test it', 'new', 'second').filter((_, line) => line % 3 === 0);
      const lines = [...named.slice(0, 4), ...asked];
      take(former(read(lines)));
      take(read(lines));
      expect(turns()).toEqual([
        {
          id: 'new',
          asked: ['Allow longer labels', 'Test it'],
          calls: ['c1'],
          ended: 'completed: Step 2 is done.',
        },
      ]);
    });

    it('has a turn for each request whose work was not read yet', () => {
      take(former(read(named.slice(0, 4))));
      take(read(named));
      expect(turns()).toEqual([
        {
          id: 'new',
          asked: ['Allow longer labels', 'Commit it'],
          calls: ['c1', 'c3'],
          ended: 'completed: Step 3 is done.',
        },
        turn(2, 'second', 'Test it'),
      ]);
    });

    it('keeps a request of another prompt apart, also when it is told later', () => {
      take(former(read(named)));
      take(asks('other', 90, 'What is left?'));
      expect(turns().map(({ id, asked }) => [id, asked])).toEqual([
        ['new', ['Allow longer labels']],
        ['other', ['What is left?']],
      ]);
    });

    it('has none twice when a hook had told the new one first', () => {
      take(former(hooks()));
      take(former(read(named)));
      take(read([...named, ...goesOn]));
      // The first one stays lost: its id is that of the request that the hook told.
      expect(
        turns()
          .flatMap(({ asked }) => asked)
          .toSorted(),
      ).toEqual(['Commit it', 'Push it', 'Test it']);
      expect(turns().at(-1)).toEqual(turn(4, 'later', 'Push it'));
    });
  });
});

/*
 * What the person sends while stop hooks run waits for them. Its own hook then comes under the prompt
 * id of the request before, and only the record has the right one.
 */
describe('a request that waited for the stop hooks of the one before', () => {
  const [one, two] = ['Allow longer labels', 'Test it'];
  const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } };
  const added = {
    uuid: 'u1-added',
    timestamp: at(62.5),
    cwd: '/w/shop',
    type: 'attachment',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: two },
  };
  /** The parts of both accounts, by name. The record can also have the words as added to the first. */
  const parts = ({ isAdded = false, content = two as unknown } = {}) => {
    const lines = request(1, one, 'p1', 'p1');
    if (isAdded) lines.splice(3, 0, added);
    const second = lines.length;
    const events = read([...lines, ...request(2, content, 'p2', 'p2')]);
    const isSecond = ({ source }: CanonicalEvent) => (source.ref?.line ?? 0) >= second;
    return {
      H1: asks('p1', 60, one),
      C1: calls('p1', 1),
      A1: asks('p1', 62.4, two),
      E1: ends('p1', 1),
      H2: asks('p1', 119, two),
      // One that did not have to wait, with an id of its own.
      N2: asks('p2', 120, two),
      C2: calls('p2', 2),
      E2: ends('p2', 2),
      r1: events.filter((event) => !isSecond(event)),
      r2: events.filter(isSecond),
    };
  };

  it.each([
    'r1 r2',
    'H1 r1 E1 H2 r2 C2 E2',
    'H1 E1 H2 r1 r2 C2 E2',
    'H1 E1 H2 C2 E2 r1 r2',
    'H1 r1 E1 r2 H2 C2 E2',
    'r1 r2 H1 E1 H2 C2 E2',
    // The hook of the end came late or was lost, so the turn before still seemed to run.
    'H1 H2 r1 E1 r2 C2 E2',
    'H1 H2 C2 r1 r2 E1 E2',
    'H1 H2 r1 r2',
  ])('is one request in a turn of its own: %s', (order) => {
    const told = parts();
    for (const name of order.split(' ')) take(told[name as keyof typeof told]);
    expect(turns()).toEqual([turn(1, 'p1', one), turn(2, 'p2', two)]);
  });

  it.each(['H1 r1 E1 H2 r2', 'H1 H2 r1 r2'])(
    'is one request also with a picture, which only the record marks: %s',
    (order) => {
      const told = parts({ content: [{ type: 'text', text: two }, picture] });
      for (const name of order.split(' ')) take(told[name as keyof typeof told]);
      expect(turns()).toEqual([turn(1, 'p1', one), turn(2, 'p2', `${two}\n[image]`)]);
    },
  );

  it.each([
    'r1 r2',
    'H1 C1 A1 E1 N2 C2 E2',
    'H1 A1 r1 E1 H2 r2 C2 E2',
    'H1 A1 E1 H2 r1 r2 C2 E2',
    'H1 A1 E1 H2 C2 E2 r1 r2',
    'H1 E1 H2 r1 A1 r2 C2 E2',
    'r1 r2 H1 A1 E1 H2 C2 E2',
  ])('is told beside the same words that were added to the one before: %s', (order) => {
    const told = parts({ isAdded: true });
    for (const name of order.split(' ')) take(told[name as keyof typeof told]);
    expect(turns()).toEqual([{ ...turn(1, 'p1', one), asked: [one, two] }, turn(2, 'p2', two)]);
  });
});

/*
 * Two messages can have the same words, or differ only in what is cut out of them. A hook and the
 * record tell each of them once, a hook with the time at which it arrived.
 */
describe('what the person adds while the agent works', () => {
  const one = 'Allow longer labels';
  const line = (second: number, prompt: string) => ({
    uuid: `u-${second}`,
    timestamp: at(second),
    cwd: '/w/shop',
    type: 'attachment',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt },
  });
  /** Both accounts, by name: the hooks in capitals. */
  const parts = (a: string, b: string) => {
    const [asked = {}, call = {}, result = {}, answer = {}] = request(1, one, 'p1', 'p1');
    const events = read([asked, call, line(61.2, a), result, line(62.2, b), answer]);
    const at = (...lines: number[]) =>
      events.filter(({ source }) => lines.includes(source.ref?.line ?? -1));
    return {
      H: asks('p1', 60.1, one),
      A: asks('p1', 61.3, a),
      B: asks('p1', 62.3, b),
      E: ends('p1', 1),
      h: at(0),
      a: at(1, 2),
      b: at(3, 4),
      e: at(5),
      // Its hook took longer than that of the message after it.
      L: asks('p1', 62.9, one),
    };
  };
  const seen = () => turns().map(({ asked }) => asked.map((text) => text.replace(/#\d+\]/, ']')));

  describe.each([
    ['the same words', 'Go on', 'Go on'],
    [
      'words that differ in a password',
      'It is DB_PASSWORD=winter-88',
      'It is DB_PASSWORD=summer-99',
    ],
    ['two commands', '/review src/price.ts', '/commit everything'],
    ['the words of the request itself', one, 'Go on'],
  ])('is all there with %s', (_what, a, b) => {
    it.each([
      'h a b e',
      'H A B E',
      'H h A a B b E e',
      'H h a A b B e E',
      'H A B E h a b e',
      'h a b e H A B E',
    ])('told as %s', (order) => {
      const told = parts(a, b);
      for (const name of order.split(' ')) take(told[name as keyof typeof told]);
      const cut = (text: string) => text.replace(/DB_PASSWORD=.*/, 'DB_PASSWORD=[SECRET]');
      expect(seen()).toEqual([[one, cut(a), cut(b)]]);
    });
  });

  it.each(['A h a b e B E', 'B h a b e E', 'B A H h a b e E', 'A B L E h a b e'])(
    'is not taken for the request when its hook is heard first: %s',
    (order) => {
      const told = parts('Use euros', 'And dollars');
      for (const name of order.split(' ')) take(told[name as keyof typeof told]);
      expect(turns()).toEqual([
        { ...turn(1, 'p1', one), asked: [one, 'Use euros', 'And dollars'] },
      ]);
    },
  );

  it('is there when Codex tells it after the end of its turn', () => {
    const session = `codex:${ID}`;
    const tell = (second: number, hook_event_name: string, payload: object) =>
      registry.ingest(
        session,
        codexAdapter.parseHookPayload(
          { session_id: ID, turn_id: 'p1', cwd: '/w/shop', hook_event_name, ...payload },
          { receivedAt: at(second), run: `1-${second}-aa` },
        ),
      );
    tell(0, 'UserPromptSubmit', { prompt: one });
    tell(30, 'Stop', { last_assistant_message: 'Done.' });
    tell(30.4, 'UserPromptSubmit', { prompt: 'Use euros' });
    registry.flushAll();
    const state = registry.snapshot(session)?.state as RunState | undefined;
    expect(state?.turns).toMatchObject([
      { prompt: one, outcome: 'completed', added: [{ text: 'Use euros' }] },
    ]);
  });

  it('is no second account of a long request that version 0.9.0 cut in another place', () => {
    const list = Array.from({ length: 500 }, (_, n) => `${n}. Item ${n} is short.`).join('\n');
    const [asked = {}] = request(1, list, 'p1', 'p1');
    // It kept the marks that the program puts around what was pasted.
    const former = read([asked]).map((event) =>
      event.kind === 'turn.started'
        ? {
            ...event,
            prompt: `<pasted_content id="0d73">\n${event.prompt.replace('Item 80 ', '')}`,
          }
        : event,
    );
    take(former);
    take(asks('p1', 60.1, list));
    expect(turns()[0]?.asked).toHaveLength(1);
  });
});
