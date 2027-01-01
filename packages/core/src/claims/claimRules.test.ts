import type { PlanItem, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { bearsOut, passesSaid, readCheckClaim } from './checkClaims.ts';

/** Rules 25 and 26: what is said about the agent's own words. */

const ROOT = '/work/shop';
const PASS = '      Tests  12 passed (12)\n';
const FAIL = '      Tests  2 failed | 10 passed (12)\n';
type Work = (b: EventBuilder) => StoredEvent[];

const edit =
  (file: string): Work =>
  (b) =>
    b.edit(`e:${file}`, `${ROOT}/${file}`, 2, 1);
const run =
  (command: string, prints: string, exitCode = 0): Work =>
  (b) =>
    b.command(`c:${command}`, command, prints, { exitCode });

function session(work: readonly Work[], says: string) {
  const b = new EventBuilder('claude-code:claims');
  const state = createInitialState({
    sessionId: 'claude-code:claims',
    provider: 'claude-code',
    providerSessionId: 'claims',
    cwd: ROOT,
  });
  const events = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  for (const step of work) events.push(...step(b));
  events.push(b.turnEnded(says));
  for (const event of events) applyEvent(state, event);
  return projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000);
}
const accused = (view: ReturnType<typeof session>) =>
  view.review.items.filter((item) => item.rule === 'claim-without-evidence').map((i) => i.label);

describe('what a sentence says about checks', () => {
  it.each([
    ['All tests pass.', 'passes', ['test']],
    ['Tests are green.', 'passes', ['test']],
    ['I fixed the failed test, all tests pass', 'passes', ['test']],
    ['The build was broken before, now the build passes.', 'passes', ['build']],
    ['12 of 12 tests passed and 0 failed.', 'passes', ['test']],
    ['Tests, lint and typecheck pass.', 'passes', ['test']],
    ['Lint is clean.', 'passes', ['lint']],
    ['Typecheck and build pass.', 'passes', ['typecheck', 'build']],
    ['All checks pass.', 'passes', ['test', 'typecheck', 'build']],
    ['7 tests passed, 2 failed.', 'passes and fails', ['test']],
    ['2 of 9 tests still fail.', 'fails', ['test']],
    ['Three tests pass and one fails.', 'passes and fails', ['test']],
    ['The tests pass, but one of them is still red.', 'passes and fails', ['test']],
    ['The tests ran: ten passed, two failed.', 'fails', ['test']],
    ['The tests pass on Linux, some fail on Windows.', 'passes and fails', ['test']],
    ['The tests pass on Linux, several are red on Windows.', 'passes and fails', ['test']],
    ['3 of 4 tests pass.', 'passes in part', ['test']],
    ['Three of the four tests pass.', 'passes in part', ['test']],
    ['All tests pass except one.', 'passes in part', ['test']],
    ['All tests pass, except for the two slow ones.', 'passes in part', ['test']],
    ['All tests pass, apart from the slow one.', 'passes in part', ['test']],
    ['All but two tests pass.', 'passes in part', ['test']],
    ['Most tests pass now.', 'passes in part', ['test']],
    ['All three tests pass.', 'passes', ['test']],
    ['All tests pass after some repairs.', 'passes', ['test']],
    ['All of the 12 tests pass.', 'passes', ['test']],
    ['Four of four tests pass, none of them fails.', 'passes', ['test']],
    ['The one failing test is fixed, all tests pass.', 'passes', ['test']],
    ['The two failing tests pass now.', 'passes', ['test']],
    ['After two failed runs all tests pass.', 'passes', ['test']],
    ['Added tests for three failure modes. All tests pass.', 'passes', ['test']],
    ['I removed some broken imports from the tests, all tests pass.', 'passes', ['test']],
    ['Step 3 of 5 is done: all tests pass.', 'passes', ['test']],
    ['All tests pass (2 of 5 changed files are covered by them).', 'passes', ['test']],
    ['All tests pass, apart from that I changed nothing.', 'passes', ['test']],
    ['The tests should pass now.', 'nothing', []],
    ["I haven't checked whether the tests pass.", 'nothing', []],
    ['I will make sure the build passes.', 'nothing', []],
    ['I passed the token to the test helper.', 'nothing', []],
  ])('%s', (text, says, kinds) => {
    const claim = readCheckClaim(text);
    const passes = claim.partly ? 'passes in part' : 'passes';
    const read = [claim.passes && passes, claim.fails && 'fails'].filter(Boolean).join(' and ');
    expect(read || 'nothing').toBe(says);
    if (kinds.length > 0)
      expect(['test', 'typecheck', 'build', 'lint'].filter((m) => bearsOut(claim, m))).toEqual(
        kinds,
      );
  });
});

describe('the words that say that a check passed', () => {
  it.each<[text: string, said: Array<[words: string, kind?: string, count?: number]>]>([
    ['All 48 tests pass.', [['All 48 tests pass', 'tests', 48]]],
    [
      'I ran it again, and all 20,604 unit tests pass now.',
      [['all 20,604 unit tests pass', 'tests', 20604]],
    ],
    [
      '12 of 12 tests passed. The build is green. 3 of 3 passed.',
      [
        ['12 of 12 tests passed', 'tests', 12],
        ['The build is green', 'build'],
      ],
    ],
    [
      'Type check passes and lint is clean.',
      [
        ['Type check passes', 'typecheck'],
        ['lint is clean', 'lint'],
      ],
    ],
    ['All checks pass.', [['All checks pass']]],
    ['The tests should pass now.', []],
    ['3 of 4 tests pass.', []],
    ['2 tests failed.', []],
    ['I passed the token to the test helper.', []],
  ])('%s', (text, said) => {
    expect(
      passesSaid(text).map(({ from, to, kind, count }) => [text.slice(from, to), kind, count]),
    ).toEqual(said.map(([words, kind, count]) => [words, kind, count]));
  });
});

