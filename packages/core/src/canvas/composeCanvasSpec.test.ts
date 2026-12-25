import { describe, expect, it } from 'vitest';
import {
  applyEvent,
  createInitialState,
  deriveMcpVerification,
  extractNoruCaptureMetadata,
  projectSession,
  summarizeSession,
} from '../index.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import {
  collectValidCanvasRefs,
  composeCanvasBrief,
  composeCanvasSpec,
  sanitizeBriefProse,
} from './composeCanvasSpec.ts';
import { computeSessionDelta, resolveAutoCanvasLens } from './computeSessionDelta.ts';
import {
  compileSteeringBrief,
  evaluateCanvasViewQuery,
  evaluateViewQuery,
  parseCanvasViewQuery,
  parseSteeringCommand,
} from './viewAlgebraAndSteering.ts';

function buildProjectedSession(opts?: { failingCheck?: boolean; subagent?: boolean }) {
  const sessionId = 'claude-code:canvas-spec-test';
  const state = createInitialState({
    sessionId,
    provider: 'claude-code',
    providerSessionId: 'canvas-spec-test',
  });
  const b = new EventBuilder(sessionId, '2026-11-01T16:00:00.000Z');
  const events = [
    b.sessionStarted('/repo/salidium', 'claude-sonnet-4-6'),
    b.turnStarted('Refactor SessionCanvas and verify dependency blast radius'),
    ...(opts?.subagent
      ? [
          b.subagentStarted('sub-1', 'research', 'Inspect @salidium/project-map links'),
          b.subagentEnded('sub-1', 'Found 2 Ring 1 importers'),
        ]
      : []),
    ...b.edit('edit-canvas', '/repo/salidium/packages/ui/src/components/SessionCanvas.tsx', 84, 12),
    ...b.edit('edit-view', '/repo/salidium/packages/ui/src/components/SessionView.tsx', 10, 2),
    ...(opts?.failingCheck
      ? b.command(
          'cmd-fail',
          'npx vitest run',
          'FAIL packages/ui/src/components/SessionCanvas.test.tsx\nTests  1 failed | 6 passed (7)',
          { exitCode: 1 },
        )
      : b.command('cmd-pass', 'npx vitest run', 'Tests  7 passed (7)', { exitCode: 0 })),
    b.turnEnded(),
  ];

  for (const ev of events) {
    applyEvent(state, ev);
  }
  return projectSession(state, Date.parse('2026-11-01T16:05:00.000Z'));
}

