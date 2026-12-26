import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { toldIn } from '../facts/told.ts';
import { wayOf } from '../facts/wayOf.ts';
import { sessionFrom, stateOf } from '../testing/examplePagesBuilder.ts';

/*
 * What was hidden once is hidden in all later entries of its session. So a hook and the record can
 * tell one thing in two ways, and two things can look the same because a placeholder stands in both.
 */

const KEY = 'mango-Wq8821k';
const OTHER = 'heron-Zt5530p';
const HIDDEN = '[SECRET#1]';
/** More than the letters that are compared first. */
const LONG = 'Please look at every file of the shop and tell me what you find there. '.repeat(20);

const START = Date.parse('2026-08-16T10:31:00.000Z');
let n = 0;
/** An entry as the store has it. A hook comes a moment after what it tells. */
function told(way: 'hook' | 'record', at: number, event: object): StoredEvent {
  n += 1;
  return {
    id: `claude-code:test-session#${n}`,
    sessionId: 'claude-code:test-session',
    ts: new Date(START + at * 1000 + (way === 'hook' ? 200 : 0)).toISOString(),
    tsSource: 'provider',
    turnId: 'p1',
    source: { provider: 'claude-code', channel: way === 'hook' ? 'hook' : 'transcript' },
    ...event,
  } as unknown as StoredEvent;
}
const asks = (way: 'hook' | 'record', at: number, prompt: string, turnId = 'p1') =>
  told(way, at, { kind: 'turn.started', prompt, turnId });
/** Version 0.9.0 gave what a hook told the name of the record's entry, which was then left out. */
const byOlder = (event: StoredEvent, name: string): StoredEvent => ({
  ...event,
  id: `claude-code:test-session#${name}`,
});
const sessionOf = (...events: StoredEvent[]) =>
  sessionFrom(() => events.map((event, i) => ({ ...event, seq: i + 1 })));
const pageOf = (...events: StoredEvent[]) => sessionOf(...events).page;
const runs = (
  way: 'hook' | 'record',
  at: number,
  id: string,
  command: string,
  code = 0,
  cwd = '/repo/app',
) => [
  told(way, at, {
    ...{ kind: 'tool.called', callId: id, toolName: 'Bash', title: `Run: ${command}` },
    input: { kind: 'command', command, cwd },
  }),
  told(way, at + 1, {
    ...{ kind: 'tool.completed', callId: id, toolName: 'Bash', isError: code !== 0 },
    result: {
      kind: 'command',
      exit: way === 'hook' ? { observation: 'unknown' } : { code, observation: 'explicit' },
      outputExcerpt: '',
      outputChars: 0,
      truncated: false,
    },
  }),
];
const requestsOf = (...events: StoredEvent[]) =>
  pageOf(...events).turns.flatMap(({ asked, added }) =>
    [asked, ...added].map((said) => said?.text),
  );

