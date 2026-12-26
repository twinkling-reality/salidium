import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

const THREAD = '01a00002-0000-7000-8000-000000000002';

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