describe('composeCanvasSpec (salidium.canvas-spec/v1)', () => {
  it('promotes failure-chain to Block #1 when a verification check fails', () => {
    const view = buildProjectedSession({ failingCheck: true });
    const spec = composeCanvasSpec(view);

    expect(spec.format).toBe('salidium.canvas-spec/v1');
    expect(spec.composer).toBe('deterministic');
    expect(spec.headline).toContain('1 Failing Check');
    expect(spec.blocks[0]?.kind).toBe('failure-chain');
    expect(spec.blocks[0]?.priority).toBe('primary');
    expect(spec.blocks[0]?.refs).toContain('call:cmd-fail');
    expect(spec.blocks[0]?.refs).toContain(
      'file:/repo/salidium/packages/ui/src/components/SessionCanvas.tsx',
    );
  });

  it('includes blast-radius and subagent-fanout blocks bound by reference to ground truth', () => {
    const view = buildProjectedSession({ subagent: true });
    const spec = composeCanvasSpec(view, {
      links: {
        repositories: [{ root: '/repo/salidium', status: 'mapped' }],
        files: [
          {
            path: '/repo/salidium/packages/ui/src/components/SessionCanvas.tsx',
            relativePath: 'packages/ui/src/components/SessionCanvas.tsx',
            status: 'linked',
            neighbours: [
              {
                direction: 'imported-by',
                edge: 'e:0001',
                nodeKind: 'file',
                path: 'packages/ui/src/components/SessionCanvas.test.tsx',
                name: null,
                changed: false,
              },
            ],
          },
        ],
        modules: [
          {
            dependents: [
              {
                edge: 'e:0002',
                module: { name: 'salidium', manifest: 'packages/cli/package.json' },
              },
            ],
          },
        ],
      },
    });

    expect(spec.headline).toContain('1 Untouched Importer');
    expect(spec.headline).toContain('1 Subagent');

    const blastBlock = spec.blocks.find((b) => b.kind === 'blast-radius');
    expect(blastBlock).toBeDefined();
    expect(blastBlock?.priority).toBe('primary');
    expect(blastBlock?.reason).toContain('1 untouched importer');
    expect(blastBlock?.refs).toContain('file:packages/ui/src/components/SessionCanvas.test.tsx');
    expect(blastBlock?.refs).toContain('edge:e:0001');

    const fanoutBlock = spec.blocks.find((b) => b.kind === 'subagent-fanout');
    expect(fanoutBlock).toBeDefined();
    expect(fanoutBlock?.refs).toEqual(['subagent:sub-1']);
  });

  it('strips hallucinated model refs and enforces failure-chain when checks fail', () => {
    const view = buildProjectedSession({ failingCheck: true });
    const validRefs = collectValidCanvasRefs(view);
    expect(validRefs.has('file:/hallucinated/nonexistent.ts')).toBe(false);

    const spec = composeCanvasSpec(view, {
      explanation: {
        basedOnSeq: 10,
        model: 'claude-sonnet-4-6',
        at: '2026-11-01T16:04:00.000Z',
        what: { summary: 'Refactored SessionCanvas.', currently: null },
        why: { summary: 'Modularize lenses.', lanes: [], chain: ['Refactor canvas'] },
        how: { summary: 'Split components.', root: 'SessionCanvas', steps: ['Add SVG graph'] },
        approachChange: null,
        canvasBlocks: [
          {
            kind: 'topology',
            priority: 'primary',
            reason: 'Focus on SessionCanvas',
            refs: [
              'file:/hallucinated/nonexistent.ts',
              'file:/repo/salidium/packages/ui/src/components/SessionCanvas.tsx',
            ],
          },
        ],
      },
    });

    expect(spec.composer).toBe('model');
    expect(spec.model).toBe('claude-sonnet-4-6');
    // Safety invariant: failure-chain is still enforced at #1 even though model omitted it
    expect(spec.blocks[0]?.kind).toBe('failure-chain');
    const topologyBlock = spec.blocks.find((b) => b.kind === 'topology');
    expect(topologyBlock?.refs).toEqual([
      'file:/repo/salidium/packages/ui/src/components/SessionCanvas.tsx',
    ]);
    expect(topologyBlock?.refs).not.toContain('file:/hallucinated/nonexistent.ts');
  });

  it('composes a deterministic 4-move brief across all 5 session archetypes with verified inline tokens and zero em-dashes', () => {
    // 1. Clean verified edit archetype
    const cleanView = buildProjectedSession();
    const cleanBrief = composeCanvasBrief(cleanView);
    expect(cleanBrief.archetype).toBe('verified-edit');
    expect(cleanBrief.mode).toBe('deterministic');
    expect(cleanBrief.moves.map((m) => m.kind)).toEqual([
      'action-scope',
      'epistemic-verification',
      'next-focus',
    ]);
    expect(cleanBrief.moves[0]?.plainText).toContain('Modified SessionCanvas.tsx (+84 -12)');
    expect(cleanBrief.moves[1]?.plainText).toContain('7/7 tests passed (vitest)');
    for (const move of cleanBrief.moves) {
      expect(move.plainText).not.toContain('\u2014');
      for (const ref of move.refs) {
        expect(collectValidCanvasRefs(cleanView).has(ref)).toBe(true);
      }
    }

    // 2. Blast-radius edit with untouched production callers and rollup (>2 edited files)
    const sessionId = 'claude-code:blast-brief';
    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'blast-brief',
    });
    const b = new EventBuilder(sessionId, '2026-11-01T17:00:00.000Z');
    for (const ev of [
      b.sessionStarted('/repo/salidium', 'claude-sonnet-4-6'),
      b.turnStarted('Update canvas spec and style presets'),
      ...b.edit('edit-1', '/repo/salidium/packages/core/src/canvas/composeCanvasSpec.ts', 65, 14),
      ...b.edit('edit-2', '/repo/salidium/packages/protocol/src/events.ts', 55, 0),
      ...b.edit('edit-3', '/repo/salidium/packages/ui/src/lib/visualPresets.ts', 22, 4),
      ...b.edit('edit-4', '/repo/salidium/packages/ui/src/styles/canvas.css', 40, 5),
      ...b.command('cmd-ok', 'npx vitest run', 'Tests  12 passed (12)', { exitCode: 0 }),
      b.turnEnded(),
    ]) {
      applyEvent(state, ev);
    }
    const multiFileView = projectSession(state, Date.parse('2026-11-01T17:05:00.000Z'));
    const blastBrief = composeCanvasBrief(multiFileView, {
      links: {
        repositories: [{ root: '/repo/salidium', status: 'mapped' }],
        files: [
          {
            path: '/repo/salidium/packages/core/src/canvas/composeCanvasSpec.ts',
            relativePath: 'packages/core/src/canvas/composeCanvasSpec.ts',
            status: 'linked',
            neighbours: [
              {
                direction: 'imported-by',
                edge: 'e:caller-1',
                nodeKind: 'file',
                path: 'packages/ui/src/components/canvas/SystemArchitectureLens.tsx',
                name: null,
                changed: false,
              },
              {
                direction: 'imported-by',
                edge: 'e:caller-2',
                nodeKind: 'file',
                path: 'packages/ui/src/components/canvas/SessionCanvas.tsx',
                name: null,
                changed: false,
              },
              {
                direction: 'imported-by',
                edge: 'e:caller-3',
                nodeKind: 'file',
                path: 'packages/ui/src/App.tsx',
                name: null,
                changed: false,
              },
            ],
          },
        ],
        modules: [
          {
            dependents: [
              {
                edge: 'e:mod-1',
                module: { name: '@salidium/ui', manifest: 'packages/ui/package.json' },
              },
            ],
          },
        ],
      },
    });

    expect(blastBrief.archetype).toBe('blast-radius-edit');
    expect(blastBrief.moves.map((m) => m.kind)).toEqual([
      'action-scope',
      'mechanism-blast',
      'epistemic-verification',
      'next-focus',
    ]);
    // K_max = 2 spine files + rollup token for the remaining 2 files in packages/ui
    expect(blastBrief.moves[0]?.plainText).toContain('+2 more in packages/ui');
    // K_max = 2 callers + caller-rollup token for the 3rd caller
    expect(blastBrief.moves[1]?.plainText).toContain('SystemArchitectureLens.tsx');
    expect(blastBrief.moves[1]?.plainText).toContain('+1 more unedited caller');
    expect(blastBrief.moves[1]?.plainText).toContain('1 dependent module');
    expect(blastBrief.moves[3]?.plainText).toContain('verify contract compatibility');

    // 3. Failing check + hybrid-explained mode preserves deterministic Move 3 & Move 4
    const failView = buildProjectedSession({ failingCheck: true });
    const hybridBrief = composeCanvasBrief(failView, {
      explanation: {
        basedOnSeq: 10,
        model: 'claude-sonnet-4-6',
        at: '2026-11-01T16:04:00.000Z',
        what: {
          summary: 'In this session, the agent modularized the session canvas — adding lenses',
          currently: null,
        },
        why: { summary: 'Improve readability', lanes: [], chain: ['Step 1'] },
        how: { summary: 'Extracted lens components', root: 'SessionCanvas', steps: ['Step 1'] },
        approachChange: {
          from: 'Single rigid table',
          fromSteps: ['Table A', 'Table B'],
          to: 'Adaptive multi-lens canvas',
          toSteps: ['Lens A', 'Lens B'],
          why: 'Support verbal and spatial cognitive styles',
        },
      },
    });
    expect(hybridBrief.archetype).toBe('failing-or-unverified-edit');
    expect(hybridBrief.mode).toBe('hybrid-explained');
    expect(hybridBrief.moves[0]?.epistemic).toBe('explained');
    expect(hybridBrief.moves[0]?.plainText).not.toContain('\u2014');
    expect(hybridBrief.moves[0]?.plainText).toContain(
      'Modularized the session canvas: adding lenses across SessionCanvas.tsx (+84 -12)',
    );
    // Move 3 (Verification) and Move 4 (Next Focus) stay strictly observed/deterministic
    const verMove = hybridBrief.moves.find((m) => m.kind === 'epistemic-verification');
    const focusMove = hybridBrief.moves.find((m) => m.kind === 'next-focus');
    expect(verMove?.epistemic).toBe('observed');
    expect(verMove?.plainText).toContain('1 of 7 tests failed (vitest)');
    expect(focusMove?.epistemic).toBe('observed');
    expect(focusMove?.plainText).toContain('Next focus: inspect 1 of 7 tests failed (vitest)');

    // 4. Read-only exploration & 5. Active mid-flight
    const roState = createInitialState({
      sessionId: 'claude-code:ro',
      provider: 'claude-code',
      providerSessionId: 'ro',
    });
    const rb = new EventBuilder('claude-code:ro', '2026-11-01T18:00:00.000Z');
    for (const ev of [
      rb.sessionStarted('/repo/salidium', 'claude-sonnet-4-6'),
      rb.turnStarted('Inspect project map schema'),
      ...rb.command('cmd-1', 'git status', 'On branch main', { exitCode: 0 }),
    ]) {
      applyEvent(roState, ev);
    }
    const activeView = projectSession(roState, Date.parse('2026-11-01T18:00:05.000Z'));
    const activeBrief = composeCanvasBrief(activeView);
    expect(activeBrief.archetype).toBe('active-mid-flight');
    expect(activeBrief.moves[0]?.plainText).toContain('Active on Turn 1');

    applyEvent(roState, rb.turnEnded());
    const roView = projectSession(roState, Date.parse('2026-11-01T18:01:00.000Z'));
    const roBrief = composeCanvasBrief(roView);
    expect(roBrief.archetype).toBe('read-only-exploration');
    expect(roBrief.moves[0]?.plainText).toContain('Read-only investigation across 1 turn');

    expect(sanitizeBriefProse('In this session, the agent updated A — and B')).toBe(
      'Updated A: and B.',
    );
  });

  it('says what a failing or missing check means in sentences a person would say', () => {
    const verification = (
      fill: (b: EventBuilder) => ReadonlyArray<Parameters<typeof applyEvent>[1]>,
    ) => {
      const sessionId = 'claude-code:check-sentence';
      const state = createInitialState({
        sessionId,
        provider: 'claude-code',
        providerSessionId: 'check-sentence',
      });
      const b = new EventBuilder(sessionId, '2026-11-01T16:00:00.000Z');
      for (const ev of [
        b.sessionStarted('/repo', 'claude-sonnet-4-6'),
        b.turnStarted('Change the totals'),
        ...fill(b),
        b.turnEnded(),
      ]) {
        applyEvent(state, ev);
      }
      const brief = composeCanvasBrief(
        projectSession(state, Date.parse('2026-11-01T16:05:00.000Z')),
      );
      return brief.moves.find((m) => m.kind === 'epistemic-verification')?.plainText;
    };
    const one = (b: EventBuilder) => b.edit('e1', '/repo/src/a.ts', 3, 1);
    const two = (b: EventBuilder) => [...one(b), ...b.edit('e2', '/repo/src/b.ts', 2, 0)];
    const three = (b: EventBuilder) => [...two(b), ...b.edit('e3', '/repo/src/c.ts', 1, 0)];
    const passed = (b: EventBuilder, id: string, exitCode: number) =>
      b.command(id, 'npx vitest run', 'Tests  7 passed (7)', { exitCode });

    expect(verification((b) => [...one(b), ...passed(b, 'c1', 1)])).toBe(
      'Tests passed but command failed (vitest). The edited file has no recorded passing check that covers its last edit.',
    );
    expect(verification((b) => [...two(b), ...passed(b, 'c1', 1)])).toBe(
      'Tests passed but command failed (vitest). 2 of 2 edited files have no recorded passing check that covers their last edit.',
    );
    expect(
      verification((b) => [
        ...one(b),
        ...passed(b, 'c1', 0),
        ...b.edit('e2', '/repo/src/b.ts', 2, 0),
        ...b.command('c2', 'npx tsc --noEmit', 'src/b.ts(1,1): error TS2322: No.', { exitCode: 2 }),
      ]),
    ).toMatch(
      /^Typecheck failed \(tsc\).*\. 1 of 2 edited files has no recorded passing check that covers its last edit\.$/,
    );

    // The words name what the record holds, and call nobody's claim baseless.
    expect(
      verification((b) => [
        ...one(b),
        ...b.command('c1', 'npx vitest run', 'Tests  1 failed (1)', { exitCode: 1 }),
        b.turnEnded('Done. All tests pass.'),
      ]),
    ).toMatch(/^1 of 1 tests failed.*; agent reports tests passing, but [^()]+\.$/);

    expect(verification(one)).toBe(
      'No test, build or typecheck run was observed in this session, so no recorded check covers a.ts.',
    );
    expect(verification((b) => [...one(b), b.turnEnded('Done. All tests pass.')])).toMatch(
      /, so no recorded check covers a\.ts, although the agent reported checks passing\.$/,
    );
    expect(verification(two)).toMatch(
      /, so no recorded check covers [ab]\.ts and 1 other edited file\.$/,
    );
    expect(verification(three)).toMatch(
      /, so no recorded check covers [abc]\.ts and 2 other edited files\.$/,
    );
  });

  it('computes epistemic delta states (invalidated, newly-proven, regressed) and multi-path rollup focusPaths', () => {
    const sessionId = 'claude-code:delta-test';
    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'delta-test',
    });
    const b = new EventBuilder(sessionId, '2026-11-01T19:00:00.000Z');
    // Turn 1: Edit A, B, C and run passing tests
    for (const ev of [
      b.sessionStarted('/repo/salidium', 'claude-sonnet-4-6'),
      b.turnStarted('Initial implementation'),
      ...b.edit('e1', '/repo/salidium/packages/ui/src/A.tsx', 20, 4),
      ...b.edit('e2', '/repo/salidium/packages/ui/src/B.tsx', 15, 2),
      ...b.edit('e3', '/repo/salidium/packages/ui/src/C.tsx', 12, 1),
      ...b.edit('e4', '/repo/salidium/packages/ui/src/D.tsx', 8, 0),
      ...b.command('c-pass', 'pnpm test', 'Test Files 1 passed (1)\nTests 10 passed (10)', {
        exitCode: 0,
      }),
      b.turnEnded(),
      // Turn 2: Re-edit A without running tests afterward (invalidating prior verification ✓ → ?)
      b.turnStarted('Follow-up tweak to A'),
      ...b.edit('e5', '/repo/salidium/packages/ui/src/A.tsx', 6, 1),
      b.turnEnded(),
    ]) {
      applyEvent(state, ev);
    }

    const view = projectSession(state, Date.parse('2026-11-01T19:05:00.000Z'));
    const fileA = view.changes.files.find((f) => f.path.endsWith('A.tsx'));
    const fileB = view.changes.files.find((f) => f.path.endsWith('B.tsx'));
    expect(fileA?.verifiedAfter).toBe(false);
    expect(fileA?.verificationLevel).toBe('none');
    expect(fileB?.verifiedAfter).toBe(true);
    expect(fileB?.verificationLevel).toBe('test');

    // Delta since last passing check: A is invalidated (✓ → ?), B/C/D are unchanged
    const sincePassDelta = computeSessionDelta(view, { kind: 'since-last-pass' });
    expect(sincePassDelta.counts.invalidated).toBe(1);
    expect(sincePassDelta.counts.unchanged).toBe(3);
    expect(sincePassDelta.driftByPath['/repo/salidium/packages/ui/src/A.tsx']).toBe('invalidated');

    // Delta for Turn 1: B, C, D are newly-proven (? → ✓), A is invalidated by later edit
    const turn1Delta = computeSessionDelta(view, { kind: 'turn', turnIndex: 0 });
    expect(turn1Delta.counts.newlyProven).toBe(3);

    // Brief with delta attaches deltaStatus to A's token and focusPaths to rollup token
    const brief = composeCanvasBrief(view, { delta: sincePassDelta });
    const move0Tokens = brief.moves[0]?.segments.filter((s) => s.kind === 'token') ?? [];
    const tokenA = move0Tokens.find((t) => t.kind === 'token' && t.label === 'A.tsx');
    const rollupToken = move0Tokens.find(
      (t) => t.kind === 'token' && t.tokenKind === 'file-rollup',
    );
    expect(tokenA?.kind === 'token' ? tokenA.deltaStatus : undefined).toBe('invalidated');
    expect(rollupToken?.kind === 'token' ? rollupToken.focusPaths?.length : 0).toBe(2);

    // Smart auto-lens routing
    expect(resolveAutoCanvasLens(view, undefined)).toBe('system');
  });

  it('parses natural-language View Algebra queries and compiles counterfactual Steering Briefs', () => {
    const view = buildProjectedSession({ failingCheck: true });
    const links = {
      repositories: [{ root: '/repo/salidium', status: 'mapped' as const }],
      files: [
        {
          path: '/repo/salidium/packages/ui/src/components/SessionCanvas.tsx',
          relativePath: 'packages/ui/src/components/SessionCanvas.tsx',
          status: 'linked' as const,
          neighbours: [
            {
              direction: 'imported-by' as const,
              edge: 'e:caller-1',
              nodeKind: 'file' as const,
              path: 'packages/ui/src/App.tsx',
              name: null,
              changed: false,
            },
          ],
        },
      ],
    };

    const query = parseCanvasViewQuery(
      'show unverified files and unedited callers in turn 1',
      view,
    );
    expect(query.onlyUnverified).toBe(true);
    expect(query.onlyWithUneditedCallers).toBe(true);
    expect(query.turnIndex).toBe(0);

    const evalResult = evaluateCanvasViewQuery(view, query, links);
    expect(evalResult.matchedFilePaths).toContain(
      '/repo/salidium/packages/ui/src/components/SessionCanvas.tsx',
    );
    expect(evalResult.matchedCallerPaths).toContain('packages/ui/src/App.tsx');
    expect(evalResult.summaryText).toContain('unverified files');
    expect(evalResult.summaryText).toContain('exposing unedited callers');

    const brief = compileSteeringBrief(
      view,
      [
        {
          id: 'steer-1',
          action: 'revert-edit',
          targetPath: '/repo/salidium/packages/ui/src/components/SessionCanvas.tsx',
          note: 'Keep SessionCanvas focused on layout orchestration',
          epistemic: 'planned',
        },
        {
          id: 'steer-2',
          action: 'reroute-via',
          targetPath: '/repo/salidium/packages/ui/src/components/SessionView.tsx',
          viaPath: 'packages/core/src/canvas/viewAlgebraAndSteering.ts',
          epistemic: 'planned',
        },
      ],
      { sessionId: 'sess-1', links },
    );

    expect(brief.epistemic).toBe('planned');
    expect(brief.directives).toHaveLength(2);
    expect(brief.decoupledCallers).toContain('packages/ui/src/App.tsx');
    expect(brief.markdown).toContain('## Salidium: what is open and what to do next (sess-1)');
    expect(brief.markdown).toContain(
      'Revert direct edits to `/repo/salidium/packages/ui/src/components/SessionCanvas.tsx`',
    );
    expect(brief.markdown).toContain(
      'Reroute `/repo/salidium/packages/ui/src/components/SessionView.tsx` changes through `packages/core/src/canvas/viewAlgebraAndSteering.ts`',
    );

    const parsedReroute = parseSteeringCommand(
      'reroute SessionView.tsx via packages/core/src/canvas/viewAlgebraAndSteering.ts because decouple view layer',
      view,
      links,
    );
    expect(parsedReroute).toEqual({
      id: 'steer:reroute-via:/repo/salidium/packages/ui/src/components/SessionView.tsx',
      action: 'reroute-via',
      targetPath: '/repo/salidium/packages/ui/src/components/SessionView.tsx',
      viaPath: 'packages/core/src/canvas/viewAlgebraAndSteering.ts',
      note: 'decouple view layer',
      epistemic: 'planned',
    });

    const parsedDecouple = parseSteeringCommand('decouple App.tsx', view, links);
    expect(parsedDecouple?.action).toBe('decouple-caller');
    expect(parsedDecouple?.targetPath).toBe('packages/ui/src/App.tsx');
  });

  it('derives Palate check_design and Noru Flow visual capture MCP verification receipts and tracks worktree lanes', () => {
    // 1. Direct deriveMcpVerification for Palate check_design (pass & fail)
    const palatePass = deriveMcpVerification(
      {
        id: 'mcp-palate-1',
        kind: { type: 'mcp', server: 'palate', tool: 'check_design' },
        status: 'completed',
        startedAt: '2026-11-01T20:00:00.000Z',
        endedAt: '2026-11-01T20:00:01.000Z',
        resultSummary: '{"passed": true, "violations": 0}',
      },
      12,
      ['packages/ui/src/App.tsx'],
    );
    expect(palatePass?.method).toBe('design');
    expect(palatePass?.passed).toBe(true);
    expect(palatePass?.exitCode).toBeUndefined();
    expect(palatePass?.command).toBe('palate:check_design');
    expect(palatePass?.targets).toEqual(['packages/ui/src/App.tsx']);

    const palateFail = deriveMcpVerification(
      {
        id: 'mcp-palate-2',
        kind: { type: 'mcp', server: 'palate', tool: 'check_design' },
        status: 'completed',
        startedAt: '2026-11-01T20:00:02.000Z',
        endedAt: '2026-11-01T20:00:03.000Z',
        resultSummary: 'Found 2 design token violations ("passed": false)',
      },
      13,
      ['packages/ui/src/App.tsx'],
    );
    expect(palateFail?.method).toBe('design');
    expect(palateFail?.passed).toBe(false);
    expect(palateFail?.exitCode).toBeUndefined();

    // 2. Noru Flow visual observation receipts & extractNoruCaptureMetadata
    const noruActivity = {
      id: 'mcp-noru-1',
      kind: { type: 'mcp', server: 'noru-flow', tool: 'get_latest_capture' },
      status: 'completed' as const,
      startedAt: '2026-11-01T20:01:00.000Z',
      endedAt: '2026-11-01T20:01:01.000Z',
      resultSummary:
        'capture_01J9XYZ88A | frontmost_window | 1440x900 | Salidium SessionCanvas header rendered cleanly',
    };
    const meta = extractNoruCaptureMetadata(noruActivity);
    expect(meta).toEqual({
      captureId: 'capture_01J9XYZ88A',
      target: 'frontmost_window',
      dimensions: '1440x900',
      ocrSummary: 'Salidium SessionCanvas header rendered cleanly',
      ocrOrAxSummary: 'Salidium SessionCanvas header rendered cleanly',
    });

    // A screenshot is a look at the screen, so it is no check and gets no result.
    expect(deriveMcpVerification(noruActivity, 14, ['packages/ui/src/App.tsx'])).toBeUndefined();

    // 3. Full reducer flow with MCP check_design + worktree lane tracking on file.located
    const sessionId = 'claude-code:palate-worktree';
    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'palate-worktree',
    });
    const b = new EventBuilder(sessionId, '2026-11-01T20:10:00.000Z');
    for (const ev of [
      b.raw({
        id: 'session:start',
        kind: 'session.started',
        cwd: '/repo/.worktrees/lane-ui',
        model: 'claude-sonnet-4-6',
        gitBranch: 'feat/lane-ui',
      }),
      b.turnStarted('Update UI and verify with Palate'),
      ...b.edit('edit-ui', '/repo/.worktrees/lane-ui/packages/ui/src/App.tsx', 18, 4),
      b.raw({
        id: 'loc-1',
        kind: 'file.located',
        files: [
          {
            path: '/repo/.worktrees/lane-ui/packages/ui/src/App.tsx',
            repository: {
              root: '/repo/.worktrees/lane-ui',
              path: 'packages/ui/src/App.tsx',
              mainRoot: '/repo',
            },
          },
        ],
      }),
      b.toolCalled(
        'mcp-call-1',
        'mcp__palate__check_design',
        {
          kind: 'mcp',
          server: 'palate',
          tool: 'check_design',
        },
        'Palate check_design',
      ),
      b.toolCompleted('mcp-call-1', 'mcp__palate__check_design', {
        kind: 'generic',
        excerpt: '{"passed": true, "violations": 0}',
      }),
      b.turnEnded(),
    ]) {
      applyEvent(state, ev);
    }

    expect(state.worktree).toEqual({
      root: '/repo/.worktrees/lane-ui',
      mainRoot: '/repo',
      name: 'lane-ui',
      branch: 'feat/lane-ui',
    });

    const summary = summarizeSession(state);
    expect(summary.worktree?.name).toBe('lane-ui');
    expect(summary.worktree?.mainRoot).toBe('/repo');

    const projected = projectSession(state, Date.parse('2026-11-01T20:15:00.000Z'));
    expect(projected.verified.byMethod?.design?.status).toBe('passed');
    expect(projected.verified.byMethod?.design?.command).toBe('palate:check_design');

    const brief = composeCanvasBrief(projected);
    const designEntry = brief.move3Verification?.methods.find((m) => m.method === 'design');
    expect(designEntry?.status).toBe('verified');
    expect(designEntry?.command).toBe('palate:check_design');

    const delta = computeSessionDelta(projected, { kind: 'turn', turnIndex: 0 });
    expect(
      delta.verificationTransitions.some((t) => t.method === 'design' && t.transition === '? -> ✓'),
    ).toBe(true);
  });

  it('evaluates View Algebra structured filter tokens and propagates matches to modules and claims', () => {
    const view = buildProjectedSession({ failingCheck: false });
    const brief = composeCanvasBrief(view);
    // Construct a rich spec with verified, unverified, and failed files across modules & claims
    const spec = {
      ...brief,
      move1Intent: {
        claims: [
          {
            id: 'claim-a',
            text: 'Updated SessionCanvas layout',
            citedFiles: ['packages/ui/src/SessionCanvas.tsx'],
          },
          {
            id: 'claim-b',
            text: 'Verified core reducer',
            citedFiles: ['packages/core/src/reducer.ts'],
          },
          {
            id: 'claim-c',
            text: 'Modified daemon route',
            citedFiles: ['packages/daemon/src/routes.ts'],
          },
        ],
      },
      move2Footprint: {
        editedFiles: [
          {
            path: 'packages/ui/src/SessionCanvas.tsx',
            status: 'unverified' as const,
            module: 'packages/ui',
          },
          {
            path: 'packages/core/src/reducer.ts',
            status: 'verified' as const,
            module: 'packages/core',
          },
          {
            path: 'packages/daemon/src/routes.ts',
            status: 'failed' as const,
            module: 'packages/daemon',
          },
        ],
        modules: [
          { id: 'packages/ui', name: 'packages/ui', files: ['packages/ui/src/SessionCanvas.tsx'] },
          { id: 'packages/core', name: 'packages/core', files: ['packages/core/src/reducer.ts'] },
          {
            id: 'packages/daemon',
            name: 'packages/daemon',
            files: ['packages/daemon/src/routes.ts'],
          },
        ],
        blastRadius: {
          unverifiedDependents: 2,
          untouchedCallers: ['packages/cli/src/main.ts'],
        },
      },
      move3Verification: {
        methods: [
          { method: 'test' as const, status: 'failed' as const, outcome: 'fail' as const },
          { method: 'design' as const, status: 'stale' as const, stale: true },
        ],
        invalidatedCount: 1,
      },
    };

    const unverifiedMatch = evaluateViewQuery(spec, 'status:unverified');
    expect(unverifiedMatch.matchedFiles).toEqual([
      'packages/ui/src/SessionCanvas.tsx',
      'packages/daemon/src/routes.ts',
    ]);
    expect(unverifiedMatch.matchedModules).toEqual(['packages/ui', 'packages/daemon']);
    expect(unverifiedMatch.matchedClaims).toEqual(['claim-a', 'claim-c']);

    const verifiedMatch = evaluateViewQuery(spec, 'STATUS:VERIFIED');
    expect(verifiedMatch.matchedFiles).toEqual(['packages/core/src/reducer.ts']);
    expect(verifiedMatch.matchedModules).toEqual(['packages/core']);
    expect(verifiedMatch.matchedClaims).toEqual(['claim-b']);

    const failedMatch = evaluateViewQuery(spec, 'status:failed');
    expect(failedMatch.matchedFiles).toEqual(['packages/daemon/src/routes.ts']);
    expect(failedMatch.matchedModules).toEqual(['packages/daemon']);
    expect(failedMatch.matchedClaims).toEqual(['claim-c']);

    const invalidatedMatch = evaluateViewQuery(spec, 'drift:invalidated');
    expect(invalidatedMatch.matchedFiles).toEqual(['packages/ui/src/SessionCanvas.tsx']);
    expect(invalidatedMatch.matchedModules).toEqual(['packages/ui']);
    expect(invalidatedMatch.matchedClaims).toEqual(['claim-a']);

    const regressedMatch = evaluateViewQuery(spec, 'drift:regressed');
    expect(regressedMatch.matchedFiles).toEqual(['packages/daemon/src/routes.ts']);
    expect(regressedMatch.matchedVerifications).toContain('test');

    const blastMatch = evaluateViewQuery(spec, 'drift:blast-expanded');
    expect(blastMatch.matchedFiles).toHaveLength(3);
    expect(blastMatch.matchedCallers).toContain('packages/cli/src/main.ts');
  });
});
