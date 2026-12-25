import { describe, expect, it } from 'vitest';
import {
  applyEvent,
  createInitialState,
  projectSession,
  querySession,
  type SessionView,
} from '../index.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { computeSessionDelta } from './computeSessionDelta.ts';
import { compileSteeringBrief } from './viewAlgebraAndSteering.ts';

const FAILED = 'Test Files  1 failed | 3 passed (4)\n     Tests  1 failed | 3 passed (4)';
const PASSED = 'Test Files  4 passed (4)\n     Tests  4 passed (4)';
const SESSION = 'claude-code:delta-words';
type Step = [command: string, output: string, exitCode: number] | 'edit';

/** The line of the brief that says what happened since a check passed, or undefined. */
function said(...steps: Step[]): string | undefined {
  const view = session(...steps);
  const delta = computeSessionDelta(view, { kind: 'since-last-pass' });
  return compileSteeringBrief(view, [], { sessionId: SESSION, delta })
    .markdown.split('\n')
    .find((line) => /^- \*\*(?:Since|In)/.test(line));
}

function session(...steps: Step[]): SessionView {
  const b = new EventBuilder(SESSION);
  const state = createInitialState({
    sessionId: SESSION,
    provider: 'claude-code',
    providerSessionId: 'delta-words',
  });
  const events = [b.sessionStarted('/repo'), b.turnStarted('Change it')];
  steps.forEach((step, i) => {
    events.push(
      ...(step === 'edit'
        ? b.edit(`e${i}`, `/repo/src/${i}.ts`, 1, 1)
        : b.command(`c${i}`, step[0], step[1], { exitCode: step[2] })),
    );
  });
  for (const event of events) applyEvent(state, event);
  return projectSession(state);
}

describe('what the brief says of a check that fails', () => {
  it('names no pass when none was seen', () => {
    expect(said('edit', ['npx vitest run', FAILED, 1])).toBe(
      '- **Since the session began**: 1 file changed, and a check fails now.',
    );
  });

  it('does not take another check for the one that fails', () => {
    expect(
      said('edit', ['npx vitest run', PASSED, 0], 'edit', ['npx eslint .', '1 problem', 1]),
    ).toBe('- **Since last passing check**: 1 file changed, and a check fails now.');
    // One file of the tests passed. That says nothing of all of them.
    expect(
      said('edit', ['npx vitest run src/a.test.ts', PASSED, 0], 'edit', [
        'npx vitest run',
        FAILED,
        1,
      ]),
    ).toMatch(/2 files changed, and a check fails now\.$/);
  });

  it('says that it passed before when that same check did', () => {
    expect(said('edit', ['npx vitest run', PASSED, 0], 'edit', ['npx vitest run', FAILED, 1])).toBe(
      '- **Since last passing check**: 1 file changed, and a check that passed before fails now.',
    );
  });

  it('is answered on the page in the same words', () => {
    const answer = (...steps: Step[]) =>
      querySession('Did anything drift?', session(...steps)).summary;
    expect(answer('edit', ['npx vitest run', FAILED, 1])).toBe(
      'Since the session began: 1 file changed, and a check fails now.',
    );
    expect(answer('edit', 'edit')).toBe(
      'Since the session began: 2 files changed, and no check covers them.',
    );
  });
});