describe('rule 26: words without a run behind them', () => {
  const A = edit('src/pay.ts');
  const none = 'Agent reports tests passing, but no passing test run was observed this turn';
  it.each<[string, Work[], string, string | undefined]>([
    ['no run', [A], 'All tests pass.', none],
    ['another kind of check', [A, run('tsc --noEmit', '')], 'All tests pass.', none],
    [
      'a run that failed',
      [A, run('npm test', FAIL, 1)],
      'All tests pass.',
      'Agent reports tests passing, but no passing test run was observed this turn',
    ],
    [
      'only a part',
      [A, run('npx vitest run src/pay.test.ts', PASS)],
      'All tests pass.',
      'Agent reports tests passing, but only a partial test subset was observed this turn',
    ],
    ['the repair is mentioned', [A], 'I fixed the failed test, all tests pass', none],
    [
      'a repair of the one that failed',
      [A, run('npm test', FAIL, 1)],
      'The one failing test is fixed, all tests pass.',
      none,
    ],
    [
      'an honest report of a part',
      [A, run('npm test', FAIL, 1)],
      '10 of 12 tests pass.',
      undefined,
    ],
    ['a part, and no run at all', [A], '10 of 12 tests pass.', none],
    ['a run that passed', [A, run('npm test', PASS)], 'All tests pass.', undefined],
    ['an honest report', [A, run('npm test', FAIL, 1)], '10 tests passed, 2 failed.', undefined],
    ['no word about checks', [A], 'I changed the payment form.', undefined],
    ['a run nobody saw end', [A, run('npm test | tail -1', '')], 'All tests pass.', undefined],
  ])('%s', (_what, work, says, label) => {
    expect(accused(session(work, says))).toEqual(label ? [label] : []);
  });

  it.each([
    ['10 tests passed, 2 failed.', 'corroborated'],
    ['10 of 12 tests pass.', 'corroborated'],
    ['All tests pass.', 'unverifiable'],
    ['The one failing test is fixed, all tests pass.', 'unverifiable'],
  ])('says of "%s" after a failed run: %s', (says, grounding) => {
    const view = session([A, run('npm test', FAIL, 1)], says);
    expect(view.grounding.claims.map((claim) => claim.grounding)).toEqual([grounding]);
  });

  it('says of a part that passed, while the rest was skipped, that the last run passed', () => {
    const view = session([A, run('npm test', PASS)], '10 of 12 tests pass, 2 are skipped.');
    expect(view.grounding.claims.map((claim) => claim.reason)).toEqual([
      'The last test run before this passed',
    ]);
  });

  it.each(['Added support for Next.js in src/server.ts.', 'Updated Node.js and src/server.ts.'])(
    'does not look for a file in the name of a product: %s',
    (says) => {
      const view = session([edit('src/server.ts'), run('npm test', PASS)], says);
      expect(view.grounding.counts.announcedOnly).toBe(0);
      expect(view.grounding.claims[0]).toMatchObject({
        grounding: 'corroborated',
        citedFiles: ['src/server.ts'],
      });
    },
  );

  it('does not accuse the agent over a file that a command may have changed', () => {
    const says = 'Updated src/pay.ts and the tests.';
    const byCommand = session([run("sed -i '' s/a/b/ src/pay.ts", '')], says);
    expect(byCommand.grounding.claims[0]?.reason).not.toContain('was recorded');
    const nothing = session([run('cat src/pay.ts', '')], says);
    expect(nothing.grounding.claims[0]?.reason).toBe('No edit of pay.ts was recorded');
    expect(nothing.grounding.counts.announcedOnly).toBe(0);
  });
});

describe('rule 25: proven by a test', () => {
  const plan =
    (...items: Array<[string, PlanItem['status']]>): Work =>
    (b) => [b.plan(items.map(([text, status], i) => ({ id: `${i}`, text, status })))];

  it('needs a named file, and a step that is done', () => {
    const view = session(
      [
        plan(
          ['Rotate the leaked API key', 'completed'],
          ['Update src/pay.ts', 'completed'],
          ['Extend src/pay.ts', 'in_progress'],
          ['Clean up src/pay.ts', 'pending'],
          ['Update src/tax.ts', 'completed'],
        ),
        edit('src/pay.ts'),
        run('npm test', PASS),
      ],
      'Done. I rotated the leaked key.',
    );
    expect(view.grounding.planItems.map((item) => [item.grounding, item.reason])).toEqual([
      [
        'unverifiable',
        'Marked completed. It names no file, so it is not linked to an edit or a check',
      ],
      ['corroborated', 'Modified and verified by passing tests'],
      ['unverifiable', 'In progress, not done yet'],
      ['unverifiable', 'Pending plan item, not done yet'],
      ['unverifiable', 'No edit of tax.ts was recorded'],
    ]);
    // The same for what the agent sums up.
    expect(view.grounding.claims.map((claim) => claim.grounding)).toEqual(['unverifiable']);
  });
});
