import { expect, it } from 'vitest';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { projectSession } from './projectSession.ts';

it('says when a file was changed first, also after a later change', () => {
  const id = 'claude-code:rows';
  const b = new EventBuilder(id, '2026-12-20T10:00:00.000Z');
  const state = createInitialState({
    sessionId: id,
    provider: 'claude-code',
    providerSessionId: 'rows',
    cwd: '/repo',
  });
  const start = [b.sessionStarted('/repo'), b.turnStarted('Round it')];
  const first = b.edit('one', '/repo/pay.ts', 3, 1);
  const later = b.edit('two', '/repo/pay.ts', 1, 1);
  for (const event of [...start, ...first, ...later]) applyEvent(state, event);

  const [file] = projectSession(state, Date.parse('2026-12-20T12:00:00.000Z')).changes.files;
  expect(file?.changeCount).toBe(2);
  expect(first.map((event) => event.ts)).toContain(file?.firstChangedAt);
  expect(later.map((event) => event.ts)).toContain(file?.lastChangedAt);
});
