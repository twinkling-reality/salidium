import { describe, expect, it } from 'vitest';
import type { Say } from '../../packages/core/src/facts/index.ts';
import { judged } from './pageSurface.ts';
import {
  bring,
  commit,
  edit,
  keep,
  make,
  remove,
  removeWhen,
  restore,
  run,
  type Session,
  type Step,
  script,
  sed,
  session,
  stash,
  together,
  turn,
  undo,
} from './session.ts';

/*
 * What a page says of files, changes and lines, whole sentence by whole sentence. `page.test.ts` finds
 * a sentence that is not true. It does not see that a repair leaves one out that a reader needs, so
 * here stands beside each repaired sentence what the page has to say instead, and when.
 */

const but =
  (part: Partial<Session>) =>
  (...steps: Step[]): Session => ({ ...session(...steps), ...part });
const waiting = but({ end: 'waiting' });
const listed = but({ lists: true });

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

describe('files of which nothing is left', () => {
  it('are no reason to say that nothing changed', () => {
    const one = '1 file was created and later deleted: src/fresh.ts.';
    expect(said(session(make('fresh'), remove('fresh')), 'passed', 'noFiles')).toEqual([one]);
    expect(said(session(make('fresh')), 'passed', 'noFiles')).toEqual([]);
    // A script can make it again, and no record shows that.
    const again = session(make('fresh'), remove('fresh'), script('fresh'));
    expect(said(again, 'passed', 'maybe')).toEqual([
      ...[one, '1 command may have modified more files.'],
    ]);
  });
});

describe('a file that another session may have changed while a command ran', () => {
  const during = run('test', 'pass', { during: 'pay', whose: 'theirs' });
  const doubt =
    'Changed later, while another command or session was also at work. Which of them changed it is not recorded.';

  it('has the changes of this session, and maybe more', () => {
    const own = '1 file at least +1 −1 lines in 1 recorded change';
    expect(counted(listed(edit('pay'), during))).toEqual([own, own]);
    expect(counted(listed(edit('pay'), turn, during))).toEqual([
      ...[own, '1 file +1 −1 lines', 'possibly 1 file'],
    ]);
    expect(counted(listed(during, turn, edit('pay')))).toEqual([
      ...[own, 'possibly 1 file', '1 file +1 −1 lines'],
    ]);
  });

  it('stands below the run that it came after', () => {
    expect(said(listed(during), 'shared')).toContain(doubt);
    expect(said(listed(edit('pay'), during), 'after', 'shared')).toEqual([doubt]);
    // What this session changed after it says more.
    expect(said(listed(during, edit('pay')), 'after', 'shared')).toEqual([
      'Changed after this run',
    ]);
  });
});

/** The files and lines of the session, and then those of each request. */
const counted = (of: Session) => {
  const { seen, faults } = judged(of);
  expect(faults.filter(({ sentence }) => /^(?:files|lines)$/.test(sentence.name))).toEqual([]);
  const { page, say } = seen;
  const sums = [page.files.sum, ...page.turns.map(({ did }) => did.files)];
  return sums.map((sum) => [say.files(sum), say.lines(sum, true)].filter(Boolean).join(' '));
};

