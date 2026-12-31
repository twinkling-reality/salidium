import { examplePages } from '@salidium/core/testing/examplePages';
import type { Run, SessionPage } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { endOf, scopeOf } from './checkKind.ts';
import { findingOf } from './finding.ts';

const clock = (at: string) => at.slice(11, 16);
const says = (page: SessionPage) => findingOf(page, clock);

describe('the finding over the record', () => {
  it.each([
    ['passed', '48 tests passed. No later changes.'],
    ['failed', '1 of 42 tests failed.'],
    ['changedAfter', '3 files changed after the tests passed.'],
    ['talk', 'Nothing was run or changed.'],
    ['questions', 'No check recorded.'],
    ['permission', 'Waits for your permission since 15:52.'],
    ['question', 'Waits for your answer since 15:33.'],
    ['waitsAgain', 'Waits for you since 15:11.'],
    ['atWork', 'Working. The tests are running.'],
    ['atWorkLater', 'Working. 1 file changed after the tests passed.'],
    ['stopped', 'You stopped it. No check recorded.'],
    ['error', 'Ended with an error.'],
    ['silent', 'Stopped without an answer. No check recorded.'],
    ['blind', '6 of 7 checks have no result.'],
    ['whichFailed', 'One of the checks failed.'],
    ['withheld', 'Tests, no result recorded.'],
  ])('of the example %s is what was recorded', (name, text) => {
    const example = examplePages[name];
    if (!example) throw new Error(`no example ${name}`);
    expect(says(example.page).text).toBe(text);
  });

  it('is red only where something printed that it failed', () => {
    const red = Object.entries(examplePages)
      .filter(([, { page }]) => says(page).bad)
      .map(([name]) => name);
    expect(red).toEqual(['failed']);
  });

  it('offers to check again only what is behind the files', () => {
    const behind = Object.entries(examplePages)
      .filter(([, { page }]) => says(page).behind)
      .map(([name]) => name);
    expect(behind).toEqual(['changedAfter', 'long']);
  });

  it('never says that nothing changed later when a command may have changed something', () => {
    const { page } = examplePages.passed;
    const after = page.facts.after.map((one) => ({
      ...one,
      held: undefined,
      wrote: [{ what: 'npm run generate', times: 1 }],
    }));
    expect(says({ ...page, facts: { ...page.facts, after } }).text).toBe('48 tests passed.');
  });
});

describe('the line of a check', () => {
  const [run] = examplePages.passed.page.facts.runs;
  if (!run) throw new Error('the example has no run');
  const line = (more: Partial<Run>) => endOf({ ...run, ...more });

  it('names the file or the script when only a part ran', () => {
    expect(line({ part: true, command: 'npx vitest run src/cart.test.ts' })).toBe(
      '48 tests passed in cart.test.ts',
    );
    expect(line({ part: true, command: 'npm run test:unit' })).toBe('48 tests passed in test:unit');
    expect(scopeOf({ part: true, command: 'pytest a_test.py b_test.py' })).toBe('2 files');
    expect(scopeOf({ command: 'npx vitest run src/cart.test.ts' })).toBeUndefined();
  });

  it('claims no result that is not recorded', () => {
    expect(line({ end: 'unknown', why: 'empty' })).toBe('Tests, no result recorded');
    expect(line({ end: 'failed', among: ['npm run lint'] })).toBe('Tests may have failed');
    expect(line({ check: 'npm run check', counts: undefined })).toBe('npm run check passed');
  });
});