describe('a request of which one account hides a value', () => {
  it.each([
    ['the hook', 'record', 'hook'],
    ['the record', 'hook', 'record'],
  ] as const)('is one, and hides it, when %s came later', (_, first, later) => {
    expect(
      requestsOf(asks(first, 1, `Use ${KEY} here`), asks(later, 1, `Use ${HIDDEN} here`)),
    ).toEqual([`Use ${HIDDEN} here`]);
    expect(
      requestsOf(asks(first, 1, `Use ${HIDDEN} here`), asks(later, 1, `Use ${KEY} here`)),
    ).toEqual([`Use ${HIDDEN} here`]);
  });

  it('is another one than the next that the same way tells', () => {
    expect(
      requestsOf(asks('hook', 1, `Use ${HIDDEN}`), asks('hook', 3, `Use ${KEY}`)),
    ).toHaveLength(2);
  });

  it('is two when the person asked for two things, each told by both', () => {
    const [first, second] = [`Use ${HIDDEN}`, `Use ${OTHER}`];
    for (const order of [
      [
        asks('hook', 1, first),
        asks('hook', 3, second),
        asks('record', 1, first),
        asks('record', 3, second),
      ],
      [
        asks('hook', 1, first),
        asks('record', 1, first),
        asks('hook', 3, second),
        asks('record', 3, second),
      ],
    ])
      expect(requestsOf(...order)).toEqual([first, second]);
  });

  it('is no other one that is told at another moment', () => {
    // The second one is known by its record alone, and the first one by its hook.
    const [first, second] = [`Use ${HIDDEN}`, `Use ${OTHER}`];
    expect(requestsOf(asks('hook', 1, first), asks('record', 30, second))).toEqual([first, second]);
    expect(
      requestsOf(
        asks('hook', 1, first),
        ...runs('record', 2, 'c1', 'ls'),
        asks('record', 4, second),
      ),
    ).toEqual([first, second]);
  });

  it('is the one of its own moment, also where a later one hides the same', () => {
    expect(
      requestsOf(
        ...[asks('hook', 1, `Use ${KEY}`), asks('hook', 60, `Use ${HIDDEN}`)],
        ...[asks('record', 1, `Use ${HIDDEN}`), asks('record', 60, `Use ${HIDDEN}`)],
      ),
    ).toEqual([`Use ${HIDDEN}`, `Use ${HIDDEN}`]);
  });

  it('has the numbers of the record, which are the same after each start', () => {
    const [hook, record] = [asks('hook', 1, 'Use [SECRET#7]'), asks('record', 1, 'Use [SECRET#1]')];
    expect(requestsOf(hook, record)).toEqual(['Use [SECRET#1]']);
    expect(requestsOf(record, hook)).toEqual(['Use [SECRET#1]']);
  });

  it('hides all that one of its accounts hides', () => {
    // The record was read when only the first value was known.
    const [record, hook] = [`Use ${HIDDEN} and ${OTHER}`, `Use ${HIDDEN} and [SECRET#2]`];
    expect(requestsOf(asks('record', 1, record), asks('hook', 1, hook))).toEqual([hook]);
  });

  it('is found behind many that only the hooks told', () => {
    const others = Array.from({ length: 10 }, (_, i) => asks('hook', 10 * i, `Do part ${i}`));
    const [hook, record] = [asks('hook', 200, `Use ${KEY}`), asks('record', 200, `Use ${HIDDEN}`)];
    expect(requestsOf(...others, hook, record)).toHaveLength(others.length + 1);
  });

  it('is hidden also where the two accounts of a long one do not end alike', () => {
    const [open, hiding] = [`${LONG}Use ${KEY}.`, `${LONG}Use ${HIDDEN}.\n\nSent from my phone`];
    expect(requestsOf(asks('hook', 1, open), asks('record', 1, hiding))).toEqual([hiding]);
  });

  it('stands in its own turn alone, when its hook had the turn before it', () => {
    const { turns } = pageOf(
      asks('record', 1, 'Set the shop up'),
      asks('hook', 5, `Use ${KEY}`),
      asks('record', 5, `Use ${HIDDEN}`, 'p2'),
    );
    expect(turns.map(({ asked, added }) => [asked?.text, added.length])).toEqual([
      ['Set the shop up', 0],
      [`Use ${HIDDEN}`, 0],
    ]);
  });

  it('stays in the turn before when the next turn begins later with a value that is hidden', () => {
    const { turns } = pageOf(
      asks('record', 1, 'Set the shop up'),
      asks('hook', 5, `Use ${OTHER}`),
      asks('record', 60, `Use ${HIDDEN}`, 'p2'),
    );
    expect(turns.map(({ added }) => added.map(({ text }) => text))).toEqual([[`Use ${OTHER}`], []]);
  });
});

