import { describe, expect, it } from 'vitest';
import type { Say } from '../../packages/core/src/facts/index.ts';
import type { SessionPage } from '../../packages/protocol/src/index.ts';
import { type Change, judged, misplacedIn } from './pageSurface.ts';
import {
  commit,
  edit,
  editInVain,
  goTo,
  make,
  push,
  remove,
  restore,
  run,
  type Session,
  type Step,
  script,
  sed,
  session,
  theirs,
  turn,
} from './session.ts';

/*
 * `page.test.ts` reads what a page says. Here a page says less than today, or something beside the
 * wrong run, and the rows of `pageRows.ts` have to notice it. Without these tests a sentence that is
 * gone would look like a page with fewer false ones.
 */

/** These functions of `words.ts` say nothing any more. */
const without = (...names: Array<keyof Say>): Change => ({
  say: () => Object.fromEntries(names.map((name) => [name, () => undefined])),
});
/** The same words without some of them. */
const shorter = (name: 'after' | 'fact' | 'lines' | 'newOrGone', words: string): Change => ({
  say: (say) => ({
    [name]: (...from: unknown[]) =>
      (say[name] as (...from: unknown[]) => string | undefined)(...from)?.replace(words, ''),
  }),
});
/** Another page, which its test changes in place. */
const otherwise = (change: (page: SessionPage) => void): Change => ({
  page: (page) => {
    change(page);
    return page;
  },
});
const ofFirst = (change: (did: SessionPage['turns'][number]['did']) => void) =>
  otherwise(({ turns: [first] }) => first && change(first.did));

const LATER = 'does not say that the run looked at files that changed after it';
const GONE = 'does not say that the run looked at a file that was deleted after it';
const inCodex = (...steps: Step[]): Session => ({ ...session(...steps), program: 'codex' });
const two = session(run('test'), run('types'), turn);

describe('it is noticed when a page leaves out', () => {
  it.each<[about: string, of: Session, change: Change, kind: string]>([
    [
      'that a file changed after a run',
      session(run('test'), edit('pay')),
      without('after'),
      `${LATER} | result`,
    ],
    [
      'the same in the list',
      session(run('test'), edit('pay')),
      without('changedAfter'),
      `${LATER} | fact`,
    ],
    [
      'that files may have changed, in the list',
      session(run('test'), script('pay')),
      shorter('fact', ' Files may have changed since.'),
      `${LATER} | fact`,
    ],
    [
      'that a file of the list changed after the run',
      session(run('test'), edit('pay'), edit('cart')),
      otherwise(({ files: { list } }) => {
        delete list.find(({ path }) => path === 'src/pay.ts')?.late;
      }),
      'says that a file changed before a run, and it changed after it | earlier',
    ],
    [
      'that a later command may have changed files',
      session(run('test'), script('pay')),
      without('wrote'),
      `${LATER} | result`,
    ],
    [
      'that a later command named a file',
      session(run('test'), sed('pay')),
      without('perhaps'),
      `${LATER} | result`,
    ],
    [
      'that another session changed a file',
      session(run('testA'), theirs('rate')),
      without('other'),
      `${LATER} | result`,
    ],
    [
      'that a file was deleted after a run',
      { ...session(run('test'), remove('cart'), edit('pay')), lists: true },
      without('gone'),
      `${GONE} | result`,
    ],
    [
      'that a file may have been put back',
      session(run('test'), edit('pay'), restore('pay')),
      shorter('after', ' and possibly put back'),
      'calls a file changed that is as the run saw it: Git put it back | after',
    ],
    [
      'the command that may have put it back',
      session(run('test'), edit('pay'), restore('pay')),
      without('putBack'),
      'does not name the command that may have put it back | newOrGone',
    ],
    [
      'that a file changed after the only commit',
      session(edit('pay'), commit(), edit('cart')),
      without('behind'),
      'does not say that a file changed after the commit | commits',
    ],
    [
      'that a commit leaves out a changed file',
      session(edit('pay'), edit('cart'), commit('pay')),
      without('leftOut'),
      'does not say that the commit leaves out a change | commits',
    ],
    [
      'that a command may have changed more files',
      session(edit('pay'), script('cart')),
      without('maybe'),
      'does not say that a command may have changed more files | files',
    ],
    [
      'that a check ran once more',
      session(run('test'), run('test', 'hung')),
      without('again'),
      'leaves out a later run of the same check | lastRun',
    ],
    [
      'the same in the list',
      session(run('test'), run('test', 'hung')),
      shorter('fact', '. The result of a later run is uncertain.'),
      'leaves out a later run of the same check | fact',
    ],
    [
      'that a check has no end',
      session(run('test'), run('types', 'open')),
      without('started'),
      'says nothing of a check that has no end | lastRun',
    ],
    [
      'how many more checks there are, in the list',
      session(run('test'), run('types')),
      without('andMore'),
      'counts other checks than its page has | fact',
    ],
    [
      'that a change was not applied',
      inCodex(editInVain('pay')),
      without('how'),
      'shows a step as done that did not simply end | way',
    ],
    [
      'a check of an earlier request',
      two,
      ofFirst((did) => did.runs.splice(1)),
      'leaves out a check | asked',
    ],
    [
      'the words at a check of an earlier request',
      two,
      { say: () => ({ brief: () => [] }) },
      'leaves out a check | asked',
    ],
    [
      'the words at a check of a step',
      two,
      { say: () => ({ brief: () => [] }) },
      'leaves out a check | way',
    ],
    [
      'a commit of an earlier request',
      session(edit('pay'), commit(), edit('cart'), commit(), turn),
      ofFirst((did) => did.commits.splice(0, 1)),
      'leaves out a commit | asked',
    ],
    [
      'the name of a commit',
      session(edit('pay'), commit()),
      otherwise(({ facts }) => delete facts.git.last?.sha),
      'does not name the commit, and the record does | commits',
    ],
    [
      'a commit in another project',
      session(edit('pay'), commit(), edit('lib'), commit('other')),
      otherwise(({ facts }) => delete facts.git.elsewhere),
      'leaves out a commit | commits',
    ],
    [
      'that there were several branches',
      session(edit('pay'), goTo('later')),
      otherwise((page) => delete page.switched),
      'names one branch as if all was done on it | branch',
    ],
    [
      'the branch of a commit that is not on this one',
      session(edit('pay'), commit(), goTo('next')),
      otherwise(({ facts }) => delete facts.git.last?.branch),
      'names a commit beside a branch that does not have it | commits',
    ],
    [
      'which branch was pushed',
      session(edit('pay'), commit(), push(), goTo('next')),
      otherwise(({ facts }) => delete facts.git.pushedBranch),
      'does not say that another branch was pushed | pushed',
    ],
    [
      'that lines of a change are missing in the number',
      session(sed('pay'), edit('pay')),
      shorter('lines', 'at least '),
      'does not say that the lines of a change are missing in the number | lines',
    ],
  ])('%s', (_, of, change, kind) => {
    expect(judged(of).faults.map((one) => one.kind)).not.toContain(kind);
    expect(judged(of, change).faults.map((one) => one.kind)).toContain(kind);
  });
});

