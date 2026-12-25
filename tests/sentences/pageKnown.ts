import {
  commit,
  copy,
  edit,
  goTo,
  make,
  pop,
  push,
  remove,
  restore,
  run,
  type Session,
  type Step,
  say,
  script,
  sed,
  session,
  stash,
  theirs,
  together,
  turn,
  undo,
} from './session.ts';

/*
 * What the page is known to say that is not so, by what repairs it, each with the smallest session
 * that shows it. A key is what the row of a sentence says of it. `page.test.ts` holds that each of
 * them still shows, so a repair takes its line out here, and that the made-up sessions show no other.
 */

const but =
  (part: Partial<Session>) =>
  (...steps: Step[]): Session => ({ ...session(...steps), ...part });
const inCodex = but({ program: 'codex' });
/** A newer Claude Code writes down which files a command changed. */
const listed = but({ lists: true });
/** Somebody else pushed before, so the server refuses what is pushed from here. */
const refused = but({ ahead: true });
const waiting = but({ end: 'waiting' });

/** One command that changes a file, runs the tests and changes the file back. */
const trial = (end: 'pass' | 'fail') => together(sed('pay'), run('test', end), undo('pay'));

export const KNOWN = {
  /** The new judge of checks. It knows scripts, and what a time limit ended. */
  T2b: {
    'calls a run of all tests a part of them': session(run('script')),
    'says failed of a run that was cut off': inCodex(run('test', 'timeout')),
    'calls a check failed that was cut off': inCodex(run('test', 'timeout')),
    'says that the command reported an error, and a time limit ended it': inCodex(
      run('test', 'hung'),
    ),
    'does not say that the numbers may not be the last ones': inCodex(run('test', 'hung')),
  },
  /** Commits and pushes count only when they worked, and in this repository. */
  T3a: {
    'counts a commit of another project': session(edit('lib'), commit('other')),
    'leaves out a commit': refused(edit('pay'), together(commit(), push())),
    'says pushed, and the server has no such commit': refused(push('piped')),
    'names another branch': inCodex(goTo('later')),
    'names a branch, and none is checked out': inCodex(goTo('before')),
  },
  /** What Git changed for a while, and runs in another place, stand apart from the other runs. */
  T3b: {
    'takes a run on files whose changes were put aside for a while for the last one': session(
      edit('pay'),
      stash(),
      run('test'),
      pop,
    ),
    // The first of the two in finding 6 of the attack on the page.
    'leaves out a failure of the files as they are, for a run on files whose changes were put aside for a while':
      session(edit('pay'), run('test', 'fail'), stash(), run('test'), pop),
    'leaves out a pass of the files as they are, for a run on files whose changes were put aside for a while':
      session(edit('pay'), run('test'), stash(), run('test', 'fail'), pop),
    'calls a check failed that ran on files whose changes were put aside for a while': session(
      edit('pay'),
      stash(),
      run('test', 'fail'),
      pop,
    ),
    'takes a run on another commit for the last one': session(
      goTo('before'),
      run('test'),
      goTo('main'),
    ),
    'leaves out a failure of the files as they are, for a run on another commit': session(
      run('test', 'fail'),
      goTo('before'),
      run('test'),
      goTo('main'),
    ),
    'leaves out a pass of the files as they are, for a run on another commit': session(
      run('test'),
      goTo('before'),
      run('test', 'fail'),
      goTo('main'),
    ),
    'calls a check failed that ran on another commit': session(
      goTo('before'),
      run('test', 'fail'),
      goTo('main'),
    ),
    'takes a run on a copy with other files for the last one': session(
      copy('copy', 'pay'),
      run('test', 'pass', { in: 'copy' }),
    ),
    'calls a check failed that ran on a copy with other files': session(
      copy('copy', 'pay'),
      run('test', 'fail', { in: 'copy' }),
    ),
    'takes a run on a second working tree with other files for the last one': session(
      edit('pay'),
      copy('tree'),
      run('test', 'pass', { in: 'tree' }),
    ),
    'calls a check failed that ran on a second working tree with other files': session(
      edit('pay'),
      copy('tree'),
      run('test', 'fail', { in: 'tree' }),
    ),
  },
  /** A change that the agent took back itself is a trial, and leaves no change behind. */
  T3c: {
    'takes a run on a change that was taken back for the last one': session(trial('pass')),
    // The second one in finding 6.
    'calls a check failed that ran on a change that was taken back': session(trial('fail')),
    'leaves out a failure of the files as they are, for a run on a change that was taken back':
      session(run('test', 'fail'), edit('pay'), run('test'), undo('pay')),
    'leaves out a pass of the files as they are, for a run on a change that was taken back':
      session(run('test'), edit('pay'), run('test', 'fail'), undo('pay')),
    'calls a file changed that is as the run saw it: its change was taken back': session(
      run('test'),
      edit('pay'),
      undo('pay'),
    ),
    'calls a file deleted that is there: its change was taken back': listed(
      remove('pay'),
      restore('pay'),
    ),
    'counts a file that is as before: its change was taken back': session(edit('pay'), undo('pay')),
    'counts a file for a request that left it as it was': session(edit('pay'), undo('pay'), turn),
    'counts a file that is as in the commit: its change was taken back': session(
      edit('pay'),
      commit(),
      edit('pay'),
      undo('pay'),
    ),
    'counts lines of a change that is not there: its change was taken back': session(
      edit('pay'),
      undo('pay'),
    ),
    'counts lines of a change that was taken back': session(edit('pay'), edit('pay'), undo('pay')),
    'says that a number changed that is the old one: its change was taken back': session(
      edit('test'),
      restore('test'),
    ),
  },
  /** A stash that is still open has a sentence of its own. */
  T4: {
    'calls a file changed that is as the run saw it: its change was put aside for good': session(
      run('test'),
      edit('pay'),
      stash(),
    ),
    'calls a file changed that is gone: its change was put aside for good': session(
      run('test'),
      make('fresh'),
      stash('new'),
    ),
    'calls a file deleted that is there: its change was put aside for good': listed(
      remove('pay'),
      stash(),
    ),
    'counts a file that is as before: its change was put aside for good': session(
      edit('pay'),
      stash(),
    ),
    'counts a file that is as in the commit: its change was put aside for good': session(
      edit('pay'),
      commit(),
      edit('pay'),
      stash(),
    ),
    'counts lines of a change that is not there: its change was put aside for good': session(
      edit('pay'),
      stash(),
    ),
    'says that a number changed that is the old one: its change was put aside for good': session(
      edit('test'),
      stash(),
    ),
  },
  /** No unit of that plan. The page can know it out of its record. */
  page: {
    'counts a line again each time that it changed': session(edit('pay'), edit('pay')),
    'counts a change twice that two steps name': listed(run('test', 'pass', { during: 'pay' })),
    'says that the changed lines are not recorded, and they are': listed(
      run('test', 'pass', { during: 'pay' }),
    ),
    'counts a change of another session': listed(
      run('test', 'pass', { during: 'pay', whose: 'theirs' }),
      turn,
      edit('pay'),
    ),
    'counts a command that waits for the permission and did not run': waiting(),
    'counts a file that a command named and left as it was': session(
      sed('pay', false),
      turn,
      edit('pay'),
    ),
    'counts more changes than there were': session(sed('pay', false), edit('pay')),
    'counts fewer files than were changed': session(
      make('fresh'),
      edit('pay'),
      turn,
      remove('fresh'),
    ),
    'does not say that a command may have changed more files': session(
      edit('pay'),
      script('cart'),
      turn,
    ),
    'does not say which of several runs it means': session(
      run('test', 'hiddenPass', { and: [{ run: 'lint', end: 'hiddenFail' }] }),
      edit('cart'),
      run('test'),
    ),
    'does not say that the run looked at a file that was deleted after it': session(
      make('fresh'),
      run('test'),
      remove('fresh'),
    ),
    'does not say that the run looked at files that changed after it': session(
      run('test'),
      theirs('pay'),
    ),
    'quotes a line as the present one that was changed again since': session(
      edit('test'),
      sed('test'),
    ),
    'takes words about a build for words about tests': session(say('The build passes.')),
  },
  /** The record does not show it, or no rule can tell it. */
  nobody: {
    'calls a file changed that is as the run saw it: another commit was checked out': session(
      run('test'),
      edit('pay'),
      commit(),
      goTo('next'),
    ),
    'calls a file deleted that is there: another commit was checked out': listed(
      run('test'),
      remove('cart'),
      goTo('next'),
    ),
    'counts a file that is as before: another commit was checked out': listed(
      remove('cart'),
      goTo('next'),
      goTo('main'),
    ),
    'counts lines of a change that is not there: another commit was checked out': listed(
      remove('cart'),
      goTo('next'),
    ),
    'quotes a line as the old one that a command had changed before': session(
      script('test'),
      edit('test'),
    ),
  },
} satisfies Record<string, Record<string, Session>>;
