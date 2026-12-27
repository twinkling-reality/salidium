import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { Verification } from '../state/runState.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

/** What the judge knows of a run and no published form names. A trial stands in none of them. */
const OWN = {
  sum: 2,
  step: true,
  broke: 'command',
  piece: { from: 3, to: 17, alone: true },
  printed: { text: 'words that only the page of the session shows', mixed: true, cut: true },
  behind: ['jscodeshift'],
} as const satisfies Partial<Verification>;

/** A session with a run that passed and one of which nobody knows, each with all of these. */
function session() {
  const b = new EventBuilder('claude-code:s');
  const state = createInitialState({
    ...{ sessionId: 'claude-code:s', provider: 'claude-code', providerSessionId: 's' },
    cwd: '/repo/app',
  });
  const long = `cat > notes.md <<'EOF'\n${'A line.\n'.repeat(200)}EOF\nnpx tsc --noEmit # its last words`;
  for (const event of [
    b.turnStarted('Go on'),
    ...b.command('c1', 'npx vitest run', ' Tests  9 passed (9)', { exitCode: 0 }),
    ...b.command('c2', 'npx vitest run && node deploy.mjs', 'words of no runner', { exitCode: 1 }),
    ...b.command('c3', long, 'other words of no runner', { observation: 'unknown' }),
  ])
    applyEvent(state, event);
  for (const run of state.verifications) Object.assign(run, OWN);
  return state;
}

const AT = Date.parse('2026-08-16T12:00:00.000Z');

type End = Parameters<EventBuilder['command']>[3];
/** The runs of one command. A record holds the code with which it ended, or only whether it did well. */
function runsOf(command: string, output: string, end: End): Verification[] {
  const b = new EventBuilder('codex:s');
  const own = { sessionId: 'codex:s', provider: 'codex', providerSessionId: 's' } as const;
  const state = createInitialState({ ...own, cwd: '/repo/app' });
  for (const event of [b.turnStarted('Go on'), ...b.command('c1', command, output, end)])
    applyEvent(state, event);
  return state.verifications;
}

describe('a run', () => {
  const passed = ' Tests  5 passed (5)';
  const missed = `${passed}\nERROR: Coverage for lines (61.2%) does not meet global threshold (80%)`;
  const [well, badly] = [{ exitCode: 0 }, { exitCode: 1 }];
  const itSeems = { observation: 'inferred-success' } as const;
  const isTold = { observation: 'inferred-failure' } as const;

  it.each([
    ['its own end is recorded', 'npm test', passed, well, ['pass', 'observed']],
    ['its end is only told as good', 'npm test', passed, itSeems, ['pass', 'inferred']],
    [
      'a later step hid its end',
      'npm test; echo done',
      `${passed}\ndone`,
      well,
      ['pass', 'inferred'],
    ],
    ['a pipe hid its end', 'npm test | tail -5', passed, well, ['pass', 'inferred']],
    ['it ended with an error', 'npm test', 'no words of a runner', badly, ['fail', 'observed']],
    [
      'its failure is only told',
      'npx eslint .',
      'no words of a runner',
      isTold,
      ['fail', 'inferred'],
    ],
    [
      'its own words say that it broke',
      'npx eslint .',
      'Oops! Something went wrong!',
      isTold,
      ['fail', 'observed'],
    ],
  ] as const)('says how its result is known where %s', (_, command, output, end, told) => {
    const runs = runsOf(command, output, end);
    expect(runs.map((run) => [run.outcome, run.outcomeEpistemic])).toEqual([told]);
  });

  it('keeps the end of its output where it did not end well, also when its tests passed', () => {
    const of = (output: string, end: End) =>
      runsOf('npx vitest run --coverage', output, end).map((run) => [
        run.outcome,
        run.failureExcerpt,
      ]);
    const failed = ' Tests  1 failed | 4 passed (5)';
    expect(of(missed, badly)).toEqual([['partial', missed]]);
    expect(of(failed, badly)).toEqual([['fail', failed]]);
    expect(of(passed, well)).toEqual([['pass', undefined]]);
  });
});

describe('a published form', () => {
  it('names of a run what it named before, as check-session and the tool for agents hand it on', () => {
    const { runs, summary } = projectSession(session(), AT).verified;
    expect(runs).toHaveLength(3);
    // Without those that a run has only at times.
    const always =
      'id callId startedAt startSeq at seq label method runner outcome counts scope exit epistemic ' +
      'caveats stale command failureExcerpt turnIndex';
    const known = new Set([
      ...always.split(' '),
      ...['check', 'folder', 'others', 'place', 'note', 'summary', 'visualObservation', 'agentId'],
    ]);
    for (const run of runs) expect(Object.keys(run).filter((name) => !known.has(name))).toEqual([]);
    known.add('laterUnreadable');
    for (const run of summary)
      expect(Object.keys(run).filter((name) => !known.has(name))).toEqual([]);
  });

  it('holds no output that it did not hold, and not the whole of a long command', () => {
    const state = session();
    expect(state.activities.c3?.whole).toContain('its last words');
    const view = JSON.stringify(projectSession(state, AT));
    // An output stands there only of a run that failed.
    for (const words of ['words of no runner', OWN.printed.text, 'its last words'])
      expect(view).not.toContain(words);
  });

  it('says of the last run in the list what it said before', () => {
    const { lastVerification } = summarizeSession(session(), AT);
    expect(Object.keys(lastVerification ?? {}).sort()).toEqual(
      ['at', 'epistemic', 'method', 'outcome', 'scope'].sort(),
    );
  });
});
