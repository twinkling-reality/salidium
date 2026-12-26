import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { Verification } from '../state/runState.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

/** What the judge knows of a run and no published form names. */
const OWN = {
  sum: 2,
  step: true,
  broke: 'command',
  piece: { from: 3, to: 17, alone: true },
  printed: { text: 'words that only the page of the session shows', mixed: true, cut: true },
  behind: ['jscodeshift'],
  trial: { file: 'src/pay.ts', was: 'a', now: 'b' },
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
