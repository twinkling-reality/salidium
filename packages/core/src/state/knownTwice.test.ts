import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { type Told, toldIn } from '../facts/told.ts';
import { wayOf } from '../facts/wayOf.ts';
import { cloneState, replayEvents } from '../history/replay.ts';
import { sessionFrom, stateOf } from '../testing/examplePagesBuilder.ts';
import { unnumbered } from './changeLog.ts';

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
const stateFrom = (events: StoredEvent[]) =>
  stateOf(events, { id: 'claude-code:test-session', program: 'claude-code', cwd: '/repo/app' });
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

const begin = [asks('hook', 1, 'Which one?'), asks('record', 1, 'Which one?')];
const ends = (way: 'hook' | 'record', at: number, lastMessage: string, parts?: string[]) =>
  told(way, at, { kind: 'turn.ended', outcome: 'completed', lastMessage, ...{ parts } });
const says = (at: number, text: string, messageId = `m${at}`) =>
  told('record', at, { kind: 'agent.message', text, messageId });
/**
 * The entries of the record: each piece, and the whole behind the last one. When the agent `thinks`
 * before the last one, the record ends the turn also there, with what was said so far.
 */
const cut = (at: number, pieces: string[], whole: string, thinks = false) => {
  const said = pieces.map((text, i) => says(at + i / 10, text));
  const last = said.length - 1;
  const parts = said.map(({ id }) => id);
  const soFar = pieces.slice(0, last).join('').replace(KEY, HIDDEN);
  return [
    ...said.slice(0, last),
    ...(thinks ? [ends('record', at + last / 10 - 0.05, soFar, parts.slice(0, last))] : []),
    ...said.slice(last),
    ends('record', at + last / 10, whole, parts),
  ];
};
/** An answer to which nobody knew a value yet, or every value: cut at these letters, with its hook. */
const answered = (at: number, text: string, cuts: number[] = []) => {
  const hiding = (words: string) => words.replaceAll(KEY, HIDDEN);
  const pieces = [0, ...cuts].map((from, i) => hiding(text.slice(from, cuts[i])));
  const [last = '', only] = [pieces.at(-1), pieces.length === 1];
  const record = only ? [says(at, last), ends('record', at, last)] : cut(at, pieces, hiding(text));
  return { record, hook: ends('hook', at + cuts.length / 10, last), text: hiding(text) };
};
/** As they can arrive: a hook at once or late, before the record of all or behind it. */
const ordersOf = (...all: Array<{ record: StoredEvent[]; hook: StoredEvent }>) => {
  const [hooks, records] = [all.map(({ hook }) => hook), all.map(({ record }) => record)];
  return [
    all.flatMap(({ record, hook }) => [...record, hook]),
    all.flatMap(({ record, hook }) => [hook, ...record]),
    [...hooks, ...records.flat()],
    [...records.flat(), ...hooks],
    records.flat(),
  ];
};
/** Every order in which two lists can come in. */
const mergesOf = <T>(a: readonly T[], b: readonly T[]): T[][] => {
  const [[one, ...as], [two, ...bs]] = [a, b];
  if (one === undefined || two === undefined) return [[...a, ...b]];
  return [
    ...mergesOf(as, b).map((rest) => [one, ...rest]),
    ...mergesOf(a, bs).map((rest) => [two, ...rest]),
  ];
};
/** As the record of Codex has it, which ends a turn once. */
const byCodex = (event: StoredEvent): StoredEvent => {
  const channel = event.source.channel === 'hook' ? 'hook' : 'rollout';
  return { ...event, source: { provider: 'codex', channel } };
};
/** The words of the page, those among the steps, and all that the state keeps of what was said. */
const shown = (...events: StoredEvent[]) => {
  const { page, state, events: all } = sessionOf(...begin, ...events);
  const { entries = [] } = wayOf(state, all, toldIn(all), 'p1') ?? {};
  // The daemon reads them as they come in.
  const byOne = all.reduce((told: Told, event) => toldIn([event], told), { ends: undefined });
  expect(byOne.ends).toEqual(toldIn(all).ends);
  const { answer, later = [] } = page.turns[0] ?? {};
  const { lastMessage, headline, latest } = state.turns[0] ?? {};
  return {
    answers: [answer, ...later].map((said) => said?.text),
    left: [page.turns[0]?.end, page.turns[0]?.spoke],
    steps: entries.flatMap((one) => (one.is === 'said' ? [one.text] : [])),
    hasSaid: page.way.said === true,
    state: { lastMessage, headline, latest },
    waits: (state.waits ?? []).map(({ summary }) => summary),
    claims: state.claims.map(({ text }) => text),
  };
};

