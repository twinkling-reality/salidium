import { describe, expect, it } from 'vitest';
import type { Say } from '../../packages/core/src/facts/index.ts';
import { judged } from './pageSurface.ts';
import { edit, run, type Session, type Step, session, turn } from './session.ts';

/*
 * What a page says of a check that was cut off or that has no end in the record, whole sentence by
 * whole sentence. `page.test.ts` finds what is not true, and not what a repair leaves out.
 */

const inCodex = (...steps: Step[]): Session => ({ ...session(...steps), program: 'codex' });

/** All that a page says with these functions of `words.ts`, each sentence once. */
const said = (of: Session, ...names: Array<keyof Say>) => {
  const { sentences, faults } = judged(of);
  expect(faults).toEqual([]);
  const own = sentences.filter(({ name }) => names.includes(name));
  // A number and its word stand on one line there.
  return [...new Set(own.map(({ text }) => text.replaceAll('\u00a0', ' ')))];
};
const RESULT = ['lastRun', 'result', 'started', 'fact'] as const;
const LATER = 'A later run has no result.';
const NO_END = 'Started at 08:05. No completion is recorded.';

describe('a check without an end in the record', () => {
  it('takes the last word from the run before it, whose result stays', () => {
    expect(said(session(run('test'), run('test', 'open')), ...RESULT)).toEqual([
      ...['Last run with a result', '11 passed', NO_END, `11 passed. ${LATER}`],
    ]);
    // A failure stays open.
    expect(said(session(run('test', 'fail'), run('test', 'open')), ...RESULT, 'group')).toEqual([
      ...['Last run with a result', '10 passed, 1 failed', NO_END, 'A check failed'],
      `10 passed, 1 failed. ${LATER}`,
    ]);
    // So does the file that changed after it.
    const changed = session(run('test'), edit('pay'), run('test', 'open'));
    expect(said(changed, 'late', 'changedAfter')).toEqual([
      'Changed after the last completed vitest run',
      'pay.ts changed after the last completed vitest run',
    ]);
  });

  it('is told at an earlier request and behind a run that has no result either', () => {
    const again = session(run('test'), run('test', 'open'), turn, edit('pay'));
    expect(said(again, 'brief')).toContain(`11 passed. ${LATER}`);
    const stopped = session(run('build', 'stopped'), run('build', 'open'));
    expect(said(stopped, 'lastRun')).toEqual(['Earlier run']);
  });

  it('stands in the row of the list behind another check', () => {
    expect(said(session(run('test'), run('types', 'open')), 'lastRun', 'fact')).toEqual([
      ...['Last run', `11 passed. tsc --noEmit: ${NO_END}`],
    ]);
    // A failure needs nothing that limits it.
    expect(said(session(run('test', 'fail'), run('types', 'open')), 'fact')).toEqual([
      '10 passed, 1 failed',
    ]);
  });

  it('takes nothing from a run that came after it', () => {
    expect(said(session(run('test', 'open'), run('test')), 'lastRun', 'fact')).toEqual([
      ...['Last run', '12 passed'],
    ]);
  });

  it('is no finished step, and only a call where nothing tells that it began', () => {
    const called = 'Called at 08:05. No completion is recorded.';
    expect(said(inCodex(run('test'), run('test', 'open')), 'started', 'how', 'fact')).toEqual([
      ...[called, 'no completion recorded', '11 passed. A later call of it has no result.'],
    ]);
  });
});

describe('a check that Codex ended at its time limit', () => {
  it('has not failed, and its numbers may not be all', () => {
    const over = 'The command exceeded its time limit';
    expect(said(inCodex(run('test', 'timeout')), 'fact')).toEqual([`npx vitest run: ${over}.`]);
    expect(said(inCodex(run('test', 'hung')), 'fact')).toEqual([
      `11 passed. ${over}, so these numbers may not be the final result.`,
    ]);
  });
});
