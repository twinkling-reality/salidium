import type { FileChange, StoredEvent } from '@salidium/protocol';
import { describe, expect, it, vi } from 'vitest';
import { pageOf } from '../facts/pageOf.ts';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState, reviveState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { RunState } from '../state/runState.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import type * as Judge from './judgeCommand.ts';
import { closes, openFailures } from './judgeRuns.ts';
import { judgeSession } from './judgeSession.ts';

const ROOT = '/work/rota';
const FILE = `${ROOT}/src/pay.ts`;
const AWAY = 'cp src/pay.ts /tmp/pay.ts';
const BACK = 'cp /tmp/pay.ts src/pay.ts';

const UNSURE = 'this record does not prove it\n';

// Which run is a trial the judge says. Here each one is that stands between the two copies.
vi.mock('./judgeCommand.ts', async (original) => {
  const judge = await original<typeof Judge>();
  return {
    ...judge,
    judgeCommand(...asked: Parameters<typeof judge.judgeCommand>) {
      const judged = judge.judgeCommand(...asked);
      const { input, whole } = asked[0];
      const text = whole ?? (input.kind === 'command' ? input.command : '');
      if (judged.output.includes(UNSURE)) {
        for (const run of judged.runs) delete run.trial;
        return judged;
      }
      for (const run of judged.runs) {
        const at = run.checks[0]?.place ?? 0;
        if (text.lastIndexOf(AWAY, at) > text.lastIndexOf(BACK, at) && text.includes(BACK, at))
          run.trial = { file: FILE, was: 'floor', now: 'round' };
      }
      return judged;
    },
  };
});

const PASS = ' Test Files  1 passed (1)\n      Tests  3 passed (3)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n';
const BREAK = `${AWAY}; sed -i '' 's/floor/round/' src/pay.ts`;
const TRIAL = `${BREAK}; npx vitest run; ${BACK}`;

type Step = (b: EventBuilder) => readonly StoredEvent[];
let calls = 0;
const run =
  (command: string, output: string, code = 0, files?: FileChange[]): Step =>
  (b) => {
    calls += 1;
    const [call, end] = b.command(`c${calls}`, command, output, { exitCode: code });
    if (files && end?.kind === 'tool.completed' && end.result.kind === 'command')
      end.result.changed = { files, complete: true };
    return call && end ? [call, end] : [];
  };
const edit: Step = (b) => {
  calls += 1;
  return b.edit(`c${calls}`, FILE, 1, 1);
};

function session(...steps: Step[]): RunState {
  const state = createInitialState({
    ...{ sessionId: 'claude-code:s', provider: 'claude-code', providerSessionId: 's', cwd: ROOT },
  });
  const b = new EventBuilder('claude-code:s');
  for (const event of [b.turnStarted('Round up'), ...steps.flatMap((step) => step(b))])
    applyEvent(state, event);
  return state;
}

const NOW = Date.parse('2026-08-16T12:00:00.000Z');
const viewOf = (state: RunState) => projectSession(state, NOW);
const page = (state: RunState) => pageOf(state, NOW, { ends: undefined });
/** What stands on the page behind the newest run. */
const after = (state: RunState) => {
  const { changed = [], perhaps = [], wrote = [] } = page(state).facts.after[0] ?? {};
  return [...changed.map(({ path }) => path), ...perhaps, ...wrote];
};

