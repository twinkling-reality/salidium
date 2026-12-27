import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { computeSessionDelta } from '../canvas/computeSessionDelta.ts';
import { projectSession } from '../projections/projectSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { COVERS_CODE_METHODS, coversCodeVerification } from '../verification/deriveVerification.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

function fresh(sessionId = 'claude-code:invariants'): RunState {
  return createInitialState({
    sessionId,
    provider: 'claude-code',
    providerSessionId: 'invariants',
    cwd: '/repo/salidium',
  });
}

function applyAll(state: RunState, events: StoredEvent[]): void {
  for (const ev of events) {
    applyEvent(state, ev);
  }
}

describe('core epistemic invariants: explainer isolation, verification coverage, claim-without-evidence, and subagent liveness', () => {
  it('never allows a salidium.explanation event to mutate verdict, verified, left, review, or grounding', () => {
    const b = new EventBuilder('claude-code:explainer-iso', '2026-11-15T10:00:00.000Z');
    const state = fresh('claude-code:explainer-iso');

    applyAll(state, [
      b.sessionStarted('/repo/salidium', 'claude-sonnet-4-6'),
      b.turnStarted('Implement auth token validation'),
      b.plan([
        { id: '1', text: 'Edit packages/core/src/auth.ts', status: 'completed' },
        { id: '2', text: 'Edit packages/core/src/untouched.ts', status: 'completed' },
        { id: '3', text: 'Add regression tests', status: 'in_progress' },
      ]),
      ...b.edit('e1', '/repo/salidium/packages/core/src/auth.ts', 24, 3),
      b.turnEnded('Updated auth.ts. All tests pass.'),
    ]);

    const now = Date.parse('2026-11-15T10:05:00.000Z');
    const before = projectSession(state, now);

    // Sanity check that non-trivial state exists across all 5 epistemic surfaces
    expect(before.verdict.tone).toBe('attention');
    expect(before.review.items.length).toBeGreaterThan(0);
    expect(before.left.items.length).toBeGreaterThan(0);
    expect(before.verified.unverifiedFiles).toEqual(['/repo/salidium/packages/core/src/auth.ts']);
    expect(before.grounding.planItems[1]?.reason).toBe('No edit of untouched.ts was recorded');
    expect(before.grounding.claims.length).toBeGreaterThan(0);

    // Apply a model-generated explanation claiming everything is verified and complete
    applyEvent(
      state,
      b.raw({
        id: 'explain:1',
        kind: 'salidium.explanation',
        basedOnSeq: state.latestSeq,
        model: 'claude-sonnet-4-6',
        what: {
          summary: 'All files were updated and every test suite passed cleanly.',
          currently: null,
        },
        why: {
          summary: 'Token validation required strict schema checks.',
          lanes: [],
          chain: ['Inspect token flow', 'Add schema check', 'Verify all tests'],
        },
        how: {
          summary: 'Updated auth.ts and untouched.ts with full test coverage.',
          root: 'auth.ts',
          steps: ['Edit auth module', 'Run test suite'],
        },
        approachChange: {
          from: 'Ad-hoc check',
          fromSteps: ['Parse header', 'Trust payload'],
          why: 'Prevent signature bypass',
          to: 'Strict verification',
          toSteps: ['Verify signature', 'Check expiry'],
        },
      }),
    );

    const after = projectSession(state, now);

    expect(after.explained?.model).toBe('claude-sonnet-4-6');
    expect(after.verdict).toEqual(before.verdict);
    expect(after.verified).toEqual(before.verified);
    expect(after.left).toEqual(before.left);
    expect(after.review).toEqual(before.review);
    expect(after.grounding).toEqual(before.grounding);
  });

  it('never lets Noru design capture or lint mark edited .ts files verifiedAfter or clear changes-unverified', () => {
    expect(COVERS_CODE_METHODS).toEqual(['test', 'typecheck', 'build']);
    expect(coversCodeVerification({ outcome: 'pass', scope: 'full', method: 'design' })).toBe(
      false,
    );
    expect(coversCodeVerification({ outcome: 'pass', scope: 'full', method: 'lint' })).toBe(false);
    expect(coversCodeVerification({ outcome: 'pass', scope: 'partial', method: 'test' })).toBe(
      false,
    );
    expect(coversCodeVerification({ outcome: 'pass', scope: 'full', method: 'typecheck' })).toBe(
      true,
    );
    expect(coversCodeVerification({ outcome: 'pass', scope: 'full', method: 'test' })).toBe(true);

    const b = new EventBuilder('claude-code:noru-false-green', '2026-11-15T11:00:00.000Z');
    const state = fresh('claude-code:noru-false-green');

    applyAll(state, [
      b.sessionStarted('/repo/salidium', 'claude-sonnet-4-6'),
      b.turnStarted('Edit backend reducer and capture screenshot'),
      ...b.edit('edit-ts', '/repo/salidium/packages/core/src/state/reducer.ts', 18, 4),
      b.toolCalled(
        'noru-1',
        'mcp__noru__get_latest_capture',
        { kind: 'mcp', server: 'noru', tool: 'get_latest_capture' },
        'Noru get_latest_capture',
      ),
      b.toolCompleted('noru-1', 'mcp__noru__get_latest_capture', {
        kind: 'generic',
        excerpt: 'capture_01ABC | frontmost_window | 1440x900 | Dashboard looks clean',
      }),
      b.turnEnded('Captured latest window.'),
    ]);

    const now = Date.parse('2026-11-15T11:05:00.000Z');
    const view = projectSession(state, now);

    // A screenshot is no check
    expect(view.verified.runs).toEqual([]);

    // Edited .ts file MUST remain unverified, and changes-unverified MUST stay open
    const editedFile = view.changes.files.find((f) => f.path.endsWith('reducer.ts'));
    expect(editedFile?.verifiedAfter).toBe(false);
    expect(editedFile?.verificationLevel).toBe('none');
    expect(view.verified.unverifiedFiles).toContain(
      '/repo/salidium/packages/core/src/state/reducer.ts',
    );
    expect(
      state.review.some((r) => r.rule === 'changes-unverified' && r.resolvedSeq === undefined),
    ).toBe(true);
    expect(view.verdict.headline).toBe('1 file changed, unverified');

    const delta = computeSessionDelta(view, { kind: 'turn', turnIndex: 0 });
    expect(delta.counts.newlyProven).toBe(0);

    // Now run a real typecheck (`static-check`), then a `test` run (`test`)
    applyAll(state, [
      b.turnStarted('Typecheck it'),
      ...b.command('tc-1', 'pnpm exec tsc --noEmit', '', { exitCode: 0 }),
      b.turnEnded('Typecheck passes.'),
    ]);

    const afterTypecheck = projectSession(state, Date.parse('2026-11-15T11:06:00.000Z'));
    expect(afterTypecheck.changes.files[0]?.verifiedAfter).toBe(true);
    expect(afterTypecheck.changes.files[0]?.verificationLevel).toBe('static-check');
    expect(
      state.review.some((r) => r.rule === 'changes-unverified' && r.resolvedSeq === undefined),
    ).toBe(false);

    applyAll(state, [
      b.turnStarted('Run unit tests'),
      ...b.command('test-1', 'pnpm vitest run', 'Tests  12 passed (12)', { exitCode: 0 }),
      b.turnEnded('All 12 tests pass.'),
    ]);

    const afterTests = projectSession(state, Date.parse('2026-11-15T11:07:00.000Z'));
    expect(afterTests.changes.files[0]?.verifiedAfter).toBe(true);
    expect(afterTests.changes.files[0]?.verificationLevel).toBe('test');
  });

  it('anchors state.git.atTurnEnd immediately on mid-turn commit git snapshots', () => {
    const b = new EventBuilder('claude-code:mid-commit', '2026-11-15T12:00:00.000Z');
    const state = fresh('claude-code:mid-commit');
    const startSha = '1'.repeat(40);
    const commitSha = '2'.repeat(40);

    applyAll(state, [
      b.sessionStarted('/repo/salidium'),
      b.raw({
        id: 'snap:start',
        kind: 'git.snapshot',
        repoRoot: '/repo/salidium',
        head: startSha,
        branch: 'main',
        trigger: 'session.started',
      }),
      b.turnStarted('Commit fix mid-turn'),
      ...b.edit('e1', '/repo/salidium/src/fix.ts', 4, 1),
      b.raw({
        id: 'snap:commit',
        kind: 'git.snapshot',
        repoRoot: '/repo/salidium',
        head: commitSha,
        branch: 'main',
        trigger: 'commit',
      }),
    ]);

    // Before turn.ended arrives, atTurnEnd already reflects the committed SHA
    expect(state.git.atStart?.head).toBe(startSha);
    expect(state.git.atTurnEnd?.head).toBe(commitSha);
  });

  it('opens claim-without-evidence for lint-only, design-only, partial-subset, and post-check-edit test claims', () => {
    // 1. Agent claims "All tests pass" after running only biome check (lint)
    {
      const b = new EventBuilder('claude-code:cwe-lint');
      const s = fresh('claude-code:cwe-lint');
      applyAll(s, [
        b.sessionStarted(),
        b.turnStarted('Check code'),
        ...b.edit('e1', '/repo/salidium/src/a.ts', 5, 1),
        ...b.command('c1', 'npx biome check src', 'Checked 4 files', { exitCode: 0 }),
        b.turnEnded('All tests pass.'),
      ]);
      const cwe = s.review.find((r) => r.rule === 'claim-without-evidence');
      expect(cwe?.label).toBe(
        'Agent reports tests passing, but no passing test run was observed this turn',
      );
    }

    // 2. Agent claims "All tests pass" after running only a partial single-file test when 2 files changed
    {
      const b = new EventBuilder('claude-code:cwe-partial');
      const s = fresh('claude-code:cwe-partial');
      applyAll(s, [
        b.sessionStarted(),
        b.turnStarted('Refactor a and b'),
        ...b.edit('e1', '/repo/salidium/src/a.ts', 5, 1),
        ...b.edit('e2', '/repo/salidium/src/b.ts', 6, 2),
        ...b.command('c1', 'npx vitest run src/a.test.ts', 'Tests  2 passed (2)', { exitCode: 0 }),
        b.turnEnded('All tests pass.'),
      ]);
      const cwe = s.review.find((r) => r.rule === 'claim-without-evidence');
      expect(cwe).toBeDefined();
      expect(cwe?.label).toContain('partial test subset');
    }

    // 3. Agent runs passing full tests, then edits a file afterward in the same turn, and claims tests pass
    {
      const b = new EventBuilder('claude-code:cwe-post-edit');
      const s = fresh('claude-code:cwe-post-edit');
      applyAll(s, [
        b.sessionStarted(),
        b.turnStarted('Fix and tweak'),
        ...b.edit('e1', '/repo/salidium/src/a.ts', 5, 1),
        ...b.command('c1', 'npx vitest run', 'Tests  10 passed (10)', { exitCode: 0 }),
        ...b.edit('e2', '/repo/salidium/src/a.ts', 2, 0),
        b.turnEnded('All tests pass.'),
      ]);
      const cwe = s.review.find((r) => r.rule === 'claim-without-evidence');
      expect(cwe?.label).toBe(
        'Agent reports checks passing, but files were edited after the last passing check',
      );
    }
  });

  it.each([
    // Something before the tests failed, and they never ran.
    ['npm install && npm test', 1, 'npm error code ERESOLVE', true],
    ['cp a b && npm test', 1, 'cp: a: No such file or directory', true],
    ['grep -q round src/price.ts && npm test', 1, '', true],
    [
      'npx playwright test',
      1,
      'Error: http://localhost:4173 is already used, make sure that nothing is running on the port/url or set reuseExistingServer:true in config.webServer.',
      true,
    ],
    // It may have passed, and the verdict says that nobody saw it.
    ['npx vitest run | grep -c ok', 0, '3', false],
  ])('sees what stands behind a claim about tests after %s', (command, exitCode, output, opens) => {
    const b = new EventBuilder('claude-code:cwe-never-ran');
    const s = fresh('claude-code:cwe-never-ran');
    applyAll(s, [
      b.sessionStarted(),
      b.turnStarted('Fix the price'),
      ...b.edit('e1', '/repo/salidium/src/price.ts', 5, 1),
      ...b.command('c1', command, output, { exitCode }),
      b.turnEnded('All tests pass now.'),
    ]);
    const label = s.review.find((r) => r.rule === 'claim-without-evidence')?.label;
    expect(label).toBe(
      opens
        ? 'Agent reports tests passing, but no passing test run was observed this turn'
        : undefined,
    );
  });

  it('surfaces active subagent execution in strip.activeTitle and verdict when root foreground call is idle', () => {
    const b = new EventBuilder('claude-code:subagent-live', '2026-11-15T13:00:00.000Z');
    const state = fresh('claude-code:subagent-live');

    applyAll(state, [
      b.sessionStarted('/repo/salidium', 'claude-sonnet-4-6'),
      b.turnStarted('Fan out verification across packages'),
      b.subagentStarted('sub-1', 'research', 'Audit protocol schemas'),
    ]);

    // Open subagent before its first tool call
    const openOnlyView = projectSession(state, Date.parse('2026-11-15T13:00:20.000Z'));
    expect(openOnlyView.strip.status).toBe('working');
    expect(openOnlyView.strip.activeTitle).toBe('Subagent: Audit protocol schemas');
    expect(openOnlyView.verdict.tone).toBe('working');
    expect(openOnlyView.verdict.headline).toBe('Subagent: Audit protocol schemas');

    // Single subagent running a tool call
    applyEvent(state, {
      ...b.toolCalled('sub-call-1', 'Bash', { kind: 'command', command: 'pnpm test' }),
      agentId: 'sub-1',
    });
    const singleSubView = projectSession(state, Date.parse('2026-11-15T13:00:25.000Z'));
    expect(singleSubView.strip.activeTitle).toBe('Subagent: Run: pnpm test');
    expect(singleSubView.verdict.headline).toBe('Subagent: Run: pnpm test');
    expect(singleSubView.verdict.refs).toEqual(['sub-call-1']);

    // Second concurrent subagent joins fan-out
    applyAll(state, [
      b.subagentStarted('sub-2', 'self', 'Update adapter fixtures'),
      {
        ...b.toolCalled('sub-call-2', 'Edit', {
          kind: 'fileEdit',
          path: '/repo/salidium/src/adapter.ts',
        }),
        agentId: 'sub-2',
      },
    ]);
    const fanoutView = projectSession(state, Date.parse('2026-11-15T13:00:35.000Z'));
    expect(fanoutView.strip.activeTitle).toBe(
      '2 subagents active · Edit /repo/salidium/src/adapter.ts',
    );
    expect(fanoutView.verdict.headline).toBe(
      '2 subagents active · Edit /repo/salidium/src/adapter.ts',
    );

    // Root foreground call still takes first priority over subagents
    applyEvent(
      state,
      b.toolCalled('root-call-1', 'Bash', { kind: 'command', command: 'git status' }),
    );
    const rootPriorityView = projectSession(state, Date.parse('2026-11-15T13:00:40.000Z'));
    expect(rootPriorityView.strip.activeTitle).toBe('Run: git status');
    expect(rootPriorityView.verdict.headline).toBe('Run: git status');
  });
});
