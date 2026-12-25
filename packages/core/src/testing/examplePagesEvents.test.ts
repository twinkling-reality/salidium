import { CanonicalEventSchema, type PageWay, type SessionPage } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { moreFiles, moreTurns, pageOf } from '../facts/pageOf.ts';
import { rowOf } from '../facts/rowOf.ts';
import { wayOf } from '../facts/wayOf.ts';
import { EXAMPLE_NOW, type ExampleName, examplePages } from './examplePages.ts';
import { stateOf } from './examplePagesBuilder.ts';
import { exampleAround, exampleEvents } from './examplePagesEvents.ts';

/** What the judges of unit 14 will add, and the sentences that wait for it. */
const withoutSum = <One extends { sum?: number }>({ sum: _, ...run }: One) => run;
const waysWithoutNew = (ways: PageWay[]): PageWay[] =>
  ways.map((way) => ({
    ...way,
    entries: way.entries.map((entry) =>
      entry.is === 'step' ? { ...entry, runs: entry.runs.map(withoutSum) } : entry,
    ),
  }));
function withoutNew(page: SessionPage): SessionPage {
  const { facts, turns } = page;
  return {
    ...page,
    turns: turns.map((turn) => ({
      ...turn,
      did: { ...turn.did, runs: turn.did.runs.map(withoutSum) },
    })),
    facts: {
      ...facts,
      apart: [],
      after: facts.after.map(({ held: _, ...after }) => after),
      runs: facts.runs.map(({ failed: _, ...run }) => withoutSum(run)),
    },
  };
}
const { trial: _, ...pages } = examplePages;
const others = Object.keys(pages) as Array<Exclude<ExampleName, 'trial'>>;

/** The page, the row and the steps that the events of an example give. */
function made(name: ExampleName) {
  const example = examplePages[name];
  const { version, away, written, turns, files } = example.page;
  const events = exampleEvents(name);
  const state = stateOf(events, example.page);
  const around = exampleAround(name);
  const page: SessionPage = {
    ...pageOf(state, Date.parse(EXAMPLE_NOW), around),
    // These three only the daemon knows, unless an explanation is there.
    version,
    ...(away ? { away } : {}),
    ...(written.state === 'ready' ? {} : { written }),
  };
  return {
    page,
    row: rowOf(page),
    ways: turns.map((turn) => wayOf(state, events, around, turn.id)),
    more: {
      turns: () => moreTurns(state, turns[0]?.n ?? 0, around),
      files: () => moreFiles(state, files.list.length, around),
    },
  };
}

describe('the events of an example', () => {
  it.each(Object.keys(examplePages) as ExampleName[])('are events of the record: %s', (name) => {
    for (const { seq: _, ...event } of exampleEvents(name))
      expect(CanonicalEventSchema.parse(event)).toEqual(JSON.parse(JSON.stringify(event)));
  });

  it.each(others)('give its page, its row and its steps: %s', (name) => {
    const { page, row, ways } = examplePages[name];
    const is = made(name);
    expect(is.page).toEqual(withoutNew(page));
    expect(is.row).toEqual(row);
    expect(is.ways).toEqual(waysWithoutNew(ways));
  });

  it('give what comes on a press', () => {
    expect(made('requests').more.turns()).toEqual(examplePages.requests.more);
    expect(made('long').more.files()).toEqual(examplePages.long.more);
  });
});

/**
 * These fail as long as the judges of today are asked. Unit 14 makes them pass, and then this file
 * says so: a test that is expected to fail and does not is an error.
 */
describe('waits for unit 14', () => {
  const waits: Array<[sentence: string, name: ExampleName]> = [
    ['held: no later change is recorded', 'passed'],
    ['sum: combined numbers of several runs', 'odd'],
    ['reason and copyTest: the failed test by name', 'failed'],
    ['trial and aside: runs that say nothing about the files as they are', 'trial'],
  ];
  it.fails.each(waits)('%s', (_sentence, name) => {
    expect(made(name).page.facts).toEqual(examplePages[name].page.facts);
  });
});
