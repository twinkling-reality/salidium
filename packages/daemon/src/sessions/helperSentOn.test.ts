import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import type { RunState } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/*
 * A helper reports, is sent on with SendMessage, and reports again. Its hooks and the record of the
 * main agent each tell both ends, at other times and with other details, and either can be missing.
 */

const ID = '44444444-4444-4444-8444-444444444444';
const SID = `claude-code:${ID}`;
const AT = Date.parse('2026-08-16T10:00:00.000Z');
const at = (seconds: number) => new Date(AT + seconds * 1000).toISOString();

let home = '';
let store: SqliteStore;
let registry: SessionRegistry;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-helper-'));
  store = new SqliteStore(join(home, 'db'));
  registry = new SessionRegistry(store);
});
afterEach(() => {
  registry.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

const GOAL = { description: 'Build it', prompt: 'Build it', subagent_type: 'general-purpose' };

interface Run {
  /** What the helper says at its first and its second end. */
  words?: [first: string | undefined, second: string | undefined];
  /** Whether the main agent waited for the first report. */
  waited?: boolean;
  /** When the notice of the first end came. */
  noticed?: number;
}

const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** All that is told of the helper, by name: `H` and `S` by a hook, `N` and `M` by the record. */
function told({ words = ['Built.', 'Three tests fail.'], waited = false, noticed = 11 }: Run = {}) {
  const hook = (name: string, seconds: number, payload: object) =>
    claudeCodeAdapter.parseHookPayload(
      { session_id: ID, cwd: '/w/shop', prompt_id: 'p1', hook_event_name: name, ...payload },
      { receivedAt: at(seconds), run: `1-${seconds}-aa` },
    );
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: SID,
    providerSessionId: ID,
    path: '/t/main.jsonl',
    observedAt: at(0),
  });
  let line = 0;
  const record = (seconds: number, entry: object) => {
    line += 1;
    const common = { cwd: '/w/shop', sessionId: ID, uuid: `u${line}`, timestamp: at(seconds) };
    return parser.parseRecord(JSON.stringify({ ...common, ...entry }), line);
  };
  const user = (seconds: number, content: unknown, extra: object = {}) =>
    record(seconds, { type: 'user', promptId: 'p1', message: { role: 'user', content }, ...extra });
  const uses = (seconds: number, id: string, name: string, input: object) =>
    record(seconds, {
      type: 'assistant',
      message: {
        id: `m${id}`,
        role: 'assistant',
        content: [{ type: 'tool_use', id, name, input }],
      },
    });
  const result = (seconds: number, id: string, toolUseResult: object) =>
    user(seconds, [{ type: 'tool_result', tool_use_id: id, content: 'ok' }], { toolUseResult });
  const notice = (seconds: number, call: string, text: string | undefined) => {
    const said = text === undefined ? '' : `<result>${escaped(text)}</result>\n`;
    return user(
      seconds,
      `<task-notification>\n<task-id>a</task-id>\n<tool-use-id>${call}</tool-use-id>\n<status>completed</status>\n<summary>Agent "Build it" finished</summary>\n${said}</task-notification>`,
      { origin: { kind: 'task-notification' } },
    );
  };
  const helper = { agent_id: 'a', agent_type: 'general-purpose' };
  const test = { tool_use_id: 'v', tool_name: 'Bash', tool_input: { command: 'pnpm test' } };
  const [first, second] = words;
  const stopped = (seconds: number, last_assistant_message: string | undefined) =>
    hook('SubagentStop', seconds, { ...helper, last_assistant_message });

  // The parser reads the record from top to bottom, whatever reaches the daemon first.
  const begin = user(0, 'Build it and test it');
  const call = uses(1, 'A', 'Agent', { ...GOAL, run_in_background: !waited });
  const came = result(waited ? 11 : 2, 'A', {
    agentId: 'a',
    ...(waited
      ? { status: 'completed', content: [{ type: 'text', text: first }] }
      : { status: 'async_launched' }),
  });
  const early = !waited && noticed < 21 ? notice(noticed, 'A', first) : [];
  const sent = uses(20, 'B', 'SendMessage', { to: 'a', message: 'Now run the tests' });
  const M = result(21, 'B', { success: true, message: 'Resuming agent a', resumedAgentId: 'a' });
  const N1 = waited || noticed < 21 ? early : notice(noticed, 'A', first);
  const N2 = notice(31, 'B', second);
  return {
    begin: [...begin, ...call],
    S1: hook('SubagentStart', 2, helper),
    came,
    H1: stopped(10, first),
    N1,
    sent,
    M,
    S2: hook('SubagentStart', 21, helper),
    // The main agent says that it waits, and its turn is over.
    T: hook('Stop', 23, { last_assistant_message: 'It goes on.' }),
    c: [
      ...hook('PreToolUse', 25, { ...helper, ...test }),
      ...hook('PostToolUse', 27, { ...helper, ...test, tool_response: { stdout: '3 failed' } }),
    ],
    H2: stopped(30, second),
    N2,
  } satisfies Record<string, CanonicalEvent[]>;
}
type Told = ReturnType<typeof told>;

