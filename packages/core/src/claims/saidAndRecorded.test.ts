import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { RunState } from '../state/runState.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { saidAndRecorded } from './saidAndRecorded.ts';

function buildState(events: StoredEvent[], sessionId = 'claude-code:grounding'): RunState {
  const state = createInitialState({
    sessionId,
    provider: 'claude-code',
    providerSessionId: 'grounding',
    cwd: '/repo/salidium',
  });
  for (const ev of events) {
    applyEvent(state, ev);
  }
  return state;
}

const PASS = ['Tests  5 passed (5)', 0] as const;
const FAIL = ['Tests  1 failed | 4 passed (5)', 1] as const;

function read(says: string, work: (b: EventBuilder) => StoredEvent[]) {
  const id = 'claude-code:said';
  const b = new EventBuilder(id, '2026-12-20T10:00:00.000Z');
  const events = [b.sessionStarted('/repo'), b.turnStarted('Round prices'), ...work(b)];
  const state = buildState([...events, b.turnEnded(says)], id);
  return saidAndRecorded(projectSession(state, Date.parse('2026-12-20T12:00:00.000Z')));
}
const edit = (b: EventBuilder, call: string, path: string) => b.edit(call, `/repo/${path}`, 2, 1);
const run = (
  b: EventBuilder,
  call: string,
  command: string,
  [out, exitCode]: readonly [string, number],
) => b.command(call, command, out, { exitCode });

describe('what the agent said beside what was recorded', () => {
  it.each<[string, string, (b: EventBuilder) => StoredEvent[], string, string | undefined]>([
    [
      'a failed run',
      'All tests pass.',
      (b) => [...edit(b, 'e', 'src/pay.ts'), ...run(b, 't', 'npx vitest run', FAIL)],
      'The last test run before this did not pass',
      't',
    ],
    [
      'files changed after the run',
      'All tests pass.',
      (b) => [
        ...run(b, 't', 'npx vitest run', PASS),
        ...edit(b, 'e1', 'src/pay.ts'),
        ...edit(b, 'e2', 'src/tax.ts'),
      ],
      '2 files changed after the last test run that passed',
      't',
    ],
    [
      'no run at all',
      'All tests pass.',
      (b) => edit(b, 'e', 'src/pay.ts'),
      'No test run was recorded before this',
      undefined,
    ],
    [
      'a run that found no tests',
      'All tests pass.',
      (b) => [
        ...edit(b, 'e', 'src/pay.ts'),
        ...run(b, 't', 'npx jest --passWithNoTests', ['No tests found, exiting with code 0', 0]),
      ],
      'The last test run before this has no known result. jest found no tests to run',
      't',
    ],
    [
      'a check that never started',
      'The typecheck passes.',
      (b) => [
        ...edit(b, 'e', 'src/pay.py'),
        ...run(b, 't', 'mypy src', ['zsh: command not found: mypy', 127]),
      ],
      'The last typecheck before this has no known result. mypy did not start: there is no such script or program',
      't',
    ],
    [
      'a run that passed',
      'All tests pass.',
      (b) => [...edit(b, 'e', 'src/pay.ts'), ...run(b, 't', 'npx vitest run', PASS)],
      'The last test run before this passed',
      't',
    ],
    [
      'a file that was changed and not checked',
      'Updated src/pay.ts.',
      (b) => edit(b, 'e', 'src/pay.ts'),
      'pay.ts was changed. No passing check was recorded after it',
      'e',
    ],
    [
      'one file with an edit and one without',
      'Updated src/pay.ts and rewrote src/tax.ts.',
      (b) => edit(b, 'e', 'src/pay.ts'),
      'No edit of tax.ts was recorded. pay.ts was changed. No passing check was recorded after it',
      'e',
    ],
  ])('shows %s', (_what, says, work, recorded, ref) => {
    const { rows, unrecorded } = read(says, work);
    expect(rows.map((row) => [row.said, row.recorded, row.ref])).toEqual([[says, recorded, ref]]);
    expect(unrecorded).toBe(0);
  });

  it('says what had run when the sentence was said, and only then what came later', () => {
    const { rows } = read('Finished.', (b) => [
      ...edit(b, 'e', 'src/pay.ts'),
      ...run(b, 't1', 'npx vitest run', PASS),
      b.message('All tests pass.'),
      ...run(b, 't2', 'npx vitest run', FAIL),
      b.message('The typecheck passes.'),
    ]);
    expect(rows.map((row) => [row.said, row.recorded, row.ref])).toEqual([
      ['The typecheck passes.', 'No typecheck was recorded before this', undefined],
      [
        'All tests pass.',
        'The last test run before this passed. The next test run did not pass',
        't1',
      ],
    ]);
  });

  it('counts a sentence that names neither a check nor a changed file, and shows no row for it', () => {
    const { rows, unrecorded } = read('Done. The prices look right now.', (b) =>
      edit(b, 'e', 'src/pay.ts'),
    );
    expect(rows).toEqual([]);
    expect(unrecorded).toBe(1);
  });

  it('shows a step of the plan only when it is marked as done and names a file', () => {
    const { rows } = read('Finished the round.', (b) => [
      b.plan([
        { id: 'a', text: 'Update src/tax.ts', status: 'completed' },
        { id: 'b', text: 'Update src/pay.ts', status: 'pending' },
        { id: 'c', text: 'Think about rounding', status: 'completed' },
      ]),
    ]);
    expect(rows.map((row) => [row.said, row.recorded, row.at])).toEqual([
      ['Update src/tax.ts', 'No edit of tax.ts was recorded', undefined],
    ]);
  });
});
