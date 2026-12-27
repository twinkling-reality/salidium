import type { FileChange, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { readOutputs } from '../facts/outputs.ts';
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
  it('names no field of its own in what is published', () => {
    const state = session(edit(), fails, stash, passes, pop);
    const published = JSON.stringify([projectSession(state, NOW), summarizeSession(state)]);
    expect(published).not.toMatch(/"aside"|gitSteps/);
  });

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
      'with bare double-dash (H12)',
      [fails, run('git stash --', SAVED), passes, pop],
      'fail (pass)',
    ],
    [
      'across quoted "git stash" in echo, grep, and commit message (H20/S7)',
      [
        stash,
        fails,
        run('echo "git stash"'),
        run('grep "git stash" README.md'),
        run('git commit -m "fix git stash handling"'),
        pop,
      ],
      '(fail)',
    ],
    [
      'across a line continuation after git (H21)',
      [run('git \\\nstash', SAVED), fails, run('git -C . \\\nstash pop', BACK)],
      '(fail)',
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
      'it was stashed without a word in one command',
      [run(`git stash -q && ${TEST}; git stash pop`, FAIL + BACK)],
    ],
    [
      'it was stashed without a word, and pop named a session file (05b)',
      [run('git stash -q'), fails, pop],
    ],
    [
      'the stash output holds both no local changes and a fake Saved line (D57)',
      [run('git stash && echo "Saved working directory"', NOTHING + SAVED), fails, pop],
    ],
    [
      'the pop printed CONFLICT alongside a Dropped line with exit 0 (D58/M03)',
      [stash, fails, run('git stash pop', CONFLICT + DROPPED, 0)],
    ],
    [
      'nested stashes had only the inner entry popped (S1)',
      [stash, edit(`${ROOT}/src/tax.ts`), stash, fails, pop],
    ],
    [
      'nested stashes had only the inner entry popped after a prior span (105412)',
      [stash, fails, pop, stash, edit(`${ROOT}/src/tax.ts`), stash, fails, pop],
    ],
    [
      'the command stashed another repo via --work-tree and --git-dir (D32)',
      [
        run('git --work-tree=/work/other --git-dir=/work/other/.git stash', SAVED),
        fails,
        run('git --work-tree=/work/other --git-dir=/work/other/.git stash pop', BACK),
      ],
    ],
    [
      'the command stashed another repo via GIT_WORK_TREE and GIT_DIR (D33)',
      [
        run('GIT_WORK_TREE=/work/other GIT_DIR=/work/other/.git git stash', SAVED),
        fails,
        run('GIT_WORK_TREE=/work/other GIT_DIR=/work/other/.git git stash pop', BACK),
      ],
    ],
    [
      'an unsure stash precedes stash@{1} pop, keeping earlier spans open',
      [stash, fails, pop, stash, run('git stash -q'), fails, run('git stash pop stash@{1}', BACK)],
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

  it('keeps its place when two records of the pop say different things', () => {
    const state = session(edit(), stash, fails);
    const b = new EventBuilder('claude-code:s', '2026-08-16T11:00:00.000Z');
    const [call, end] = b.command('pop', 'git stash pop', BACK, { exitCode: 0 });
    const other = b.command('pop', 'git stash pop', '', { exitCode: 1 })[1];
    if (!call || !end || !other) throw new Error('A command has two events');
    for (const [n, event] of [call, end].entries()) applyEvent(state, { ...event, seq: 100 + n });
    expect([runsIn(state), openIn(state)]).toEqual(['(fail)', 0]);
    applyEvent(state, { ...other, id: 'claude-code:s#other', seq: 102 });
    expect([runsIn(state), openIn(state)]).toEqual(['fail', 1]);
    expect(state.review.filter(isOpen)).toHaveLength(1);
  });

  it('is found also when the record of the stash comes last', () => {
    const steps = [edit(), stash, fails, pop, passes];
    const b = new EventBuilder('claude-code:s');
    const [first, ...rest] = [b.turnStarted('Round up'), ...steps.flatMap((step) => step(b))];
    const late = rest.splice(
      rest.findIndex((e) => e.kind === 'tool.completed'),
      1,
    );
    const state = createInitialState({
      ...{ sessionId: 'claude-code:s', provider: 'claude-code', providerSessionId: 's', cwd: ROOT },
    });
    for (const event of [first, ...rest, ...late]) if (event) applyEvent(state, event);
    expect([runsIn(state), openIn(state)]).toEqual(['(fail) pass', 0]);
  });

  it('keeps its mark in the last ones of many', () => {
    const many = Array.from({ length: 30 }, () => [stash, fails, pop]).flat();
    const marks = ({ verifications }: RunState) =>
      verifications.slice(-20).filter(({ aside }) => aside).length;
    expect(marks(session(edit(), ...many))).toBe(20);
    // Files that are away for good can be what each of these runs saw.
    const state = session(edit(), ...many, run('git reset --hard', 'HEAD is now at 1a2b3c4 Begin'));
    expect([marks(state), openIn(state)]).toEqual([0, 1]);
  });
});

