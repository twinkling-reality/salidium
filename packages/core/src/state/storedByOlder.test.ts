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

  it('stays where nothing else tells of it, and beside one of another path', () => {
    expect(helpersOf('codex', (b) => [stored(b)])).toHaveLength(1);
    const other = (b: EventBuilder) => [b.subagentEnded('/root/names', 'A plum.'), ...again(b)];
    expect(helpersOf('codex', other)).toHaveLength(2);
    // The words of another program are no path of Codex.
    expect(helpersOf('claude-code', (b) => [stored(b), ...again(b)])).toHaveLength(2);
  });
});