describe('a run for which a file was changed and put back in the same command', () => {
  it('is never the last one', () => {
    const state = session(edit, run('npx vitest run', PASS), run(TRIAL, FAIL));
    expect(state.verifications.map(({ outcome }) => outcome)).toEqual(['pass', 'fail']);
    const { facts } = page(state);
    expect(facts.runs.map(({ end, command }) => [end, command])).toEqual([
      ['passed', 'npx vitest run'],
    ]);
    expect(facts.apart).toMatchObject([
      { kind: 'trial', file: 'src/pay.ts', was: 'floor', now: 'round', run: { end: 'failed' } },
    ]);
    expect(summarizeSession(state).lastVerification?.outcome).toBe('pass');
    const { verified } = viewOf(state);
    expect(verified.glance).toBe('3/3 tests passed (vitest)');
    expect(verified.summary.map(({ outcome }) => outcome)).toEqual(['pass']);
    expect(verified.byMethod?.test.status).toBe('passed');
    expect(verified.runs.map(({ outcome }) => outcome)).toEqual(['pass']);
  });

  it('is told as what it was when no other check ran', () => {
    const state = session(edit, run(TRIAL, FAIL));
    const { facts } = page(state);
    expect([facts.known, facts.runs, facts.apart.length]).toEqual(['runs', [], 1]);
    expect(viewOf(state).verified.glance).toBe('Checks ran only on a temporary change');
  });

  it('leaves no failure open', () => {
    const state = session(edit, run('npx vitest run', PASS), run(TRIAL, FAIL));
    for (const one of [state, reviveState(JSON.parse(JSON.stringify(state)))]) {
      expect(judgeSession(one).failures).toEqual([]);
      expect(one.issues.filter(({ resolvedSeq }) => resolvedSeq === undefined)).toEqual([]);
      expect(one.review.filter(({ rule }) => rule === 'verification-failed')).toEqual([]);
      const view = viewOf(one);
      expect(openFailures(view.verified.runs)).toEqual([]);
      expect(view.left.items).toEqual([]);
    }
  });

  it('answers nothing with its pass, and covers no file', () => {
    const state = session(edit, run('npx vitest run', FAIL, 1), run(TRIAL, PASS));
    const { failures, covered, lastPass } = judgeSession(state);
    expect(failures.map(({ callId }) => callId)).toEqual([state.verifications[0]?.callId]);
    expect(state.issues.filter(({ resolvedSeq }) => resolvedSeq === undefined)).toHaveLength(1);
    expect([covered.size, lastPass]).toEqual([0, undefined]);
    expect(page(state).facts.runs[0]?.end).toBe('failed');
    const [failed, tried] = state.verifications;
    if (!failed || !tried) throw new Error('each of the two has a row');
    expect(closes(tried, failed)).toBe(false);
    expect(closes({ ...tried, trial: undefined }, failed)).toBe(true);
  });

  it('proves no claim that the checks pass, and one that they fail without the change', () => {
    const said = (text: string, ...steps: Step[]) => {
      const state = session(edit, ...steps, (b) => [b.turnEnded(text)]);
      return viewOf(state).grounding.claims.map(({ grounding }) => grounding);
    };
    const passed = run('npx vitest run', PASS);
    expect(said('All tests pass.', passed, run(TRIAL, FAIL))).toEqual(['corroborated']);
    expect(said('All tests pass.', run(TRIAL, PASS))).toEqual(['unverifiable']);
    expect(said('The tests fail.', passed, run(TRIAL, FAIL))).toEqual(['corroborated']);
  });

  it('was no change after the run before it', () => {
    const passed = run('npx vitest run', PASS);
    const cases = {
      'a file of the session': session(edit, passed, run(TRIAL, FAIL)),
      'one that only the words name': session(passed, run(TRIAL, FAIL)),
      'with the list of all changes': session(edit, passed, run(TRIAL, FAIL, 0, [])),
      'told as a call that failed': session(edit, passed, (b) => [
        b.toolCalled('failed', 'Bash', { kind: 'command', command: TRIAL }),
        b.toolFailed('failed', 'Bash', `Exit code 1\n${FAIL}`, 1),
      ]),
      'twice in one command': session(edit, passed, run(`${TRIAL}; ${TRIAL}`, FAIL + PASS)),
      'moved away and back': session(
        ...[edit, passed],
        run(`${TRIAL.replace(BACK, `${BACK}; rm /tmp/pay.ts`)}`, FAIL),
      ),
    };
    for (const [name, state] of Object.entries(cases)) {
      expect(after(state), name).toEqual([]);
      expect(judgeSession(state).uncovered, name).toEqual([]);
      expect(state.verifications[0]?.stale, name).toBe(false);
    }
  });

  it('hides no change that came before it in the same command', () => {
    const REAL = "sed -i '' 's/ceil/floor/' src/pay.ts";
    const files: FileChange[] = [
      { path: FILE, change: 'update', linesAdded: 1, linesRemoved: 1, applied: true },
    ];
    const passed = run('npx vitest run', PASS);
    const state = session(edit, passed, run(`${REAL}; ${TRIAL}`, FAIL, 0, files));
    expect(judgeSession(state).uncovered.map(({ path }) => path)).toEqual([FILE]);
    // A run behind the way back saw the file as it is now.
    const command = `${REAL}; ${TRIAL}; npx tsc --noEmit`;
    const checked = session(edit, passed, run(command, FAIL, 0, files));
    expect(judgeSession(checked).covered.get(FILE)?.runner).toBe('tsc');
  });

  it('is one also where only the better record of the command shows it', () => {
    const state = session(edit, run('npx vitest run', PASS));
    const told = (output: string, channel: 'hook' | 'transcript') => {
      const b = new EventBuilder('claude-code:s', '2026-08-16T11:00:00.000Z');
      for (const event of b.command('c', TRIAL, output, { exitCode: 0 })) {
        const source = { provider: 'claude-code', channel } as const;
        const id = `${event.id}:${channel}`;
        applyEvent(state, { ...event, id, source, seq: state.latestSeq + 1 });
      }
    };
    told(FAIL + UNSURE, 'hook');
    expect(after(state)).toEqual(['src/pay.ts']);
    expect(judgeSession(state).failures).toHaveLength(1);
    told(FAIL, 'transcript');
    expect(state.verifications.map(({ trial }) => trial?.file)).toEqual([undefined, FILE]);
    expect(after(state)).toEqual([]);
    expect(judgeSession(state).failures).toEqual([]);
    expect(state.issues.filter(({ resolvedSeq }) => resolvedSeq === undefined)).toEqual([]);
  });

  it('leaves a change that was made with an edit behind it as one', () => {
    const state = session(edit, run('npx vitest run', PASS), run(TRIAL, FAIL), edit);
    expect(after(state)).toEqual(['src/pay.ts']);
  });
});
