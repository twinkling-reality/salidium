import type { SessionPage } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { examplePages } from '../testing/examplePages.ts';
import { sessionFrom, type Tell } from '../testing/examplePagesBuilder.ts';
import { contradictionsOf } from '../testing/examplePagesRules.ts';
import { wordsIn } from './words.ts';

// Of one run a page never says in one place that a file changed after it, and in another place that
// the file did not.

const say = wordsIn('UTC');
const PASSED = ' Test Files  1 passed (1)\n      Tests  11 passed (11)\n';
const ends = { exitCode: 0 };

const sessions: Record<string, Tell> = {
  'the same check in two folders': (b) => [
    b.command('c1', 'cd web && npm test', PASSED, ends),
    b.edit('e1', '/repo/app/src/a.ts', 1, 1),
    b.command('c2', 'cd api && npm test', PASSED, ends),
  ],
  'the same check in two folders, and a change after both': (b) => [
    b.command('c1', 'cd web && npm test', PASSED, ends),
    b.edit('e1', '/repo/app/src/a.ts', 1, 1),
    b.command('c2', 'cd api && npm test', PASSED, ends),
    b.edit('e2', '/repo/app/src/b.ts', 1, 1),
  ],
  'the same check in the folder of the session and in one that nobody knows': (b) => [
    b.command('c1', 'npm test', PASSED, ends),
    b.edit('e1', '/repo/app/src/a.ts', 1, 1),
    b.command('c2', 'cd "$X" && npm test', PASSED, ends),
  ],
  'a later run without a result': (b) => [
    b.edit('e1', '/repo/app/src/a.ts', 1, 1),
    b.command('c1', 'npm test', PASSED, ends),
    b.edit('e2', '/repo/app/src/b.ts', 1, 1),
    b.command('c2', 'npm test', '', ends),
    b.edit('e3', '/repo/app/src/c.ts', 1, 1),
  ],
  'two checks with a change after each': (b) => [
    b.edit('e1', '/repo/app/src/a.ts', 1, 1),
    b.command('c1', 'npm test', PASSED, ends),
    b.edit('e2', '/repo/app/src/b.ts', 1, 1),
    b.command('c2', 'npx tsc --noEmit', '', ends),
    b.edit('e3', '/repo/app/README.md', 1, 1),
  ],
  'a file that changed before a run and again after it': (b) => [
    b.edit('e1', '/repo/app/src/a.ts', 1, 1),
    b.command('c1', 'npm test', PASSED, ends),
    b.edit('e2', '/repo/app/src/a.ts', 1, 1),
    b.edit('e3', '/repo/app/src/a.ts', 1, 1),
  ],
};

describe('a page and its row say one thing of a file and a run', () => {
  it.each(Object.entries(examplePages))('in the example %s', (_, { page, row }) => {
    expect(contradictionsOf(say, page, row)).toEqual([]);
  });

  it.each(Object.entries(sessions))('after %s', (_, tell) => {
    const { page, row } = sessionFrom((b) => [
      b.turnStarted('Do it'),
      ...tell(b),
      b.turnEnded('Done.'),
    ]);
    expect(page.facts.runs.length).toBeGreaterThan(0);
    expect(contradictionsOf(say, page, row)).toEqual([]);
  });

  it('and the rule finds a page that does not', () => {
    const { page, row } = examplePages.changedAfter;
    const wrong = (change: (copy: SessionPage) => void) => {
      const copy = structuredClone(page);
      change(copy);
      return contradictionsOf(say, copy, row);
    };
    expect(wrong(() => {})).toEqual([]);
    expect(wrong(({ files }) => delete files.list.find((one) => one.late)?.late)).toHaveLength(1);
    expect(wrong(({ facts }) => facts.after[0]?.changed.shift())).not.toEqual([]);
    expect(wrong(({ facts }) => facts.runs.push(...facts.runs))).not.toEqual([]);
  });
});

