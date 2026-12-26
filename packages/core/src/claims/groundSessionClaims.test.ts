import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { composeCanvasBrief } from '../canvas/composeCanvasSpec.ts';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { RunState } from '../state/runState.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { extractFileReferents, groundSessionClaimsAndPlan } from './groundSessionClaims.ts';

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

describe('groundSessionClaimsAndPlan', () => {
  it('says of a step marked as done that no edit of its file was recorded', () => {
    const b = new EventBuilder('claude-code:plan-announced', '2026-11-20T10:00:00.000Z');
    const state = buildState(
      [
        b.sessionStarted('/repo/salidium'),
        b.turnStarted('Update auth and session handlers'),
        b.plan([
          { id: 'p1', text: 'Update packages/core/src/auth.ts', status: 'completed' },
          { id: 'p2', text: 'Update packages/core/src/ghost.ts', status: 'completed' },
          { id: 'p3', text: 'Run auth.test.ts', status: 'completed' },
          { id: 'p4', text: 'Document edge cases', status: 'pending' },
        ]),
        ...b.edit('e1', '/repo/salidium/packages/core/src/auth.ts', 15, 2),
        ...b.command('c1', 'npx vitest run packages/core/src/auth.test.ts', 'Tests  4 passed (4)', {
          exitCode: 0,
        }),
        b.turnEnded('Updated auth.ts.'),
      ],
      'claude-code:plan-announced',
    );

    const view = projectSession(state, Date.parse('2026-11-20T10:05:00.000Z'));
    const g = view.grounding;

    const p1 = g.planItems.find((i) => i.id === 'p1');
    const p2 = g.planItems.find((i) => i.id === 'p2');
    const p3 = g.planItems.find((i) => i.id === 'p3');
    const p4 = g.planItems.find((i) => i.id === 'p4');

    // Note: c1 was a partial test command, so auth.ts is implemented-unverified until full check runs
    expect(p1?.grounding).toBe('implemented-unverified');
    expect(p1?.reason).toBe('Modified, but no recorded check covers its last edit');
    expect(p1?.matchedFiles).toEqual(['/repo/salidium/packages/core/src/auth.ts']);

    // p2 was marked completed by the agent, yet ghost.ts was never modified!
    expect(p2?.grounding).toBe('unverifiable');
    expect(p2?.reason).toBe('No edit of ghost.ts was recorded');
    expect(p2?.citedFiles).toEqual(['packages/core/src/ghost.ts']);
    expect(p2?.matchedFiles).toEqual([]);

    // p3 named a test file that was explicitly executed and passed
    expect(p3?.grounding).toBe('corroborated');

    // p4 is an untouched pending plan item (not a false completion claim)
    expect(p4?.grounding).toBe('unverifiable');

    const brief = composeCanvasBrief(view);
    expect(brief.grounding?.counts.announcedOnly).toBe(0);
    expect(brief.moves.map((m) => m.plainText).join(' ')).not.toMatch(/announced/i);
  });

  it.each([
    ['Review src/ghost.ts', false],
    ['Read `src/update.ts` and compare it with the notes', false],
    ['Re-check src/ghost.ts', false],
    ['Review and fix src/ghost.ts', true],
    ['Check src/ghost.ts, then update it', true],
    ['Update src/ghost.ts', true],
    ['Look into src/ghost.ts again, then compare src/ghost.ts and src/other.md', false],
    ['Review and harden src/ghost.ts', true],
    ['Investigate and resolve the crash in src/ghost.ts', true],
    ['Audit src/ghost.ts, fixing what is wrong', true],
    ['Check src/ghost.ts to make it faster', true],
    ['Audit log in src/ghost.ts', true],
    ['Read-only mode in src/ghost.ts', true],
    ['Open graph tags in src/ghost.ts', true],
  ])('asks for a recorded edit only of a step that speaks of one: %s', (text, asked) => {
    const b = new EventBuilder('claude-code:plan-reading', '2026-11-20T10:00:00.000Z');
    const events = [
      b.sessionStarted('/repo'),
      b.turnStarted('Look around'),
      b.plan([{ id: 'p', text, status: 'completed' }]),
      ...b.edit('e', '/repo/src/other.ts', 1, 0),
    ];
    const state = buildState(events, 'claude-code:plan-reading');
    const view = projectSession(state, Date.parse('2026-11-20T10:05:00.000Z'));
    expect(view.grounding.planItems[0]?.reason?.startsWith('No edit ')).toBe(asked);
  });

  it('distinguishes implemented-unverified, static-checked, and corroborated across plan items and claims', () => {
    const b = new EventBuilder('claude-code:levels', '2026-11-20T11:00:00.000Z');
    const state = buildState(
      [
        b.sessionStarted('/repo/salidium'),
        b.turnStarted('Implement parser.ts'),
        b.plan([
          { id: '1', text: 'Implement src/parser.ts', status: 'completed' },
          { id: '2', text: 'Verify implementation', status: 'completed' },
        ]),
        ...b.edit('e1', '/repo/salidium/src/parser.ts', 30, 5),
        b.turnEnded('Summary: updated src/parser.ts.'),
      ],
      'claude-code:levels',
    );

    // Stage 1: Implemented, no check run yet -> implemented-unverified
    const v1 = projectSession(state, Date.parse('2026-11-20T11:01:00.000Z'));
    expect(v1.grounding.planItems[0]?.grounding).toBe('implemented-unverified');
    expect(v1.grounding.planItems[1]?.grounding).toBe('unverifiable');
    expect(v1.grounding.claims.find((c) => c.kind === 'summary')?.grounding).toBe(
      'implemented-unverified',
    );
    expect(v1.grounding.counts.implementedUnverified).toBe(2);

    // Stage 2: Typecheck passes -> static-checked (NOT corroborated by tests yet!)
    for (const ev of [
      b.turnStarted('Run typecheck'),
      ...b.command('tc1', 'npx tsc --noEmit', '', { exitCode: 0 }),
      b.turnEnded('Typecheck passes.'),
    ]) {
      applyEvent(state, ev);
    }

    const v2 = projectSession(state, Date.parse('2026-11-20T11:02:00.000Z'));
    expect(v2.grounding.planItems[0]?.grounding).toBe('static-checked');
    expect(v2.grounding.planItems[1]?.grounding).toBe('unverifiable');
    const tcClaim = v2.grounding.claims.find((c) => c.text === 'Typecheck passes.');
    expect(tcClaim?.grounding).toBe('static-checked');
    expect(v2.grounding.counts.staticChecked).toBeGreaterThanOrEqual(2);
    expect(v2.grounding.counts.corroborated).toBe(0);

    // Stage 3: Full behavioral test suite passes -> corroborated
    for (const ev of [
      b.turnStarted('Run unit tests'),
      ...b.command('t1', 'npx vitest run', 'Tests  18 passed (18)', { exitCode: 0 }),
      b.turnEnded('All 18 tests pass.'),
    ]) {
      applyEvent(state, ev);
    }

    const v3 = projectSession(state, Date.parse('2026-11-20T11:03:00.000Z'));
    expect(v3.grounding.planItems[0]?.grounding).toBe('corroborated');
    expect(v3.grounding.planItems[1]?.grounding).toBe('unverifiable');
    const testClaim = v3.grounding.claims.find((c) => c.text === 'All 18 tests pass.');
    expect(testClaim?.grounding).toBe('corroborated');
  });

  it('says of a summary which file it names has no recorded edit', () => {
    const b = new EventBuilder('claude-code:summary-announced', '2026-11-20T12:00:00.000Z');
    const state = buildState(
      [
        b.sessionStarted('/repo/salidium'),
        b.turnStarted('Fix config loader'),
        ...b.edit('e1', '/repo/salidium/src/loader.ts', 8, 2),
        b.turnEnded('Updated src/loader.ts and rewrote src/phantom.ts.'),
      ],
      'claude-code:summary-announced',
    );

    const view = projectSession(state, Date.parse('2026-11-20T12:05:00.000Z'));
    const summaryClaim = view.grounding.claims.find((c) => c.kind === 'summary');
    expect(summaryClaim).toBeDefined();
    expect(summaryClaim?.grounding).toBe('unverifiable');
    expect(summaryClaim?.reason).toBe('No edit of phantom.ts was recorded');

    // Read-only prepositions ("per spec.md") do not false-flag untouched reference docs
    const b2 = new EventBuilder('claude-code:summary-readonly-ref', '2026-11-20T12:10:00.000Z');
    const state2 = buildState(
      [
        b2.sessionStarted('/repo/salidium'),
        b2.turnStarted('Fix config loader per spec'),
        ...b2.edit('e1', '/repo/salidium/src/loader.ts', 8, 2),
        ...b2.command('t1', 'npx vitest run', 'Tests  5 passed (5)', { exitCode: 0 }),
        b2.turnEnded('Done: updated src/loader.ts per docs/spec.md.'),
      ],
      'claude-code:summary-readonly-ref',
    );
    const view2 = projectSession(state2, Date.parse('2026-11-20T12:15:00.000Z'));
    const summaryClaim2 = view2.grounding.claims.find((c) => c.kind === 'summary');
    expect(summaryClaim2?.grounding).toBe('corroborated');
  });

  it('puts the recorded run beside a sentence on checks and never calls the sentence wrong', () => {
    // 1. Failing test run + agent claims tests pass
    const b = new EventBuilder('claude-code:contradicted', '2026-11-20T13:00:00.000Z');
    const state = buildState(
      [
        b.sessionStarted('/repo/salidium'),
        b.turnStarted('Run suite'),
        ...b.edit('e1', '/repo/salidium/src/app.ts', 4, 1),
        ...b.command('t1', 'npx vitest run', 'Tests  1 failed | 4 passed (5)', { exitCode: 1 }),
        b.turnEnded('All tests pass.'),
      ],
      'claude-code:contradicted',
    );

    const view = projectSession(state, Date.parse('2026-11-20T13:05:00.000Z'));
    const verClaim = view.grounding.claims.find((c) => c.kind === 'verification');
    expect(verClaim).toMatchObject({
      grounding: 'unverifiable',
      reason: 'The last test run before this did not pass',
      refs: ['call:t1'],
    });
    expect(view.grounding.counts.contradicted).toBe(0);

    // 2. Passing test run followed by an unverified edit before the claim
    const b2 = new EventBuilder('claude-code:post-edit-contra', '2026-11-20T13:10:00.000Z');
    const state2 = buildState(
      [
        b2.sessionStarted('/repo/salidium'),
        b2.turnStarted('Fix and tweak'),
        ...b2.command('t1', 'npx vitest run', 'Tests  5 passed (5)', { exitCode: 0 }),
        ...b2.edit('e1', '/repo/salidium/src/app.ts', 3, 0),
        b2.turnEnded('All 5 tests pass.'),
      ],
      'claude-code:post-edit-contra',
    );
    const g2 = groundSessionClaimsAndPlan(
      state2,
      projectSession(state2, Date.parse('2026-11-20T13:15:00.000Z')),
    );
    expect(g2.claims.find((c) => c.kind === 'verification')).toMatchObject({
      grounding: 'unverifiable',
      reason: '1 file changed after the last test run that passed',
      refs: ['call:t1'],
    });
  });

  it('detects intra-session supersession across verification, approach, and remaining claims with supersededBySeq', () => {
    const b = new EventBuilder('claude-code:superseded', '2026-11-20T14:00:00.000Z');
    const state = buildState(
      [
        b.sessionStarted('/repo/salidium'),
        // Turn 1: approach on cache.ts + passing tests + remaining task on store.ts
        b.turnStarted('Initial cache pass'),
        b.message("I'll update src/cache.ts to use an LRU map."),
        ...b.edit('e1', '/repo/salidium/src/cache.ts', 20, 4),
        ...b.command('t1', 'npx vitest run', 'Tests  6 passed (6)', { exitCode: 0 }),
        b.message('Still need to update src/store.ts'),
        b.turnEnded('All 6 tests pass.'),
        // Turn 2: re-edits cache.ts, implements store.ts, and runs a newer test pass
        b.turnStarted('Finish store.ts and revise cache.ts'),
        b.message("I'll switch src/cache.ts to a bounded ring buffer."),
        ...b.edit('e2', '/repo/salidium/src/cache.ts', 12, 10),
        ...b.edit('e3', '/repo/salidium/src/store.ts', 18, 2),
        ...b.command('t2', 'npx vitest run', 'Tests  9 passed (9)', { exitCode: 0 }),
        b.turnEnded('All 9 tests pass.'),
      ],
      'claude-code:superseded',
    );

    const view = projectSession(state, Date.parse('2026-11-20T14:10:00.000Z'));
    const claims = view.grounding.claims;

    const turn1Approach = claims.find((c) => c.text.includes('LRU map'));
    const turn2Approach = claims.find((c) => c.text.includes('bounded ring buffer'));
    const turn1Remaining = claims.find((c) => c.text.includes('Still need to update src/store.ts'));
    const turn1Ver = claims.find((c) => c.text === 'All 6 tests pass.');
    const turn2Ver = claims.find((c) => c.text === 'All 9 tests pass.');

    expect(turn1Approach?.grounding).toBe('superseded');
    expect(turn1Approach?.supersededBySeq).toBeGreaterThan(turn1Approach?.seq ?? 0);

    expect(turn2Approach?.grounding).toBe('corroborated');

    expect(turn1Remaining?.grounding).toBe('superseded');
    expect(turn1Remaining?.supersededBySeq).toBeGreaterThan(turn1Remaining?.seq ?? 0);

    expect(turn1Ver?.grounding).toBe('superseded');
    expect(turn1Ver?.supersededBySeq).toBeGreaterThan(turn1Ver?.seq ?? 0);

    expect(turn2Ver?.grounding).toBe('corroborated');
    expect(view.grounding.counts.superseded).toBe(3);
  });

  it('keeps a plan of the last request current when the requests are read after their work', () => {
    const b = new EventBuilder('codex:late-requests', '2026-11-20T15:00:00.000Z');
    const requests: StoredEvent[] = [];
    const work = [1, 2, 3].flatMap((k) => {
      const request = b.turnStarted(`Repair part ${k}`);
      requests.push(request);
      return [
        ...(k === 3 ? [b.plan([{ id: '1', text: 'Write a note', status: 'pending' }])] : []),
        ...b.edit(`e${k}`, `/repo/salidium/src/part${k}.ts`, 1, 1),
        ...b.command(`t${k}`, 'npx vitest run', 'Tests  3 passed (3)', { exitCode: 0 }),
        b.turnEnded(`Part ${k} is repaired.`),
      ];
    });
    const last = work.at(-1)?.seq ?? 0;
    const later = requests.map((request, i) => ({ ...request, seq: last + 1 + i }));
    const state = buildState([...work, ...later], 'codex:late-requests');
    expect(state.turns.map(({ prompt }) => prompt)).toEqual(
      [1, 2, 3].map((k) => `Repair part ${k}`),
    );
    expect(projectSession(state).grounding.stalePlan).toBe(false);
  });

  it('flags stalePlan when open plan items were last updated >1 turn ago and later turns completed with verified edits', () => {
    const b = new EventBuilder('claude-code:stale-plan', '2026-11-20T15:00:00.000Z');
    const state = buildState(
      [
        b.sessionStarted('/repo/salidium'),
        b.turnStarted('Turn 1: create plan and start'),
        b.plan([
          { id: '1', text: 'Edit src/a.ts', status: 'completed' },
          { id: '2', text: 'Add tests and polish', status: 'in_progress' },
        ]),
        ...b.edit('e1', '/repo/salidium/src/a.ts', 10, 1),
        b.turnEnded('Started implementation.'),
      ],
      'claude-code:stale-plan',
    );

    // End of Turn 1: plan was updated in this turn -> NOT stale
    expect(projectSession(state).grounding.stalePlan).toBe(false);

    // Turn 2 & Turn 3 complete with all edited files verified, while TodoWrite is forgotten
    for (const ev of [
      b.turnStarted('Turn 2: add b.ts'),
      ...b.edit('e2', '/repo/salidium/src/b.ts', 8, 0),
      b.turnEnded('Added b.ts.'),
      b.turnStarted('Turn 3: run full test suite'),
      ...b.command('t1', 'npx vitest run', 'Tests  14 passed (14)', { exitCode: 0 }),
      b.turnEnded('All 14 tests pass.'),
    ]) {
      applyEvent(state, ev);
    }

    const viewAfter = projectSession(state, Date.parse('2026-11-20T15:10:00.000Z'));
    expect(viewAfter.grounding.stalePlan).toBe(true);

    // Also verify URL stripping in extractFileReferents
    expect(
      extractFileReferents(
        'Check https://example.com/foo/bar.ts and update packages/core/src/index.ts:12',
        state,
      ),
    ).toEqual(['packages/core/src/index.ts']);
  });

  it.each([
    ['npx eslint --fix src/pay.ts', true],
    ['node gen.js src/pay.ts', true],
    ['mv src/pay.ts src/bill.ts', true],
    ['cat src/pay.ts', false],
    ['npx eslint src/pay.ts', false],
    ['echo x > log.txt; cat src/pay.ts', false],
    ['mkdir -p src && cat src/pay.ts', false],
    ['git add src/pay.ts && git commit -m "Change pay.ts"', false],
  ])('says of `%s` whether it may have done the step: %s', (command, may) => {
    const b = new EventBuilder('claude-code:by-command', '2026-11-20T10:00:00.000Z');
    const state = buildState([
      b.sessionStarted('/repo/salidium'),
      b.turnStarted('Work on the payment'),
      ...b.command('c1', command, 'ok', { exitCode: 0 }),
      b.plan([{ id: 'p1', text: 'Update src/pay.ts', status: 'completed' }]),
      b.turnEnded('Done.'),
    ]);
    const view = projectSession(state, Date.parse('2026-11-20T15:10:00.000Z'));
    expect(view.grounding.planItems[0]?.reason).toBe(
      may
        ? 'No edit tool changed the named file. A command ran that may have'
        : 'No edit of pay.ts was recorded',
    );
  });

  it('knows that a command which was refused changed nothing', () => {
    const b = new EventBuilder('claude-code:refused', '2026-11-20T10:00:00.000Z');
    const state = buildState([
      b.sessionStarted('/repo/salidium'),
      b.turnStarted('Work on the payment'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npx prettier -w src/pay.ts' }),
      { ...b.toolFailed('c1', 'Bash', 'Refused'), cause: 'rejected' } as StoredEvent,
      b.plan([{ id: 'p1', text: 'Update src/pay.ts', status: 'completed' }]),
    ]);
    const view = projectSession(state, Date.parse('2026-11-20T15:10:00.000Z'));
    expect(view.grounding.planItems[0]?.reason).toBe('No edit of pay.ts was recorded');
  });

  it('does not hold an open item that names no file against every edit of the session', () => {
    const readsFor = (edits: number) => {
      const b = new EventBuilder('claude-code:open-items', '2026-11-20T10:00:00.000Z');
      const state = buildState(
        [
          b.sessionStarted('/repo/salidium'),
          b.turnStarted('Rebuild the shop'),
          ...Array.from({ length: edits }, (_, n) =>
            b.edit(`e${n}`, `/repo/salidium/${n}.ts`, 1, 0),
          ),
          b.turnEnded(
            'The cart works.\n\n## Remaining work\n\n- Ask for a design of the empty page',
          ),
        ].flat(),
      );
      let reads = 0;
      state.claims = state.claims.map((claim) =>
        claim.kind === 'remaining'
          ? new Proxy(claim, {
              get: (target, key) => {
                reads += 1;
                return Reflect.get(target, key);
              },
            })
          : claim,
      );
      projectSession(state, Date.parse('2026-11-20T15:10:00.000Z'));
      return reads;
    };
    expect(readsFor(1)).toBeGreaterThan(0);
    expect(readsFor(200)).toBe(readsFor(1));
  });
});
