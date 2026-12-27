import type { CanonicalEvent, ProviderId, StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import { taskAt, tasksOf } from './subagentRounds.ts';

const ID = 'claude-code:ends';
const at = (seconds: number) =>
  new Date(Date.parse('2026-08-16T10:00:00.000Z') + seconds * 1000).toISOString();

type Kind = CanonicalEvent['kind'];
let count = 0;
const told =
  (channel: 'hook' | 'transcript') =>
  (seconds: number, kind: Kind, rest: object = {}, id = `${kind}:${count++}`) =>
    ({
      id: `${ID}#${id}`,
      sessionId: ID,
      ts: at(seconds),
      tsSource: channel === 'hook' ? 'ingest' : 'provider',
      turnId: 'p1',
      source: { provider: 'claude-code', channel },
      kind,
      ...rest,
    }) as unknown as StoredEvent;
const hook = told('hook');
const record = told('transcript');

const a = { subagentId: 'a' };
const begin = (tell = hook) => [
  tell(0, 'session.started', { cwd: '/w/shop' }),
  tell(0, 'turn.started', { prompt: 'Build it' }),
];
const calls = (seconds: number, callId: string, tell = hook) =>
  tell(seconds, 'tool.called', {
    callId,
    toolName: 'Agent',
    input: { kind: 'subagent', description: 'Build it' },
    title: 'Delegate: Build it',
  });
const cameBack = (
  seconds: number,
  callId: string,
  result: Partial<Extract<ToolResult, { kind: 'subagent' }>> = {},
  tell = hook,
) =>
  tell(seconds, 'tool.completed', {
    callId,
    toolName: 'Agent',
    result: { kind: 'subagent', agentId: 'a', status: 'completed', ...result },
    isError: false,
  });
const works = (seconds: number, callId: string, tell = hook) =>
  tell(seconds, 'tool.called', {
    agentId: 'a',
    callId,
    toolName: 'Bash',
    input: { kind: 'command', command: `rm ${callId}` },
    title: `Run: rm ${callId}`,
  });

function read(events: readonly StoredEvent[], now = 1, provider: ProviderId = 'claude-code') {
  const state = createInitialState({
    sessionId: ID,
    provider,
    providerSessionId: 'ends',
  });
  const log = [...events.entries()].flatMap(([seq, event]) =>
    applyEvent(state, { ...event, seq }).map((change) => change.summary),
  );
  const view = projectSession(state, Date.parse(state.lastEventAt ?? '') + now * 1000);
  return { state, view, log, lane: state.subagents.a };
}

/** Each order in which two ways can tell, each of them in its own order. */
function orders<T>(one: T[], other: T[]): T[][] {
  const [x, y] = [one[0], other[0]];
  if (x === undefined || y === undefined) return [[...one, ...other]];
  return [
    ...orders(one.slice(1), other).map((rest) => [x, ...rest]),
    ...orders(one, other.slice(1)).map((rest) => [y, ...rest]),
  ];
}

describe('a subagent that is sent on', () => {
  it.each([
    ['other words', ['Built.', 'Three tests fail.']],
    ['the same words', ['Done.', 'Done.']],
  ])('is at work or over as it was told last, in each order of both ways: %s', (_, reports) => {
    const runs = (tell: typeof hook, late: number) =>
      reports.flatMap((lastMessage, run) => [
        { step: run * 2, event: tell(run * 20 + 2, 'subagent.started', a) },
        {
          step: run * 2 + 1,
          event: tell(run * 20 + 10 + late, 'subagent.ended', { ...a, lastMessage }),
        },
      ]);
    const all = orders(runs(hook, 0), runs(record, 1));
    const wrong = all.flatMap((order) =>
      order.flatMap((_, i) => {
        const told = order.slice(0, i + 1);
        const last = Math.max(...told.map(({ step }) => step));
        const { lane, log } = read([...begin(), ...told.map(({ event }) => event)]);
        const isRight =
          (lane?.endedAt !== undefined) === (last % 2 === 1) &&
          lane?.lastMessage === reports[Math.floor((last - 1) / 2)] &&
          log.filter((line) => line.startsWith('Subagent finished')).length <= 2;
        return isRight ? [] : [told.map(({ event }) => event.id)];
      }),
    );
    expect(all).toHaveLength(70);
    expect(wrong).toEqual([]);
  });

  const first = [
    ...begin(),
    calls(1, 'one'),
    hook(2, 'subagent.started', a),
    cameBack(3, 'one', { status: 'launched' }),
    hook(10, 'subagent.ended', { ...a, lastMessage: 'Built.' }),
  ];
  const sentOn = [...first, hook(21, 'subagent.started', a)];

  it('still asks when the end that was told before is told again', () => {
    const asks = hook(26, 'permission.requested', {
      agentId: 'a',
      toolName: 'Bash',
      summary: 'Run: rm x',
    });
    const again = record(27, 'subagent.ended', { ...a, lastMessage: 'Built.' });
    const { state, lane } = read([...sentOn, works(25, 'x'), asks, again]);
    expect(state.waits).toMatchObject([{ agentId: 'a', callId: 'x' }]);
    expect(lane?.endedAt).toBeUndefined();
  });

  it('is at work since then', () => {
    const { view } = read([...sentOn, hook(3000, 'subagent.started', a)]);
    expect(view.strip.activeTitle).toBe('Subagent: Build it');
    expect(view.strip.activeSince).toBe(at(3000));
  });

  it('goes on after the turn, but not after the session', () => {
    const over = [...sentOn, hook(30, 'turn.ended', { outcome: 'completed' })];
    expect(read(over).view.subagents[0]?.endedAt).toBeUndefined();
    expect(read([...over, hook(40, 'session.ended')]).view.subagents[0]?.endedAt).toBe(at(40));
  });

  it('shows nothing on the page of how its ends are told apart', () => {
    const { lane, view } = read([...sentOn, works(25, 'x')]);
    const told = ['rounds', 'newestCall'];
    expect(Object.keys(lane ?? {})).toEqual(expect.arrayContaining(told));
    const shown = Object.keys(view.subagents[0] ?? {});
    expect(shown).toContain('lastMessage');
    expect(shown.filter((key) => told.includes(key))).toEqual([]);
  });

  it('is not known by a hook of its first start that arrives after its report', () => {
    const start = hook(12, 'subagent.started', a);
    const end = hook(10, 'subagent.ended', { ...a, lastMessage: 'Built.' });
    const { lane } = read([...begin(), calls(1, 'one'), end, cameBack(11, 'one'), start]);
    expect(lane?.endedAt).toBe(at(10));
  });

  it.each([
    ['after its report', []],
    ['and used a tool', [works(25, 'x', record)]],
  ])('by a second call reports what that one brings: %s', (_, between) => {
    const { lane } = read([
      ...begin(record),
      calls(1, 'one', record),
      cameBack(10, 'one', { summaryExcerpt: 'Built.' }, record),
      calls(20, 'two', record),
      ...between,
      cameBack(30, 'two', { summaryExcerpt: 'Three tests fail.' }, record),
    ]);
    expect(lane).toMatchObject({ endedAt: at(30), lastMessage: 'Three tests fail.' });
  });

  it('by a second call is at work when that one comes back at once', () => {
    const { lane } = read([
      ...first,
      calls(20, 'two'),
      cameBack(21, 'two', { status: 'launched' }),
    ]);
    expect(lane?.endedAt).toBeUndefined();
  });
});

describe('a subagent that is over', () => {
  const start = [...begin(), hook(2, 'subagent.started', a)];
  const end = (tell: typeof hook, seconds: number, lastMessage?: string) =>
    tell(seconds, 'subagent.ended', { ...a, lastMessage });
  const finished = ({ log }: ReturnType<typeof read>) =>
    log.filter((line) => line.startsWith('Subagent finished')).length;

  it.each([
    ['one way', [end(record, 10, 'Built.')]],
    ['both ways', [end(hook, 10, 'Built.'), end(record, 11, 'Built.')]],
  ])('does not end again when it is stopped after a report told by %s', (_, ends) => {
    const over = read([...start, ...ends]);
    const stopped = read([...start, ...ends, end(record, 40)]);
    expect(stopped.lane).toEqual(over.lane);
    expect(finished(stopped)).toBe(1);
  });

  it('has the newest report when a hook sent it back before it was over', () => {
    const { lane, log } = read([...start, end(hook, 10, 'Built.'), end(hook, 14, 'Tested too.')]);
    expect(lane).toMatchObject({ endedAt: at(14), lastMessage: 'Tested too.' });
    expect(log.filter((line) => line.startsWith('Subagent finished'))).toHaveLength(1);
  });

  it('keeps a short report apart from a longer one that begins like it', () => {
    const events = [end(hook, 10, 'Done.'), end(record, 31, 'Done. Three tests fail.')];
    expect(read([...start, ...events]).lane?.lastMessage).toBe('Done. Three tests fail.');
  });
});

describe('a subagent of which each way tells late, or not at all', () => {
  const starts = (seconds: number, tell = hook) => tell(seconds, 'subagent.started', a);
  const ends = (seconds: number, lastMessage?: string, tell = hook) =>
    tell(seconds, 'subagent.ended', { ...a, lastMessage });
  /** The record tells so that a message sent it on. */
  const isSentOn = (seconds: number) =>
    record(seconds, 'subagent.started', a, `subagent:a:start:message:${seconds}`);
  const stops = (seconds: number) => record(seconds, 'turn.ended', { outcome: 'interrupted' });
  const fails = (seconds: number, callId: string) =>
    record(seconds, 'tool.failed', { callId, toolName: 'Agent', cause: 'error', errorExcerpt: '' });
  const ONE = 'Three tests fail.';
  const TWO = 'Two files.';
  const waited = [
    ...begin(),
    calls(1, 'one'),
    starts(1.3),
    ends(8, ONE),
    cameBack(8.1, 'one', { summaryExcerpt: ONE }, record),
  ];
  const old = (seconds: number, kind: Kind, part: string, rest = {}) =>
    hook(seconds, kind, { ...a, ...rest }, `subagent:a:${part}`);

  it.each<[what: string, events: StoredEvent[], endedAt: number, report?: string]>([
    [
      'is over with the turn that waited for it a second time',
      [...waited, calls(10, 'two'), starts(10.2), works(12, 'x'), stops(18)],
      18,
      ONE,
    ],
    [
      'is over with the second call when that one failed',
      [...waited, calls(10, 'two'), starts(10.2), works(12, 'x'), fails(18, 'two')],
      18,
      ONE,
    ],
    [
      'is over with the turn when only a call of its own showed that it was sent on',
      [
        ...begin(record),
        calls(1, 'one', record),
        cameBack(8, 'one', { summaryExcerpt: ONE }, record),
        calls(10, 'two', record),
        works(12, 'x', record),
        stops(18),
      ],
      18,
      ONE,
    ],
    [
      'is over when it was stopped without words after a report whose hook came late',
      [
        ...begin(),
        calls(1, 'one'),
        starts(1.3),
        cameBack(8.1, 'one', { summaryExcerpt: ONE }, record),
        ends(8.4, ONE),
        isSentOn(10.1),
        starts(10.2),
        ends(20.3, undefined, record),
      ],
      20.3,
      ONE,
    ],
    [
      'has the report that the record tells after the turn had closed it',
      [
        ...begin(),
        calls(1, 'one'),
        old(1.3, 'subagent.started', 'start'),
        old(8, 'subagent.ended', 'end', { lastMessage: ONE }),
        cameBack(8.1, 'one', { summaryExcerpt: ONE }, record),
        works(35, 'x'),
        hook(36, 'tool.completed', {
          agentId: 'a',
          callId: 'x',
          toolName: 'Bash',
          result: {
            kind: 'command',
            outputExcerpt: '',
            exit: { observation: 'inferred-success' },
          },
          isError: false,
        }),
        hook(42, 'turn.ended', { outcome: 'completed' }),
        isSentOn(30),
        ends(40.2, TWO, record),
      ],
      40.2,
      TWO,
    ],
    [
      'is over when the hook of its second start comes after that end',
      [...waited, ends(12.2, TWO), starts(14.2)],
      12.2,
      TWO,
    ],
    [
      'is over when the hook of its second start comes after both accounts of that end',
      [...waited, isSentOn(10.1), ends(12.2, TWO), ends(12.4, TWO, record), starts(14.2)],
      12.2,
      TWO,
    ],
    [
      'is over when the hook of its last call comes after the end, and the record tells its time',
      [...waited, starts(10.2), ends(12.2, TWO), works(12.9, 'x'), works(11.8, 'x', record)],
      12.2,
      TWO,
    ],
    [
      'is over with the turn when the hook of the call came after its first line',
      [...begin(), starts(1.2, record), starts(1.55), calls(1.6, 'one'), stops(18)],
      18,
    ],
    [
      'is over with the turn when the hook of the request came after its first line',
      [
        hook(0, 'session.started', { cwd: '/w/shop' }),
        starts(1.2, record),
        hook(1.4, 'turn.started', { prompt: 'Build it' }),
        calls(1.6, 'one'),
        stops(18),
      ],
      18,
    ],
    [
      'is over with a failed call whose hook came after its first line',
      [...begin(), starts(1.55), calls(1.6, 'one'), starts(1.2, record), fails(8, 'one')],
      8,
    ],
    [
      'is over with the turn when only its first line and the late hook of the call were read',
      [...begin(), starts(1.2, record), calls(1.6, 'one'), stops(18)],
      18,
    ],
    [
      'is over with its third end, of which a hook told before the record told the second',
      [
        ...begin(),
        old(1.3, 'subagent.started', 'start'),
        old(8, 'subagent.ended', 'end', { lastMessage: ONE }),
        ends(30.4, 'All tests pass.'),
        isSentOn(19.8),
        ends(22, TWO, record),
        isSentOn(26),
        ends(30.7, 'All tests pass.', record),
      ],
      30.4,
      'All tests pass.',
    ],
    [
      'has its newest report when the record tells the first one after the second end',
      [
        ...begin(),
        starts(1.3),
        starts(20.2),
        ends(30, TWO),
        ends(30.5, ONE, record),
        ends(31, TWO, record),
      ],
      30,
      TWO,
    ],
    [
      'is over with its second end when the hook of its call came after it was sent on',
      [
        ...begin(),
        calls(1, 'one'),
        starts(1.3),
        ends(8.4, 'Done.'),
        starts(9.2),
        cameBack(9.5, 'one', { summaryExcerpt: 'Done.' }),
        isSentOn(9.3),
        works(12, 'x'),
        ends(16.9, 'Done.'),
      ],
      16.9,
      'Done.',
    ],
  ])('%s', (_, events, endedAt, report) => {
    const { lane, view } = read(events, 3600);
    expect(lane?.endedAt).toBe(at(endedAt));
    expect(lane?.lastMessage).toBe(report);
    expect(view.subagents).toMatchObject([{ endedAt: at(endedAt) }]);
  });

  const LONG = 'Each file was read and compared with the one before it. '.repeat(9);
  const again = [starts(12), ends(20, TWO)];
  const b = { subagentId: 'b' };
  const type = (agentType: string, seconds: number) =>
    hook(seconds, 'subagent.started', { ...a, agentType });
  const asks = hook(5, 'permission.requested', {
    agentId: 'a',
    toolName: 'Bash',
    summary: 'Run: rm x',
  });
  const callsBeside = hook(1, 'tool.called', {
    callId: 'one',
    toolName: 'Agent',
    input: { kind: 'subagent', description: 'Build it', background: true },
    title: 'Delegate: Build it',
  });
  const callsFrom = (agentId: string, seconds: number, callId: string) =>
    ({ ...calls(seconds, callId), agentId }) as StoredEvent;
  const launched = [
    ...begin(),
    calls(1, 'one'),
    starts(1.3),
    cameBack(1.5, 'one', { status: 'launched' }),
  ];

  it.each<[what: string, events: StoredEvent[], seen: object]>([
    [
      'has the end of its first round, also when the record puts a warning before the words',
      [...launched, ends(8, ONE), ...again, ends(20.5, `It wrote a file.\n\n${ONE}`, record)],
      { endedAt: at(20), lastMessage: TWO },
    ],
    [
      'has the end of its first round, also when the record cuts a long report in another place',
      [
        ...launched,
        ends(8, `${LONG}Three tests fail.`),
        ...again,
        ends(20.5, `${LONG.slice(0, 400)}…`, record),
      ],
      { endedAt: at(20), lastMessage: TWO },
    ],
    [
      'has the end of its first round, also when a secret is numbered anew in it',
      [...launched, ends(8, 'It is [KEY#1].'), ...again, ends(20.5, 'It is [KEY#7].', record)],
      { endedAt: at(20), lastMessage: TWO },
    ],
    [
      'is over with the round that was stopped without words, and not with the one before',
      [...launched, ends(8, ONE), starts(12), ends(20, undefined, record)],
      { endedAt: at(20), lastMessage: ONE },
    ],
    [
      'waits for nobody once it is over',
      [...launched, works(4, 'x'), asks, ends(8, ONE)],
      { endedAt: at(8), waits: 0 },
    ],
    [
      'goes on when a call for another kind of subagent fails',
      [...begin(), calls(1, 'one'), type('Explore', 1.3), fails(5, 'one')].map((event) =>
        event.kind === 'tool.called'
          ? { ...event, input: { kind: 'subagent' as const, description: '', agentType: 'Plan' } }
          : event,
      ),
      { endedAt: undefined },
    ],
    [
      'is over with its call that failed, also when that is read first',
      [...begin(), calls(1, 'one'), fails(5, 'one'), starts(1.3, record)],
      { endedAt: at(5) },
    ],
    [
      'goes on when a call fails that was written and never began',
      [...launched.slice(0, -1), calls(1.1, 'two', record), fails(5, 'two')],
      { endedAt: undefined },
    ],
    [
      'goes on in the background when another call fails',
      [...launched, calls(1.2, 'two'), fails(5, 'two')],
      { endedAt: undefined },
    ],
    [
      'is over with its call that failed, beside one that is over already',
      [
        ...begin(),
        calls(1, 'one'),
        hook(1.2, 'subagent.started', b),
        starts(1.3),
        hook(3, 'subagent.ended', b),
        fails(5, 'one'),
      ],
      { endedAt: at(5) },
    ],
    [
      'is over with its call that failed, when the hook of that came after its first line',
      [...begin(), starts(1.2, record), calls(1.6, 'one'), fails(5, 'one')],
      { endedAt: at(5) },
    ],
    [
      'is over with its call that failed, when both hooks came together, beside an older one',
      [
        ...begin(),
        hook(1, 'subagent.started', b),
        starts(3.55),
        calls(3.6, 'one'),
        fails(5, 'one'),
      ],
      { endedAt: at(5) },
    ],
    [
      'goes on when another one began during the call that failed, because it can be either',
      [...begin(), calls(1, 'one'), starts(1.3), hook(1.4, 'subagent.started', b), fails(5, 'one')],
      { endedAt: undefined },
    ],
    [
      'goes on when the hooks say that another one began next to the call that failed',
      [
        ...begin(),
        record(1.2, 'subagent.started', b),
        calls(1.6, 'one'),
        hook(1.7, 'subagent.started', b),
        starts(3),
        fails(5, 'one'),
      ],
      { endedAt: undefined },
    ],
    [
      'goes on when a call failed before it began',
      [...begin(), calls(1, 'one'), calls(6, 'two'), starts(6.3), fails(5, 'one')],
      { endedAt: undefined },
    ],
    [
      'is at work again when the end before comes after the message, and before the hook of its start',
      [...launched, isSentOn(20.1), starts(20.5), ends(20.3, ONE)],
      { endedAt: undefined, lastMessage: ONE },
    ],
    [
      'goes on after a stop when its call says that nobody waits for it',
      [...begin(), callsBeside, starts(1.3), stops(2)],
      { endedAt: undefined },
    ],
    [
      'goes on after a stop when one in the background waits for it',
      [
        ...begin(),
        calls(1, 'one'),
        hook(1.3, 'subagent.started', b),
        cameBack(1.5, 'one', { status: 'launched', agentId: 'b' }),
        callsFrom('b', 3, 'two'),
        starts(3.3),
        stops(5),
      ],
      { endedAt: undefined },
    ],
    [
      'is over with a stop when one waits for it that the main agent waits for',
      [
        ...begin(),
        calls(1, 'one'),
        hook(1.3, 'subagent.started', b),
        callsFrom('b', 3, 'two'),
        starts(3.3),
        stops(5),
      ],
      { endedAt: at(5) },
    ],
    [
      'goes on when the stop of the turn before is read after its start',
      [...begin(), calls(8, 'one'), starts(8.3), stops(5)],
      { endedAt: undefined },
    ],
    [
      'is at work since the message, whichever file is read first',
      [...begin(), starts(1.3), isSentOn(20), starts(1.3, record)],
      { endedAt: undefined, since: at(20) },
    ],
    [
      'is waited for when a second call sent it on',
      [...launched, ends(8, ONE), calls(10, 'two'), starts(10.2)],
      { endedAt: undefined, background: undefined },
    ],
    [
      'went on when a call that was read before all else began after the end',
      [...begin(), works(9, 'x'), ends(8, ONE)],
      { endedAt: undefined, lastMessage: ONE },
    ],
    [
      'has its last report when the record tells five rounds after all hooks',
      [hook, record].flatMap((tell) => [
        ...(tell === hook ? begin() : []),
        ...[1, 2, 3, 4, 5].flatMap((n) => [
          ...(tell === hook ? [starts(n * 10)] : n > 1 ? [isSentOn(n * 10)] : []),
          ends(n * 10 + 5, `Report ${n}.`, tell),
        ]),
      ]),
      { endedAt: at(55), lastMessage: 'Report 5.', lines: 5 },
    ],
  ])('%s', (_, events, seen) => {
    const { state, lane, view, log } = read(events);
    const all = {
      endedAt: lane?.endedAt,
      lastMessage: lane?.lastMessage,
      background: lane?.background,
      since: view.strip.activeSince,
      waits: state.waits?.length ?? 0,
      lines: log.filter((line) => line.startsWith('Subagent finished')).length,
    };
    expect(all).toEqual({ ...all, ...seen });
  });

  it('is at work again when a message sends it on more than a moment after its end', () => {
    const { lane } = read([...waited, ends(9, 'Tested too.'), starts(20)]);
    expect(lane?.endedAt).toBeUndefined();
    expect(read([...waited, ends(9, 'Tested too.'), isSentOn(10)]).lane?.endedAt).toBeUndefined();
  });

  it('is the one that began next to the call, and not one that was sent on later', () => {
    const b = { subagentId: 'b' };
    const events = [
      ...waited,
      hook(2, 'subagent.started', b),
      hook(5, 'subagent.ended', { ...b, lastMessage: 'Read.' }),
      starts(37.2),
      calls(37.5, 'two'),
      hook(47, 'subagent.started', b),
      stops(43.8),
    ];
    const { state, lane } = read(events);
    expect(lane?.endedAt).toBe(at(43.8));
    expect(state.subagents.b?.endedAt).toBeUndefined();
  });

  it('gets one line for each end and for each time that it is sent on', () => {
    const { log } = read([
      ...waited,
      isSentOn(10.1),
      starts(10.2),
      ends(12.2, TWO),
      ends(12.4, TWO, record),
    ]);
    const about = log.filter((line) => /^(Subagent|Delegated)/.test(line));
    expect(about).toEqual([
      'Delegated to subagent: a',
      'Subagent finished: a',
      'Subagent works again: Build it',
      'Subagent finished: Build it',
    ]);
  });
});

describe('an end that version 0.9.0 stored', () => {
  // It gave the ends of both ways one id, so the one that came second is missing.
  const old = (tell: typeof hook, seconds: number, lastMessage?: string) =>
    tell(seconds, 'subagent.ended', { ...a, lastMessage }, 'subagent:a:end');

  it.each([
    ['the same words', 'Done.'],
    ['no words', undefined],
  ])('is not taken for the second one with %s', (_, words) => {
    const { lane } = read([
      ...begin(),
      hook(2, 'subagent.started', a),
      old(hook, 10, words),
      record(21, 'subagent.started', a),
      record(31, 'subagent.ended', { ...a, lastMessage: 'Done.' }),
    ]);
    expect(lane).toMatchObject({ endedAt: at(31), lastMessage: 'Done.' });
  });
});

describe('a report of which one account hides a value', () => {
  // What was hidden once is hidden in all later entries, so one of the two can still show it.
  const [open, hiding] = ['It is mango-Wq8821k.', 'It is [SECRET#1].'];
  const other = 'It is heron-Zt5530p.';
  const end = (tell: typeof hook, seconds: number, lastMessage: string) =>
    tell(seconds, 'subagent.ended', { ...a, lastMessage });

  it.each([
    ['later', open, hiding],
    ['first', hiding, open],
  ])('is one with the other, and hidden when that comes %s', (_, first, later) => {
    const { lane } = read([...begin(), end(hook, 10, first), end(record, 11, later)]);
    expect(lane).toMatchObject({ lastMessage: hiding, rounds: [{ end: { words: hiding } }] });
    expect(lane?.rounds).toHaveLength(1);
  });

  it('is the same words before others that it can hide', () => {
    const { lane } = read([
      ...begin(),
      ...[end(hook, 10, other), hook(11, 'subagent.started', a), end(hook, 12, hiding)],
      ...[end(record, 12, hiding), end(record, 10, other)],
    ]);
    expect(lane?.rounds.map((round) => round.end)).toEqual([
      { at: { hook: at(10), record: at(10) }, words: other },
      { at: { hook: at(12), record: at(12) }, words: hiding },
    ]);
  });

  it('is another one at another moment', () => {
    const { lane } = read([...begin(), end(hook, 10, other), end(record, 40, hiding)]);
    expect(lane?.rounds.map((round) => round.end?.words)).toEqual([other, hiding]);
  });

  it('keeps the hiding text and its report entry when a longer account reveals the value', () => {
    const longerOpen = `${other} More words.`;
    const { lane } = read([
      ...begin(),
      hook(2, 'subagent.started', a),
      end(hook, 10, hiding),
      end(record, 11, longerOpen),
      hook(21, 'subagent.started', a),
      end(hook, 25, 'Second.'),
    ]);
    expect(lane?.rounds[0]?.end?.words).toBe(hiding);
    expect(lane?.rounds[0]?.report).toBe(3);
  });

  it('keeps the hiding text and updates lastMessage when a shorter hiding account arrives after a longer open one', () => {
    const longerOpen = `${other} More words.`;
    const { lane } = read([
      ...begin(),
      hook(2, 'subagent.started', a),
      end(hook, 10, longerOpen),
      end(record, 11, hiding),
    ]);
    expect(lane?.rounds[0]?.end?.words).toBe(hiding);
    expect(lane?.rounds[0]?.report).toBe(4);
    expect(lane?.lastMessage).toBe(hiding);
  });
});

describe('a subagent that got many tasks', () => {
  const tasks = Array.from({ length: 12 }, (_, n) => n);
  const toldBy = (tell: typeof hook, late: number, idOf: (n: number) => string) =>
    tasks.flatMap((n) => [
      tell(n * 60 + 1 + late, 'subagent.started', a, idOf(n)),
      tell(n * 60 + 30 + late, 'subagent.ended', { ...a, lastMessage: `Report ${n}.` }),
    ]);
  const hooks = toldBy(hook, 0, (n) => `subagent:a:start:hook:${n}`);
  // The messages that sent it on.
  const records = toldBy(record, 1, (n) => `subagent:a:start${n ? `:c${n}` : ''}`);

  it.each([
    ['its hooks', hooks],
    ['its hooks, and then the record', [...hooks, ...records]],
  ])('keeps by %s when each began and ended, and which entry holds its report', (_, events) => {
    const { lane } = read([...begin(), ...events]);
    expect(lane?.rounds.map(({ start, end }) => [start.hook, end?.at.hook])).toEqual(
      tasks.map((n) => [at(n * 60 + 1), at(n * 60 + 30)]),
    );
    // Two entries stand before them, and each report is behind its start.
    expect(lane?.rounds.map(({ report }) => report)).toEqual(tasks.map((n) => 2 * n + 3));
    expect(lane).toMatchObject({ endedAt: at(11 * 60 + 30), lastMessage: 'Report 11.' });
  });

  it('keeps words of the last reports alone', () => {
    const { lane } = read([...begin(), ...hooks]);
    const words = lane?.rounds.map(({ end }) => end?.words);
    expect(words).toEqual(tasks.map((n) => (n < 4 ? undefined : `Report ${n}.`)));
  });

  it('records a near hook end on an older round without replacing its report entry', () => {
    const nine = Array.from({ length: 9 }, (_, n) => [
      record(n * 60 + 1, 'subagent.started', a, `start:r:${n}`),
      record(n * 60 + 30, 'subagent.ended', { ...a, lastMessage: `Report ${n}.` }),
    ]).flat();
    const lateHook = hook(29.999, 'subagent.ended', { ...a, lastMessage: 'Report 0.' });
    const farHook = hook(40, 'subagent.ended', { ...a, lastMessage: 'Other.' });
    const { lane: farOnly } = read([...begin(), ...nine, farHook]);
    expect(farOnly?.rounds[0]?.end?.at.hook).toBeUndefined();
    const { lane } = read([...begin(), ...nine, lateHook, farHook]);
    expect(lane?.rounds[0]).toMatchObject({
      end: { at: { record: at(30), hook: at(29.999) } },
      report: 3,
    });
    expect(lane?.rounds[0]?.end?.words).toBeUndefined();
    expect(lane?.rounds[0]?.end?.at.hook).toBe(at(29.999));
  });

  it('drops words when an old round without an end receives its end later', () => {
    const nine = Array.from({ length: 9 }, (_, n) => [
      hook(n * 60 + 1, 'subagent.started', a, `start:h:${n}`),
      ...(n === 0
        ? []
        : [hook(n * 60 + 30, 'subagent.ended', { ...a, lastMessage: `Report ${n}.` })]),
    ]).flat();
    const lateEnd = hook(30, 'subagent.ended', { ...a, lastMessage: 'Report 0.' });
    const { lane } = read([...begin(), ...nine, lateEnd]);
    expect(lane?.rounds[0]?.end?.at.hook).toBe(at(30));
    expect(lane?.rounds[0]?.end?.words).toBeUndefined();
    expect(lane?.rounds[0]?.report).toBeDefined();
  });
});

describe('an end that the record tells without the report, which it tells later', () => {
  // So does the record of Codex, and no hook tells there that a subagent was sent on.
  const ends = (tell: typeof hook, seconds: number, lastMessage?: string) =>
    tell(seconds, 'subagent.ended', { ...a, lastMessage });
  const first = [
    ...[hook(1, 'subagent.started', a), works(5, 'c1')],
    ...[ends(hook, 10, 'Done.'), ends(record, 10.01), ends(record, 10.3, 'Done.')],
    works(20, 'c2'),
  ];

  it('leaves the next report to the next end, also when that has the same words', () => {
    const { lane } = read([...begin(), ...first, ends(hook, 30, 'Done.')], 1, 'codex');
    expect(lane?.rounds.at(-1)?.end?.at).toEqual({ hook: at(30) });
    expect(lane?.endedAt).toBe(at(30));
  });

  it('is one with the end that a late hook tells', () => {
    const { lane } = read(
      [...begin(), ...first, ends(record, 30.01), ends(hook, 30, 'Built.')],
      1,
      'codex',
    );
    const both = { at: { hook: at(30), record: at(30.01) }, words: 'Built.' };
    expect(lane?.rounds.at(-1)?.end).toEqual(both);
    expect(lane).toMatchObject({ endedAt: at(30), lastMessage: 'Built.' });
  });

  it('is not one with the end that a hook told without a report long before', () => {
    const { lane } = read(
      [
        ...[...begin(), hook(1, 'subagent.started', a)],
        ...[ends(record, 10.01), ends(record, 10.3, 'Built.'), hook(12, 'subagent.started', a)],
        ends(hook, 30),
      ],
      1,
      'codex',
    );
    expect(lane?.rounds.map(({ end }) => end?.at.hook)).toEqual([undefined, undefined, at(30)]);
  });

  it.each([
    ['identical short reports', 'Done.', 'Done.', false],
    [
      'reports sharing the first 600 chars without a second final answer',
      `${'The way there was long and had many stones. '.repeat(16)}One.`,
      `${'The way there was long and had many stones. '.repeat(16)}Two.`,
      false,
    ],
    [
      'reports sharing the first 600 chars with a second final answer',
      `${'The way there was long and had many stones. '.repeat(16)}One.`,
      `${'The way there was long and had many stones. '.repeat(16)}Two.`,
      true,
    ],
  ])(
    'keeps a silent round final answer from splitting a later task with %s',
    (_, r1, r2, secondFinal) => {
      const { lane } = read(
        [
          ...begin(),
          hook(1.05, 'subagent.started', a),
          ends(hook, 3, r1),
          hook(21.05, 'subagent.started', a),
          works(22, 's2'),
          ends(hook, 24, r2),
          record(1, 'subagent.started', a),
          ends(record, 3.01),
          ends(record, 4, r1.slice(0, 600)),
          record(21, 'subagent.started', a),
          ends(record, 24.01),
          ...(secondFinal ? [ends(record, 25, r2.slice(0, 600))] : []),
        ],
        1,
        'codex',
      );
      expect(lane?.rounds).toHaveLength(2);
      expect(lane?.rounds[0]?.report).toBe(3);
      expect(lane?.rounds[1]?.report).toBe(6);
      expect(lane?.endedAt).toBe(at(24));
    },
  );

  it('does not treat a later reported task as completing an earlier silent round across a gap', () => {
    const { lane } = read(
      [
        ...begin(),
        record(1, 'subagent.started', a),
        hook(1.05, 'subagent.started', a),
        ends(record, 3),
        works(22, 's2'),
        ends(record, 25, 'Two.'),
        hook(21.1, 'subagent.started', a),
        ends(hook, 24, 'Two.'),
      ],
      1,
      'codex',
    );
    expect(lane?.rounds).toHaveLength(2);
    expect(lane?.rounds[0]?.report).toBeUndefined();
    expect(lane?.rounds[1]).toMatchObject({
      start: { hook: at(21.1) },
      end: { at: { hook: at(24), record: at(25) }, words: 'Two.' },
    });
    expect(lane?.endedAt).toBe(at(24));
  });

  it('keeps a silent OpenCode round separate from a reported task shortly after it', () => {
    const { lane } = read(
      [
        ...begin(),
        record(206.733, 'subagent.started', a),
        ends(record, 290.193),
        ends(record, 291.431, 'Task 6.'),
      ],
      1,
      'opencode',
    );
    expect(lane?.rounds).toHaveLength(2);
    const tasks = lane ? tasksOf(lane) : [];
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.[0]?.report).toBeUndefined();
    expect(tasks[1]?.[0]?.end?.words).toBe('Task 6.');
  });

  it('does not spawn a second task while a Codex silent round still awaits its report', () => {
    const { lane } = read(
      [...begin(), record(1, 'subagent.started', a), ends(record, 10.01), works(10.5, 'c2')],
      1,
      'codex',
    );
    expect(lane?.endedAt).toBeUndefined();
    expect(lane ? tasksOf(lane) : []).toHaveLength(1);
  });

  it('starts a new task on a second hook end within 5s when the first task already had a hook end', () => {
    const { lane } = read(
      [
        ...begin(),
        record(1, 'subagent.started', a),
        hook(1.05, 'subagent.started', a),
        ends(hook, 4, 'First.'),
        ends(record, 4.01),
        ends(hook, 7, 'Second.'),
      ],
      1,
      'codex',
    );
    const tasks = lane ? tasksOf(lane) : [];
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.map((r) => r.end?.words)).toEqual(['First.']);
    expect(tasks[1]?.map((r) => r.end?.words)).toEqual(['Second.']);
  });

  it('keeps a near hook end in the same task when the first task has only a record end', () => {
    const { lane } = read([
      ...begin(),
      record(1, 'subagent.started', a),
      ends(record, 4.01, 'First.'),
    ]);
    expect(lane).toBeDefined();
    if (!lane) return;
    lane.rounds.push({ start: {}, end: { at: { hook: at(6) }, words: 'First.' } });
    expect(tasksOf(lane)).toHaveLength(1);
  });
});

