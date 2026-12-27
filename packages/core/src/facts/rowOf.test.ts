import { describe, expect, it } from 'vitest';
import { WORKING_STALE_MS } from '../projections/summarizeSession.ts';
import { EXAMPLE_NOW, type ExampleName, examplePages } from '../testing/examplePages.ts';
import { sessionFrom } from '../testing/examplePagesBuilder.ts';
import { ROW_GROUPS, type RowGroup, rowGroup, rowOf } from './rowOf.ts';
import { bytesOf } from './size.ts';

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

  it('is its day when nothing came for more than seven days, unless it waits for the person', () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const groups = (name: ExampleName) => {
      const { row, page } = examplePages[name];
      const last = Date.parse(page.last ?? '');
      return [week, week + 1].map((past) => rowGroup(row, page.last, last + past));
    };
    expect(groups('questions')).toEqual(['holds', 'day']);
    expect(groups('silent')).toEqual(['unanswered', 'day']);
    expect(groups('failed')).toEqual(['red', 'day']);
    expect(groups('changedAfter')).toEqual(['behindRun', 'day']);
    expect(groups('permission')).toEqual(['waiting', 'waiting']);
    expect(groups('blank')).toEqual(['blank', 'blank']);
  });
});

describe('the words in a row', () => {
  const PASSED = ' Test Files  2 passed (2)\n      Tests  11 passed (11)\n';

  it('name the folder of the run after which a file changed as its page does', () => {
    const two = '(cd packages/a && npx vitest run) && npx eslint .';
    const { row, page } = sessionFrom((b) => [
      b.turnStarted('Do it'),
      b.command('c1', two, '', { exitCode: 1 }),
      b.edit('e1', '/repo/app/src/a.ts', 1, 1),
      b.command('c2', 'npx vitest run', PASSED, { exitCode: 0 }),
      b.turnEnded('It is done.'),
    ]);
    const where = { name: 'packages/a', inside: true };
    expect(page.files.list).toMatchObject([{ late: 'vitest run', lateWhere: where }]);
    expect(row.late).toMatchObject({ check: 'vitest run', where });
  });

  it('does not call a run that never started completed when files changed after it', () => {
    const { row, page } = sessionFrom((b) => [
      b.turnStarted('Do it'),
      b.command('c1', 'npx tsc --noEmit', 'sh: tsc: command not found', { exitCode: 127 }),
      b.edit('e1', '/repo/app/src/a.ts', 1, 1),
      b.toolCalled('c2', 'Bash', { kind: 'command', command: 'npx tsc --noEmit' }),
      b.turnEnded('Done.'),
    ]);
    expect(page.facts.runs[0]?.why).toBe('absent');
    expect(page.facts.runs[0]?.later).toBeDefined();
    expect(row.late?.again).toBeUndefined();
    const completed = sessionFrom((b) => [
      b.turnStarted('Do it'),
      b.command('c1', 'npx tsc --noEmit', '', { exitCode: 0 }),
      b.edit('e1', '/repo/app/src/a.ts', 1, 1),
      b.toolCalled('c2', 'Bash', { kind: 'command', command: 'npx tsc --noEmit' }),
      b.turnEnded('Done.'),
    ]);
    expect(completed.row.late?.again).toBe(true);
  });
  const running = (files: number) => `npx vitest run ${'src/a.test.ts '.repeat(files)}`.trim();

  it('get shorter until the row has no more bytes than it may have', () => {
    // Of these letters each has two bytes.
    const words = 'слово за словом '.repeat(30).trim();
    const { row } = sessionFrom((b) => [
      b.raw({ id: 'named', kind: 'session.updated', title: `Name ${words}` }),
      b.turnStarted(`Eins ${words}`),
      b.turnEnded('Done.'),
      b.turnStarted(`Zwei ${words}`),
      b.command('c1', running(20), PASSED, { exitCode: 0 }),
      b.turnEnded(`Is it ${words}? Or ${words}?`),
    ]);
    expect(bytesOf(JSON.stringify(row))).toBeLessThanOrEqual(1_536);
    const texts = [row.name, row.first, row.latest, ...(row.questions?.list ?? [])];
    expect(texts).toHaveLength(5);
    // Each is cut at a word, and none is dropped for another one.
    for (const text of texts) expect(text).toMatch(/^(?:Name|Eins|Zwei|Is it|Or) .{40,75}…$/);
  });

  it('are the whole command, or say that a part of it is missing', () => {
    const [short, long] = [1, 14].map((files) =>
      sessionFrom((b) => [
        b.turnStarted('Run them'),
        b.command('c1', running(files), PASSED, { exitCode: 0 }),
      ]),
    );
    expect(short?.row.run).toMatchObject({ command: running(1) });
    expect(short?.row.run?.half).toBeUndefined();
    // The page has room for all of it, the row has not.
    expect(long?.page.facts.runs[0]?.half).toBeUndefined();
    expect(long?.row.run).toMatchObject({ command: expect.stringMatching(/…$/), half: true });
  });
});

describe('the row out of the page', () => {
  it.each(Object.entries(examplePages))('%s', (_name, { page, row }) => {
    expect(rowOf(page)).toEqual(row);
  });
});
