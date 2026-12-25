import {
  bring,
  commit,
  copy,
  edit,
  goTo,
  keep,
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

/** One command that changes a file, runs the tests and brings the copy back that it made before. */
const trial = (end: 'pass' | 'fail') =>
  together(keep('pay'), sed('pay'), run('test', end), bring('pay'));
/** One file is put aside alone while a check runs. */
const without = (end: 'pass' | 'fail') => [stash('pay'), run('test', end), pop];

export const KNOWN = {
  /** Commits and pushes count only when they worked, and in this repository. */
  T3a: {
    'counts a commit of another project': session(edit('lib'), commit('other')),
    'leaves out a commit': refused(edit('pay'), together(commit(), push())),
    'says pushed, and the server has no such commit': refused(push('piped')),
    'names another branch': inCodex(goTo('later')),
    'names a branch, and none is checked out': inCodex(goTo('before')),
  },
  /**
   * What Git changed for a while stands apart: a whole stash that came back, and another commit when
   * the way back is recorded. So does a run in another place in which this session changed nothing.
   */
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
      copy('copy'),
      edit('pay'),
      run('test', 'pass', { in: 'copy' }),
    ),
    'calls a check failed that ran on a copy with other files': session(
      copy('copy'),
      edit('pay'),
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
  /** One command changed a file, ran a check and took the change back, and its record proves it. */
  T3c: {
    'takes a run on a change that its own command took back for the last one': session(
      trial('pass'),
    ),
    // The second one in finding 6.
    'calls a check failed that ran on a change that its own command took back': session(
      trial('fail'),
    ),
    'leaves out a failure of the files as they are, for a run on a change that its own command took back':
      session(run('test', 'fail'), trial('pass')),
    'leaves out a pass of the files as they are, for a run on a change that its own command took back':
      session(run('test'), trial('fail')),
    // The list of the command names only the other file.
    'does not say that the run looked at a change that its own command took back': listed(
      together(sed('pay'), run('test'), undo('pay'), sed('cart')),
    ),
  },
  /** Words that the page does not have yet: put back by Git, still put aside, the scope of a script. */
  T4: {
    'calls a file changed that is as the run saw it: Git put it back': session(
      run('test'),
      edit('pay'),
      restore('pay'),
    ),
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
    'calls a run of all tests a part of them': session(run('script')),
  },
  /** No unit of that plan has it, and the record shows what is true. */
  open: {
    // Its first printed line says that the time was over. The new judge looks only for `timeout`.
    'says failed of a run that was cut off': inCodex(run('test', 'timeout')),
    'calls a check failed that was cut off': inCodex(run('test', 'timeout')),
    'says that the command reported an error, and a time limit ended it': inCodex(
      run('test', 'hung'),
    ),
    'does not say that the numbers may not be the last ones': inCodex(run('test', 'hung')),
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
    // The later one stands below as started.
    'calls a run the last one, and a later one has no result': session(
      run('build'),
      run('build', 'open'),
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
  /** The record does not prove it, or the plan leaves it as it is, so that a mistake hides nothing. */
  nobody: {
    // A trial over several commands, and one without a proof: the run stays the last one.
    'takes a run on a change that was taken back for the last one': session(
      edit('pay'),
      run('test'),
      undo('pay'),
    ),
    'calls a check failed that ran on a change that was taken back': session(
      edit('pay'),
      run('test', 'fail'),
      undo('pay'),
    ),
    'leaves out a failure of the files as they are, for a run on a change that was taken back':
      session(run('test', 'fail'), edit('pay'), run('test'), undo('pay')),
    'leaves out a pass of the files as they are, for a run on a change that was taken back':
      session(run('test'), edit('pay'), run('test', 'fail'), undo('pay')),
    'calls a file changed that is as the run saw it: its change was taken back': session(
      run('test'),
      edit('pay'),
      undo('pay'),
    ),
    // The list of the command names only the other file, and no list before it named this one.
    'does not say that the run looked at a change that was taken back': listed(
      together(sed('pay'), run('test'), restore('pay'), sed('cart')),
    ),
    // With a path `git stash` puts aside something else than all, so T3b leaves it alone.
    'takes a run on a file that was put aside alone for a while for the last one': session(
      edit('pay'),
      ...without('pass'),
    ),
    'calls a check failed that ran on a file that was put aside alone for a while': session(
      edit('pay'),
      ...without('fail'),
    ),
    'leaves out a failure of the files as they are, for a run on a file that was put aside alone for a while':
      session(edit('pay'), run('test', 'fail'), ...without('pass')),
    'leaves out a pass of the files as they are, for a run on a file that was put aside alone for a while':
      session(edit('pay'), run('test'), ...without('fail')),
    // T3b tells a run in another place apart only when this session changed no file there.
    'takes a run on a copy in which a file was changed for the last one': session(
      copy('copy', 'pay'),
      run('test', 'pass', { in: 'copy' }),
    ),
    'calls a check failed that ran on a copy in which a file was changed': session(
      copy('copy', 'pay'),
      run('test', 'fail', { in: 'copy' }),
    ),
    // Files and lines are counted as they were changed, and not as they differ at the end.
    'counts a file that is as before': session(edit('pay'), undo('pay')),
    'counts a file for a request that left it as it was': session(edit('pay'), undo('pay'), turn),
    'counts a file that is as in the commit': session(
      edit('pay'),
      commit(),
      edit('pay'),
      undo('pay'),
    ),
    'counts lines of a change that is not there': session(edit('pay'), undo('pay')),
    'counts lines of a change that was taken back': session(edit('pay'), edit('pay'), undo('pay')),
    'says that a number changed that is the old one': session(edit('test'), restore('test')),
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
    'quotes a line as the old one that a command had changed before': session(
      script('test'),
      edit('test'),
    ),
  },
} satisfies Record<string, Record<string, Session>>;
