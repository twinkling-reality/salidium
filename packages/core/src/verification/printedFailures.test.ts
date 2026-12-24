import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

/** A failure that is only printed belongs to a check whose own result is hidden, and to no other. */
type Step = string | { run: string; prints?: string; exit?: number; cut?: boolean };

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';

function session(steps: readonly Step[]) {
  const b = new EventBuilder('claude-code:printed');
  const state = createInitialState({
    sessionId: 'claude-code:printed',
    provider: 'claude-code',
    providerSessionId: 'printed',
    cwd: ROOT,
  });
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if (typeof step === 'string') {
      events.push(...b.edit(id, `${ROOT}/${step}`, 3, 1));
      return;
    }
    events.push(b.toolCalled(id, 'Bash', { kind: 'command', command: step.run }));
    const prints = step.prints ?? '';
    events.push(
      step.exit
        ? b.toolFailed(id, 'Bash', prints, step.exit)
        : b.toolCompleted(id, 'Bash', {
            kind: 'command',
            exit: { observation: 'inferred-success' },
            outputExcerpt: prints,
            outputChars: prints.length,
            truncated: step.cut === true,
          }),
    );
  });
  events.push(b.turnEnded('Done.'));
  for (const event of events) applyEvent(state, event);
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  return { view: projectSession(state, now), trust: summarizeSession(state, now).trust?.state };
}

/** What npm prints under a script that failed. */
const NPM_FAILED = (script: string) =>
  `npm error Lifecycle script \`${script}\` failed with error:\nnpm error code 1\n`;

describe('a pass beside the printed failure of something else', () => {
  it.each([
    [
      'a script that is no check',
      'npm run clean || true; npm test',
      `${NPM_FAILED('clean')}${PASS}`,
    ],
    ['a test about npm', 'npx vitest run', `${NPM_FAILED('test')}${PASS}`],
    [
      'a test about coverage',
      'npx vitest run',
      `ERROR: Coverage for lines (61%) does not meet global threshold (80%)\n${PASS}`,
    ],
  ])('stays a pass: %s', (_, run, prints) => {
    const { view, trust } = session(['src/pay.ts', { run, prints }]);
    expect(view.verified.runs.find((one) => one.method === 'test')?.outcome).toBe('pass');
    expect(trust).toBe('verified');
  });
});

it('fails a check behind a pipe that printed the failure of its script', () => {
  const { view, trust } = session([
    'src/pay.ts',
    { run: 'npm test 2>&1 | tail -5', prints: NPM_FAILED('test') },
  ]);
  expect(view.verified.runs.find((one) => one.method === 'test')?.outcome).toBe('fail');
  expect(trust).toBe('failed');
});
