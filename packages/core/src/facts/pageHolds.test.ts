import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { type ExampleName, examplePages } from '../testing/examplePages.ts';
import { sessionFrom, stateOf, toldOf } from '../testing/examplePagesBuilder.ts';
import { exampleEvents } from '../testing/examplePagesEvents.ts';
import { exampleScenes } from '../testing/examplePagesScenes.ts';
import { heldPageOf } from './pageOf.ts';
import { rowOf } from './rowOf.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** So long after the last entry somebody looks. */
const LATER = [
  ...[1, 10 * MINUTE, 14 * MINUTE, 16 * MINUTE, 61 * MINUTE],
  ...[DAY, 3 * DAY - 1, 3 * DAY, 3 * DAY + 1, 8 * DAY, 400 * DAY],
];
/** Because of time a page changes at most so often: first the background, then the wait. */
const MOMENTS = 2;

/** Of the page and the row out of these events: every moment at which time alone changes them. */
function told(events: readonly StoredEvent[], of: Parameters<typeof stateOf>[1]) {
  const state = stateOf(events, of);
  const around = toldOf(state, events);
  const last = Date.parse(state.lastEventAt ?? '');
  const at = (now: number) => heldPageOf(state, now, around);
  // From one moment to the next, as the daemon makes a page again when it no longer holds.
  const held = [at(last + 1)];
  for (let next = held[0]?.until; next !== undefined; next = held.at(-1)?.until) {
    held.push(at(next + 1));
    expect(held.length).toBeLessThanOrEqual(MOMENTS + 1);
  }
  for (const now of [
    ...LATER.map((after) => last + after),
    ...held.flatMap((one) => one.until ?? []),
  ])
    expect(at(now)).toEqual(held.find(({ until }) => until === undefined || now <= until));
  held.slice(1).forEach(({ page }, index) => {
    const before = held[index]?.page;
    expect(page).not.toEqual(before);
    // This is how the daemon finds the stored rows that no longer hold.
    if (before && before.state !== 'works' && before.state !== 'waits')
      expect(rowOf(page)).toEqual(rowOf(before));
  });
  const [first = at(last + 1)] = held;
  return { ...first, last, held };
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

  /** A server that was begun in the background, and has no end in the record. */
  const server = (b: EventBuilder): StoredEvent[] => [
    b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm run dev', background: true }),
    b.toolCompleted('c1', 'Bash', {
      kind: 'command',
      exit: { observation: 'unknown' },
      outputExcerpt: '',
      outputChars: 0,
      truncated: false,
      background: true,
    }),
  ];

  it('ends as well when only something in the background goes on', () => {
    const { events, page: of } = sessionFrom((b) => [
      b.turnStarted('Start the server'),
      server(b),
      b.turnEnded('It runs on port 3000.'),
    ]);
    const { page, until, last } = told(events, of);
    expect([page.facts.background?.lately, until]).toEqual([true, last + 15 * MINUTE]);
  });

  it('ends three days after the last entry while the agent waits for the person', () => {
    const { events, page: of } = sessionFrom((b) => [
      b.turnStarted('Test it'),
      b.permission('Bash', 'Run the tests'),
    ]);
    const { held, last } = told(events, of);
    expect(held.map(({ page, until }) => [page.state, until])).toEqual([
      ['waits', last + 3 * DAY],
      ['ended', undefined],
    ]);
  });

  it('ends twice when something in the background goes on beside the wait', () => {
    const { events, page: of } = sessionFrom((b) => [
      b.turnStarted('Test it'),
      server(b),
      b.permission('Bash', 'Run the tests'),
    ]);
    const { held, last } = told(events, of);
    const seen = held.map(({ page, until }) => [page.state, page.facts.background?.lately, until]);
    expect(seen).toEqual([
      ['waits', true, last + 15 * MINUTE],
      ['waits', undefined, last + 3 * DAY],
      ['ended', undefined, undefined],
    ]);
  });

  it('has no end when the agent has answered', () => {
    const { events, page: of } = sessionFrom((b) => [b.turnStarted('Go on'), b.turnEnded('Done.')]);
    expect(told(events, of).until).toBeUndefined();
  });
});
