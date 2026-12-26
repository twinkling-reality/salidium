import { describe, expect, it } from 'vitest';
import type { Say } from '../../packages/core/src/facts/index.ts';
import { judged } from './pageSurface.ts';
import { edit, type Session, type Step, script, session } from './session.ts';

/*
 * What a page says of files, changes and lines, whole sentence by whole sentence. `page.test.ts` finds
 * a sentence that is not true. It does not see that a repair leaves one out that a reader needs, so
 * here stands beside each repaired sentence what the page has to say instead, and when.
 */

const but =
  (part: Partial<Session>) =>
  (...steps: Step[]): Session => ({ ...session(...steps), ...part });
const waiting = but({ end: 'waiting' });

/** All that a page says with these functions of `words.ts`. What it says twice stands here once. */
const said = (of: Session, ...names: Array<keyof Say>) => {
  const { sentences, faults } = judged(of);
  expect(faults.filter(({ sentence }) => names.includes(sentence.name))).toEqual([]);
  return [...new Set(sentences.flatMap(({ name, text }) => (names.includes(name) ? text : [])))];
};

describe('a command that waits for the permission', () => {
  it('has changed nothing yet', () => {
    expect(said(waiting(), 'maybe', 'wrote', 'noFiles')).toEqual(['No file changes are recorded.']);
  });

  it('takes nothing from one that ran before it', () => {
    expect(said(waiting(script('pay')), 'maybe')).toEqual([
      '1 command may have modified more files.',
    ]);
    expect(said(waiting(edit('readme'), script('pay')), 'maybe')).toEqual([
      '1 command may have modified more files.',
    ]);
  });
});