describe('an answer of which one account hides a value', () => {
  const ends = (way: 'hook' | 'record', at: number, lastMessage: string) =>
    told(way, at, { kind: 'turn.ended', outcome: 'completed', lastMessage });
  const says = (at: number, text: string) => told('record', at, { kind: 'agent.message', text });
  const begin = [asks('hook', 1, 'Which one?'), asks('record', 1, 'Which one?')];
  const answersOf = (...events: StoredEvent[]) =>
    pageOf(...begin, ...events).turns.flatMap(({ answer, later }) =>
      [answer, ...later].map((said) => said?.text),
    );

  it.each([
    [`It is ${KEY}.`, `It is ${HIDDEN}.`],
    [`It is ${HIDDEN}.`, `It is ${KEY}.`],
  ])('is one, whether it comes first or last: %s', (ofHook, ofRecord) => {
    const all = [ends('hook', 5, ofHook), says(5, ofRecord), ends('record', 5, ofRecord)];
    expect(answersOf(...all)).toEqual([`It is ${HIDDEN}.`]);
    const { state, page } = sessionOf(...begin, ...all);
    const claimsOf = (...events: StoredEvent[]) =>
      sessionOf(...begin, ...events).state.claims.map(({ text, phase }) => [text, phase]);
    const [end, message, second] = all as [StoredEvent, StoredEvent, StoredEvent];
    for (const order of [all, [message, end, second]])
      expect(claimsOf(...order)).toEqual([[`It is ${HIDDEN}.`, 'final']]);
    // What the session keeps of the words hides the value from now on.
    expect(JSON.stringify([state.turns, state.claims])).not.toContain(KEY);
    expect(Object.keys(page.turns[0]?.answer ?? {})).toEqual(['at', 'text']);
  });

  it('is one also when its middle was left out, which is longer where a value stands open', () => {
    const cut = (value: string, chars: number) =>
      `It is ${value}.\n… [${chars} chars omitted by Salidium] …\nIt was ${value}.`;
    const [open, hiding] = [ends('hook', 5, cut(KEY, 7843)), ends('record', 5, cut(HIDDEN, 7840))];
    for (const both of [
      [open, hiding],
      [hiding, open],
    ]) {
      const { answer, later } = pageOf(...begin, ...both).turns[0] ?? {};
      expect(later).toEqual([]);
      expect(answer?.text).toBe(`It is ${HIDDEN}.It was ${HIDDEN}.`);
      expect(answer?.gap?.at).toBe(`It is ${HIDDEN}.`.length);
    }
    // One that both told openly before is hidden with the next one.
    const before = [ends('hook', 5, cut(KEY, 7843)), ends('record', 5, cut(KEY, 7843))];
    const next = [ends('hook', 60, `Use ${KEY}.`), ends('record', 60, `Use ${HIDDEN}.`)];
    const told = pageOf(...begin, ...before, ...next).turns[0];
    expect([told?.answer, ...(told?.later ?? [])]).toContainEqual(
      expect.objectContaining({
        text: `It is ${HIDDEN}.It was ${HIDDEN}.`,
        gap: expect.objectContaining({ at: `It is ${HIDDEN}.`.length }),
      }),
    );
  });

  it('is the same words before others that it can hide', () => {
    const [first, second] = [`It is ${OTHER}.`, `It is ${HIDDEN}.`];
    const [hook, record] = [ends('hook', 5, first), ends('record', 5, first)];
    // The record of the first one, or the hook of the second one, is missing.
    for (const all of [
      [hook, ends('hook', 7, second), ends('record', 7, second)],
      [record, hook, ends('hook', 7, second)],
      [hook, record, ends('record', 7, second)],
    ]) {
      expect(answersOf(...all)).toEqual([first, second]);
      const { claims } = sessionOf(...begin, ...all).state;
      expect(claims.map(({ text }) => text)).toEqual([first, second]);
    }
  });

  it('hides it also behind the letters that are compared first', () => {
    const [open, hiding] = [`${LONG}It is ${KEY}.`, `${LONG}It is ${HIDDEN}.`];
    expect(answersOf(ends('hook', 5, open), ends('record', 5, hiding))).toEqual([hiding]);
    const { state } = sessionOf(...begin, ends('hook', 5, open), ends('record', 5, hiding));
    expect(state.turns.at(-1)?.lastMessage).toBe(hiding);
  });

  it.each([
    ['the agent worked between them', 7, runs('record', 6, 'c1', 'ls')],
    ['they are far from each other', 30, []],
  ])('is another one than an earlier one that looks like it, when %s', (_, at, between) => {
    // A stop hook of the person sent the agent back to work, and nobody recorded the first end.
    const [first, second] = [`It is ${OTHER}.`, `It is ${HIDDEN}.`];
    const all = [...begin, ends('hook', 5, first), ...between, ends('record', at, second)];
    expect(answersOf(...all.slice(2))).toEqual([first, second]);
    const { state } = sessionOf(...all);
    expect(state.turns.at(-1)?.lastMessage).toBe(second);
    expect(state.claims.map(({ text }) => text)).toEqual([first, second]);
  });

  it('is another one than the next that the same way tells', () => {
    const [first, second] = [`It is ${OTHER}.`, `It is ${HIDDEN}.`];
    expect(answersOf(ends('hook', 5, first), ends('hook', 7, second))).toEqual([first, second]);
    const older = byOlder(ends('hook', 5, first), 'turn:p1:end');
    expect(answersOf(older, ends('record', 7, second))).toEqual([first, second]);
    for (const all of [
      [ends('hook', 5, first), ends('hook', 7, second)],
      [older, ends('record', 7, second)],
    ])
      expect(sessionOf(...begin, ...all).state.claims.map(({ text }) => text)).toEqual([
        first,
        second,
      ]);
  });

  it('has the numbers of the record, which are the same after each start', () => {
    const [hook, record] = [
      ends('hook', 5, 'It is [SECRET#7].'),
      ends('record', 5, `It is ${HIDDEN}.`),
    ];
    expect(answersOf(hook, record)).toEqual([`It is ${HIDDEN}.`]);
    expect(answersOf(record, hook)).toEqual([`It is ${HIDDEN}.`]);
  });

  it('has the time of the record, whatever number the hook gave the value', () => {
    const hook = ends('hook', 6, 'It is [SECRET#21].');
    const record = ends('record', 5, `It is ${HIDDEN}.`);
    for (const both of [
      [hook, record],
      [record, hook],
    ]) {
      const { state, page } = sessionOf(...begin, ...both);
      expect(page.turns[0]?.answer).toEqual({ at: record.ts, text: `It is ${HIDDEN}.` });
      expect(state.turns[0]?.lastMessage).toBe(`It is ${HIDDEN}.`);
    }
  });

  it('is what the agent said last, and nothing that it said on the way', () => {
    const { state, events } = sessionOf(
      ...begin,
      says(3, `I use ${OTHER} now.`),
      ...runs('record', 3, 'c1', 'ls'),
      says(8, `I use ${KEY} now.`),
      ends('record', 8, `I use ${KEY} now.`),
      ends('hook', 8, `I use ${HIDDEN} now.`),
    );
    const { entries = [] } = wayOf(state, events, toldIn(events), 'p1') ?? {};
    expect(entries.flatMap((one) => (one.is === 'said' ? [one.text] : []))).toEqual([
      `I use ${OTHER} now.`,
    ]);
  });

  it('is asked once, when it is a question', () => {
    const { state } = sessionOf(
      ...begin,
      ends('hook', 5, `Is ${KEY} the right one?`),
      says(5, `Is ${HIDDEN} the right one?`),
      ends('record', 5, `Is ${HIDDEN} the right one?`),
    );
    expect(state.waits?.map(({ summary }) => summary)).toEqual([`Is ${HIDDEN} the right one?`]);
    expect(state.claims.map(({ text }) => text)).toEqual([`Is ${HIDDEN} the right one?`]);
  });

  it('takes little more time for many ends of which one account hides a value', () => {
    const spent = (ofHook: string) => {
      const events = Array.from({ length: 800 }, (_, i) => {
        const at = 100 * i;
        const all = [
          asks('record', at, `Do step ${i}`),
          ...Array.from({ length: 20 }, (_, k) => says(at + 1 + k, `Part ${k} is not done.`)),
          ...[says(at + 29, `It is ${HIDDEN}.`), ends('hook', at + 30, `It is ${ofHook}.`)],
          ends('record', at + 30, `It is ${HIDDEN}.`),
        ];
        return all.map((event): StoredEvent => ({ ...event, turnId: `p${i}` }));
      }).flat();
      const from = process.cpuUsage();
      stateOf(events, { id: 'claude-code:test-session', program: 'claude-code', cwd: '/repo/app' });
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    // The least of three, for a busy machine makes one of them slow now and then.
    const least = (ofHook: string) => Math.min(...[1, 2, 3].map(() => spent(ofHook)));
    // Reading all sentences again at each end took twelve times as long.
    expect(least(KEY)).toBeLessThan(least(HIDDEN) * 5);
  });
});

describe('a check whose command names a value', () => {
  const checked = (id: string, at: number, command: string, passed: boolean, cwd?: string) =>
    runs('record', at, id, command, passed ? 0 : 1, cwd).map((event) =>
      event.kind === 'tool.completed' && event.result.kind === 'command'
        ? {
            ...event,
            result: {
              ...event.result,
              outputExcerpt: `Tests  1 ${passed ? 'passed' : 'failed'} (1)`,
            },
          }
        : event,
    );
  /** The next call says where earlier ones show what is hidden by now. */
  const saying = (command: string, callId: string, [called, ...more]: StoredEvent[]) => {
    const from = command.indexOf(KEY);
    const hiddenNow = [{ callId, from, to: from + KEY.length, as: HIDDEN }];
    return [{ ...called, hiddenNow } as StoredEvent, ...more];
  };
  const checksOf = (...events: StoredEvent[]) =>
    pageOf(asks('record', 1, 'Test it'), ...events).facts.runs.map(({ check, end }) => [
      check,
      end,
    ]);

  it.each([
    [`npm test -- ${KEY}`, `npm test -- ${HIDDEN}`],
    [`cd ${KEY} && npm test`, `cd ${HIDDEN} && npm test`],
    [`npm --prefix ${KEY} test && npm run lint`, `npm --prefix ${HIDDEN} test && npm run lint`],
  ])('is the same one as before the value was known, when an entry says so: %s', (open, hiding) => {
    const { page, state } = sessionOf(
      asks('record', 1, 'Test it'),
      ...checked('c1', 2, open, false),
      ...checked('c2', 4, open, false),
      ...saying(open, 'c1', checked('c3', 6, hiding, true)),
    );
    expect(page.facts.runs.map(({ end }) => end)).not.toContain('failed');
    expect(JSON.stringify([page, state.activities, state.verifications])).not.toContain(KEY);
  });

  it('is hidden also where it came after the step that failed', () => {
    const [open, hiding] = [`npm test && npx eslint ${KEY}`, `npm test && npx eslint ${HIDDEN}`];
    const { state } = sessionOf(
      asks('record', 1, 'Test it'),
      ...runs('record', 2, 'c1', open, 1),
      ...saying(open, 'c1', runs('record', 4, 'c2', hiding, 1)),
    );
    const others = state.verifications.map((run) => run.others?.map(({ check }) => check));
    expect(others).toEqual([[`eslint ${HIDDEN}`], [`eslint ${HIDDEN}`]]);
  });

  it('is the same one in a folder that has the value in its name and is told open', () => {
    const [open, hiding, folder] = [`npm test -- ${KEY}`, `npm test -- ${HIDDEN}`, `/repo/${KEY}`];
    expect(
      checksOf(
        ...checked('c1', 2, open, false, folder),
        ...saying(open, 'c1', checked('c2', 4, hiding, true, folder)),
      ),
    ).toEqual([[hiding, 'passed']]);
  });

  it('is another one when nothing says that they are the same', () => {
    // The placeholder can stand for another password, with which it passed.
    expect(
      checksOf(
        ...checked('c1', 2, `npm test -- ${KEY}`, false),
        ...checked('c2', 4, `npm test -- ${HIDDEN}`, true),
      ),
    ).toHaveLength(2);
  });
});

describe('a command that waits for a yes', () => {
  const [open, hiding] = [`npm test -- ${KEY}`, `npm test -- ${HIDDEN}`];
  const request = (at: number, command: string) =>
    told('hook', at, {
      ...{ kind: 'permission.requested', toolName: 'Bash', summary: `Run: ${command}` },
    });
  const called = (way: 'hook' | 'record', command: string) =>
    runs(way, 2, 'c1', command).slice(0, 1);
  const waitsOf = (...events: StoredEvent[]) =>
    sessionOf(asks('record', 1, 'Test it'), ...events).state.waits?.map((wait) => [
      wait.callId,
      wait.summary,
    ]);

  it.each([
    ['its request', [...called('hook', open), request(3, hiding)]],
    ['its call', [...called('hook', hiding), request(3, open)]],
    ['its record', [...called('hook', open), request(3, open), ...called('record', hiding)]],
  ])('waits as one call and hides the value, when %s hides it', (_, events) => {
    expect(waitsOf(...events)).toEqual([['c1', `Run: ${hiding}`]]);
  });

  it('waits no more when it is over before its request is read', () => {
    expect(waitsOf(...runs('record', 2, 'c1', hiding), request(2.5, open)) ?? []).toEqual([]);
  });

  it('is found also by a request that was cut', () => {
    const more = ' src/part.test.ts'.repeat(20);
    expect(waitsOf(...called('hook', hiding + more), request(3, open + more))).toMatchObject([
      ['c1', expect.stringContaining(HIDDEN)],
    ]);
  });
});

describe('a file whose name one account of an edit hides', () => {
  const edits = (way: 'hook' | 'record', at: number, id: string, path: string) => {
    const change = { path, change: 'update', linesAdded: 1, linesRemoved: 1, applied: true };
    return told(way, at, {
      ...{ kind: 'tool.completed', callId: id, toolName: 'Edit', isError: false },
      result: { kind: 'fileChanges', changes: [change] },
    });
  };
  const called = (way: 'hook' | 'record', at: number, id: string, path: string) =>
    told(way, at, {
      ...{ kind: 'tool.called', callId: id, toolName: 'Edit', title: 'Edit' },
      input: { kind: 'fileEdit', path },
    });
  const [open, hidden] = [`/repo/app/src/${KEY}.ts`, `/repo/app/src/${HIDDEN}.ts`];

  it('is one file with the hidden name', () => {
    const { files } = pageOf(
      asks('record', 1, 'Change it'),
      ...[called('hook', 2, 'e1', open), edits('hook', 3, 'e1', open)],
      ...[called('record', 2, 'e1', hidden), edits('record', 3, 'e1', hidden)],
    );
    expect(files.list.map(({ path }) => path)).toEqual([`src/${HIDDEN}.ts`]);
  });

  it('is another file than one of another call', () => {
    const { files } = pageOf(
      asks('record', 1, 'Change it'),
      ...[called('record', 2, 'e1', open), edits('record', 3, 'e1', open)],
      ...[called('record', 4, 'e2', hidden), edits('record', 5, 'e2', hidden)],
    );
    expect(files.list).toHaveLength(2);
  });

  it('is one file when a command names it open first', () => {
    const { files } = pageOf(
      asks('record', 1, 'Change it'),
      ...[called('record', 2, 'e1', hidden), edits('record', 3, 'e1', hidden)],
      ...runs('hook', 4, 'c1', `rm src/${KEY}.ts`),
      ...runs('record', 4, 'c1', `rm src/${HIDDEN}.ts`),
    );
    expect(files.perhaps ?? []).toEqual([]);
    expect(files.list.map(({ path, changes }) => [path, changes])).toEqual([
      [`src/${HIDDEN}.ts`, 2],
    ]);
  });

  it('is told apart from the others of one command', () => {
    const { state } = sessionOf(
      asks('record', 1, 'Change them'),
      ...runs('hook', 4, 'c1', `sed -i '' s/a/b/ src/${KEY}.ts src/${OTHER}.ts`),
      ...runs('record', 4, 'c1', `sed -i '' s/a/b/ src/${HIDDEN}.ts src/[SECRET#2].ts`),
    );
    expect(Object.keys(state.files).sort()).toEqual([
      `/repo/app/src/${HIDDEN}.ts`,
      '/repo/app/src/[SECRET#2].ts',
    ]);
  });

  it('is one file with all of its changes when it is there under both names', () => {
    const { files } = pageOf(
      asks('record', 1, 'Change it'),
      ...[called('record', 2, 'e1', hidden), edits('record', 3, 'e1', hidden)],
      ...[called('hook', 4, 'e2', open), edits('hook', 5, 'e2', open)],
      ...[called('record', 4, 'e2', hidden), edits('record', 5, 'e2', hidden)],
    );
    expect(files.list.map(({ path, changes }) => [path, changes])).toEqual([
      [`src/${HIDDEN}.ts`, 2],
    ]);
  });
});
