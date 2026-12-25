import type { StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { evaluateCanvasViewQuery, parseCanvasViewQuery } from '../index.ts';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

const ROOT = '/work/shop';

/** One file was edited, and then the whole suite passed. How many files a filter finds. */
function found(words: string, edited: string) {
  const b = new EventBuilder('claude-code:shop');
  const state = createInitialState({
    sessionId: 'claude-code:shop',
    provider: 'claude-code',
    providerSessionId: 'shop',
    cwd: ROOT,
  });
  const events: StoredEvent[] = [
    b.sessionStarted(ROOT),
    b.turnStarted('Work on the shop'),
    ...b.edit('e', `${ROOT}/${edited}`, 3, 1),
    ...b.command('c', 'npx vitest run', '      Tests  12 passed (12)\n', { exitCode: 0 }),
    b.turnEnded('Done.'),
  ];
  for (const event of events) applyEvent(state, event);
  const view = projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000);
  return evaluateCanvasViewQuery(view, parseCanvasViewQuery(words, view)).matchedFilePaths.length;
}

it.each([
  ['src/api/index.ts', 'src/api/index.ts'],
  ['index.ts', 'src/api/index.ts'],
])('finds the edited file: %s', (words, edited) => {
  expect(found(words, edited)).toBe(1);
});

it.each([
  ['src/web/index.ts', 'src/api/index.ts'],
  ['lib/api.ts', 'src/api.ts'],
  ['my-api.ts', 'src/api.ts'],
  ['api.tsx', 'src/api.ts'],
])('finds no edited file of a similar name: %s, edited %s', (words, edited) => {
  expect(found(words, edited)).toBe(0);
});
