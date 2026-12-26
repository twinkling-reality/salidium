import type { FileChange } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

describe('an edit that the person changed before allowing it', () => {
  /** What the session says for review when the agent's tool reports this change. */
  const said = (more: Partial<FileChange>) => {
    const b = new EventBuilder();
    const change = { path: '/repo/app/a.ts', change: 'update' as const, applied: true };
    const changes = [{ ...change, linesAdded: 3, linesRemoved: 1, ...more }];
    const state = createInitialState({
      sessionId: b.sessionId,
      provider: 'claude-code',
      providerSessionId: 'edits',
      cwd: '/repo/app',
    });
    const events = [
      b.sessionStarted(),
      b.turnStarted('Work on it'),
      b.toolCompleted('c1', 'Edit', { kind: 'fileChanges', changes }),
    ];
    return events
      .flatMap((event) => applyEvent(state, event))
      .flatMap(({ facet, summary }) => (facet === 'review' ? [summary] : []));
  };

  it('is told as that, and not as an edit from before', () => {
    expect(said({ userModifiedBefore: true })).toEqual([
      'You changed this edit before you allowed it: a.ts',
    ]);
    expect(said({})).toEqual([]);
  });
});