describe('a command that is not over when a check ran', () => {
  const FORMAT = "sed -i '' s/a/b/ src/b.ts && npx prettier --write .";
  const check: Tell = (b) => b.command('c1', 'npm test', PASSED, ends);
  const called: Tell = (b) => b.command('c2', FORMAT, '', ends).slice(0, 1);
  // Only a hook tells that a call began.
  const began: Tell = (b) =>
    called(b)
      .flat()
      .map((one) => ({ ...one, source: { ...one.source, channel: 'hook' as const } }));
  const cameBack: Tell = (b) => b.command('c2', FORMAT, 'one', { observation: 'unknown' });
  const isOver: Tell = (b) =>
    b
      .command('c2', FORMAT, 'one two', ends)
      .flatMap((one) => (one.kind === 'tool.completed' ? { ...one, id: `${one.id}:later` } : []));
  const after = (...rest: Tell[]) => {
    const { page } = sessionFrom((b) => [
      b.turnStarted('Format them'),
      b.edit('e1', '/repo/app/src/a.ts', 1, 1),
      ...rest.map((tell) => tell(b).flat()),
      b.turnEnded('Done.'),
    ]);
    expect(page.facts.runs).toMatchObject([{ end: 'passed' }]);
    return page.facts.after.map(({ wrote, perhaps }) => [
      ...wrote.map(({ what }) => what),
      ...perhaps,
    ]);
  };

  it('may have changed files after it when it began and nothing tells of its end', () => {
    expect(after(check, began)).toEqual([['prettier --write']]);
    expect(after(check, called)).toEqual([[]]);
    const asks: Tell = (b) => [b.permission('Bash', FORMAT)];
    expect(after(check, began, asks)).toEqual([[]]);
  });

  it('wrote until its end when it came back before that', () => {
    expect(after(cameBack, check)).toEqual([[]]);
    expect(after(cameBack, check, isOver)).toEqual([['npx prettier --write .', 'src/b.ts']]);
  });

  it('leaves files that no check saw, also when its request was over before', () => {
    const file = { path: '/repo/app/src/a.ts', change: 'update' as const, applied: true };
    const files = [{ ...file, hunks: [], linesAdded: 1, linesRemoved: 1 }];
    const listed: Tell = (b) =>
      cameBack(b)
        .flat()
        .map((one) =>
          one.kind === 'tool.completed' && one.result.kind === 'command'
            ? { ...one, result: { ...one.result, changed: { files, complete: true } } }
            : one,
        );
    const last: Tell = (b) => [b.turnEnded('Done.')];
    const left = (...tells: Tell[]) => {
      const { review, verifications } = sessionFrom((b) => [
        b.turnStarted('Format them'),
        ...tells.flatMap((tell) => tell(b)),
      ]).state;
      const open = review.filter(({ resolvedSeq }) => resolvedSeq === undefined);
      return [verifications.map(({ stale }) => stale), open.map(({ rule }) => rule)];
    };
    expect(left(listed, check, last)).toEqual([[false], []]);
    expect(left(listed, check, last, isOver)).toEqual([[true], ['changes-unverified']]);
    const beside: Tell = (b) => {
      const [called = []] = check(b);
      return [called, ...isOver(b), ...check(b).slice(1)];
    };
    expect(left(listed, beside, last)).toEqual([[true], ['changes-unverified']]);
    // Of a file that only words name, too, but not beside one that has a record.
    expect(left(cameBack, check, last, isOver)).toEqual([[true], []]);
    const edits: Tell = (b) => [...b.edit('e1', '/repo/app/src/c.ts', 1, 1), ...cameBack(b).flat()];
    expect(left(edits, check, last, isOver)).toEqual([[false], []]);
  });
});

