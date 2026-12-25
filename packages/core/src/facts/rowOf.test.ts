import { describe, expect, it } from 'vitest';
import { WORKING_STALE_MS } from '../projections/summarizeSession.ts';
import { EXAMPLE_NOW, type ExampleName, examplePages } from '../testing/examplePages.ts';
import { ROW_GROUPS, type RowGroup, rowGroup, rowOf } from './rowOf.ts';

const now = Date.parse(EXAMPLE_NOW);

describe('the group of a row', () => {
  it('is the first thing in it that waits for the person', () => {
    const groups = Object.fromEntries(ROW_GROUPS.map((group) => [group, [] as string[]]));
    for (const [name, { row, page }] of Object.entries(examplePages))
      groups[rowGroup(row, page.last, now)]?.push(name);
    const expected: Record<Exclude<RowGroup, 'day'>, ExampleName[]> = {
      waiting: ['permission', 'question', 'waitsAgain'],
      holds: ['questions'],
      unanswered: ['stopped', 'error', 'silent'],
      red: ['failed', 'whichFailed', 'odd'],
      behindRun: ['changedAfter', 'long'],
      atWork: ['atWork', 'atWorkLater', 'newRequest'],
      blank: ['blank'],
    };
    const { day, ...others } = groups;
    expect(others).toEqual(expected);
    expect(day).toHaveLength(
      Object.keys(examplePages).length - Object.values(expected).flat().length,
    );
  });

  it('does not call an agent at work of which nothing came for a quarter of an hour', () => {
    const { row, page } = examplePages.atWorkLater;
    const last = Date.parse(page.last ?? '');
    expect(rowGroup(row, page.last, last + WORKING_STALE_MS)).toBe('atWork');
    expect(rowGroup(row, page.last, last + WORKING_STALE_MS + 1)).toBe('behindRun');
  });
});

describe('the row out of the page', () => {
  it.each(Object.entries(examplePages))('%s', (_name, { page, row }) => {
    expect(rowOf(page)).toEqual(row);
  });
});
