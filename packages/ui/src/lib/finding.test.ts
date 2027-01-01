import { EXAMPLE_NOW, examplePages } from '@salidium/core/testing/examplePages';
import type { Run, SessionPage } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { endOf, scopeOf } from './checkKind.ts';
import { findingOf } from './finding.ts';

const NOW = Date.parse(EXAMPLE_NOW);
const clock = (at: string) => at.slice(11, 16);
const says = (page: SessionPage, now = NOW) => findingOf(page, now, clock);

describe('the finding over the record', () => {
  it.each([
    ['passed', '48 tests passed. No later changes.'],
    ['failed', '1 of 42 tests failed.'],
    ['changedAfter', '3 files changed after the tests passed.'],
    ['talk', 'Nothing was run or changed.'],
    ['questions', '“Should an entry without a currency be refused from now on?”'],
    ['permission', 'Waiting for your permission since 15:52.'],
    ['question', 'Waiting for your answer since 15:33.'],
    ['waitsAgain', 'Waiting for you since 15:11.'],
    ['atWork', 'The tests are running.'],
    ['atWorkLater', 'Working.'],
    ['stopped', 'You stopped it. No check recorded.'],
    ['error', 'Ended with an error.'],
    ['silent', 'Stopped without an answer. No check recorded.'],
    ['blind', '6 of 7 checks have no result.'],
    ['whichFailed', 'One of the checks failed.'],
    ['withheld', 'Tests, no result recorded.'],
  ] as const)('of the example %s is what was recorded', (name, text) => {
    expect(says(examplePages[name].page).text).toBe(text);
  });

  it('is red only where something printed that it failed', () => {
    const red = Object.entries(examplePages)
      .filter(([, { page }]) => says(page).bad)
      .map(([name]) => name);
    expect(red).toEqual(['failed']);
  });

  it('is the question of the agent for as long as the list says that it waits', () => {
    const { page, row } = examplePages.questions;
    expect(says(page)).toEqual({ text: `“${row.questions?.list[0]}”`, asks: true });
    const aWeekLater = Date.parse(page.last ?? '') + 8 * 24 * 60 * 60 * 1_000;
    expect(says(page, aWeekLater)).toEqual({ text: 'No check recorded.' });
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

describe('the finding over tests that may have run only in part', () => {
  const { page } = examplePages.passed;
  const [run] = page.facts.runs;
  if (!run) throw new Error('the example has no run');
  const part = { part: true, counts: undefined } as const;
  const [ofFile, ofName, whole] = [
    { ...run, ...part, command: 'npx vitest run src/cart.test.ts' },
    { ...run, ...part, command: 'npm test -- -t cart' },
    { ...run, command: 'npm test' },
  ];
  const lint = { ...run, check: 'eslint', command: 'npx eslint .' };
  const over = (runs: Run[], after = page.facts.after) =>
    says({ ...page, facts: { ...page.facts, runs, after } }).text;
  const none = page.facts.after.map((one) => ({ ...one, held: undefined }));

  it.each([
    [[ofFile], 'Tests passed in cart.test.ts.'],
    [[ofName], 'Tests passed, but may have run only in part.'],
    [[{ ...ofName, counts: { passed: 3 } }], '3 tests passed.'],
    [[ofFile, ofName], 'All checks passed, but the tests may have run only in part.'],
    [[lint, ofFile], 'All checks passed, but the tests may have run only in part.'],
    [[ofFile, whole], 'All checks passed.'],
  ])('says so where no line does it', (runs, text) => {
    expect(over(runs, none)).toBe(text);
  });

  it('counts a changed text for people only beside changed code', () => {
    const [code, text] = [
      { path: 'src/a.ts', at: run.at, kind: 'code' as const },
      { path: 'README.md', at: run.at, kind: 'text' as const },
    ];
    const after = (changed: Array<typeof code | typeof text>) =>
      none.map((one) => ({ ...one, changed }));
    expect(over([whole], after([text]))).toBe('48 tests passed.');
    expect(over([whole], after([code, text]))).toBe('2 files changed after the tests passed.');
  });

  it('names the file of the tests that did not see a change', () => {
    const changed = [{ path: 'src/a.ts', at: run.at, kind: 'code' as const }];
    const after = none.map((one) => ({ ...one, changed }));
    expect(over([ofFile], after)).toBe('1 file changed after the tests in cart.test.ts passed.');
    expect(over([whole], after)).toBe('1 file changed after the tests passed.');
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
    for (const [command, scope] of [
      ['npx vitest run src/lib', 'lib'],
      ['npx vitest run --coverage ./src/lib/', 'lib'],
      ['pnpm -r run test:unit', 'test:unit'],
      ['npx vitest run --config vitest.config.ts "src/cart.test.ts"', 'cart.test.ts'],
      ['uv run pytest tests/unit', 'unit'],
    ])
      expect(scopeOf({ part: true, command: command ?? '' }), command).toBe(scope);
    expect(scopeOf({ command: 'npx vitest run src/cart.test.ts' })).toBeUndefined();
  });

  it('takes no option, and no value of one, for what was tested', () => {
    for (const command of [
      'npx vitest run -t name',
      'npx vitest run -t "adds two numbers"',
      'npx vitest run --shard=1/2',
      'npx vitest run --config vitest.config.ts -t x',
      'npm run test -- -t x',
      'npm run test && git push',
      'uv run pytest -k cart',
      'npx vitest run 2>&1 | tail -5',
    ])
      expect(scopeOf({ part: true, command }), command).toBeUndefined();
  });

  it('claims no result that is not recorded', () => {
    expect(line({ end: 'unknown', why: 'empty' })).toBe('Tests, no result recorded');
    expect(line({ end: 'failed', among: ['npm run lint'] })).toBe('Tests may have failed');
    expect(line({ check: 'npm run check', counts: undefined })).toBe('npm run check passed');
  });
});
