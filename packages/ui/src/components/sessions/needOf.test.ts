import { rowGroup } from '@salidium/core/facts';
import { EXAMPLE_NOW, examplePages } from '@salidium/core/testing/examplePages';
import type { Run } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { findingOf } from '../../lib/finding.ts';
import { needOf } from './Row.tsx';

const NOW = Date.parse(EXAMPLE_NOW);
const { failed } = examplePages;
const [base] = failed.page.facts.runs as [Run];
const clock = (at: string) => at.slice(11, 16);

/** What the list and the page say of a session whose only check ended so. */
function saidOf(more: Partial<Run>) {
  const run: Run = { ...base, counts: undefined, ...more };
  const group = rowGroup({ ...failed.row, run }, EXAMPLE_NOW, NOW);
  const page = { ...failed.page, facts: { ...failed.page.facts, runs: [run] } };
  return { list: needOf({ ...failed.row, run }, group), page: findingOf(page, NOW, clock) };
}

describe('why a session needs the person', () => {
  it.each([
    ['failed', '1 test failed'],
    ['whichFailed', 'One of the checks failed'],
    ['odd', 'Tests ended with an error'],
    ['changedAfter', '3 files changed after the tests'],
    ['stopped', 'You stopped it'],
    ['error', 'Ended with an error'],
    ['silent', 'Stopped without an answer'],
    ['permission', 'Asks for permission'],
    ['question', 'Waiting for you'],
    ['passed', undefined],
  ] as const)('of the example %s is what was recorded', (name, text) => {
    const { page, row } = examplePages[name];
    expect(needOf(row, rowGroup(row, page.last, NOW))?.text).toBe(text);
  });

  it('is red in the list and on the page for the same runs, and only where one failed', () => {
    const counts = { passed: 3, failed: 2 };
    expect(saidOf({ end: 'failed', counts })).toEqual({
      list: { text: '2 tests failed', bad: true },
      page: { text: '2 of 5 tests failed.', bad: true },
    });
    // Its end is not recorded, but it printed tests that failed.
    expect(saidOf({ end: 'unknown', why: 'timeout', counts })).toEqual({
      list: { text: '2 tests failed', bad: true },
      page: { text: '2 of 5 tests failed.', bad: true },
    });
    for (const more of [
      // Another check or step of the same command may have failed, or may have printed the numbers.
      { end: 'failed', among: ['npm run lint'], counts },
      { end: 'failed', amongStep: true, counts },
      { end: 'unknown', why: 'result-shared', counts },
      { end: 'unknown', why: 'unread', conflict: true, counts },
      { end: 'unknown', why: 'timeout' },
      { end: 'passed', broke: 'check', counts: { passed: 3 } },
      { end: 'passed', broke: 'command', counts: { passed: 3 } },
    ] as const) {
      const { list, page } = saidOf(more as Partial<Run>);
      expect([list?.bad, page.bad], JSON.stringify(more)).toEqual([undefined, undefined]);
    }
  });

  it('says only that a check may have failed where another step of its command may have', () => {
    const may = {
      list: { text: 'Tests may have failed' },
      page: { text: 'Tests may have failed.' },
    };
    expect(saidOf({ end: 'failed', among: [], amongStep: true }).page).toEqual(may.page);
    const { failed: example } = examplePages;
    const run: Run = { ...base, counts: undefined, end: 'failed', among: [], amongStep: true };
    expect(needOf({ ...example.row, run }, 'red')).toEqual(may.list);
    const several: Run = { ...run, among: ['npm run lint'] };
    expect(needOf({ ...example.row, run: several }, 'red')?.text).toBe(
      'One of the checks may have failed',
    );
  });

  it('takes printed numbers for the result only where they show that all tests passed', () => {
    const counts = { passed: 27 };
    const said = (why: Run['why']) => saidOf({ end: 'unknown', why, counts }).page.text;
    expect(said('tests-only')).toMatch(/^27 tests passed\./);
    expect(said('part-hidden')).toBe('Tests, no result recorded.');
  });

  it('never calls a check passed whose command reported an error', () => {
    for (const broke of ['check', 'command'] as const)
      expect(saidOf({ end: 'passed', broke, counts: { passed: 3 } }).page.text).toBe(
        '3 tests passed, but the command reported an error.',
      );
  });
});