const take = (events: CanonicalEvent[]) => {
  registry.ingest(SID, events);
  registry.flushAll();
};
const helper = () => {
  const state = registry.snapshot(SID)?.state as RunState | undefined;
  return state?.subagents.a;
};
const lines = (words: string) =>
  registry.changesRange(SID, -1, 10_000).filter(({ summary }) => summary.startsWith(words)).length;

/** Lets everything reach the daemon in this order. Between two bars the helper is looked at. */
function play(order: string, all: Told, after: (step: string) => void = () => {}) {
  const seen: string[] = [];
  for (const part of order.split('|')) {
    for (const name of part.trim().split(/\s+/)) {
      take(all[name as keyof Told]);
      after(name);
    }
    const lane = helper();
    seen.push(lane?.endedAt ? `over: ${lane.lastMessage}` : 'at work');
  }
  return seen;
}

const ONE = 'over: Built.';
const TWO = 'over: Three tests fail.';

describe('a helper that is sent on after its report', () => {
  const orders: Array<[what: string, order: string, seen: string[], run?: Run]> = [
    [
      'the hooks first, each time',
      'begin S1 came | H1 N1 | sent S2 M | T c | H2 | N2',
      ['at work', ONE, 'at work', 'at work', TWO, TWO],
    ],
    [
      'the record first, each time',
      'begin came S1 | N1 | H1 | sent M | S2 T c | N2 | H2',
      ['at work', ONE, ONE, 'at work', 'at work', TWO, TWO],
    ],
    [
      'the hooks alone',
      'begin S1 came | H1 | sent S2 T | c | H2',
      ['at work', ONE, 'at work', 'at work', TWO],
    ],
    ['the record alone', 'begin came | N1 | sent M T | N2', ['at work', ONE, 'at work', TWO]],
    [
      'both hooks before both notices',
      'begin S1 came | H1 | S2 T | H2 | N1 sent M N2',
      ['at work', ONE, 'at work', TWO, TWO],
    ],
    [
      'both notices before both hooks',
      'begin came | N1 | sent M T | N2 | S1 H1 S2 c H2',
      ['at work', ONE, 'at work', TWO, TWO],
    ],
    [
      'the notice of the first end after it was sent on',
      'begin S1 came | H1 | sent S2 M | N1 | T c | H2 N2',
      ['at work', ONE, 'at work', 'at work', 'at work', TWO],
      { noticed: 22 },
    ],
    [
      'the notice of the first end after the second',
      'begin S1 came | H1 | sent S2 M T | H2 | N1 | N2',
      ['at work', ONE, 'at work', TWO, TWO, TWO],
      { noticed: 30.5 },
    ],
    [
      'the hook of the first end after it was sent on',
      'begin S1 came | sent S2 M | H1 | N1 T c | H2 N2',
      ['at work', 'at work', 'at work', 'at work', TWO],
    ],
    [
      'the main agent waited for the first report',
      'begin S1 | H1 | came | sent S2 M | T c | N2 | H2',
      ['at work', ONE, ONE, 'at work', 'at work', TWO, TWO],
      { waited: true },
    ],
    [
      'the result of its call after it was sent on',
      'begin S1 | H1 | sent S2 | came | M T c | H2 | N2',
      ['at work', ONE, 'at work', 'at work', 'at work', TWO, TWO],
      { waited: true },
    ],
  ];

  it.each(orders)(
    'is at work between and over with its newest report: %s',
    (_, order, seen, run) => {
      expect(play(order, told(run))).toEqual(seen);
      expect(helper()?.toolCalls ?? 0).toBeLessThanOrEqual(1);
    },
  );

  it.each(orders)('writes one line for each change that it shows: %s', (_, order, seen, run) => {
    play(order, told(run));
    const shown = seen.map((step) => step.split(':')[0]).join('|');
    expect(lines('Subagent finished')).toBe(shown.split('at work|over').length - 1);
    expect(lines('Subagent works again')).toBe(shown.split('over|at work').length - 1);
    expect(lines('Delegated to')).toBeLessThanOrEqual(1);
  });

  it.each(orders)('is the same when all is read twice: %s', (_, order, seen, run) => {
    const all = told(run);
    play(order, all);
    const before = structuredClone(helper());
    const count = store.eventsAfter(SID, -1).length;
    expect(play(order, all).at(-1)).toBe(seen.at(-1));
    expect(helper()).toEqual(before);
    expect(store.eventsAfter(SID, -1)).toHaveLength(count);
  });

  it.each(orders)(
    'is the same when the daemon starts anew at each step: %s',
    (_, order, seen, run) => {
      const again = () => {
        registry.close();
        registry = new SessionRegistry(store);
      };
      expect(play(order, told(run), again)).toEqual(seen);
    },
  );

  it.each(orders)('takes the same words twice for two reports: %s', (_, order, seen, run) => {
    const all = told({ ...run, words: ['Done.', 'Done.'] });
    expect(play(order, all).at(-1)).toBe('over: Done.');
    expect(seen.at(-1)).toBe(TWO);
  });
});

