import type { CanonicalEvent, StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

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

function read(events: readonly StoredEvent[], now = 1) {
  const state = createInitialState({
    sessionId: ID,
    provider: 'claude-code',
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
    const { lane, view } = read(sentOn);
    const told = ['startedBy', 'sentOnAt', 'ends'];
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