describe('it is noticed that a page today', () => {
  it.each<[about: string, of: Session, kind: string]>([
    [
      'says nothing in the list of a change in the folder of a run',
      session(run('testA'), theirs('rate')),
      `${LATER} | fact`,
    ],
    [
      'names a commit that is on no branch beside one',
      session(goTo('before'), edit('pay'), commit(), goTo('main')),
      'names a commit beside a branch that does not have it | commits',
    ],
    [
      'has a push from before the last commit',
      session(edit('pay'), commit(), push(), edit('cart'), commit()),
      'says pushed beside a later commit that the server does not have | pushed',
    ],
    [
      'does not say that a new file is in no commit',
      session(edit('pay'), make('fresh'), theirs('cart'), commit()),
      'does not say that the commit leaves out a change | commits',
    ],
  ])('%s', (_, of, kind) => {
    expect(judged(of).faults.map((one) => one.kind)).toContain(kind);
  });
});

describe('it is noticed when a page shows', () => {
  it.each<[about: string, of: Session, change: Change, kind: string]>([
    [
      'the command of a check without its folder',
      session(run('testA'), edit('rate')),
      otherwise(({ facts: { runs } }) => {
        for (const { rerun } of runs)
          if (rerun) rerun.command = rerun.command.replace('cd packages/a && ', '');
      }),
      'copies the command of another check | repeat',
    ],
    [
      'the first push as the last one',
      session(edit('pay'), commit(), push(), edit('cart'), commit(), push()),
      otherwise(({ facts: { git } }) => {
        git.pushed = git.pushed?.replace(':14:', ':08:');
      }),
      'names an earlier push than the last one | pushed',
    ],
    [
      'a run at another time',
      session(run('test')),
      otherwise(({ facts: { runs } }) => {
        for (const one of runs) one.at = one.at.replace(':04:', ':05:');
      }),
      'stands at another time than the run | result',
    ],
    [
      'a run of the last request at an earlier one',
      session(run('types'), turn, run('test')),
      otherwise(({ turns: [first, last] }) => {
        first?.did.runs.push(...(last?.did.runs ?? []));
      }),
      'shows a run of another request | asked',
    ],
    [
      'the row of the list with more checks than there are',
      session(run('test'), run('types')),
      { say: (say) => ({ andMore: (n, what) => say.andMore(n + 5, what) }) },
      'counts other checks than its page has | fact',
    ],
    [
      'a check as begun that was only called',
      inCodex(run('test', 'open')),
      otherwise(({ facts }) => {
        for (const one of facts.started) delete one.called;
      }),
      'says that it began, and the record has only the call | started',
    ],
  ])('%s', (_, of, change, kind) => {
    expect(judged(of).faults.map((one) => one.kind)).not.toContain(kind);
    expect(judged(of, change).faults.map((one) => one.kind)).toContain(kind);
  });

  it('a result beside another command, or not at all', () => {
    const rows = [
      ['npx vitest run', '08:04', '11 passed'],
      ['npx tsc --noEmit', '08:06', 'passed'],
    ];
    const text = 'Last run\nnpx vitest run, 08:04: 11\u00a0passed\nnpx tsc --noEmit, 08:06: passed';
    expect(misplacedIn([text], rows)).toEqual([]);
    expect(misplacedIn([text.replace('tsc --noEmit', 'vitest run')], rows)).toHaveLength(1);
    expect(misplacedIn([text, text.replace(', 08:04', '')], rows)).toHaveLength(1);
  });
});