describe('transcript upgrades and partial runs', () => {
  it('keeps the earlier edit sequence number when a transcript upgrade arrives later with a different timestamp', () => {
    const { page, state } = sessionFrom((b) => {
      const start = b.turnStarted('Fix it');
      const [editCall, editEnd] = b.edit('e1', '/repo/app/src/a.ts', 2, 1);
      if (!editCall || !editEnd) throw new Error('missing edit events');
      const hookCall = {
        ...editCall,
        ts: '2026-08-16T10:30:04.000Z',
        source: { provider: 'claude-code' as const, channel: 'hook' as const },
      };
      const hookEnd = {
        ...editEnd,
        ts: '2026-08-16T10:30:05.000Z',
        source: { provider: 'claude-code' as const, channel: 'hook' as const },
      };
      const ran = b
        .command('c1', 'npm test', PASSED, ends)
        .map((event) => ({ ...event, ts: '2026-08-16T10:30:10.000Z' }));
      const upgrade = {
        ...editEnd,
        id: `${editEnd.id}:transcript`,
        ts: '2026-08-16T10:30:05.500Z',
        source: { provider: 'claude-code' as const, channel: 'transcript' as const },
        result: {
          kind: 'fileChanges' as const,
          changes: [
            {
              path: '/repo/app/src/a.ts',
              change: 'update' as const,
              applied: true,
              linesAdded: 2,
              linesRemoved: 1,
              hunks: [
                { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a', '+b', '+c'] },
              ],
            },
          ],
        },
      };
      return [
        start,
        hookCall,
        hookEnd,
        ...ran,
        upgrade,
        { ...b.turnEnded('Done.'), ts: '2026-08-16T10:30:12.000Z' },
      ];
    });
    const fileSeq = state.files['/repo/app/src/a.ts']?.lastChangeSeq;
    const runStartSeq = state.verifications[0]?.startSeq;
    expect(fileSeq).toBeDefined();
    expect(runStartSeq).toBeDefined();
    expect(fileSeq).toBeLessThan(runStartSeq ?? 0);
    expect(state.verifications[0]?.stale).toBe(false);
    expect(page.facts.after[0]?.changed).toEqual([]);
    expect(page.facts.after[0]?.held).toBe('record');
  });

  it('keeps the earlier edit sequence number when a transcript upgrade shares the same timestamp as the run', () => {
    const { page, state } = sessionFrom((b) => {
      const start = b.turnStarted('Fix it');
      const [editCall, editEnd] = b.edit('e1', '/repo/app/src/a.ts', 2, 1);
      if (!editCall || !editEnd) throw new Error('missing edit events');
      const hookCall = {
        ...editCall,
        ts: '2026-08-16T10:30:04.000Z',
        source: { provider: 'claude-code' as const, channel: 'hook' as const },
      };
      const hookEnd = {
        ...editEnd,
        ts: '2026-08-16T10:30:05.000Z',
        source: { provider: 'claude-code' as const, channel: 'hook' as const },
      };
      const ran = b
        .command('c1', 'npm test', PASSED, ends)
        .map((event) => ({ ...event, ts: '2026-08-16T10:30:05.000Z' }));
      const upgrade = {
        ...editEnd,
        id: `${editEnd.id}:transcript`,
        ts: '2026-08-16T10:30:05.000Z',
        source: { provider: 'claude-code' as const, channel: 'transcript' as const },
        result: {
          kind: 'fileChanges' as const,
          changes: [
            {
              path: '/repo/app/src/a.ts',
              change: 'update' as const,
              applied: true,
              linesAdded: 2,
              linesRemoved: 1,
              hunks: [
                { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a', '+b', '+c'] },
              ],
            },
          ],
        },
      };
      return [
        start,
        hookCall,
        hookEnd,
        ...ran,
        upgrade,
        { ...b.turnEnded('Done.'), ts: '2026-08-16T10:30:12.000Z' },
      ];
    });
    const fileSeq = state.files['/repo/app/src/a.ts']?.lastChangeSeq;
    const runStartSeq = state.verifications[0]?.startSeq;
    expect(fileSeq).toBeDefined();
    expect(runStartSeq).toBeDefined();
    expect(fileSeq).toBeLessThan(runStartSeq ?? 0);
    expect(state.verifications[0]?.stale).toBe(false);
    expect(page.facts.after[0]?.changed).toEqual([]);
    expect(page.facts.after[0]?.held).toBe('record');
  });

  it('keeps printed output on a partial run when the command broke after tests passed', () => {
    const { page, state } = sessionFrom((b) => [
      b.turnStarted('Check it'),
      ...b.command('c1', 'npm test', `${PASSED}Error after tests passed\n`, { exitCode: 1 }),
      b.turnEnded('Done.'),
    ]);
    expect(state.verifications[0]?.outcome).toBe('partial');
    expect(page.facts.runs[0]?.end).toBe('passed');
    expect(page.facts.runs[0]?.broke).toBe('check');
    expect(page.facts.runs[0]?.printed?.text).toContain('Error after tests passed');
  });
});
