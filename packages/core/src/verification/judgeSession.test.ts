import type { StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { judgeSession } from './judgeSession.ts';

function start() {
  const b = new EventBuilder();
  const state = createInitialState({
    sessionId: b.sessionId,
    provider: 'claude-code',
    providerSessionId: 'x',
  });
  const add = (events: StoredEvent | StoredEvent[]) => {
    for (const event of [events].flat()) applyEvent(state, event);
  };
  add([b.sessionStarted(), b.turnStarted('fix the cart')]);
  return { b, state, add };
}

it('keeps the judgment of a session until a file or a run changes', () => {
  const { b, state, add } = start();
  add(b.edit('e1', '/repo/app/src/cart.ts', 2, 1));
  add(b.command('c1', 'npx vitest run', 'output', { exitCode: 0 }));
  add(b.turnEnded('Done.'));
  const judged = judgeSession(state);
  expect(judged.covered.size).toBe(1);

  add(b.command('c2', 'ls src', 'output', { exitCode: 0 }));
  add(b.message('Looking around'));
  expect(judgeSession(state)).toBe(judged);

  add(b.edit('e2', '/repo/app/src/cart.ts', 2, 1));
  expect(judgeSession(state).covered.size).toBe(0);
  add(b.command('c3', 'npx vitest run', 'output', { exitCode: 1 }));
  expect(judgeSession(state).failures).toHaveLength(1);
  add(b.command('c4', 'npx vitest run', 'output', { exitCode: 0 }));
  expect(judgeSession(state)).toMatchObject({ failures: [], uncovered: [] });
});

it('keeps the check of a file that a command renamed', () => {
  const { b, state, add } = start();
  add(b.edit('e1', '/repo/app/src/cart.ts', 2, 1));
  add(b.command('c1', 'npx vitest run', 'output', { exitCode: 0 }));
  expect(judgeSession(state).covered.has('/repo/app/src/cart.ts')).toBe(true);
  add(b.command('c2', 'mv src/cart.ts src/basket.ts', '', { exitCode: 0 }));
  expect(judgeSession(state).covered.has('/repo/app/src/basket.ts')).toBe(true);
});

it('never differs from a judgment made afresh', () => {
  const { b, state, add } = start();
  const steps: Array<() => StoredEvent | StoredEvent[]> = [
    () => b.edit('a', '/repo/app/src/a.ts', 2, 1),
    () => b.command('t1', 'npx vitest run', 'output', { exitCode: 1 }),
    () => b.edit('a2', '/repo/app/src/a.ts', 2, 1),
    () => b.command('t2', 'cd packages/x && npx tsc --noEmit', 'output', { exitCode: 0 }),
    () => b.command('t3', 'npx vitest run', 'output', { exitCode: 0 }),
    () => b.command('w', 'echo x > src/named.ts; echo y > src/a.ts', '', { exitCode: 0 }),
    () => b.turnEnded('All tests pass.'),
    () => b.command('t4', 'git status', 'output', { exitCode: 0 }),
    () => b.edit('b', '/repo/app/src/b.ts', 2, 1),
    () => b.command('t5', 'npx eslint .', 'output', { exitCode: 0 }),
    () => b.toolFailed('t5', 'Bash', 'it failed after all'),
    () => b.command('t6', 'npx vitest run src/b.test.ts', 'output', { exitCode: 0 }),
  ];
  for (const step of steps) {
    add(step());
    expect(judgeSession(state)).toEqual(judgeSession(structuredClone(state)));
  }
});
