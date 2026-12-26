import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

const THREAD = '01a00002-0000-7000-8000-000000000002';
const LONG = ' is the key of the shop.'.repeat(40);

function helpersOf(provider: 'codex' | 'claude-code', tell: (b: EventBuilder) => StoredEvent[]) {
  const b = new EventBuilder(`${provider}:s`);
  const state = createInitialState({ sessionId: b.sessionId, provider, providerSessionId: 's' });
  for (const event of [b.sessionStarted(), b.turnStarted('Label it'), ...tell(b)])
    applyEvent(state, { ...event, source: { provider, channel: 'rollout' } });
  return Object.values(state.subagents).map((one) => [one.id, one.description, one.lastMessage]);
}

/** A hook does not know the path. */
const byHook = (b: EventBuilder, id: string) => ({
  ...b.subagentStarted(id, 'worker', ''),
  description: undefined,
});

describe('a helper whose end version 0.9.0 stored under its path', () => {
  const stored = (b: EventBuilder) => b.subagentEnded('/root/label', 'The label says euro.');
  const again = (b: EventBuilder) => [
    b.subagentStarted(THREAD, 'worker', '/root/label'),
    b.subagentEnded(THREAD, 'The label says euro.'),
  ];

  it('is one helper when its start and its end are told under its thread', () => {
    const one = [THREAD, '/root/label', 'The label says euro.'];
    expect(helpersOf('codex', again)).toEqual([one]);
    expect(helpersOf('codex', (b) => [stored(b), ...again(b)])).toEqual([one]);
  });

  it('is one helper when a hook had told its start, by the words of its report', () => {
    const hooked = (b: EventBuilder) => byHook(b, THREAD);
    const its = (b: EventBuilder) => b.subagentEnded(THREAD, 'The label  says euro.');
    const one = [THREAD, '/root/label', 'The label says euro.'];
    expect(helpersOf('codex', (b) => [stored(b), hooked(b), its(b)])).toMatchObject([one]);
    // The daemon of 0.9.0 read the hooks first, or the file.
    const last = helpersOf('codex', (b) => [hooked(b), its(b), stored(b)]);
    expect(last.map(([id, path]) => [id, path])).toEqual([[THREAD, '/root/label']]);
    expect(helpersOf('codex', (b) => [hooked(b), stored(b)])).toHaveLength(2);
  });

  it.each([
    ['The key is mango-Wq8821k.', 'The key is [SECRET#1].'],
    ['The key is [SECRET#2].', 'The key is [SECRET#1].'],
    // The state keeps only the first letters, and the placeholder is shorter than the value.
    [`mango-Wq8821k-0${LONG}`, `[SECRET#1]${LONG}`],
  ])('is one helper when only its report now hides a value: %s', (before, now) => {
    const last = helpersOf('codex', (b) => [
      ...[byHook(b, THREAD), b.subagentEnded('/root/label', before)],
      b.subagentEnded(THREAD, now),
    ]);
    expect(last).toMatchObject([[THREAD, '/root/label', expect.stringContaining('[SECRET#1]')]]);
  });

  it('is told apart from another one with the same report', () => {
    const other = '01a00003-0000-7000-8000-000000000003';
    const all = (b: EventBuilder) => [
      ...[byHook(b, THREAD), byHook(b, other)],
      ...[b.subagentEnded('/root/label', 'Done.'), b.subagentEnded('/root/names', 'Done.')],
      ...[b.subagentEnded(THREAD, 'Done.'), b.subagentEnded(other, 'Done.')],
    ];
    expect(helpersOf('codex', (b) => all(b).slice(0, 5))).toHaveLength(4);
    // Nobody knows which path is whose.
    expect(helpersOf('codex', all)).toEqual([
      [THREAD, undefined, 'Done.'],
      [other, undefined, 'Done.'],
    ]);
  });

  it('keeps one that is known by a path and has steps of its own', () => {
    const works = (b: EventBuilder) =>
      b.command('c1', 'ls', 'a.ts').map((one) => ({ ...one, agentId: '/root/label' }));
    const told = helpersOf('codex', (b) => [...works(b), stored(b), ...again(b)]);
    expect(told.map(([id]) => id)).toEqual(['/root/label', THREAD]);
  });

  it('stays where nothing else tells of it, and beside one of another path', () => {
    expect(helpersOf('codex', (b) => [stored(b)])).toHaveLength(1);
    const other = (b: EventBuilder) => [b.subagentEnded('/root/names', 'A plum.'), ...again(b)];
    expect(helpersOf('codex', other)).toHaveLength(2);
    // The words of another program are no path of Codex.
    expect(helpersOf('claude-code', (b) => [stored(b), ...again(b)])).toHaveLength(2);
  });
});

