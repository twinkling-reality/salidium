import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { type ExampleName, examplePages } from '../testing/examplePages.ts';
import { sessionFrom, stateOf, toldOf } from '../testing/examplePagesBuilder.ts';
import { exampleEvents } from '../testing/examplePagesEvents.ts';
import { exampleScenes } from '../testing/examplePagesScenes.ts';
import { heldPageOf } from './pageOf.ts';
import { rowOf } from './rowOf.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** So long after the last entry somebody looks. */
const LATER = [1, 10 * MINUTE, 14 * MINUTE, 16 * MINUTE, 61 * MINUTE, DAY, 8 * DAY, 400 * DAY];

/** Of the page and the row out of these events: every moment at which time alone changes them. */
function told(events: readonly StoredEvent[], of: Parameters<typeof stateOf>[1]) {
  const state = stateOf(events, of);
  const around = toldOf(state, events);
  const last = Date.parse(state.lastEventAt ?? '');
  const at = (now: number) => heldPageOf(state, now, around);
  const { page, until } = at(last + 1);
  for (const after of LATER) {
    const other = at(last + after);
    if (until === undefined || last + after <= until) {
      expect(other).toEqual({ page, ...(until === undefined ? {} : { until }) });
      continue;
    }
    // Later there is nothing more to wait for.
    expect(other.until).toBeUndefined();
    expect(other.page).toEqual(at(until + 1).page);
    expect(other.page).not.toEqual(page);
    // This is how the daemon finds the stored rows that no longer hold.
    if (page.state !== 'works' && page.state !== 'waits')
      expect(rowOf(other.page)).toEqual(rowOf(page));
  }
  if (until !== undefined) expect(at(until).page).toEqual(page);
  return { page, until, last };
}

describe('until when a page holds', () => {
  const names = Object.keys(examplePages) as ExampleName[];
  it.each(names)('is known, also in the middle of its work: %s', (name) => {
    const events = exampleEvents(name);
    const { page } = examplePages[name];
    const parts = 6;
    for (let part = 1; part <= parts; part += 1)
      told(events.slice(0, Math.ceil((events.length * part) / parts)), page);
  });

  it.each(Object.entries(exampleScenes))('is known: %s', (_name, tell) => {
    const { events, page } = sessionFrom(tell);
    told(events, page);
  });

  it('ends a quarter of an hour after the last entry while the agent works', () => {
    const { events, page: of } = sessionFrom((b) => [b.turnStarted('Run all tests')]);
    const { page, until, last } = told(events, of);
    expect([page.state, until]).toEqual(['works', last + 15 * MINUTE]);
  });

  it('ends as well when only something in the background goes on', () => {
    const { events, page: of } = sessionFrom((b) => [
      b.turnStarted('Start the server'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm run dev', background: true }),
      b.toolCompleted('c1', 'Bash', {
        kind: 'command',
        exit: { observation: 'unknown' },
        outputExcerpt: '',
        outputChars: 0,
        truncated: false,
        background: true,
      }),
      b.turnEnded('It runs on port 3000.'),
    ]);
    const { page, until, last } = told(events, of);
    expect([page.facts.background?.lately, until]).toEqual([true, last + 15 * MINUTE]);
  });

  it('has no end when the agent has answered', () => {
    const { events, page: of } = sessionFrom((b) => [b.turnStarted('Go on'), b.turnEnded('Done.')]);
    expect(told(events, of).until).toBeUndefined();
  });
});
