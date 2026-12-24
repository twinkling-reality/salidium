import type { StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { querySession } from './querySession.ts';

const ROOT = '/work/shop';

/** One file was edited, and then the whole suite passed. */
function ask(question: string, edited: string) {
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
  return querySession(question, view, { links: { files: [] } } as never);
}

it.each([
  ['Did src/api/index.ts pass?', 'src/api/index.ts'],
  ['Did index.ts pass?', 'src/api/index.ts'],
])('answers with the edited file: %s', (question, edited) => {
  expect(ask(question, edited)).toMatchObject({ tone: 'good', matchedFiles: [{}] });
});

it.each([
  ['Did src/web/index.ts pass?', 'src/api/index.ts'],
  ['Did you edit src/web/index.ts?', 'src/api/index.ts'],
  ['Is lib/api.ts verified?', 'src/api.ts'],
  ['Did my-api.ts pass?', 'src/api.ts'],
  ['Did api.tsx pass?', 'src/api.ts'],
])('does not answer with an edited file of a similar name: %s, edited %s', (question, edited) => {
  expect(ask(question, edited)).toMatchObject({ tone: 'neutral', matchedFiles: [] });
});
