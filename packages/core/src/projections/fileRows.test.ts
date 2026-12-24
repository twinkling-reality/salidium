import { expect, it } from 'vitest';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { beganAfter } from '../verification/judgeRuns.ts';
import { projectSession } from './projectSession.ts';

function session() {
  const id = 'claude-code:rows';
  const b = new EventBuilder(id, '2026-12-20T10:00:00.000Z');
  const state = createInitialState({
    sessionId: id,
    provider: 'claude-code',
    providerSessionId: 'rows',
    cwd: '/repo',
  });
  return { b, state };
}

it('says when a file was changed first, also after a later change', () => {
  const { b, state } = session();
  const start = [b.sessionStarted('/repo'), b.turnStarted('Round it')];
  const first = b.edit('one', '/repo/pay.ts', 3, 1);
  const later = b.edit('two', '/repo/pay.ts', 1, 1);
  for (const event of [...start, ...first, ...later]) applyEvent(state, event);

  const [file] = projectSession(state, Date.parse('2026-12-20T12:00:00.000Z')).changes.files;
  expect(file?.changeCount).toBe(2);
  expect(first.map((event) => event.ts)).toContain(file?.firstChangedAt);
  expect(later.map((event) => event.ts)).toContain(file?.lastChangedAt);
});

it('says of a check when it began, so that a change made meanwhile is told from one before', () => {
  const { b, state } = session();
  const command = { kind: 'command' as const, command: 'npx vitest run' };
  const events = [
    b.sessionStarted('/repo'),
    b.turnStarted('Round it'),
    ...b.edit('one', '/repo/before.ts', 3, 1),
    b.toolCalled('run', 'Bash', command),
    ...b.edit('two', '/repo/meanwhile.ts', 1, 1),
    b.toolFailed('run', 'Bash', ' Tests  2 failed | 10 passed (12)', 1),
  ];
  events.forEach((event, seq) => {
    applyEvent(state, { ...event, seq });
  });

  const { changes, verified } = projectSession(state, Date.parse('2026-12-20T12:00:00.000Z'));
  const [run] = verified.runs;
  if (!run) throw new Error('no run');
  const seen = changes.files.filter((file) => beganAfter(run, file)).map((file) => file.path);
  expect(run.at > (run.startedAt ?? run.at)).toBe(true);
  expect(seen).toEqual(['/repo/before.ts']);
});