describe('round boundary and moved ends', () => {
  it('keeps words on the moved end when a round is inserted at the kept boundary', () => {
    const rounds = Array.from({ length: 9 }, (_, n) => [
      hook(n * 100 + 1, 'subagent.started', a, `start:${n}`),
      hook(n * 100 + (n === 1 ? 25 : 10), 'subagent.ended', {
        ...a,
        lastMessage: `Report ${n}.`,
      }),
    ]).flat();
    const earlier = record(120, 'subagent.ended', { ...a, lastMessage: 'Earlier 1.' });
    const { lane } = read([...begin(), ...rounds, earlier]);
    expect(lane?.rounds).toHaveLength(10);
    expect(lane?.rounds[2]?.end).toEqual({
      at: { hook: at(125) },
      words: 'Report 1.',
    });
    expect(lane?.rounds[1]?.end?.words).toBeUndefined();
    expect(lane?.rounds.filter((r) => r.end?.words !== undefined)).toHaveLength(8);
  });

  it.each([0.01, 0.3])(
    'keeps a late SubagentStart hook (%ss after SubagentStop) in its own task',
    (delay) => {
      const { lane } = read([
        ...begin(),
        hook(1, 'subagent.started', a),
        hook(4, 'subagent.ended', { ...a, lastMessage: 'One.' }),
        hook(22, 'subagent.ended', { ...a, lastMessage: 'Two.' }),
        hook(22 + delay, 'subagent.started', a),
      ]);
      const tasks = lane ? tasksOf(lane) : [];
      expect(tasks).toHaveLength(2);
      expect(tasks[0]?.map((r) => r.end?.words)).toEqual(['One.']);
      expect(tasks[1]?.map((r) => r.end?.words)).toEqual(['Two.']);
    },
  );

  it('splits a round whose end is far earlier than its start', () => {
    const { lane } = read([
      ...begin(),
      hook(1, 'subagent.started', a),
      hook(3, 'subagent.ended', { ...a, lastMessage: 'First.' }),
    ]);
    expect(lane).toBeDefined();
    if (!lane) return;
    lane.rounds.push({
      start: { hook: at(21.05) },
      end: { at: { record: at(4), hook: at(24) }, words: 'Earlier.' },
    });
    const tasks = tasksOf(lane);
    expect(tasks.map((task) => task.map((r) => r.end?.words))).toEqual([
      ['First.', 'Earlier.'],
      [undefined],
    ]);
  });

  it('bounds a late step by an explicit future task start in taskAt', () => {
    const tasks = [
      [{ start: { hook: at(6.459) }, end: { at: { hook: at(12.227) }, words: 'Task 2.' } }],
      [{ start: { hook: at(80.392) }, end: { at: { record: at(90.764) } } }],
    ];
    expect(taskAt(tasks, at(12.635))).toBe(0);
    expect(taskAt(tasks, at(80.392))).toBe(1);
    const noStart = [
      [{ start: { hook: at(1) }, end: { at: { record: at(4) }, words: 'Task 1.' } }],
      [{ start: {}, end: { at: { record: at(10) }, words: 'Task 2.' } }],
    ];
    expect(taskAt(noStart, at(4.5))).toBe(1);
    const lateStart = [
      [{ start: { hook: at(1) }, end: { at: { hook: at(10) }, words: 'Task 1.' } }],
      [{ start: { hook: at(20.5) }, end: { at: { hook: at(24) }, words: 'Task 2.' } }],
    ];
    expect(taskAt(lateStart, at(20))).toBe(1);
    expect(taskAt(lateStart, at(10.5))).toBe(0);
  });

  it('moves report and silent flags onto the pushed later round', () => {
    const { lane: reported } = read([
      ...begin(),
      hook(1, 'subagent.started', a),
      hook(10, 'subagent.ended', { ...a, lastMessage: 'Later.' }),
      record(5, 'subagent.ended', { ...a, lastMessage: 'Earlier.' }),
    ]);
    expect(reported?.rounds).toMatchObject([
      { end: { at: { record: at(5) }, words: 'Earlier.' }, report: 4 },
      { end: { at: { hook: at(10) }, words: 'Later.' }, report: 3 },
    ]);

    const { lane: silenced } = read(
      [
        ...begin(),
        hook(1, 'subagent.started', a),
        record(10, 'subagent.ended', a),
        record(5, 'subagent.ended', { ...a, lastMessage: 'Earlier.' }),
      ],
      1,
      'codex',
    );
    expect(silenced?.rounds[0]?.silent).toBeUndefined();
    expect(silenced?.rounds[1]).toMatchObject({ end: { at: { record: at(10) } }, silent: true });
  });
});
