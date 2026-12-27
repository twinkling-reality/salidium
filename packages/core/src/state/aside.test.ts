import type { FileChange, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { pageOf } from '../facts/pageOf.ts';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { openFailures } from '../verification/judgeRuns.ts';
import { judgeSession } from '../verification/judgeSession.ts';
import { createInitialState, reviveState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

const ROOT = '/work/rota';
const PAY = `${ROOT}/src/pay.ts`;
const TEST = 'npx vitest run';
const PASS = ' Test Files  1 passed (1)\n      Tests  3 passed (3)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n';
const SAVED = 'Saved working directory and index state WIP on main: 1a2b3c4 Begin\n';
const NOTHING = 'No local changes to save\n';
const STATUS =
  'On branch main\nChanges not staged for commit:\n' +
  '  (use "git add <file>..." to update what will be committed)\n' +
  '\tmodified:   src/pay.ts\n\nno changes added to commit (use "git add" and/or "git commit -a")\n';
const DROPPED = 'Dropped refs/stash@{0} (5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e)\n';
const BACK = STATUS + DROPPED;
const CONFLICT =
  'Auto-merging src/pay.ts\nCONFLICT (content): Merge conflict in src/pay.ts\n' +
  'The stash entry is kept in case you need it again.\n';

type Step = (b: EventBuilder) => readonly StoredEvent[];
let calls = 0;
const id = () => {
  calls += 1;
  return `c${calls}`;
};
const run =
  (command: string, output = '', code = 0, files?: FileChange[]): Step =>
  (b) => {
    const [call, end] = b.command(id(), command, output, { exitCode: code });
    if (files && end?.kind === 'tool.completed' && end.result.kind === 'command')
      end.result.changed = { files, complete: true };
    return call && end ? [call, end] : [];
  };
const edit =
  (path = PAY): Step =>
  (b) =>
    b.edit(id(), path, 1, 1);

function session(...steps: Step[]): RunState {
  const state = createInitialState({
    ...{ sessionId: 'claude-code:s', provider: 'claude-code', providerSessionId: 's', cwd: ROOT },
  });
  const b = new EventBuilder('claude-code:s');
  for (const event of [b.turnStarted('Round up'), ...steps.flatMap((step) => step(b))])
    applyEvent(state, event);
  return state;
}

const passes = run(TEST, PASS);
const fails = run(TEST, FAIL, 1);
const stash = run('git stash', SAVED);
const pop = run('git stash pop', BACK);

/** Of each run how it ended, with a mark where it stands apart. */
const runsIn = (state: RunState) =>
  state.verifications.map(({ outcome, aside }) => (aside ? `(${outcome})` : outcome)).join(' ');
const openIn = (state: RunState) => openFailures(state.verifications).length;
const isOpen = ({ rule, resolvedSeq }: RunState['review'][number]) =>
  rule === 'verification-failed' && resolvedSeq === undefined;
const NOW = Date.parse('2026-08-16T12:00:00.000Z');

describe('a run while the changes were stashed', () => {
  it('is not the last one, in no view', () => {
    const state = session(edit(), fails, stash, passes, pop);
    for (const one of [state, reviveState(JSON.parse(JSON.stringify(state)))]) {
      expect(runsIn(one)).toBe('fail (pass)');
      const { facts } = pageOf(one, NOW, { ends: undefined });
      expect(facts.runs.map(({ end }) => end)).toEqual(['failed']);
      expect(facts.apart).toMatchObject([{ kind: 'stash', run: { end: 'passed' } }]);
      expect(summarizeSession(one).lastVerification?.outcome).toBe('fail');
      const view = projectSession(one, NOW);
      expect(view.verified.glance).toBe('1 of 3 tests failed (vitest)');
      expect(view.verified.byMethod?.test.status).toBe('failed');
      expect(openFailures(view.verified.runs)).toHaveLength(1);
      expect(judgeSession(one).failures).toHaveLength(1);
      expect(one.issues.filter(({ resolvedSeq }) => resolvedSeq === undefined)).toHaveLength(1);
      expect(one.review.filter(isOpen)).toHaveLength(1);
    }
  });

  it('leaves no failure open, and covers no file', () => {
    const state = session(edit(), passes, stash, fails, pop);
    expect([runsIn(state), openIn(state)]).toEqual(['pass (fail)', 0]);
    expect(state.issues.filter(({ resolvedSeq }) => resolvedSeq === undefined)).toEqual([]);
    expect(state.review.filter(isOpen)).toEqual([]);
    const { covered, lastPass } = judgeSession(session(edit(), stash, passes, pop));
    expect([covered.size, lastPass]).toEqual([0, undefined]);
  });

  it('is told as what it was when no other check ran', () => {
    const state = session(edit(), stash, fails, pop);
    expect(projectSession(state, NOW).verified.glance).toBe(
      'Checks ran only while the changes were stashed',
    );
    const { facts } = pageOf(state, NOW, { ends: undefined });
    expect([facts.known, facts.runs, facts.apart.length]).toEqual(['runs', [], 1]);
  });

  it.each<[string, Step[], string]>([
    ['in one command', [run(`git stash; ${TEST}; git stash pop`, SAVED + FAIL + BACK)], '(fail)'],
    [
      'in one command that stashes without a word',
      [run(`git stash -q && ${TEST}; git stash pop`, FAIL + BACK)],
      '(fail)',
    ],
    ['with new files', [run('git stash -u', SAVED), fails, pop], '(fail)'],
    ['with a message', [run('git stash push -m "without it"', SAVED), fails, pop], '(fail)'],
    ['as it was called before', [run('git stash save without it', SAVED), fails, pop], '(fail)'],
    ['that came back with apply', [stash, fails, run('git stash apply', STATUS)], '(fail)'],
    ['that came back without a word', [stash, fails, run('git stash pop -q')], '(fail)'],
    [
      'from the folder of a part',
      [run('cd packages/api && git stash', SAVED), fails, run('git -C . stash pop', BACK)],
      '(fail)',
    ],
    [
      'twice',
      [stash, edit(`${ROOT}/src/tax.ts`), fails, stash, passes, pop, fails, pop],
      '(fail) (pass) (fail)',
    ],
    [
      'and took them back in another order',
      [stash, edit(), stash, fails, run('git stash pop stash@{1}', BACK), passes, pop, fails],
      '(fail) (pass) fail',
    ],
    [
      'while another entry was there',
      [run('git stash drop', DROPPED), stash, fails, pop],
      '(fail)',
    ],
  ])('stands apart: %s', (_, steps, told) => {
    expect(runsIn(session(edit(), ...steps))).toBe(told);
  });

  it.each<[string, Step[]]>([
    ['nothing was there to stash', [run('git stash', NOTHING), fails, pop]],
    ['they never came back', [stash, fails]],
    ['the pop ended in a conflict', [stash, fails, run('git stash pop', CONFLICT, 1)]],
    ['nobody knows whether they came back', [stash, fails, run('git stash pop | wc -l', '9')]],
    ['they were dropped', [stash, fails, run('git stash drop', DROPPED)]],
    ['they were cleared', [stash, fails, run('git stash clear')]],
    ['one file was named', [run('git stash push src/pay.ts', SAVED), fails, pop]],
    ['one file was named behind two dashes', [run('git stash -- src/pay.ts', SAVED), fails, pop]],
    ['what is staged stayed', [run('git stash --keep-index', SAVED), fails, pop]],
    ['what is staged stayed, in short', [run('git stash -k', SAVED), fails, pop]],
    ['only pieces were taken', [run('git stash -p', SAVED), fails, pop]],
    ['only what is staged was taken', [run('git stash --staged', SAVED), fails, pop]],
    ['it was another working tree', [run('git -C /work/other stash', SAVED), fails, pop]],
    [
      'nobody knows in which folder it was',
      [run('cd "$(cat where)" && git stash', SAVED), fails, pop],
    ],
    ['the run was in another project', [stash, run(`cd /work/other && ${TEST}`, FAIL, 1), pop]],
    [
      'it was stashed without a word, and nothing names a file of the session',
      [run('git stash -q'), fails, run('git stash pop', DROPPED)],
    ],
    ['the changes were stashed again', [stash, fails, pop, stash]],
    ['they were thrown away behind it', [stash, fails, pop, run('git checkout -- src/pay.ts')]],
    [
      'all were thrown away behind it',
      [stash, fails, pop, run('git reset --hard', 'HEAD is now at 1a2b3c4 Begin')],
    ],
    [
      'it is on another branch at the end',
      [stash, fails, pop, run('git switch old', "Switched to branch 'old'")],
    ],
    [
      'the entry before it came back',
      [stash, stash, fails, run('git stash drop', DROPPED), fails, pop, run('git restore .')],
    ],
  ])('stays an open failure where %s', (_, steps) => {
    const state = session(edit(), ...steps);
    expect(state.verifications.some(({ aside }) => aside)).toBe(false);
    expect(openIn(state)).toBe(1);
  });

  it('waits for what is behind && of a check that failed', () => {
    const chain = `git stash && ${TEST} && git stash pop`;
    const state = session(edit(), run(chain, SAVED + FAIL, 1));
    expect(runsIn(state)).toBe('fail');
    const back = session(edit(), run(chain, SAVED + FAIL, 1), pop);
    expect(runsIn(back)).toBe('(fail)');
  });

  it('answers a failure again when the changes are away for good', () => {
    const state = session(edit(), fails, stash, passes);
    expect([runsIn(state), openIn(state)]).toEqual(['fail pass', 0]);
  });
});