describe('a run on another branch or commit', () => {
  const onMain: Step = (b) => [
    b.raw({ id: `branch${calls}`, kind: 'session.updated', gitBranch: 'main' }),
  ];
  const goTo = (name: string, words = `git switch ${name}`) =>
    run(words, `Switched to branch '${name}'\n`);
  const begins = run('git switch -c try', "Switched to a new branch 'try'\n");
  const HEAD = 'HEAD is now at 1a2b3c4 Begin\n';
  const commits = (words = 'git commit -qam Try'): Step => run(words);

  it('has its own words on the page', () => {
    const state = session(onMain, passes, goTo('old'), fails, goTo('main'));
    const { facts } = pageOf(state, NOW, { ends: undefined });
    expect(facts.runs.map(({ end }) => end)).toEqual(['passed']);
    expect(facts.apart).toMatchObject([{ kind: 'other', on: 'old', run: { end: 'failed' } }]);
    expect(projectSession(session(onMain, goTo('old'), passes, goTo('main')), NOW)).toMatchObject({
      verified: { glance: 'Checks ran only on another branch or commit' },
    });
  });

  it.each<[string, Step[], string]>([
    ['there and back', [passes, goTo('old'), fails, goTo('main')], 'pass (fail)'],
    ['a pass', [fails, goTo('old'), passes, goTo('main')], 'fail (pass)'],
    [
      'with checkout',
      [passes, goTo('old', 'git checkout old'), fails, goTo('main')],
      'pass (fail)',
    ],
    ['back with a dash', [passes, goTo('old'), fails, goTo('main', 'git switch -')], 'pass (fail)'],
    [
      'in one command',
      [passes, run(`git switch -q old && ${TEST}; git switch -q main`, FAIL)],
      'pass (fail)',
    ],
    ['at a commit', [passes, run('git checkout HEAD~1', HEAD), fails, goTo('main')], 'pass (fail)'],
    [
      'at one before that',
      [
        passes,
        run('git checkout HEAD~1', HEAD),
        run('git checkout HEAD~1', HEAD),
        fails,
        goTo('main'),
      ],
      'pass (fail)',
    ],
    [
      'on several, one after the other',
      [passes, goTo('old'), fails, goTo('older'), fails, goTo('main')],
      'pass (fail) (fail)',
    ],
    [
      'on a new one with a commit',
      [fails, begins, edit(), commits(), passes, goTo('main')],
      'fail (pass)',
    ],
    // A pass alone hides nothing, so nobody has to prove that main was the first one.
    ['from a branch that no record names', [goTo('old'), passes, goTo('main')], '(pass)'],
  ])('stands apart: %s', (name, steps, told) => {
    const start = name.startsWith('from a branch') ? [] : [onMain];
    expect(runsIn(session(...start, edit(), ...steps))).toBe(told);
  });

  it.each<[string, Step[]]>([
    ['nobody went back', [passes, goTo('old'), fails]],
    ['no pass stands before it', [goTo('old'), fails, goTo('main')]],
    ['the files changed since the pass', [passes, edit(), goTo('old'), fails, goTo('main')]],
    [
      'the way there was refused',
      [passes, run('git switch old', 'error: Your local changes', 1), fails, goTo('main')],
    ],
    [
      'it was there already',
      [passes, run('git switch main', "Already on 'main'\n"), fails, goTo('main')],
    ],
    ['a new branch has the same files', [passes, begins, fails, goTo('main')]],
    [
      'the commit on the new branch was made in another project',
      [passes, begins, fails, commits('cd /work/other && git commit -qam Try'), goTo('main')],
    ],
    ['only one file came from there', [passes, run('git checkout old -- src/pay.ts'), fails]],
    ['it went there once more', [passes, goTo('old'), fails, goTo('main'), goTo('old')]],
    ['the branch was merged', [passes, goTo('old'), fails, goTo('main'), run('git merge old')]],
    [
      'it was another working tree',
      [passes, run('git -C /work/other switch old'), fails, run('git -C /work/other switch main')],
    ],
  ])('stays an open failure where %s', (_, steps) => {
    const state = session(onMain, edit(), ...steps);
    expect(state.verifications.some(({ aside }) => aside)).toBe(false);
    expect(openIn(state)).toBe(1);
  });

  it('keeps failure open when sourceConflict doubts git stash (C12) or stash ran in background (D35)', () => {
    const state = createInitialState({
      sessionId: 'claude-code:s',
      provider: 'claude-code',
      providerSessionId: 's',
      cwd: ROOT,
    });
    const b = new EventBuilder('claude-code:s', '2026-08-16T09:00:00.000Z');
    const turn = b.turnStarted('Round up');
    const edits = edit()(b);
    const [stCall, stOk] = b.command('st', 'git stash', SAVED, { exitCode: 0 });
    const [, stFail] = b.command('st', 'git stash', '', { exitCode: 1 });
    if (!stCall || !stOk || !stFail) throw new Error('Expected command events');
    for (const event of [turn, ...edits, stCall, stOk, ...fails(b), ...pop(b)])
      applyEvent(state, event);
    expect([runsIn(state), openIn(state)]).toEqual(['(fail)', 0]);
    applyEvent(state, { ...stFail, id: 'claude-code:s#st-conflict', seq: 999 });
    expect([runsIn(state), openIn(state)]).toEqual(['fail', 1]);

    const bgState = createInitialState({
      sessionId: 'claude-code:bg',
      provider: 'claude-code',
      providerSessionId: 'bg',
      cwd: ROOT,
    });
    const bb = new EventBuilder('claude-code:bg', '2026-08-16T09:00:00.000Z');
    const bgTurn = bb.turnStarted('Round up');
    const bgEdits = edit()(bb);
    const [bgCall, bgEnd] = bb.command('bg', 'git stash', SAVED, { exitCode: 0 });
    if (!bgCall || !bgEnd || bgCall.kind !== 'tool.called' || bgCall.input.kind !== 'command')
      throw new Error('Expected background command events');
    for (const event of [
      bgTurn,
      ...bgEdits,
      { ...bgCall, input: { ...bgCall.input, background: true } },
      bgEnd,
      ...fails(bb),
      ...pop(bb),
    ])
      applyEvent(bgState, event);
    expect([runsIn(bgState), openIn(bgState)]).toEqual(['fail', 1]);
  });

  it('clears stranded aside mark when late-timestamp upgrade removes git stash (H2)', () => {
    const state = createInitialState({
      sessionId: 'claude-code:s',
      provider: 'claude-code',
      providerSessionId: 's',
      cwd: ROOT,
    });
    const b = new EventBuilder('claude-code:s', '2026-08-16T09:00:00.000Z');
    const at = (ts: string, event: StoredEvent, channel: 'hook' | 'transcript'): StoredEvent => ({
      ...event,
      ts,
      source: { ...event.source, channel },
    });
    const turn = b.turnStarted('Round up');
    const edits = edit()(b);
    const [stCall, stOk] = b.command('st', 'git stash', SAVED, { exitCode: 0 });
    const [t1Call, t1End] = b.command('t1', TEST, FAIL, { exitCode: 1 });
    const [ppCall, ppEnd] = b.command('pp', 'git stash pop', BACK, { exitCode: 0 });
    const [, stNothing] = b.command('st', 'git stash', NOTHING, { exitCode: 0 });
    if (!stCall || !stOk || !t1Call || !t1End || !ppCall || !ppEnd || !stNothing)
      throw new Error('Expected H2 events');
    for (const event of [
      turn,
      ...edits,
      at('2026-08-16T09:00:10.000Z', stCall, 'hook'),
      at('2026-08-16T09:00:12.000Z', stOk, 'hook'),
      at('2026-08-16T09:00:14.000Z', t1Call, 'transcript'),
      at('2026-08-16T09:00:16.000Z', t1End, 'transcript'),
      at('2026-08-16T09:00:18.000Z', ppCall, 'hook'),
      at('2026-08-16T09:00:20.000Z', ppEnd, 'hook'),
    ])
      applyEvent(state, event);
    expect([runsIn(state), openIn(state)]).toEqual(['(fail)', 0]);
    applyEvent(state, {
      ...at('2026-08-16T09:00:22.000Z', stNothing, 'transcript'),
      id: 'claude-code:s#st-tr',
      seq: 999,
    });
    expect([runsIn(state), openIn(state)]).toEqual(['fail', 1]);
  });

  it('keeps failure open when earlier pass is downgraded (C03) or late edit lands before switch (C04)', () => {
    const c03 = createInitialState({
      sessionId: 'claude-code:c03',
      provider: 'claude-code',
      providerSessionId: 'c03',
      cwd: ROOT,
    });
    const b3 = new EventBuilder('claude-code:c03', '2026-08-16T09:00:00.000Z');
    const c3Start = [b3.turnStarted('Round up'), ...onMain(b3), ...edit()(b3)];
    const [t1Call, t1Pass] = b3.command('t1', TEST, PASS, { exitCode: 0 });
    const [, t1Fail] = b3.command('t1', TEST, FAIL, { exitCode: 1 });
    if (!t1Call || !t1Pass || !t1Fail) throw new Error('Expected t1 events');
    for (const event of [
      ...c3Start,
      t1Call,
      t1Pass,
      ...run('git switch old', "Switched to branch 'old'\n")(b3),
      ...fails(b3),
      ...run('git switch main', "Switched to branch 'main'\n")(b3),
    ])
      applyEvent(c03, event);
    expect([runsIn(c03), openIn(c03)]).toEqual(['pass (fail)', 0]);
    applyEvent(c03, { ...t1Fail, id: 'claude-code:c03#t1-conflict', seq: 999 });
    expect(c03.verifications.find(({ callId }) => callId === 't1')?.outcome).toBe('unknown');
    expect(c03.verifications.find(({ callId }) => callId !== 't1')?.aside).toBeUndefined();
    expect(openIn(c03)).toBe(1);

    const c04 = createInitialState({
      sessionId: 'claude-code:c04',
      provider: 'claude-code',
      providerSessionId: 'c04',
      cwd: ROOT,
    });
    const b4 = new EventBuilder('claude-code:c04', '2026-08-16T09:00:00.000Z');
    const ev = (seq: number, ts: string, event: StoredEvent): StoredEvent => ({
      ...event,
      seq,
      ts,
    });
    const c4Turn = b4.turnStarted('Round up');
    const c4Main = onMain(b4);
    const [c4EditCall, c4EditEnd] = b4.edit('e1', PAY, 1, 1);
    const [c4PassCall, c4PassEnd] = b4.command('t1', TEST, PASS, { exitCode: 0 });
    const [c4Sw1Call, c4Sw1End] = b4.command(
      'sw1',
      'git switch old',
      "Switched to branch 'old'\n",
      {
        exitCode: 0,
      },
    );
    const [c4FailCall, c4FailEnd] = b4.command('t2', TEST, FAIL, { exitCode: 1 });
    const [c4Sw2Call, c4Sw2End] = b4.command(
      'sw2',
      'git switch main',
      "Switched to branch 'main'\n",
      { exitCode: 0 },
    );
    const [c4LateCall, c4LateEnd] = b4.edit('e2', PAY, 2, 1);
    if (
      !c4EditCall ||
      !c4EditEnd ||
      !c4PassCall ||
      !c4PassEnd ||
      !c4Sw1Call ||
      !c4Sw1End ||
      !c4FailCall ||
      !c4FailEnd ||
      !c4Sw2Call ||
      !c4Sw2End ||
      !c4LateCall ||
      !c4LateEnd
    )
      throw new Error('Expected c04 events');
    for (const event of [
      c4Turn,
      ...c4Main,
      ev(2, '2026-08-16T09:00:30.000Z', c4EditCall),
      ev(3, '2026-08-16T09:00:32.000Z', c4EditEnd),
      ev(4, '2026-08-16T09:01:00.000Z', c4PassCall),
      ev(5, '2026-08-16T09:01:02.000Z', c4PassEnd),
      ev(6, '2026-08-16T09:02:00.000Z', c4Sw1Call),
      ev(7, '2026-08-16T09:02:02.000Z', c4Sw1End),
      ev(8, '2026-08-16T09:03:00.000Z', c4FailCall),
      ev(9, '2026-08-16T09:03:02.000Z', c4FailEnd),
      ev(10, '2026-08-16T09:04:00.000Z', c4Sw2Call),
      ev(11, '2026-08-16T09:04:02.000Z', c4Sw2End),
    ])
      applyEvent(c04, event);
    expect([runsIn(c04), openIn(c04)]).toEqual(['pass (fail)', 0]);
    applyEvent(c04, ev(12, '2026-08-16T09:01:30.000Z', c4LateCall));
    applyEvent(c04, ev(13, '2026-08-16T09:01:32.000Z', c4LateEnd));
    expect(c04.verifications[1]?.aside).toBeUndefined();
    expect(openIn(c04)).toBe(1);
  });

  it('drops multi-switch aside mark when better record says Already on (H4)', () => {
    const state = createInitialState({
      sessionId: 'claude-code:h4',
      provider: 'claude-code',
      providerSessionId: 'h4',
      cwd: ROOT,
    });
    const b = new EventBuilder('claude-code:h4', '2026-08-16T09:00:00.000Z');
    const h4Start = [b.turnStarted('Round up'), ...onMain(b), ...edit()(b), ...passes(b)];
    const [call, hook] = b.command(
      'c1',
      'git switch old; npx vitest run; git switch main',
      `Switched to branch 'old'\n${FAIL}\nSwitched to branch 'main'\n`,
      { exitCode: 0 },
    );
    const [, transcript] = b.command(
      'c1',
      'git switch old; npx vitest run; git switch main',
      `Already on 'main'\n${FAIL}\nAlready on 'main'\n`,
      { exitCode: 0 },
    );
    if (!call || !hook || !transcript) throw new Error('Expected h4 events');
    for (const event of [
      ...h4Start,
      { ...call, source: { ...call.source, channel: 'hook' as const } },
      { ...hook, source: { ...hook.source, channel: 'hook' as const } },
    ])
      applyEvent(state, event);
    expect([runsIn(state), openIn(state)]).toEqual(['pass (fail)', 0]);
    applyEvent(state, {
      ...transcript,
      id: 'claude-code:h4#tr',
      seq: 999,
      source: { ...transcript.source, channel: 'transcript' },
    });
    expect([runsIn(state), openIn(state)]).toEqual(['pass fail', 1]);
  });

  it('keeps earlier pass aside on checkout same-branch followed by switch (S10) and clears on HEAD~1 && fail (S11)', () => {
    const s10 = session(
      onMain,
      goTo('feat'),
      passes,
      run('git checkout feat; git switch main', "Already on 'feat'\nSwitched to branch 'main'\n"),
    );
    expect(runsIn(s10)).toBe('(pass)');

    const s11 = session(
      onMain,
      run('git switch HEAD~1', HEAD),
      passes,
      goTo('main'),
      passes,
      run(`git switch HEAD~1 && ${TEST}`, HEAD + FAIL, 1),
    );
    expect(s11.verifications[0]?.aside).toBeUndefined();
  });

  it('keeps downstream readers honest with set-aside runs (H11, H13, H14, S8)', () => {
    // H11: stashed pass cannot supersede "The tests fail."
    const h11 = createInitialState({
      sessionId: 'claude-code:h11',
      provider: 'claude-code',
      providerSessionId: 'h11',
      cwd: ROOT,
    });
    const b11 = new EventBuilder('claude-code:h11', '2026-08-16T09:00:00.000Z');
    for (const event of [
      b11.turnStarted('Check tests'),
      ...edit()(b11),
      ...fails(b11),
      b11.turnEnded('The tests fail.'),
      b11.turnStarted('Verify stash'),
      ...stash(b11),
      ...passes(b11),
      ...pop(b11),
    ])
      applyEvent(h11, event);
    const claim = projectSession(h11, NOW).grounding.claims.find((c) =>
      c.text.includes('The tests fail'),
    );
    expect(claim?.grounding).not.toBe('superseded');

    // H13: newer stashed failure cannot shadow an open failure's cut output
    const longOut = (tag: string) =>
      `${FAIL}${Array.from({ length: 130 }, (_, i) => `${tag} line ${i}`).join('\n')}\n`;
    const h13State = createInitialState({
      sessionId: 'claude-code:h13',
      provider: 'claude-code',
      providerSessionId: 'h13',
      cwd: ROOT,
    });
    const b13 = new EventBuilder('claude-code:h13', '2026-08-16T09:00:00.000Z');
    const events13 = [
      b13.turnStarted('Round up'),
      ...edit()(b13),
      ...run(TEST, longOut('open'), 1)(b13),
      ...stash(b13),
      ...run(TEST, longOut('stashed'), 1)(b13),
      ...pop(b13),
    ];
    for (const event of events13) applyEvent(h13State, event);
    const openRun = h13State.verifications[0];
    expect(openRun?.aside).toBeUndefined();
    expect(h13State.verifications[1]?.aside?.kind).toBe('stash');
    const told13: { ends: undefined; outputs?: Map<string, { text: string }> } = {
      ends: undefined,
    };
    readOutputs(h13State, told13, (seq) => events13.filter((e) => e.seq === seq));
    expect(openRun && told13.outputs?.has(openRun.id)).toBe(true);

    // H14 + S8: mixed stash + other does not claim "on a temporary change", and stashed test + tsc says "no test run was seen"
    const mixed = session(onMain, edit(), stash, fails, pop, goTo('old'), passes, goTo('main'));
    expect(projectSession(mixed, NOW).verified.glance).toBe(
      'Checks ran only while the changes were stashed or on another branch or commit',
    );
    const stashedTestThenTsc = session(edit(), stash, passes, pop, run('npx tsc --noEmit', '', 0));
    expect(projectSession(stashedTestThenTsc, NOW).verdict.because).toBe(
      'Types checked after the last edit, no test run was seen.',
    );
  });

  it('handles Codex detach, tag checkout, remote checkout, switch && fail, stash branch, valid branch chars, and subagent switch', () => {
    const codex = (...steps: Step[]) => {
      const state = createInitialState({
        sessionId: 'codex:s',
        provider: 'codex',
        providerSessionId: 's',
        cwd: ROOT,
      });
      const b = new EventBuilder('codex:s', '2026-08-16T09:00:00.000Z');
      for (const event of [b.turnStarted('Round up'), ...onMain(b), ...steps.flatMap((s) => s(b))])
        applyEvent(state, event);
      return pageOf(state, NOW, { ends: undefined }).branch;
    };
    expect(codex(run('git switch --detach feature', HEAD))).toBeUndefined();
    expect(codex(run('git switch -d feature', HEAD))).toBeUndefined();
    expect(codex(run('git checkout --detach feature', HEAD))).toBeUndefined();
    expect(codex(run('git checkout v1.0', `Note: switching to 'v1.0'.\n${HEAD}`))).toBeUndefined();
    expect(codex(run('git checkout -q origin/main'))).toBeUndefined();
    expect(
      codex(run(`git switch feature && ${TEST}`, `Switched to branch 'feature'\n${FAIL}`, 1)),
    ).toBe('feature');
    expect(
      codex(stash, run('git stash branch fix-pay', `Switched to a new branch 'fix-pay'\n${BACK}`)),
    ).toBe('fix-pay');
    expect(codex(run('git switch feat/a+b', "Switched to branch 'feat/a+b'\n"))).toBe('feat/a+b');
    expect(codex(run('git switch release/@v2', "Switched to branch 'release/@v2'\n"))).toBe(
      'release/@v2',
    );
    expect(codex(run('git switch main@{1}', HEAD))).toBeUndefined();
  });

  it('keeps stash steps intact across git commit -am while still recognizing git am', () => {
    const state = createInitialState({
      sessionId: 'claude-code:s',
      provider: 'claude-code',
      providerSessionId: 's',
      cwd: ROOT,
    });
    const b = new EventBuilder('claude-code:s');
    const feed = (...steps: Step[]) => {
      for (const event of steps.flatMap((step) => step(b))) applyEvent(state, event);
    };
    applyEvent(state, b.turnStarted('Round up'));
    feed(edit(), stash, fails, pop);
    const kept = state.gitSteps;
    expect(runsIn(state)).toBe('(fail)');
    feed(run('git commit -am "Say"'), run('git push'));
    expect(state.gitSteps).toBe(kept);
    expect(runsIn(state)).toBe('(fail)');
    feed(run('git am patch.mbox'));
    expect(state.verifications.some(({ aside }) => aside)).toBe(false);
    expect(openIn(state)).toBe(1);
  });
});
