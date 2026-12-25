import { PAGE_FORMAT, ROW_VERSION, SessionSummarySchema, type WayStep } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import {
  type ExamplePage,
  examplePages,
  exampleSummary,
  unreadableSummary,
} from './examplePages.ts';

const all: [string, ExamplePage][] = Object.entries(examplePages);
const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

describe.each(all)('the example %s', (_name, example) => {
  const { page, row, ways } = example;
  const steps = ways.map(({ entries }) =>
    entries.flatMap((entry): WayStep[] =>
      entry.is === 'step' ? [entry] : entry.is === 'helper' ? entry.steps : [],
    ),
  );

  it('comes through as JSON and keeps the limits', () => {
    expect(JSON.parse(JSON.stringify(example))).toEqual(example);
    expect(size(page)).toBeLessThan(256 * 1024);
    expect(size(row)).toBeLessThan(1_536);
    expect(page.format).toBe(PAGE_FORMAT);
    expect(row.v).toBe(ROW_VERSION);
  });

  it('counts what it lists', () => {
    expect(page.turns.map((turn) => turn.n)).toEqual(
      page.turns.map((_turn, index) => page.requests - page.turns.length + index + 1),
    );
    expect(ways.map((way) => way.turn)).toEqual(page.turns.map((turn) => turn.id));
    expect(page.turns.map((turn) => turn.did.steps)).toEqual(steps.map((list) => list.length));
    expect(page.way.steps).toBe(steps.flat().length);
    expect(page.files.sum.files).toBe(page.files.list.length + page.files.more);
    expect(page.files.sum.perhaps).toBe(page.files.perhaps.length);
    expect(page.facts.git.commits).toBeGreaterThanOrEqual(
      page.turns.flatMap((turn) => turn.did.commits).length,
    );
  });

  it('names only steps, checks and later changes that are there', () => {
    const { runs, after, started, numbers } = page.facts;
    const named = [
      ...runs.flatMap((run) => [run, ...(run.failed ?? [])]),
      ...started,
      ...after.flatMap((one) => one.wrote),
      ...page.files.list,
      ...page.files.wrote,
    ].flatMap(({ step }) => (step ? [step] : []));
    const ids = steps.flat().map((step) => step.id);
    expect(named.filter((id) => !ids.includes(id))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const run of runs) for (const at of [run.after, run.late]) expect(after[at]).toBeDefined();
    const checks = runs.map((run) => run.check);
    for (const file of page.files.list) if (file.late) expect(checks).toContain(file.late);
    const paths = page.files.list.map((file) => file.path);
    for (const { path } of numbers) expect(paths).toContain(path);
  });

  it('is a row of the list that the page of 0.9.0 can read too', () => {
    const summary = exampleSummary(example);
    expect(SessionSummarySchema.parse(summary)).toEqual(summary);
    expect(row).toMatchObject({ requests: page.requests, known: page.facts.known });
    expect(row.state).toBe(row.state === 'blank' ? 'blank' : page.state);
  });
});

it('gives each session one id, and the two that go on keep theirs', () => {
  const ids = all.map(([, { page }]) => page.id);
  expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([
    examplePages.atWork.page.id,
    examplePages.passed.page.id,
  ]);
  expect(SessionSummarySchema.parse(unreadableSummary)).toEqual(unreadableSummary);
});