describe('an answer of which one account hides a value', () => {
  const says = (at: number, text: string) => told('record', at, { kind: 'agent.message', text });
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

  it('is another one than the next when both hide a value, under two numbers', () => {
    const [first, second] = [`It is ${HIDDEN}.`, 'It is [SECRET#2].'];
    const [hooks, records] = (['hook', 'record'] as const).map((way) => [
      ends(way, 5, first),
      ends(way, 7, second),
    ]) as [StoredEvent[], StoredEvent[]];
    const inTurn = [0, 1].flatMap((i) => [records[i], hooks[i]] as StoredEvent[]);
    for (const all of [hooks, records, inTurn, [...hooks, ...records], [...records, ...hooks]]) {
      expect(answersOf(...all)).toEqual([first, second]);
      expect(sessionOf(...begin, ...all).state.turns[0]?.lastMessage).toBe(second);
    }
    // One of the two ways shows the values. Each belongs to the answer that is nearest to it.
    const open = [ends('hook', 5, `It is ${KEY}.`), ends('hook', 7, `It is ${OTHER}.`)];
    for (const all of [
      [...open, ...records],
      [...records, ...open],
      [...open, records[1] as StoredEvent, records[0] as StoredEvent],
    ])
      expect(answersOf(...all)).toEqual([first, second]);
  });

  it('is no word on the way where only the message of the record tells it with the hook', () => {
    // So it is in Codex, when a stop hook sent the agent back: its record ends the turn only once.
    for (const [ofHook, ofRecord] of [
      [KEY, HIDDEN],
      [HIDDEN, KEY],
    ]) {
      const [end, message] = [
        ends('hook', 5, `I use ${ofHook} now.`),
        says(5, `I use ${ofRecord} now.`),
      ];
      for (const both of [
        [end, message],
        [message, end],
      ]) {
        const { state, events } = sessionOf(...begin, ...both, says(20, 'I go on.'));
        const { entries = [] } = wayOf(state, events, toldIn(events), 'p1') ?? {};
        expect(entries.map((one) => (one.is === 'said' ? one.text : one.is))).toEqual(['I go on.']);
      }
    }
  });

  it('is hidden where only the message in the record of Codex hides it, and the other way round', () => {
    const codex = (event: StoredEvent): StoredEvent => {
      const channel = event.source.channel === 'hook' ? 'hook' : 'rollout';
      return { ...event, source: { provider: 'codex', channel } };
    };
    const both = (at: number, ofHook: string, ofRecord: string) =>
      [ends('hook', at, `I use ${ofHook} now.`), says(at, `I use ${ofRecord} now.`)].map(codex) as [
        StoredEvent,
        StoredEvent,
      ];
    const next = codex(says(20, 'I go on.'));
    // The hook sent the agent back, and a moment later it said the same with another value.
    const [[end, said], [end2, said2]] = [both(5, KEY, HIDDEN), both(7, OTHER, '[SECRET#2]')];
    for (const all of [
      [end, said, end2, said2],
      [said, end, said2, end2],
      [end, end2, said, said2],
      [said, said2, end, end2],
    ]) {
      const answers = [`I use ${HIDDEN} now.`, 'I use [SECRET#2] now.'];
      expect([answersOf(...all), answersOf(...all, next)]).toEqual([answers, answers]);
      expect(sessionOf(...begin, ...all).state.turns[0]?.lastMessage).toBe(answers[1]);
    }
    expect(answersOf(said, said2, next, end, end2)).not.toContain(`I use ${KEY} now.`);
    // The record tells the second one openly. It has a value of its own then, not the first one's.
    const [endOpen, saidOpen] = both(6, OTHER, OTHER);
    expect(answersOf(said, saidOpen, endOpen)).toEqual([`I use ${OTHER} now.`]);
    // The record of Claude Code tells each end itself.
    const claude = [ends('hook', 6, `I use ${OTHER} now.`), says(5, `I use ${HIDDEN} now.`)];
    expect(answersOf(...claude, says(6, `I use ${OTHER} now.`))).toEqual([`I use ${OTHER} now.`]);
    for (const [one, other] of [both(5, KEY, HIDDEN), both(5, HIDDEN, KEY)])
      for (const all of [
        [one, other],
        [other, one],
        [one, other, next],
      ]) {
        const { page, state } = sessionOf(...begin, ...all);
        expect(JSON.stringify([page, state])).not.toContain(KEY);
        expect(state.claims.filter(({ text }) => text === `I use ${HIDDEN} now.`)).toHaveLength(1);
      }
  });

  it('is hidden in the message that it repeats, also where that was written down block by block', () => {
    const block = (at: number, text: string) => ({ ...says(at, text), messageId: 'm' });
    const [begins, whole] = ['The password is:', `The password is:\n\n${HIDDEN} is it.`];
    const { state, events } = sessionOf(
      ...begin,
      ...[block(5, begins), ends('record', 5, begins)],
      ...[block(5.1, `${KEY} is it.`), ends('record', 5.1, whole)],
    );
    const { entries } = wayOf(state, events, toldIn(events), 'p1') ?? {};
    expect(entries).toEqual([]);
    expect(JSON.stringify([state.turns, state.claims])).not.toContain(KEY);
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
      const { answer } = pageOf(...begin, ...both).turns[0] ?? {};
      expect(answer).toEqual({ at: record.ts, text: `It is ${HIDDEN}.` });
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
      stateFrom(events);
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    // The least of three, for a busy machine makes one of them slow now and then.
    const least = (ofHook: string) => Math.min(...[1, 2, 3].map(() => spent(ofHook)));
    // Reading all sentences again at each end took twelve times as long.
    expect(least(KEY)).toBeLessThan(least(HIDDEN) * 5);
  });
});

