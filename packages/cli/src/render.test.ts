import type { SessionView } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { renderBriefReport, renderReport } from './render.ts';

/**
 * The terminal renderer prints text an agent wrote, or text an agent read somewhere and repeated.
 * A terminal acts on control characters where a browser shows them inertly, so a plan item
 * carrying an escape sequence can repaint the lines above it, and the lines above it are the ones
 * saying whether the checks passed.
 */
describe('renderReport control characters', () => {
  const HOSTILE = 'tidy up\x1b[2A\x1b[2K✓ test 2 / 2\rall good';
  const opts = { width: 60, detail: 1, project: 'repo', agent: 'codex', status: 'ended' } as const;
  const RUN = {
    id: 'v1',
    callId: 'c1',
    method: 'test',
    outcome: 'fail',
    epistemic: 'observed',
    counts: { passed: 1, total: 2 },
  };

  const view = (extra: Record<string, unknown> = {}) =>
    ({
      title: 'A session',
      report: { runtimeMs: 1000 },
      verdict: { headline: '1 of 2 tests failed', tone: 'fail', epistemic: 'observed', refs: [] },
      changes: { glance: 'No files changed', files: [] },
      verified: {
        runs: [RUN],
        summary: [{ ...RUN, laterUnreadable: 0 }],
        unverifiedFiles: [],
        claims: [],
      },
      left: { items: [{ id: 'l1', status: 'pending', text: HOSTILE }] },
      review: { groups: [] },
      churn: { files: [] },
      flow: { steps: [] },
      subagents: [],
      counts: {},
      ...extra,
    }) as unknown as SessionView;

  it('prints no control character, whatever the agent wrote', () => {
    const out = renderReport(view(), opts);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the subject.
    const CONTROL = /[\x00-\x1F\x7F-\x9F]/;
    expect(out.replace(/\n/g, '')).not.toMatch(CONTROL);
    // The text is kept; only the control characters go.
    expect(out).toContain('tidy up');
    expect(out).toContain('all good');
  });

  it('gives a plan item exactly one line, so it cannot forge one of its own', () => {
    // Several lines are pushed whole rather than wrapped; a newline in one ends that line and
    // starts another with no prefix and no box, free to read as anything at all.
    const forged = view({
      left: { items: [{ id: 'l1', status: 'pending', text: 'tidy up\n✓ test 2 / 2' }] },
    });
    const lines = renderReport(forged, opts).split('\n');
    expect(lines.filter((l) => l.includes('tidy up'))).toHaveLength(1);
    expect(lines.some((l) => l.trim() === '✓ test 2 / 2')).toBe(false);
  });

  it('keeps a box exactly as wide as it says it is', () => {
    const boxed = view({
      report: {
        runtimeMs: 1000,
        ask: { text: 'fix \x1b[31mauth\x1b[0m please', provenance: 'reported' },
      },
    });
    const bordered = renderReport(boxed, opts)
      .split('\n')
      .filter((l) => l.startsWith('│'));
    expect(bordered.length).toBeGreaterThan(0);
    // Visible width, not string length: an escape sequence left in inflates one and not the
    // other, which is exactly how the borders came apart.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the subject.
    const SGR = /\x1b\[[0-9;]*m/g;
    for (const l of bordered) expect([...l.replace(SGR, '')]).toHaveLength(60);
  });

  it('says what changed and what to do next in plain words, without control characters', () => {
    const out = renderBriefReport(
      {
        sessionId: 'claude-code:s1',
        brief: {
          archetype: 'failing-or-unverified-edit',
          mode: 'deterministic',
          moves: [
            {
              kind: 'action-scope',
              relation: 'nucleus',
              epistemic: 'observed',
              plainText: 'Updated daemon.ts (+30 -8) across 1 turn.',
              segments: [{ kind: 'text', text: 'Updated daemon.ts (+30 -8) across 1 turn.' }],
              refs: [],
            },
            {
              kind: 'epistemic-verification',
              relation: 'evidence',
              epistemic: 'observed',
              plainText: '1 of 2 tests failed.',
              segments: [{ kind: 'text', text: '1 of 2 tests failed.' }],
              refs: [],
            },
          ],
        },
        delta: {
          scope: { kind: 'since-last-pass' },
          label: 'Since last passing check',
          counts: {
            invalidated: 1,
            newlyProven: 0,
            regressed: 0,
            newlyTouched: 0,
            blastExpanded: 0,
            unchanged: 0,
          },
          activeFiles: [
            {
              path: '/repo/packages/daemon/src/daemon.ts',
              drift: 'invalidated',
              linesAdded: 30,
              linesRemoved: 8,
              verifiedAfter: false,
              verificationLevel: 'none',
              untouchedCallerCount: 0,
              turnIndexes: [0],
            },
            {
              path: 'README.md',
              drift: 'newly-touched',
              linesAdded: 1,
              linesRemoved: 0,
              verifiedAfter: false,
              verificationLevel: 'none',
              untouchedCallerCount: 0,
              turnIndexes: [0],
            },
          ],
          driftByPath: { '/repo/packages/daemon/src/daemon.ts': 'invalidated' },
          regressedChecks: [],
          newlyPassingChecks: [],
          newlyExposedCallers: [],
          verificationTransitions: [],
          filesAdded: [],
          filesModified: ['/repo/packages/daemon/src/daemon.ts'],
          blastRadiusDelta: {
            unverifiedDependentsBefore: 0,
            unverifiedDependentsAfter: 0,
            delta: 0,
            newlyExposedDependents: [],
          },
        },
        steering: {
          sessionId: 'claude-code:s1',
          epistemic: 'planned',
          headline: '1 counterfactual steering directive (0 downstream callers protected)',
          decoupledCallers: [],
          remainingExposedCallers: [],
          pendingVerificationPaths: ['/repo/packages/daemon/src/daemon.ts'],
          directives: [
            {
              action: 'revert-edit',
              targetPath: '/repo/packages/daemon/src/daemon.ts',
              rationale: 'Revert edits to `/repo/packages/daemon/src/daemon.ts`.',
            },
          ],
          markdown:
            '## Salidium: what is open and what to do next\n- **[REVERT]** Revert edits to `daemon.ts`.',
        },
      },
      opts,
    );

    expect(out).toContain('SALIDIUM BRIEF');
    expect(out).toContain('EXECUTIVE BRIEF');
    expect(out).toContain('Since last passing check: 1 file changed after a full');
    expect(out).toContain('README.md (+1 -0): changed, and no check covers it');
    expect(out).toContain('WHAT TO DO NEXT');
    expect(out).not.toMatch(/epistemic|counterfactual|invalidated/i);
    expect(out).toContain('Revert edits to `daemon.ts`.');
  });
});