describe('a forked session of Claude Code that version 0.9.0 stored as one request', () => {
  const at = (minute: number, second = 0) =>
    new Date(Date.UTC(2026, 11, 25, 10, minute, second)).toISOString();
  const [FORK, COPY] = ['fork', 'copied'];

  /** Its events in the order of the store. All that it copied has the id of the fork. */
  function read(tell: (add: ReturnType<typeof adding>) => void) {
    const b = new EventBuilder('claude-code:s');
    const { sessionId } = b;
    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 's',
    });
    applyEvent(state, b.sessionStarted());
    tell(adding(b, (event) => applyEvent(state, event)));
    return state.turns.map(({ id, prompt, added = [], lastMessage, activityIds }) => [
      ...[id, [prompt, ...added.map(({ text }) => text)], lastMessage, activityIds.length],
    ]);
  }

  const adding = (b: EventBuilder, apply: (event: StoredEvent) => void) => {
    const add = (turnId: string, ts: string, event: StoredEvent, id = event.id) =>
      apply({ ...event, id, turnId, ts });
    return {
      /** Its event names the turn of the fork too, and the line of the record. */
      asked: (turnId: string, ts: string, text: string, record = '') =>
        add(turnId, ts, b.turnStarted(text), `${b.sessionId}#turn:${FORK}:start:${record}`),
      heard: (ts: string, text: string) => {
        const event = b.turnStarted(text);
        const source = { ...event.source, channel: 'hook' as const };
        add(FORK, ts, { ...event, source }, `${b.sessionId}#turn:${FORK}:start`);
      },
      worked: (turnId: string, ts: string) =>
        add(turnId, ts, b.toolCalled(`c${ts}`, 'Bash', { kind: 'command', command: 'ls' })),
      typed: (turnId: string, ts: string) => {
        const call = b.toolCalled(`typed:${ts}`, 'Bash', { kind: 'command', command: 'npm test' });
        add(turnId, ts, { ...call, byPerson: true } as StoredEvent);
      },
      ended: (turnId: string, ts: string, text: string) =>
        add(turnId, ts, b.turnEnded(text), `${b.sessionId}#turn:${turnId}:end:${ts}`),
    };
  };

  it('has the copied requests in the turn that has their work, whichever was stored first', () => {
    for (const first of ['Copied', 'In the fork']) {
      const all = read(({ asked, heard, worked, ended }) => {
        // A hook can have told the last request before the record told the ones before it.
        if (first === 'Copied') asked(FORK, at(0), first);
        else heard(at(20), first);
        if (first !== 'Copied') ended(FORK, at(21), 'Forked.');
        worked(FORK, at(10, 5));
        ended(FORK, at(11), 'Tested.');
        ended(FORK, at(13), 'Talked.');
        if (first === 'Copied') ended(FORK, at(21), 'Forked.');
        // After the update.
        asked(COPY, at(10), 'Test it', COPY);
        asked('talk', at(12), 'Only talk', 'talk');
        asked(FORK, at(20), 'In the fork', 'last');
      });
      const before = first === 'Copied' ? ['Copied'] : [];
      expect(all).toEqual([
        [FORK, [...before, 'Test it', 'Only talk', 'In the fork'], 'Forked.', 1],
      ]);
    }
  });

  it('has a command that the person typed once, with its answer', () => {
    const all = read(({ asked, typed, ended }) => {
      asked(FORK, at(0), 'Copied');
      ended(FORK, at(1), 'Labeled.');
      ended(FORK, at(11), 'All pass.');
      ended(FORK, at(21), 'Forked.');
      asked(COPY, at(10), '! npm test', COPY);
      typed(COPY, at(10));
      asked(FORK, at(20), 'In the fork', 'last');
    });
    expect(all).toEqual([[FORK, ['Copied', '! npm test', 'In the fork'], 'Forked.', 1]]);
  });

  it('gives a request its own turn when none of its work, or only the begin of it, was stored', () => {
    const stored = [FORK, ['Copied'], 'Labeled.', 1];
    const all = read(({ asked, worked, ended }) => {
      asked(FORK, at(0), 'Copied');
      worked(FORK, at(0, 5));
      ended(FORK, at(1), 'Labeled.');
      asked(COPY, at(10), 'Test it', COPY);
      worked(COPY, at(10, 5));
      ended(COPY, at(11), 'Tested.');
    });
    expect(all).toEqual([stored, [COPY, ['Test it'], 'Tested.', 1]]);
    const begun = read(({ asked, worked, ended }) => {
      asked(FORK, at(0), 'Copied');
      ended(FORK, at(1), 'Labeled.');
      worked(FORK, at(10, 5));
      asked(COPY, at(10), 'Test it', COPY);
      // Its next step tells that it goes on under its own turn, before its end does.
      worked(COPY, at(10, 30));
      ended(COPY, at(11), 'Tested.');
    });
    expect(begun).toEqual([stored, [COPY, ['Test it'], 'Tested.', 1]]);
  });
});

describe('a command that the person typed while the agent worked', () => {
  /** What version 0.9.0 stored of it, and what the newer one adds. */
  const read = (behind: (b: EventBuilder) => StoredEvent[]) => {
    const b = new EventBuilder('claude-code:s');
    const { sessionId } = b;
    const state = createInitialState({
      ...{ sessionId, provider: 'claude-code', providerSessionId: 's' },
    });
    const [start, first, typed] = [
      b.sessionStarted(),
      b.turnStarted('Label it'),
      b.turnStarted('<bash-input>git status</bash-input>'),
    ];
    const stored = [start, first, typed, ...behind(b)];
    const step = b.toolCalled('typed:1', 'Bash', { kind: 'command', command: 'git status' });
    const again = { ...step, ts: typed.ts, turnId: first.turnId, byPerson: true as const };
    for (const event of [...stored, again]) applyEvent(state, event as StoredEvent);
    return {
      turns: state.turns.map(({ prompt, activityIds }) => [prompt, ...activityIds]),
      count: state.counters.turns,
    };
  };

  it('is a step, and the requests that are left are counted', () => {
    expect(read(() => [])).toEqual({ turns: [['Label it', 'typed:1']], count: 1 });
  });

  it('stands once, as a request, where the work behind it was stored under it', () => {
    for (const [behind, ...steps] of [
      [(b: EventBuilder) => [b.turnEnded('Labeled.')]],
      [(b: EventBuilder) => b.command('c1', 'ls', 'a.ts'), 'c1'],
    ] as const)
      expect(read(behind)).toEqual({
        turns: [['Label it'], ['! git status', ...steps, 'typed:1']],
        count: 2,
      });
  });
});