describe('the number of changed files and lines', () => {
  it('has a change once that a command lists again', () => {
    const during = run('test', 'pass', { during: 'pay' });
    expect(counted(listed(during))).toEqual(['1 file +1 −1 lines', '1 file +1 −1 lines']);
    expect(counted(listed(during, edit('pay')))).toEqual([
      '1 file +2 −2 lines in 2 changes',
      '1 file +2 −2 lines in 2 changes',
    ]);
  });

  it('has no change that only the words of a command tell, and says at least', () => {
    for (const hit of [true, false])
      expect(counted(session(sed('pay', hit), edit('pay')))).toEqual([
        '1 file at least +1 −1 lines in 1 recorded change',
        '1 file at least +1 −1 lines in 1 recorded change',
      ]);
  });

  it('counts a file as possible at the request whose words alone name it', () => {
    for (const hit of [true, false]) {
      expect(counted(session(sed('pay', hit), turn, edit('pay')))).toEqual([
        '1 file at least +1 −1 lines in 1 recorded change',
        ...['possibly 1 file', '1 file +1 −1 lines'],
      ]);
      expect(counted(session(edit('pay'), turn, edit('cart'), sed('pay', hit)))).toEqual([
        '2 files at least +2 −2 lines in 2 recorded changes',
        ...['1 file +1 −1 lines', '1 file, possibly 1 more +1 −1 lines'],
      ]);
    }
  });

  it('may be higher at a request whose commands do not say what they changed', () => {
    for (const hit of ['cart', undefined] as const) {
      const of = session(edit('pay'), script(hit), turn, edit('rate'));
      expect(counted(of)).toEqual([
        ...['2 files +2 −2 lines', '1 file, possibly more +1 −1 lines', '1 file +1 −1 lines'],
      ]);
      expect(said(of, 'maybe')).toEqual(['1 command may have modified more files.']);
    }
    // Alone it is said of the session, and the request has no number that could be wrong.
    expect(counted(session(script('cart'), turn, edit('pay')))).toEqual([
      ...['1 file +1 −1 lines', '', '1 file +1 −1 lines'],
    ]);
    // Of a file that a command names nobody can say either that there is no other one.
    expect(counted(session(edit('pay'), sed('cart'), script('rate'), turn))[1]).toBe(
      '1 file, possibly 1 or more others +1 −1 lines',
    );
    // The program lists what its commands change, so there are no others.
    expect(counted(listed(edit('pay'), script('cart'), turn))[1]).toBe('2 files +2 −2 lines');
  });

  it('is at least that of the record when the words of a command name the file too', () => {
    const [once, twice] = ['+1 −1 lines in 1 recorded change', '+2 −2 lines in 2 recorded changes'];
    for (const steps of [
      [edit('pay'), sed('pay')],
      [sed('pay'), edit('pay')],
    ])
      expect(counted(session(...steps, turn, edit('pay')))).toEqual([
        `1 file at least ${twice}`,
        ...[`1 file at least ${once}`, '1 file +1 −1 lines'],
      ]);
    expect(counted(session(sed('pay'), edit('pay'), undo('pay'), turn, sed('pay')))).toEqual([
      ...[`1 file at least ${twice}`, `1 file at least ${twice}`, 'possibly 1 file'],
    ]);
  });

  it('has a file that a later request deletes at both, and the session says why it has none', () => {
    const of = session(make('fresh'), edit('pay'), turn, remove('fresh'));
    expect(counted(of)).toEqual([
      ...['1 file +1 −1 lines', '2 files, 1 new +3 −1 lines', '1 file, deleted'],
    ]);
    expect(said(of, 'passed', 'noFiles')).toEqual([
      '1 file was created and later deleted: src/fresh.ts.',
    ]);
    // Within one request nothing of it is left either.
    expect(counted(session(make('fresh'), remove('fresh'), edit('pay')))).toEqual([
      ...['1 file +1 −1 lines', '1 file +1 −1 lines'],
    ]);
  });

  it('is the least of a file that may be gone', () => {
    const own = '1 file, possibly deleted at least +1 −1 lines in 1 recorded change';
    expect(counted(session(edit('pay'), removeWhen('there', 'pay')))).toEqual([own, own]);
    expect(counted(session(edit('pay'), turn, removeWhen('not there', 'pay')))).toEqual([
      ...[own, '1 file +1 −1 lines', 'possibly 1 file'],
    ]);
  });

  it('is the least also where Git may have put back what a command changed after that', () => {
    const own = '1 file, possibly put back at least +1 −1 lines in 1 recorded change';
    expect(counted(session(edit('pay'), sed('pay'), stash()))).toEqual([
      ...[own, own.replace(' at', ', possibly more at')],
    ]);
  });

  it('has what was deleted once, also when it came back and was deleted again', () => {
    const again = session(remove('pay'), stash('pay'), remove('pay'));
    const own = '1 file, deleted at least −4 lines in 2 recorded changes';
    expect(counted({ ...again, lists: true })).toEqual([
      own,
      `${own.replace(' at', ', possibly more at')}`,
    ]);
  });

  it('has of a new file what it holds, however often it was made', () => {
    const again = [make('fresh'), remove('fresh'), make('fresh')];
    expect(counted(session(...again))).toEqual(['1 file, new +2 lines', '1 file, new +2 lines']);
  });
});