describe('a store of version 0.9.0', () => {
  // Both ways had one id for all ends of a helper, and one for all starts. The first was kept.
  const old = (events: CanonicalEvent[]) =>
    events
      .filter((e) => e.kind !== 'subagent.started' || e.source.channel === 'hook')
      .map((e) => {
        if (e.kind === 'subagent.started') return { ...e, id: `${SID}#subagent:a:start` };
        return e.kind === 'subagent.ended' ? { ...e, id: `${SID}#subagent:a:end` } : e;
      });

  it.each([
    ['a hook', 'begin S1 came H1 N1 sent S2 M T c H2 N2'],
    ['the record', 'begin came S1 N1 H1 sent M S2 T c N2 H2'],
  ])('that has the first end from %s gets the second one and nothing twice', (_, order) => {
    const all = told();
    play(order, {
      ...all,
      ...Object.fromEntries(Object.entries(all).map(([name, events]) => [name, old(events)])),
    });
    const kept = store.eventsAfter(SID, -1).map(({ id }) => id);
    registry.close();
    registry = new SessionRegistry(store);
    // A record is read again from its beginning, a hook is not.
    play('begin came N1 sent M N2', all);
    const ids = store.eventsAfter(SID, -1).map(({ id }) => id);
    const [end] = all.N2;
    expect(ids.slice(0, kept.length)).toEqual(kept);
    expect(ids.slice(kept.length)).toEqual([`${SID}#subagent:a:start:B`, end?.id]);
    expect(helper()).toMatchObject({ endedAt: at(31), lastMessage: 'Three tests fail.' });
  });
});

describe('two accounts of one end', () => {
  const finished = 'begin S1 came H1 N1';

  it('are one when only the hook has the signs as they are', () => {
    const report = 'Wrote <App> & its test; `a < b` holds.';
    play(finished, told({ words: [report, undefined] }));
    expect(helper()?.lastMessage).toBe('Wrote <App> & its test; a < b holds.');
    expect(helper()?.endedAt).toBe(at(10));
    expect(lines('Subagent finished')).toBe(1);
  });

  it('are one when a secret was cut out of both and is numbered anew', () => {
    const secret = `sk-ant-api03-${'aB3'.repeat(31)}AA`;
    play('begin S1 came H1 S2 N1', told({ words: [`The key is ${secret}.`, undefined] }));
    expect(helper()?.lastMessage).toMatch(/^The key is \S*\[[A-Z_]+#1\]\.$/);
    expect(helper()?.endedAt).toBeUndefined();
    expect(JSON.stringify(store.eventsAfter(SID, -1))).not.toContain('aB3aB3');
  });

  it('are one when the program puts a warning before the report in the record', () => {
    const all = told({ words: ['Built.', undefined] });
    const [end] = all.N1;
    if (end?.kind !== 'subagent.ended') throw new Error('no end');
    const N1 = [{ ...end, lastMessage: `Security warning: read it with care.\n\nBuilt.` }];
    play('begin S1 came H1 S2 N1', { ...all, N1 });
    expect(helper()?.endedAt).toBeUndefined();
    expect(lines('Subagent finished')).toBe(1);
  });

  it('are one when only the record has words of a helper that was stopped', () => {
    const all = told();
    const H1 = all.H1.map((end) => ({ ...end, lastMessage: undefined }));
    expect(play('begin S1 came | H1 | N1 | S2 T | H2 N2', { ...all, H1 })).toEqual([
      'at work',
      'over: undefined',
      ONE,
      'at work',
      TWO,
    ]);
    expect(lines('Subagent finished')).toBe(2);
  });
});