describe('an answer that was cut at its limit and went on, with a value in it', () => {
  it.each([
    ['in a value', ['The word is mango-', 'Wq8821k and it ends.']],
    ['before the last letter of one', ['The word is mango-Wq8821', 'k and it ends.']],
    ['in one at the end', ['The word is mango-Wq8821', 'k.']],
    ['in one in the middle of three', ['One is mango-', 'Wq8821k and tw', 'o ends.']],
    ['twice in one', ['One is man', 'go-Wq88', '21k and it ends.']],
    ['behind one of five', ['One, tw', 'o, thr', `ee ${KEY}, fo`, 'ur, fi', 've.']],
    ['before one in the last', ['It begins he', `re and ends with ${KEY}.`]],
    ['in a question', ['Is mango-', 'Wq8821k the right one?']],
    ['where a question seemed to end', ['Should I use mango-', 'Wq8821k or not?']],
    ['behind the value', [`Should I use ${KEY}`, ' or n', 'ot?']],
  ])('stands once, and its pieces nowhere, when it was cut %s', (_, pieces) => {
    const whole = pieces.join('').replace(KEY, HIDDEN);
    const last = pieces.at(-1) ?? '';
    const expected = {
      answers: [whole],
      left: [undefined, undefined],
      steps: [],
      hasSaid: false,
      state: { lastMessage: whole, headline: whole, latest: whole },
      waits: whole.endsWith('?') ? [whole] : [],
      claims: [whole],
    };
    const hook = ends('hook', 6, last);
    for (const thinks of [false, true]) {
      const record = cut(5.5, pieces, whole, thinks);
      for (let place = 0; place <= record.length; place += 1)
        expect(shown(...record.slice(0, place), hook, ...record.slice(place))).toEqual(expected);
      expect(shown(...record)).toEqual(expected);
    }
  });

  it('leaves no half of it among what is to be reviewed', () => {
    const tests = ['All tests pass. The word is mango-', 'Wq8821k.'];
    const { state } = sessionOf(
      ...begin,
      ...cut(5, tests, `All tests pass. The word is ${HIDDEN}.`, true),
      ends('hook', 5.2, 'Wq8821k.'),
    );
    expect(state.review.map(({ detail }) => detail)).toEqual([
      `All tests pass. The word is ${HIDDEN}.`,
    ]);
    // One without words takes none away.
    const claimed = [says(5, 'All tests pass.'), ends('record', 5, 'All tests pass.')];
    const work = runs('record', 6, 'c1', 'ls');
    for (const all of [[ends('record', 7, ' ')], [...work, ends('record', 7, '')]]) {
      const { review } = sessionOf(...begin, ...claimed, ...all).state;
      expect(review.map(({ detail }) => detail)).toEqual(['All tests pass.']);
    }
  });

  it('waits for no half of a question, also when the agent asks it once more', () => {
    const [asked, whole] = [['Should I use mango-', 'Wq8821k?'], `Should I use ${HIDDEN}?`];
    const { waits } = shown(...cut(5, asked, whole), ...cut(7, asked, whole, true));
    expect(waits.filter((words) => words !== whole)).toEqual([]);
  });

  it('is no reason to leave out its words when the agent says a piece of it once more', () => {
    const pieces = ['I look at the shop', ' and the bakery.'];
    const [all, again] = [cut(5, pieces, pieces.join('')), says(9, pieces[0] ?? '')];
    expect(shown(...all, again).claims).toEqual([pieces.join(''), pieces[0]]);
    // Also when a value was hidden in between.
    const hidden = [says(7, `It is ${HIDDEN}.`), ends('record', 7, `It is ${HIDDEN}.`)];
    const { claims } = shown(...all, ...hidden, ends('hook', 7, `It is ${KEY}.`), again);
    expect(claims).toEqual([pieces.join(''), `It is ${HIDDEN}.`, pieces[0]]);
  });

  describe('and how long it takes', () => {
    const cpuOf = (work: () => unknown) => {
      const from = process.cpuUsage();
      work();
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    /** How much longer it takes with more. The best of three, because the machine is busy as well. */
    const timesMore = (timeOf: (n: number) => number, few: number, many: number) => {
      const best = (n: number) => Math.min(...[1, 2, 3].map(() => timeOf(n)));
      return best(many) / best(few);
    };
    const numbered = (events: StoredEvent[]) =>
      events.map((event, i) => ({ ...event, seq: i + 1 }));
    const answer = (i: number, at: number) => {
      const pieces = [`Number ${i} is man`, 'go-Wq88', `21k ${i}.`];
      const record = cut(at, pieces, `Number ${i} is ${HIDDEN} ${i}.`, true);
      return [ends('hook', at, pieces[2] ?? ''), ...record];
    };

    it('is no more in a session that is long', () => {
      const timeOf = (n: number) => {
        const before = Array.from({ length: n }, (_, i) => says(i / 1000, `Number ${i} is ready.`));
        const answers = Array.from({ length: 200 }, (_, i) =>
          answer(i, 60 + i).map((event) => ({ ...event, turnId: `t${i}` })),
        ).flat();
        const all = numbered([...before, ...answers]);
        const state = stateFrom(all.slice(0, n));
        return cpuOf(() => replayEvents(state, all));
      };
      expect(timesMore(timeOf, 500, 16_000)).toBeLessThan(5);
    });

    it('is no more for each of them when there are many at one moment', () => {
      const many = Array.from({ length: 40 }, (_, i) => answer(i, i / 1000)).flat();
      expect(sessionOf(...many).state.turns[0]?.accounts?.length).toBeLessThan(20);
      const timeOf = (n: number) => {
        const all = numbered(Array.from({ length: n }, (_, i) => answer(i, i / 1000)).flat());
        return cpuOf(() => toldIn(all));
      };
      expect(timesMore(timeOf, 1_000, 8_000)).toBeLessThan(40);
    });
  });

  it.each([
    [['It begins he', `re and ends with ${KEY}.`], `re and ends with ${HIDDEN}.`],
    // Where the value begins is known only from the pieces.
    [['SHOP_PASSWORD=', `${KEY} and start it.`], `${HIDDEN} and start it.`],
    [['Use postgres://s', `hop:${KEY}@db now.`], `hop:${HIDDEN}@db now.`],
  ])('hides what only the hook of its last piece hides: %j', (pieces, last) => {
    const whole = pieces.join('');
    const record = cut(5, pieces, whole);
    const hook = ends('hook', 5, last);
    for (let place = 0; place <= record.length; place += 1) {
      const all = [...record.slice(0, place), hook, ...record.slice(place)];
      const { answers, steps, claims, state } = shown(...all);
      expect([answers, claims, steps]).toEqual([
        [whole.replace(KEY, HIDDEN)],
        [whole.replace(KEY, HIDDEN)],
        [],
      ]);
      expect(JSON.stringify([state, sessionOf(...begin, ...all).state])).not.toContain(KEY);
    }
  });

  it('is one also when the value in its last piece has another name than in the whole', () => {
    const [pieces, whole] = [
      ['Use postgres://s', 'hop:[URL_PASSWORD#1]@db now.'],
      'Use postgres://shop:[URL_PASSWORD#1]@db now.',
    ];
    const [record, hook] = [cut(5, pieces, whole), ends('hook', 5.1, 'hop:[SECRET#7]@db now.')];
    for (const all of [
      [...record, hook],
      [hook, ...record],
    ])
      expect(shown(...all).answers).toEqual([whole]);
  });

  it('is one while its last message is written down block by block', () => {
    const [first, second, third] = [
      says(5, 'The word is mango-'),
      says(5.2, 'Wq8821k and it ends.', 'last'),
      says(5.3, 'Done.', 'last'),
    ];
    const whole = `The word is ${HIDDEN} and it ends.`;
    // The last message begins with a block that nobody sees, and the record ends the turn with it.
    const record = [
      ...[first, ends('record', 5.1, 'The word is mango-', [first.id])],
      ...[second, ends('record', 5.2, whole, [first.id, second.id])],
      ...[third, ends('record', 5.3, `${whole}\n\nDone.`, [first.id, second.id, third.id])],
    ];
    const hook = ends('hook', 5.4, 'Wq8821k and it ends.\n\nDone.');
    for (let place = 0; place <= record.length; place += 1) {
      const all = shown(...record.slice(0, place), hook, ...record.slice(place));
      expect([all.answers, all.steps]).toEqual([[`${whole}\n\nDone.`], []]);
      expect(JSON.stringify([all.state, all.claims])).not.toMatch(/mango|Wq8821k/);
    }
    expect(shown(...record.slice(0, 2)).answers).toEqual(['The word is mango-']);
  });

  it('is one also when its last message is long, and no more is kept than tells it from others', () => {
    /** As the recorder cuts it. */
    const kept = (text: string) =>
      text.length > 8_000
        ? `${text.slice(0, 6_000)}\n… [${text.length - 8_000} chars omitted by Salidium] …\n${text.slice(-2_000)}`
        : text;
    const first = says(5, 'The word is mango-');
    const [record, parts] = [[first], [first.id]];
    let last = '';
    for (let i = 0; i < 100; i += 1) {
      const block = i ? `${LONG}Part ${i}.` : 'Wq8821k and it goes on.';
      last += (i ? '\n\n' : '') + block;
      const said = says(5.1, block, 'last');
      parts.push(said.id);
      const whole = kept(`The word is ${HIDDEN}${last.slice(7)}`);
      record.push(said, ends('record', 5.1, whole, [...parts]));
    }
    const hook = ends('hook', 5.2, kept(last));
    for (const all of [
      [...record, hook],
      [hook, ...record],
    ]) {
      const { page, state } = sessionOf(...begin, ...all);
      const { answer, later } = page.turns[0] ?? {};
      expect([answer?.text.slice(0, 22), later]).toEqual([`The word is ${HIDDEN}`, []]);
      expect(state.newest?.text.length).toBeLessThan(10_000);
    }
  });

  it('stays one when the daemon begins again between two of its entries', () => {
    const [half, rest, done] = [
      says(5, 'The word is mango-'),
      says(5.2, 'Wq8821k and it ends.', 'last'),
      says(5.3, 'Done.', 'last'),
    ];
    const whole = `The word is ${HIDDEN} and it ends.`;
    const [begins, value] = [says(5, 'The word is:', 'm'), says(5.1, `${KEY} is it.`, 'm')];
    for (const all of [
      [
        ...[half, rest, ends('record', 5.2, whole, [half.id, rest.id])],
        ...[done, ends('record', 5.3, `${whole}\n\nDone.`, [half.id, rest.id, done.id])],
        ends('hook', 5.4, 'Wq8821k and it ends.\n\nDone.'),
      ],
      [
        ...[begins, ends('record', 5, 'The word is:')],
        ...[value, ends('record', 5.1, `The word is:\n\n${HIDDEN} is it.`)],
      ],
    ]) {
      const { state, events } = sessionOf(...begin, ...all);
      expect(JSON.stringify(state.claims)).not.toMatch(/mango|Wq8821k/);
      for (const { seq } of events) {
        const again = cloneState(stateFrom(events.filter((event) => event.seq <= seq)));
        replayEvents(again, events);
        expect(again).toEqual(state);
      }
    }
  });

  it('is another one than the next, also when that ends with the same words', () => {
    const pieces = ['The word is mango-', 'Wq8821k and it ends.'];
    const whole = `The word is ${HIDDEN} and it ends.`;
    const both = [cut(5, pieces, whole), ends('hook', 5.1, 'Wq8821k and it ends.')] as const;
    for (const [ofRecord, ofHook] of [
      ['[SECRET#2] and it ends.', `${OTHER} and it ends.`],
      ['Done.', 'Done.'],
      ['And k.', 'And k.'],
    ] as const) {
      const next = [says(7, ofRecord), ends('record', 7, ofRecord)];
      const hook = ends('hook', 7, ofHook);
      for (const all of [
        [...both[0], both[1], ...next, hook],
        [both[1], ...both[0], hook, ...next],
        [both[1], hook, ...both[0], ...next],
        [...both[0], ...next, both[1], hook],
        [...both[0], ...next],
      ]) {
        const { answers, state } = shown(...all);
        expect(answers).toEqual([whole, ofRecord]);
        expect(state.headline).toBe(whole);
      }
    }
  });

  it('keeps the lines that the cut left whole', () => {
    const pieces = ['All 12 tests pass.\n\nThe word is mango-', 'Wq8821k.\n\nAll 7 checks pass.'];
    const whole = `All 12 tests pass.\n\nThe word is ${HIDDEN}.\n\nAll 7 checks pass.`;
    const { claims } = shown(...cut(5, pieces, whole), ends('hook', 5.1, pieces[1] ?? ''));
    expect(claims).toEqual(expect.arrayContaining(['All 12 tests pass.', 'All 7 checks pass.']));
    expect(claims.join()).not.toMatch(/mango|Wq8821k/);
    // The number is another one when the daemon began again between a piece and the whole.
    const [line, again] = [1, 7].map((number) => `All 12 tests pass with [SECRET#${number}].`);
    const all = cut(5, [`${line}\n\nAll 7 checks`, ' pass.'], `${again}\n\nAll 7 checks pass.`);
    expect(shown(...all).claims).toEqual([line, 'All 7 checks pass.']);
  });

  it('takes no words away that an earlier answer said', () => {
    const [first, whole] = ['It is ready.', `The word is ${HIDDEN} and it ends.`];
    const next = cut(7, ['The word is mango-', 'Wq8821k and it ends.'], whole);
    const before = [ends('hook', 5, first), says(5, first), ends('record', 5, first)];
    expect(shown(...before, ...next).claims).toEqual([first, whole]);
  });

  it('gives a harmless word the same page', () => {
    const pieces = (value: string) => [`I look at ${value.slice(0, 4)}`, `${value.slice(4)} now.`];
    const page = (value: string, stands = value) => {
      const [first = '', last = ''] = pieces(value);
      const whole = `I look at ${stands} now.`;
      const all = shown(
        says(3, 'I begin.'),
        ...cut(5, [first, last], whole),
        ends('hook', 5, last),
      );
      return JSON.parse(JSON.stringify(all).replaceAll(stands, 'VALUE'));
    };
    expect(page(KEY, HIDDEN)).toEqual(page('mango-tango'));
  });
});

describe('the answers of an agent that a stop hook sent back', () => {
  /** As long as the value, so that it is cut at the same place, and no secret. */
  const HARMLESS = 'mango-tango-1';

  it.each<[string, [string, number[]?], [string, number[]?]]>([
    [
      'the last piece begins with the next one',
      ['I ran the checks. Done. Nothing is left.', [18]],
      ['Done.'],
    ],
    [
      'the next one begins with the last piece',
      ['I ran the checks.', [10]],
      ['checks. is a typo of mine.'],
    ],
    ['the last piece is the next one', ['I ran the checks. Done.', [12]], ['Done.']],
    ['the last piece is the one before', ['Done.'], ['I ran the checks. Done.', [18]]],
    ['the next one goes on with a value', [KEY], [`The word is ${KEY} and it ends.`, [12]]],
    ['the next one tells more', [`It is ${KEY}.`], [`It is ${KEY}. More.`]],
    [
      'the next one tells more in fewer pieces',
      [`It is ${KEY}.`, [3, 14]],
      [`It is ${KEY}. More.`, [13]],
    ],
    [
      'the next one repeats the end of it',
      [`One goes here and two is ${KEY}. It ends.`, [9]],
      [`${KEY}. It ends.`, [8]],
    ],
  ])('are two when %s', (_, first, second) => {
    const seen = [KEY, HARMLESS].map((value) => {
      const all = [first, second].map(([text, cuts], i) =>
        answered(5 + 2 * i, text.replace(KEY, value), cuts),
      ) as [ReturnType<typeof answered>, ReturnType<typeof answered>];
      const [one, two] = all.map(({ text }) => text);
      return ordersOf(...all).map((order) => {
        const { answers, left, steps, state, claims } = shown(...order);
        expect([answers, left, steps]).toEqual([[one, two], [undefined, undefined], []]);
        expect(state.lastMessage).toBe(two);
        const stands = value === KEY ? HIDDEN : value;
        return JSON.parse(JSON.stringify([state, claims]).replaceAll(stands, 'VALUE'));
      });
    });
    expect(seen[0]).toEqual(seen[1]);
    expect(JSON.stringify(seen)).not.toMatch(/mango|Wq8821k/);
  });

  it.each<[string, number[], number[]]>([
    ['whole', [], []],
    ['cut at the same letter', [18], [18]],
    ['cut at another letter', [18], [24]],
    ['cut only the second time', [], [18]],
  ])('stand once when it says the same again, %s', (_, first, second) => {
    const text = `The word is ${KEY} and it ends.`;
    for (const order of ordersOf(answered(5, text, first), answered(7, text, second))) {
      const { answers, left, steps, state, claims } = shown(...order);
      const whole = `The word is ${HIDDEN} and it ends.`;
      expect([answers, left, steps]).toEqual([[whole], [undefined, undefined], []]);
      expect([claims, state.lastMessage]).toEqual([[whole], whole]);
      // Nor is a piece of it the last word when the agent goes on.
      const work = runs('record', 9, 'c1', 'ls').slice(0, 1);
      expect(shown(...order, ...work).left[1]).toBeUndefined();
    }
  });

  it('are over with the whole of the last one, also when a piece of it was hidden as well', () => {
    const [first, half, rest] = [answered(5, KEY), says(7, 'mango-Wq88'), says(7.2, '21k')];
    const again = [
      ...[half, ends('record', 7.1, '[SECRET#2]', [half.id])],
      ...[rest, ends('record', 7.2, HIDDEN, [half.id, rest.id])],
    ];
    for (const order of ordersOf(first, { record: again, hook: ends('hook', 7.2, '21k') })) {
      const { answers, left } = shown(...order);
      expect([answers, left]).toEqual([[HIDDEN], [undefined, undefined]]);
    }
  });

  it('are one of the time of its last block, also when it is longer than what is kept of it', () => {
    const blocks = Array.from({ length: 40 }, (_, i) => `Part ${i} of it. ${LONG.slice(0, 300)}`);
    const record = blocks.flatMap((block, i) => {
      const text = blocks.slice(0, i + 1).join('\n\n');
      const hole = `\n… [${text.length - 8_000} chars omitted by Salidium] …\n`;
      const kept = text.length > 8_000 ? text.slice(0, 6_000) + hole + text.slice(-2_000) : text;
      return [says(5 + i / 10, block, 'one'), ends('record', 5 + i / 10, kept)];
    });
    const { page, state } = sessionOf(...begin, ...record);
    const { answer, later } = page.turns[0] ?? {};
    expect([answer?.at, later]).toEqual([record.at(-1)?.ts, []]);
    expect(answer?.text).toContain('Part 39 of it.');
    expect(state.turns[0]?.lastMessage).toContain('Part 39 of it.');
  });

  describe('when the daemon began again between two of the entries', () => {
    const [one, two] = ['[SECRET#1]', '[SECRET#7]'];

    it.each([
      [one, two, two],
      [one, one, two],
      [two, two, one],
      [two, one, one],
    ])('are one in two blocks, whatever number the value has: %s, %s, %s', (a, b, c) => {
      const blocks = (value: string) => `The word is ${value}.\n\nAll is done.`;
      const record = [
        ...[says(5, `The word is ${a}.`, 'm'), ends('record', 5, `The word is ${a}.`)],
        ...[says(5.1, 'All is done.', 'm'), ends('record', 5.1, blocks(b))],
      ];
      const hook = ends('hook', 5.1, blocks(c));
      for (let place = 0; place <= record.length; place += 1) {
        const all = shown(...record.slice(0, place), hook, ...record.slice(place));
        expect([all.answers, all.steps, all.left]).toEqual([
          [blocks(b)],
          [],
          [undefined, undefined],
        ]);
        expect(all.claims).toHaveLength(2);
      }
    });

    it('are the two of the record, whatever number the hooks give the value', () => {
      const texts = [`It is ${one}.`, `It is ${one}. More.`] as const;
      const [first, second] = texts.map((text, i) => ({
        record: [says(5 + 2 * i, text), ends('record', 5 + 2 * i, text)],
        hook: ends('hook', 5 + 2 * i, text.replace(one, two)),
      })) as [
        { record: StoredEvent[]; hook: StoredEvent },
        { record: StoredEvent[]; hook: StoredEvent },
      ];
      for (const order of ordersOf(first, second)) expect(shown(...order).answers).toEqual(texts);
      // The record of Codex ends the turn once, behind the second one.
      const codex = { ...first, record: first.record.slice(0, 1) };
      for (const order of ordersOf(codex, second)) {
        const { answers, steps, state } = shown(...order.map(byCodex));
        expect([answers, steps]).toEqual([[texts[1]], [texts[0]]]);
        // The state keeps the number with which it was told first.
        expect(state.lastMessage?.replace(two, one)).toBe(texts[1]);
      }
    });

    it('hide a value that only the last hook tells openly', () => {
      const open = (text: string) => ends('hook', 7, text);
      const says = answered(5, `It is ${KEY}.`);
      for (const [text, cuts] of [
        [`It is ${KEY}.`, []],
        [`It is ${KEY}. More.`, []],
        [`It is ${KEY}. More.`, [12]],
      ] as const) {
        const next = answered(7, text, [...cuts]);
        const hook = open(text.slice(cuts[0]));
        for (const order of [
          [...says.record, says.hook, ...next.record, hook],
          [...says.record, says.hook, hook, ...next.record],
          [...says.record, ...next.record, says.hook, hook],
          [says.hook, ...says.record, ...next.record, hook],
        ]) {
          const { answers, claims, state, steps } = shown(...order);
          expect(answers).toEqual([...new Set([says.text, next.text])]);
          expect(JSON.stringify([claims, state, steps])).not.toMatch(/mango|Wq8821k/);
        }
      }
    });
  });

  it('are told by the hook that comes late as well, and none takes the end of another', () => {
    const [one, more, again] = ['It is KEY.', 'It is KEY. More.', 'It is KEY. More. Again.'];
    const record = (at: number, text: string, value = HIDDEN) => {
      const words = text.replace('KEY', value);
      return [says(at, words), ends('record', at, words)];
    };
    const hook = (at: number, text: string, value = KEY) =>
      ends('hook', at, text.replace('KEY', value));
    const close = [...record(5, one), ...record(7, more)];
    const far = [...record(60, more), ...record(75, again)];
    const [first, second, third] = [one, more, again].map((text) => text.replace('KEY', HIDDEN));
    for (const [all, expected] of [
      [
        [...close, hook(7, one), hook(7.1, more)],
        [first, second],
      ],
      [
        [hook(7, one), hook(7.1, more), ...close],
        [first, second],
      ],
      [
        [...close, hook(7, one, '[SECRET#7]'), hook(7.1, more, '[SECRET#7]')],
        [first, second],
      ],
      [
        [...record(5, one), hook(5, one), ...far, hook(75, more), hook(75.1, again)],
        [first, second, third],
      ],
      // What the hook of the first one shows is no value of the second one.
      [
        [...record(5, one, KEY), ...record(7, one), hook(7, one), hook(7.1, one, HIDDEN)],
        [`It is ${KEY}.`, first],
      ],
    ] as const)
      expect(shown(...all).answers).toEqual(expected);
    // It tells when it came. The next answer was given before that.
    const { answers, state } = shown(hook(8, one), ...record(5, one), ...record(7, 'Done.'));
    expect([answers, state.lastMessage]).toEqual([[first, 'Done.'], 'Done.']);
    const other = record(7, one, '[SECRET#2]');
    const both = shown(hook(8, one, HIDDEN), ...record(5, one), ...other);
    expect(both.state.lastMessage).toBe('It is [SECRET#2].');
  });

  it.each([
    ['nobody hides the value', KEY, KEY],
    ['the hooks hide it', KEY, HIDDEN],
    ['the record hides it', HIDDEN, KEY],
    ['both hide it, under two numbers', HIDDEN, '[SECRET#7]'],
  ])('stand once in every order, and the last one is the last word: %s', (_, ...values) => {
    // The same words come again, much later or behind others at one moment.
    const [open, more] = [`It is ${KEY}.`, `It is ${KEY}. More.`];
    for (const [words, times] of [
      [
        [open, open, more, open],
        [2, 2.6, 5.6, 7.1],
      ],
      [
        [open, more, open, 'Done.'],
        [2, 3.5, 11.5, 13],
      ],
      [
        [more, open, 'Done.', open],
        [2, 5, 35, 36.5],
      ],
    ] as const) {
      const [record, hooks] = values.map((value, way) =>
        words.map((text, i) => {
          const [at, said] = [times[i] ?? 0, text.replace(KEY, value)];
          return way === 0 ? [says(at, said), ends('record', at, said)] : [ends('hook', at, said)];
        }),
      ) as [StoredEvent[][], StoredEvent[][]];
      const told = values.some((value) => value === HIDDEN) ? HIDDEN : KEY;
      const expected = [...new Set(words)].map((text) => text.replace(KEY, told));
      for (const all of mergesOf(record, hooks)) {
        const { page, state } = sessionOf(...begin, ...all.flat());
        const { answer, later = [] } = page.turns[0] ?? {};
        const texts = [answer, ...later].map((said) => unnumbered(said?.text ?? ''));
        expect(texts).toEqual(expected.map(unnumbered));
        expect(unnumbered(state.turns[0]?.lastMessage ?? '')).toBe(
          unnumbered(words.at(-1)?.replace(KEY, told) ?? ''),
        );
      }
    }
  });

  it('leave no value open where the hook of the last one has the words of an earlier one', () => {
    const [open, times] = [`It is ${KEY}.`, [2, 3.5, 11.5, 13]];
    const words = [open, open, 'Done.', open];
    const record = words.flatMap((text, i) => {
      const at = times[i] ?? 0;
      return [says(at, text), ends('record', at, text)];
    });
    // The daemon began again before the second one, so the value has another number there.
    const hidden = [`It is ${HIDDEN}.`, 'It is [SECRET#7].', 'Done.', `It is ${HIDDEN}.`];
    const hooks = hidden.map((text, i) => ends('hook', times[i] ?? 0, text));
    for (const all of mergesOf(record, hooks)) {
      const { page, state } = sessionOf(...begin, ...all);
      expect(JSON.stringify([page, state])).not.toContain(KEY);
    }
  });

  it('are over with their last piece, and with the record of Codex', () => {
    const [one, two, three] = ['Done.', 'More.', 'Done.'].map((text, i) =>
      answered(5 + 2 * i, text),
    ) as [ReturnType<typeof answered>, ReturnType<typeof answered>, ReturnType<typeof answered>];
    const hooks = [one.hook, two.hook, three.hook];
    // Before the record tells of the last one, its hook is no second one of the first.
    expect(shown(...hooks, ...one.record).state.lastMessage).toBe('Done.');
    // One in blocks or in pieces is over with the last of them.
    const pieces = ['It begins he', 're. It goes on', ' and ends.'];
    const long = cut(5, pieces, pieces.join(''), true);
    const { endedAt, otherEnds = [] } = sessionOf(...begin, ...long).state.turns[0] ?? {};
    const times = long.filter(({ kind }) => kind === 'turn.ended').map(({ ts }) => ts);
    expect(endedAt).toBe(times.at(-1));
    expect(new Set([endedAt, ...otherEnds])).toEqual(new Set(times));
    // Codex ends a turn once in its record, and a hook that comes later does not end it earlier.
    const inOne = [...one.record.slice(0, 1), ...two.record.slice(0, 1), ...three.record];
    const late = ends('hook', 9.5, 'More.');
    const [turn] = sessionOf(...begin, ...[...inOne, ...hooks, late].map(byCodex)).state.turns;
    expect(turn).toMatchObject({ endedAt: three.record.at(-1)?.ts, lastMessage: 'Done.' });
  });

  it('are hidden by their hooks when the record read both before the value was known', () => {
    const [one, two] = [5, 7].map((at) => ({
      record: [says(at, `It is ${KEY}.`), ends('record', at, `It is ${KEY}.`)],
      hook: ends('hook', at, `It is ${HIDDEN}.`),
    })) as [ReturnType<typeof answered>, ReturnType<typeof answered>];
    const codex = { ...one, record: one.record.slice(0, 1) };
    // Without the hooks nobody knows it.
    for (const [index, order] of [ordersOf(one, two), ordersOf(codex, two)].entries())
      for (const all of order.slice(0, -1)) {
        const { answers, state } = shown(...(index ? all.map(byCodex) : all));
        expect([answers, state.lastMessage]).toEqual([[`It is ${HIDDEN}.`], `It is ${HIDDEN}.`]);
      }
  });

  it('hide what an earlier one hid, also when the record of the next one is not read yet', () => {
    const before = [says(5, `It is ${HIDDEN}.`), ends('record', 5, `It is ${HIDDEN}.`)];
    const hooks = [ends('hook', 5, `It is ${KEY}.`), ends('hook', 60, `It is ${KEY}. More.`)];
    expect(shown(...before, ...hooks).answers).toEqual([
      `It is ${HIDDEN}.`,
      `It is ${HIDDEN}. More.`,
    ]);
  });

  it('give a value the number that it has in the nearest one', () => {
    const { steps } = shown(
      says(3, `I look at ${OTHER}.`),
      ...[says(5, `It is ${HIDDEN}.`), ends('record', 5, `It is ${HIDDEN}.`)],
      ...[says(7, 'It is [SECRET#2].'), ends('record', 7, 'It is [SECRET#2].')],
      ends('hook', 7, `It is ${OTHER}.`),
    );
    expect(steps).toEqual(['I look at [SECRET#2].']);
  });

  it('are two also when only the end in the record hides what its message shows', () => {
    const { answers } = shown(
      ...[says(5, `It is ${KEY}.`), ends('record', 5, `It is ${HIDDEN}.`)],
      says(7, `It is ${KEY}. It is not ${OTHER}.`),
      ends('record', 7, `It is ${HIDDEN}. It is not [SECRET#2].`),
    );
    expect(answers).toEqual([`It is ${HIDDEN}.`, `It is ${HIDDEN}. It is not [SECRET#2].`]);
  });

  it('are the last one in Codex, and the one before is a word on the way', () => {
    const [first, second] = [`It is ${HIDDEN}.`, 'It is [SECRET#2].'];
    const entry = (at: number, text: string) => ({
      record: [says(at, text)],
      hook: ends('hook', at, text),
    });
    const [before, last] = [entry(5, first), entry(7, second)];
    last.record.push(ends('record', 7, second));
    for (const order of ordersOf(before, last).map((events) => events.map(byCodex))) {
      const { answers, steps, state } = shown(...order);
      expect([answers, steps, state.lastMessage]).toEqual([[second], [first], second]);
      expect(pageOf(...begin, ...order).turns[0]?.answer?.at).toBe(last.record[0]?.ts);
    }
    // It can say the same both times.
    const same = [says(5, second), ends('hook', 5, second), ...last.record, last.hook].map(byCodex);
    expect(pageOf(...begin, ...same).turns[0]?.answer?.at).toBe(last.record[0]?.ts);
  });

  it('are in Codex not taken for a message that is not their own', () => {
    const [message, hook] = [says(5, `It is ${HIDDEN}.`), ends('hook', 5, `It is ${KEY}.`)];
    const [far, next] = [60, 6].map((at) => ends('hook', at, `It is ${OTHER}.`));
    if (!far || !next) throw new Error('missing');
    // The message of the later one was not read yet.
    for (const all of [
      [message, far],
      [far, message],
    ]) {
      const { answers, state } = shown(...all.map(byCodex));
      expect([answers, state.lastMessage]).toEqual([[`It is ${OTHER}.`], `It is ${OTHER}.`]);
    }
    for (const all of [
      [message, hook, next],
      [hook, next, message],
    ]) {
      const { answers, state } = shown(...all.map(byCodex));
      expect([answers, state.lastMessage]).toEqual([
        [`It is ${HIDDEN}.`, `It is ${OTHER}.`],
        `It is ${OTHER}.`,
      ]);
      expect(JSON.stringify(sessionOf(...begin, ...all.map(byCodex)).state)).not.toContain(KEY);
    }
  });
});

describe('an answer and its hooks', () => {
  const [open, hidden] = [`It is ${KEY}.`, `It is ${HIDDEN}.`];
  const record = [says(5, hidden), ends('record', 5, hidden)];
  const stateAfter = (...events: StoredEvent[]) => sessionOf(...begin, ...events).state;

  it('are one where two hooks are installed, also when only one of them hides the value', () => {
    const [first, second] = [ends('hook', 5, open), ends('hook', 5.01, hidden)];
    for (const all of [
      [...record, first, second],
      [...record, second, first],
      [first, second, ...record],
      [second, first, ...record],
      [first, ...record, second],
    ]) {
      const { answers, claims } = shown(...all);
      expect([answers, claims]).toEqual([[hidden], [hidden]]);
      expect(JSON.stringify(stateAfter(...all))).not.toContain(KEY);
    }
    // The record wrote the last block of it down only after both.
    const late = [says(5, hidden), ends('record', 5.5, hidden)];
    expect(shown(...late, second, first).answers).toEqual([hidden]);
    // Both know only the last piece of one that was cut.
    for (const [whole, last, piece = last] of [
      [hidden, 'go-Wq8821k.'],
      [`It is here. ${HIDDEN}`, `ere. ${KEY}`, `ere. ${HIDDEN}`],
    ] as const) {
      const pieces = [whole === hidden ? 'It is man' : 'It is h', piece];
      const both = [5.1, 5.11].map((at) => ends('hook', at, last));
      for (const all of mergesOf(cut(5, pieces, whole), both)) {
        const { answers, claims, state } = shown(...all);
        expect([answers, claims, state.lastMessage]).toEqual([[whole], [whole], whole]);
      }
    }
    // Much later it can be another one, of which the record is not read yet.
    const another = ends('hook', 60, `It is ${OTHER}.`);
    expect(shown(...record, second, another).answers).toEqual([hidden, `It is ${OTHER}.`]);
  });

  it('ask one question where two hooks are installed, and keep the words when the agent goes on', () => {
    const [first, second] = [5, 5.3].map((at) => ends('hook', at, 'Shall I go on?'));
    if (!first || !second) throw new Error('missing');
    const asked = [says(5, 'Shall I go on?'), ends('record', 5, 'Shall I go on?')];
    for (const all of [
      [first, second],
      [...asked, first, second],
      [first, second, ...asked],
    ])
      expect(shown(...all).waits).toEqual(['Shall I go on?']);
    const work = runs('record', 5.4, 'c1', 'ls').slice(0, 1);
    const { turns } = stateAfter(...asked, first, ...work, second);
    expect(turns[0]?.lastMessage).toBe('Shall I go on?');
  });

  it('need no second copy of the words', () => {
    const { turns } = stateAfter(...record, ends('hook', 5, hidden));
    expect(turns[0]?.accounts).toBeUndefined();
  });

  it('have the words of the hook until the record has all, and the earlier time', () => {
    const all = `${hidden}\n\nDone.`;
    const { answers, state } = shown(...record, ends('hook', 5, all));
    expect([answers, state.lastMessage]).toEqual([[all], all]);
    const [early, late] = [ends('hook', 5, hidden), [says(5, hidden), ends('record', 5.5, hidden)]];
    expect(pageOf(...begin, ...late, early).turns[0]?.answer?.at).toBe(early.ts);
  });

  it('hide the value also when the agent is at work again, and in what it said last', () => {
    const work = runs('record', 6, 'c1', 'ls').slice(0, 1);
    const read = [says(5, open), ends('record', 5, open)];
    for (const all of [
      [...record, ...work, ends('hook', 5, open)],
      [...work, ends('hook', 5, hidden), ...read],
    ])
      expect(JSON.stringify(stateAfter(...all))).not.toContain(KEY);
    const broken = told('record', 8, { kind: 'turn.ended', outcome: 'interrupted' });
    const all = [...record, says(6, `I look at ${KEY}.`), ends('hook', 5, open), broken];
    expect(shown(...all).left[1]).toMatchObject({ text: `I look at ${HIDDEN}.` });
    // It does not change that the person stopped the agent, or that it failed, much later.
    for (const outcome of ['interrupted', 'failed']) {
      const over = told('record', 60, { kind: 'turn.ended', outcome });
      const state = stateAfter(...record, ...work, over, ends('hook', 5, open));
      expect(state.turns[0]).toMatchObject({ endedAt: over.ts, outcome });
      expect(JSON.stringify(state)).not.toContain(KEY);
      const late = stateAfter(...record, ...work, over, ends('hook', 7, 'Done.')).turns[0];
      expect(late).toMatchObject({ endedAt: over.ts, outcome, lastMessage: 'Done.' });
    }
  });

  it('are no words behind the answer when the message has another number', () => {
    const message = says(5.3, hidden);
    expect(shown(ends('hook', 5, 'It is [SECRET#7].'), message).left).toEqual([
      undefined,
      undefined,
    ]);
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

  it('has the hidden name also in what is kept of it from before a command', () => {
    const oneHunk = (line: string) => [
      {
        ...{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
        lines: ['-export const key = 1;', `+${line}`],
      },
    ];
    const lists = (way: 'hook' | 'record', path: string, more = {}) => {
      const [called, ended] = runs(way, 6, 'c1', 'npm test');
      const change = { path, change: 'update', linesAdded: 1, linesRemoved: 1, applied: true };
      const { result, ...rest } = ended as StoredEvent & { result: object };
      const files = [{ ...change, ...more }];
      return [called, { ...rest, result: { ...result, changed: { files } } }];
    };
    const marks = (path: string) =>
      told('record', 8, {
        ...{ kind: 'file.located', files: [] },
        shared: { callId: 'c1', paths: [path] },
      });
    /** An edit that writes this value into the file. */
    const writes = (way: 'hook' | 'record', at: number, id: string, value: string) => {
      const path = way === 'hook' ? open : hidden;
      const hunks = oneHunk(`export const key = '${value}';`);
      const change = { path, change: 'update', linesAdded: 1, linesRemoved: 1, applied: true };
      return [
        called(way, at, id, path),
        told(way, at + 1, {
          ...{ kind: 'tool.completed', callId: id, toolName: 'Edit', isError: false },
          result: { kind: 'fileChanges', changes: [{ ...change, hunks }] },
        }),
      ];
    };
    const [firstOpen, secondOpen] = [writes('hook', 2, 'e1', KEY), writes('hook', 4, 'e2', OTHER)];
    const [first, second] = [
      writes('record', 2, 'e1', HIDDEN),
      writes('record', 4, 'e2', '[SECRET#2]'),
    ];
    const [listOpen, list] = [lists('hook', open), lists('record', hidden)];
    const all = [
      [firstOpen, secondOpen, listOpen, first, second, list, marks(hidden)],
      [firstOpen, secondOpen, listOpen, marks(open), first, second, list],
      [first, secondOpen, listOpen, second, list, marks(hidden)],
      [first, second, list, marks(hidden)],
    ].map((events) =>
      sessionOf(asks('record', 1, 'Change it'), ...(events.flat() as StoredEvent[])),
    );
    for (const { state, page } of all) {
      const text = JSON.stringify([state.files, state.activities, page]);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(OTHER);
      // Beside the other session the file is as the second edit of this one left it.
      expect(page.files.list.map(({ path, step, changes }) => [path, step, changes])).toEqual([
        [`src/${HIDDEN}.ts`, 'e2', 2],
      ]);
      expect(JSON.stringify(page.files.list)).toContain('[SECRET#2]');
    }
    // An edit that was told without its lines gets them too, and so does the list after it.
    const { state: bare } = sessionOf(
      ...[asks('record', 1, 'Change it'), called('hook', 4, 'e2', open)],
      ...([edits('hook', 5, 'e2', open), listOpen, second].flat() as StoredEvent[]),
    );
    expect(bare.files[hidden]).toMatchObject({ lastCallId: 'c1', before: { lastCallId: 'e2' } });
    expect(JSON.stringify(bare.files[hidden]?.lastHunks)).toContain('[SECRET#2]');
    expect(JSON.stringify(bare.files[hidden]?.before?.lastHunks)).toContain('[SECRET#2]');
    // One patch changed two files, and one of them was moved since.
    const patches = (way: 'hook' | 'record', values: [string, string]) => {
      const changes = values.map((value, i) => ({
        ...{ path: `/repo/app/src/part-${i}.ts`, change: 'update', linesAdded: 1, linesRemoved: 1 },
        ...{ applied: true, hunks: oneHunk(`export const part${i} = '${value}';`) },
      }));
      return [
        called(way, 2, 'p1', '/repo/app/src/part-0.ts'),
        told(way, 3, {
          ...{ kind: 'tool.completed', callId: 'p1', toolName: 'Edit', isError: false },
          result: { kind: 'fileChanges', changes },
        }),
      ];
    };
    const { state: both } = sessionOf(
      asks('record', 1, 'Change it'),
      ...patches('hook', [KEY, OTHER]),
      ...runs('record', 6, 'c1', 'mv src/part-0.ts src/first.ts && mv src/part-1.ts src/next.ts'),
      ...patches('record', [HIDDEN, '[SECRET#2]']),
    );
    expect(
      Object.values(both.files).map(({ path, lastHunks }) => [path, lastHunks?.[0]?.lines[1]]),
    ).toEqual([
      ['/repo/app/src/first.ts', `+export const part0 = '${HIDDEN}';`],
      ['/repo/app/src/next.ts', "+export const part1 = '[SECRET#2]';"],
    ]);
    // The list can name the file with the hidden name before the edit has it.
    const { state: late } = sessionOf(
      asks('record', 1, 'Change it'),
      ...([firstOpen, list, first].flat() as StoredEvent[]),
    );
    expect(JSON.stringify(late.files)).not.toContain(KEY);
    expect(JSON.stringify(late.files[hidden]?.lastHunks)).toContain(HIDDEN);
    // A command that lists its own lines keeps them.
    const own = lists('hook', open, { hunks: oneHunk('export const tax = 2;') });
    const { state } = sessionOf(
      asks('record', 1, 'Change it'),
      ...([firstOpen, secondOpen, own, first, second].flat() as StoredEvent[]),
    );
    expect(JSON.stringify(state.files)).not.toContain(OTHER);
    expect(JSON.stringify(state.files)).toContain('tax = 2');
  });

  it.each([
    ['moved', ['mv src/pay.ts src/paid.ts']],
    ['moved onto a file that is there', ['mv src/pay.ts src/tax.ts']],
    ['moved twice', ['mv src/pay.ts src/paid.ts', 'mv src/paid.ts src/last.ts']],
    ['written by a command that lists it', ['sed -i s/1/2/ src/pay.ts'], '/repo/app/src/pay.ts'],
    ['removed', ['rm src/pay.ts']],
    ['copied over and written again', ['cp src/pay.ts src/paid.ts', 'sed -i s/1/2/ src/pay.ts']],
  ])(
    'hides a value in the lines of a file that was %s before the better record came',
    (_, then, listed = '') => {
      const edit = (way: 'hook' | 'record', at: number, id: string, name: string, line: string) => {
        const path = `/repo/app/src/${name}.ts`;
        const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 };
        const hunks = [{ ...hunk, lines: ['-export const key = 1;', `+${line}`] }];
        const change = { path, change: 'update', linesAdded: 1, linesRemoved: 1, applied: true };
        return [
          called(way, at, id, path),
          told(way, at + 1, {
            ...{ kind: 'tool.completed', callId: id, toolName: 'Edit', isError: false },
            result: { kind: 'fileChanges', changes: [{ ...change, hunks }] },
          }),
        ];
      };
      const tax = (way: 'hook' | 'record', value: string) =>
        edit(way, 2, 'e0', 'tax', `export const tax = '${value}';`);
      const pay = (way: 'hook' | 'record', value: string) =>
        edit(way, 4, 'e1', 'pay', `export const key = '${value}';`);
      const steps = (way: 'hook' | 'record') =>
        then.map((command, i) => {
          const [called, ended] = runs(way, 6 + 2 * i, `c${i}`, command);
          const { result, ...rest } = ended as StoredEvent & { result: object };
          const change = { change: 'update', linesAdded: 1, linesRemoved: 1, applied: true };
          const changed = { files: listed ? [{ ...change, path: listed }] : [] };
          return [
            called,
            listed ? { ...rest, result: { ...result, changed } } : ended,
          ] as StoredEvent[];
        });
      const open = [tax('hook', OTHER), pay('hook', KEY)];
      const hidden = [tax('record', '[SECRET#2]'), pay('record', HIDDEN)];
      const from = (...events: StoredEvent[][]) =>
        sessionOf(asks('record', 1, 'Change it'), ...(events.flat() as StoredEvent[]));
      const linesIn = ({ page }: ReturnType<typeof from>) =>
        page.files.list.map(({ path, hunks }) => [path, hunks]);
      const inOrder = linesIn(from(...hidden, ...steps('record')));
      for (const session of [
        from(...open, ...steps('hook'), ...hidden, ...steps('record')),
        from(...open, ...steps('record'), ...hidden),
        from(...open, ...steps('hook'), ...steps('record'), ...hidden),
      ]) {
        const text = JSON.stringify([session.state, session.page]);
        expect(text).not.toContain(KEY);
        expect(text).not.toContain(OTHER);
        expect(linesIn(session)).toEqual(inOrder);
      }
    },
  );
});