describe('files of which no commit has the last change', () => {
  const left = (name: string, files = '1 file') =>
    `Changes to ${files} are in no recorded commit of this session: src/${name}.ts.`;

  it('stand below the commit', () => {
    expect(said(session(edit('pay'), edit('cart'), commit('pay')), 'leftOut')).toEqual([
      left('cart'),
    ]);
    expect(said(session(edit('pay'), make('fresh'), commit()), 'leftOut')).toEqual([left('fresh')]);
    expect(said(session(edit('pay'), make('fresh'), commit('all')), 'leftOut')).toEqual([]);
  });

  it('are others than those that changed after it', () => {
    const of = session(edit('pay'), edit('cart'), commit('pay'), edit('pay'));
    expect(said(of, 'behind', 'leftOut')).toEqual([
      '1 file changed after this commit.',
      left('cart', '1 other file'),
    ]);
  });

  it('are none when the change was taken back or put aside', () => {
    for (const last of [undo('cart'), stash()]) {
      const of = session(edit('pay'), edit('cart'), commit('pay'), last);
      expect(said(of, 'leftOut')).toEqual([]);
    }
    const before = session(edit('pay'), edit('cart'), undo('cart'), commit('pay'));
    expect(said(before, 'leftOut')).toEqual([]);
  });

  it('are only possible when a script came after the change, whatever that did', () => {
    const possibly = left('cart').replace('Changes', 'Possibly changes');
    for (const hit of ['cart', undefined] as const) {
      const after = session(edit('pay'), edit('cart'), commit('pay'), script(hit));
      const before = session(edit('pay'), edit('cart'), script(hit), commit('pay'));
      for (const of of [after, before]) expect(said(of, 'leftOut')).toEqual([possibly]);
    }
  });
});

describe('files that a command names after the last commit', () => {
  it('may have changed after it', () => {
    const [both, own] = [[edit('pay'), edit('cart'), commit()], 'changed after this commit.'];
    expect(said(session(...both, sed('pay')), 'behind')).toEqual([`Possibly 1 file ${own}`]);
    expect(said(session(...both, edit('cart'), sed('pay')), 'behind')).toEqual([
      `1 file, possibly 1 more, ${own}`,
    ]);
    expect(said(session(...both, removeWhen('there', 'pay')), 'behind')).toEqual([
      `Possibly 1 file ${own}`,
    ]);
    // It changed for sure.
    expect(said(session(...both, edit('pay'), sed('pay')), 'behind')).toEqual([`1 file ${own}`]);
    expect(said(session(edit('pay'), sed('pay'), commit()), 'behind')).toEqual([]);
    // The commit has it, and it is gone.
    const gone = session(make('fresh'), commit('all'), remove('fresh'));
    expect(said(gone, 'files', 'passed', 'behind')).toEqual([
      ...['1 file was created and later deleted: src/fresh.ts.', `1 file ${own}`],
    ]);
  });

  it('are as in the commit when the command only drops later changes', () => {
    const of = session(edit('pay'), commit(), turn, restore('pay'));
    expect(said(of, 'behind')).toEqual([]);
    expect(counted(of)).toEqual(['1 file +1 −1 lines', '1 file +1 −1 lines', '']);
  });
});

describe('a file of an earlier request', () => {
  it('counts for a later one only when that one changed it, whichever commit took it', () => {
    const trial = together(keep('rate'), sed('rate'), bring('rate'), sed('pay'));
    const of = { ...session(edit('rate'), turn, commit(), trial, turn), lists: true };
    expect(counted(of)).toEqual([
      ...['2 files +2 −2 lines', '1 file +1 −1 lines', '1 file +1 −1 lines', ''],
    ]);
  });
});

describe('a number in a test file', () => {
  it('stands there with the line before it', () => {
    expect(said(session(edit('test')), 'numbers')).toEqual(['A number in a test file was changed']);
  });

  it('stands there with the line after that change, whatever a later command did', () => {
    expect(said(session(edit('test'), script('test')), 'numbers', 'line')).toEqual([
      ...['A number in a test file was changed', 'before', 'after'],
    ]);
  });

  it('stands there also when a later command changed something else in that file', () => {
    expect(said(session(edit('test'), sed('test')), 'numbers')).toEqual([
      'A number in a test file was changed',
    ]);
  });

  it('is left out when a command names that file before, or when it was taken back', () => {
    for (const steps of [
      [sed('test'), edit('test')],
      [edit('test'), undo('test')],
    ])
      expect(said(session(...steps), 'numbers')).toEqual([]);
  });
});

describe('a step that changed a file which a later one changed again', () => {
  const HERE = 'The changed lines are not shown here.';

  it('leads to the list of files when the lines of the last change stand there', () => {
    expect(said(session(edit('pay'), edit('pay')), 'earlierLines')).toEqual([
      `${HERE} Changed files has the lines of the last change to this file.`,
    ]);
  });

  it('does not when nobody recorded them', () => {
    expect(said(session(edit('pay'), remove('pay')), 'earlierLines')).toEqual([HERE]);
  });
});
