import type { FileChange, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { openFailures } from '../verification/judgeRuns.ts';
import { createInitialState, reviveState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

const ROOT = '/work/rota';
const FILE = `${ROOT}/src/pay.ts`;
const PASS = ' Test Files  1 passed (1)\n      Tests  3 passed (3)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n';
const TEST = 'npx vitest run';
const SED = "sed -i '' 's/floor/round/' src/pay.ts";
const AWAY = 'cp src/pay.ts /tmp/pay.ts';
const BACK = 'cp /tmp/pay.ts src/pay.ts';
const trialOf = (check = TEST, change = SED) => `${AWAY}; ${change}; ${check}; ${BACK}`;
const TRIAL = trialOf();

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
  (path = FILE): Step =>
  (b) =>
    b.edit(id(), path, 1, 1);
const ask: Step = (b) => [b.turnStarted('And now the other one')];

function session(...steps: Step[]): RunState {
  const state = createInitialState({
    ...{ sessionId: 'claude-code:s', provider: 'claude-code', providerSessionId: 's', cwd: ROOT },
  });
  const b = new EventBuilder('claude-code:s');
  for (const event of [b.turnStarted('Round up'), ...steps.flatMap((step) => step(b))])
    applyEvent(state, event);
  return state;
}

const passed = run(TEST, PASS);
const failed = run(TRIAL, FAIL);
/** The last run: whether it is a trial, and how many failures are open. */
const last = (state: RunState) => {
  const trial = state.verifications.at(-1)?.trial;
  return [trial?.file, openFailures(state.verifications).length];
};
const TRIED = [FILE, 0];
const OPEN = [undefined, 1];

describe('a trial of which nothing shows that its change was made', () => {
  it('is an open failure without a pass before it', () => {
    expect(last(session(edit(), failed))).toEqual(OPEN);
  });

  it('is one behind a pass of the same check on the same files', () => {
    const state = session(edit(), passed, failed);
    expect(last(state)).toEqual(TRIED);
    expect(last(reviveState(JSON.parse(JSON.stringify(state))))).toEqual(TRIED);
    expect(JSON.stringify(state.verifications)).not.toMatch(/unsure|still/);
  });

  it('stays one when the record comes behind the hook', () => {
    const twice: Step = (b) => {
      const [call, end] = failed(b);
      if (!call || end?.kind !== 'tool.completed' || end.result.kind !== 'command') return [];
      const source = { ...end.source, channel: 'hook' as const };
      // A hook does not name the code.
      const result = { ...end.result, exit: { observation: 'inferred-success' as const } };
      const hook = { ...end, source, result, id: `${end.id}:hook` };
      return [call, hook, { ...end, seq: end.seq + 1 }];
    };
    const state = session(edit(), passed, twice);
    expect(state.verifications).toHaveLength(2);
    expect(last(state)).toEqual(TRIED);
  });

  it.each([
    ['is one in a script of Codex, which changes nothing itself', 'done', TRIED],
    ['is none beside one that goes on', 'Process running with session ID 7', OPEN],
  ])('%s', (_, excerpt, told) => {
    const cell: Step = (b) => [
      b.toolCalled('cell', 'exec', { kind: 'other', summary: 'code cell' }),
      ...passed(b),
      b.toolCompleted('cell', 'exec', { kind: 'generic', excerpt }),
    ];
    expect(last(session(edit(), cell, failed))).toEqual(told);
  });

  it('stays one when it passed, for its pass answers nothing', () => {
    expect(last(session(edit(), run(TEST, FAIL, 1), run(TRIAL, PASS)))).toEqual([FILE, 1]);
  });

  it('is none when nobody knows how it ended', () => {
    const state = session(edit(), passed, run(TRIAL.replace(TEST, `${TEST} | tail -1`), 'ok'));
    expect(state.verifications.at(-1)).toMatchObject({ outcome: 'unknown' });
    expect(last(state)).toEqual([undefined, 0]);
  });

  it.each<[string, Step]>([
    ['an edit', edit()],
    ['an edit of a file that no check looks at', edit(`${ROOT}/notes.md`)],
    ['a command that writes', run('echo 1 > src/cart.ts')],
    ['a command that nobody knows', run('./fix.sh')],
    ['a script of the project', run('npm run codegen')],
    ['another commit', run('git checkout main')],
    ['a command that cannot be read', run('ls "src')],
    ['a list with another file', run('ls', '', 0, [change(`${ROOT}/src/cart.ts`)])],
    ['another request', ask],
    ['a failure of the same check', run(TEST, FAIL, 1)],
  ])('is an open failure where %s stands between', (_, between) => {
    const state = session(edit(), passed, between, failed);
    expect(state.verifications.at(-1)?.trial).toBeUndefined();
    expect(openFailures(state.verifications).length).toBeGreaterThan(0);
  });

  it.each<[string, Step]>([
    ['a look at a file', run('cat src/pay.ts | head -5; git status --short; git diff')],
    ['another check', run('npm run lint')],
    ['a commit', run('git add -A && git commit -m "Round up"')],
    ['a file outside', run('echo 1 > /tmp/note')],
    ['an earlier trial', failed],
    ['an earlier trial of another file', run(TRIAL.replaceAll('pay', 'cart'), FAIL)],
  ])('is one where only %s stands between', (_, between) => {
    expect(last(session(edit(), passed, between, failed))).toEqual(TRIED);
  });

  it('is an open failure where the pass was of less', () => {
    const part = run(`${TEST} src/cart.test.ts`, PASS);
    expect(last(session(edit(), part, failed))).toEqual(OPEN);
    const all = run(trialOf(`${TEST} src/pay.test.ts`), FAIL);
    expect(last(session(edit(), passed, all))).toEqual(TRIED);
  });

  it('is an open failure where the command of the pass wrote behind it', () => {
    const wrote = (then: string) => session(edit(), run(`${TEST}; ${then}`, PASS), failed);
    expect(last(wrote('echo 1 > src/cart.ts'))).toEqual(OPEN);
    expect(last(wrote('git status'))).toEqual(TRIED);
    const before = run(`echo 1 > src/cart.ts; ${TEST}`, PASS);
    expect(last(session(edit(), before, failed))).toEqual(TRIED);
  });

  it('is one for a script of the project, which may write whatever it does', () => {
    const state = session(edit(), run('npm test > out.txt; cat out.txt', PASS));
    expect(state.verifications.at(-1)).toMatchObject({ outcome: 'pass' });
    const tried = session(edit(), run('npm test', PASS), run(trialOf('npm test'), FAIL));
    expect(last(tried)).toEqual(TRIED);
    expect(
      last(
        session(
          edit(),
          run('npm test > src/out.txt; cat src/out.txt', PASS),
          run(trialOf('npm test'), FAIL),
        ),
      ),
    ).toEqual(TRIED);
  });

  it.each([
    ['another file', `echo 1 > src/cart.ts; ${TRIAL}`],
    ['the same file for good', `echo 1 > src/pay.ts; ${TRIAL}`],
    ['nobody knows what', `./fix.sh; ${TRIAL}`],
  ])('is an open failure where its command changed %s before', (_, command) => {
    expect(last(session(edit(), passed, run(command, FAIL)))).toEqual(OPEN);
  });

  it('reads the pass of its own command as well', () => {
    const both = (between = '') => {
      const command = `echo A; ${TEST}; echo B; ${between}${trialOf()}`;
      const state = session(edit(), run(command, `A\n${PASS}B\n${FAIL}`));
      return state.verifications.map(({ outcome, trial }) => [outcome, trial?.file]);
    };
    expect(both()).toEqual([
      ['pass', undefined],
      ['fail', FILE],
    ]);
    expect(both('echo 1 > src/cart.ts; ')).toEqual([
      ['pass', undefined],
      ['fail', undefined],
    ]);
  });

  it('needs no pass where the change surely made another text', () => {
    const sure = run(trialOf(TEST, 'echo 1 > src/pay.ts'), FAIL);
    expect(last(session(edit(), sure))).toEqual(TRIED);
  });
});

function change(path: string): FileChange {
  return { path, change: 'update', linesAdded: 1, linesRemoved: 1, applied: true };
}
