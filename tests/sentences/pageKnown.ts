import {
  apply,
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
/** What is put aside cannot come back, because a file of it changed again. */
const stuck = () => [edit('cart'), stash(), edit('cart'), pop];
/** One file is put aside alone while a check runs. */
const without = (end: 'pass' | 'fail') => [stash('pay'), run('test', end), pop];

/** Two checks in brackets with a folder each, and one of them again without a result. */
const bracketsAndOne = session(
  run('testB', 'hiddenPass', { and: [{ run: 'testA', end: 'hiddenPass' }] }),
  run('testB', 'stopped'),
);

export const KNOWN = {
  /**
   * The new judge of checks: a bracket is a shell of its own, and each run of a command stands on its
   * own. Today checks whose numbers cannot be told apart are one run, also when one never began.
   */
  T2c: {
    'names another folder': session(run('testA', 'pass', { and: [{ run: 'testB', end: 'pass' }] })),
    // The run of all tests counts as one of that folder, and the next one there takes its place.
    'leaves out a check that failed': session(
      run('testA', 'pass', { and: [{ run: 'test', end: 'fail' }] }),
      run('testA'),
    ),
    'leaves out a check': session(
      run('testA', 'pass', { and: [{ run: 'test', end: 'pass' }] }),
      run('testA'),
    ),
    'leaves out a later run of the same check': session(
      run('test'),
      run('testA', 'pass', { and: [{ run: 'test', end: 'fail' }] }),
      run('testA'),
    ),
    'counts more files than changed after the run': session(
      run('part', 'fail'),
      edit('guide'),
      run('testA', 'hiddenPass', { and: [{ run: 'part', end: 'hiddenPass' }] }),
      edit('cart'),
      edit('pay'),
    ),
    // Two that ran in different folders have none, and a run without one counts as one of the
    // folder of the session.
    'counts fewer files than changed after the run': session(
      run('test'),
      edit('cart'),
      run('testA', 'hiddenFail', { and: [{ run: 'testB', end: 'hiddenFail' }] }),
      edit('pay'),
    ),
    // One run stands for the three of the first command. It has no folder of its own, so the list
    // calls it one in the folder of the session, and there ran another one later.
    'says that a file changed after a run, and it changed before': session(
      run('testB', 'hiddenPass', {
        and: [
          { run: 'build', end: 'hiddenPass' },
          { run: 'testA', end: 'hiddenFail' },
        ],
      }),
      edit('test'),
      run('test', 'fail'),
    ),
    // The run of all tests that failed counts as one of packages/b, which has a later one.
    'says that a later run has no result, and none is there': session(
      run('testB', 'pass', { and: [{ run: 'test', end: 'fail' }] }),
      run('testB', 'timeout'),
    ),
    // One run stands for both, and it failed.
    'tests passed': session(
      say('The build passes.'),
      run('part', 'pass', {
        and: [
          { run: 'testA', end: 'fail' },
          { run: 'testB', end: 'fail' },
        ],
      }),
    ),
    // The second counts as one of packages/b/packages/a, so the next one in packages/b answers for it.
    'names a run of another check': bracketsAndOne,
    'counts other runs than there were': bracketsAndOne,
    'counts other runs than the command had': session(
      run('test', 'fail', { and: [{ run: 'testA', end: 'pass' }] }),
    ),
    'names several folders, and it ran in one': session(
      run('test', 'fail', { and: [{ run: 'testA', end: 'pass' }] }),
    ),
    'stands beside a later run of the same check': session(
      run('part', 'fail', { and: [{ run: 'test', end: 'pass' }] }),
      run('part'),
    ),
    'says that a run of all tests may have left some out': session(
      run('test', 'fail', { and: [{ run: 'part', end: 'pass' }] }),
    ),
    'says that no folder is recorded, and the command names it': session(
      run('test', 'pass', {
        and: [
          { run: 'types', end: 'fail' },
          { run: 'testA', end: 'pass' },
        ],
      }),
    ),
  },
  /** Commits and pushes count only when they worked, and in this repository. */
  T3a: {
    'counts a commit of another project': session(edit('lib'), commit('other')),
    'leaves out a commit': refused(edit('pay'), together(commit(), push())),
    'says pushed, and the server has no such commit': refused(push('piped')),
    'names another branch': inCodex(goTo('later')),
    'names a branch, and none is checked out': inCodex(goTo('before')),
    'names one branch as if all was done on it': inCodex(goTo('next'), run('types'), goTo('main')),
    // Each commit keeps its branch then, and the page can say that it is another one.
    'names a commit beside a branch that does not have it': session(
      ...[edit('pay'), commit(), goTo('next')],
    ),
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
  /**
   * Words that the page does not have yet: a stash that is still open. Today a `git stash pop` that
   * failed counts as one that brought everything back.
   */
  T4: {
    'calls a file changed that is as the run saw it: its change was put aside for good': session(
      run('test'),
      edit('pay'),
      ...stuck(),
    ),
    // What comes back is another entry.
    'calls a file changed that is gone: its change was put aside for good': session(
      ...[run('test'), make('fresh'), stash('new'), edit('cart'), stash(), pop],
    ),
    'calls a file deleted that is there: its change was put aside for good': listed(
      remove('pay'),
      ...stuck(),
    ),
  },
  /** No unit of that plan has it, and the record shows what is true. */
  open: {
    'says pushed beside a later commit that the server does not have': session(
      ...[push(), edit('pay'), commit()],
    ),
    'does not say that the commit leaves out a change': session(
      ...[edit('pay'), edit('cart'), commit('pay')],
    ),
    // The command names a file that is in the list already, so nobody is told that it may have changed.
    'does not say that a file changed after the commit': session(
      ...[edit('pay'), commit(), sed('pay')],
    ),
    // It stands on the page as started, and neither in the row of the list nor at its step.
    'says nothing of a check that has no end': session(run('test'), run('types', 'open')),
    'shows a step as done that did not simply end': inCodex(run('test', 'open')),
    // The steps show both changes, and so many lines as the file had then.
    'says that no change is recorded, and one is': session(make('fresh'), remove('fresh')),
    // The command holds a `git stash` too, and nobody looks for the files that it deleted.
    'calls a file changed that is gone: its change was taken back': session(
      ...[run('test'), make('fresh'), together(remove('fresh'), stash())],
    ),
    // Its first printed line says that the time was over. The new judge looks only for `timeout`.
    'says failed of a run that was cut off': inCodex(run('test', 'timeout')),
    'calls a check failed that was cut off': inCodex(run('test', 'timeout')),
    'calls a run completed that has no result': inCodex(
      run('test', 'timeout'),
      run('test', 'hiddenPass'),
      edit('pay'),
    ),
    'says that the command reported an error, and a time limit ended it': inCodex(
      run('test', 'hung'),
    ),
    'does not say that the numbers may not be the last ones': inCodex(run('test', 'hung')),
    // The lines of a new file only came, so nobody says that they are added up.
    'counts a line again each time that it changed': session(
      make('fresh'),
      remove('fresh'),
      make('fresh'),
    ),
    'counts a change twice that two steps name': listed(run('test', 'pass', { during: 'pay' })),
    // A commit has it already, so Git found nothing to put back.
    'says that a file may have been put back, and nothing did that': session(
      edit('pay'),
      commit(),
      restore('pay'),
    ),
    'counts more files that may have been put back or removed than were': session(
      edit('pay'),
      commit(),
      restore('pay'),
    ),
    // The commit has it as deleted, so for Git it was a new one.
    'says that a file may have been put back, and it is gone': session(
      remove('pay'),
      commit(),
      edit('pay'),
      stash('new'),
    ),
    // The list of files says it, and the words at a run do not.
    'calls a file deleted that is there: Git put it back': session(
      run('test'),
      edit('pay'),
      remove('pay'),
      restore('pay'),
    ),
    // The list of that command names the file, so it counts as changed by it.
    'calls a file changed that is as the run saw it: Git put it back': listed(
      run('test'),
      theirs('pay'),
      restore('pay'),
    ),
    'calls a file deleted that is there: its change was put aside and came back': session(
      edit('pay'),
      stash(),
      remove('pay'),
      pop,
    ),
    // What was put aside is that the file was deleted.
    'calls a file changed that is gone: its change was put aside and came back': session(
      remove('pay'),
      run('types'),
      stash(),
      edit('pay'),
      undo('pay'),
      pop,
    ),
    // The row names two files as "changed or deleted", and one of them is as before.
    'calls a file changed that is as the run saw it: its change was put aside and came back':
      session(edit('test'), run('lint', 'fail'), edit('pay'), stash(), remove('test'), apply),
    // At the first step stands that the list has the lines of the last change.
    'sends to the list of files for lines that are not recorded': session(
      edit('pay'),
      remove('pay'),
    ),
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
    // A request that deletes the file of an earlier one says nothing of it.
    'counts fewer files than were changed': session(
      make('fresh'),
      edit('pay'),
      turn,
      remove('fresh'),
    ),
    'leaves out the lines of a file that a later request deleted': session(
      make('fresh'),
      edit('pay'),
      turn,
      remove('fresh'),
    ),
    'does not say that a file was deleted': listed(
      make('fresh'),
      turn,
      remove('fresh'),
      edit('pay'),
      undo('pay'),
      turn,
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
    // A trial over several commands, and one without a proof: the run stays the last one. Of a file
    // that a tool changed the page says at least that it changed after the run.
    'takes a run on a change that was taken back for the last one': session(
      sed('pay'),
      run('test'),
      restore('pay'),
    ),
    'calls a check failed that ran on a change that was taken back': session(
      sed('pay'),
      run('test', 'fail'),
      restore('pay'),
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
    'counts lines of a change that is not there': session(edit('pay'), stash()),
    'counts lines of a change that was taken back': session(
      remove('pay'),
      edit('pay'),
      restore('pay'),
      sed('pay'),
    ),
    'says that a number changed that is the old one': session(edit('test'), restore('test')),
    'calls a file changed that is as the run saw it: another commit was checked out': session(
      run('test'),
      edit('pay'),
      commit(),
      goTo('next'),
    ),
    'calls a file changed that is gone: another commit was checked out': session(
      run('test'),
      make('fresh'),
      commit('all'),
      goTo('before'),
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
