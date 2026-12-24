import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { CanvasLinksInput } from '../canvas/composeCanvasSpec.ts';
import { compileSteeringBrief } from '../canvas/viewAlgebraAndSteering.ts';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { RunState } from '../state/runState.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import {
  buildSessionEvidenceCatalog,
  buildSessionStarterQuestions,
  querySession,
} from './querySession.ts';
import { buildExplorerDeepLink, type SessionStructuralSummary } from './structuralSummary.ts';

function buildFixtureState(): { state: RunState; links: CanvasLinksInput } {
  const b = new EventBuilder('claude-code:query-fixture', '2026-12-20T10:00:00.000Z');
  const state = createInitialState({
    sessionId: 'claude-code:query-fixture',
    provider: 'claude-code',
    providerSessionId: 'query-fixture',
    cwd: '/repo/app',
  });

  const events: StoredEvent[] = [
    b.sessionStarted('/repo/app', 'claude-sonnet-4-6'),
    b.turnStarted('Fix auth token expiry and update router'),
    b.plan([
      { id: '1', text: 'Update src/auth.ts token expiry check', status: 'completed' },
      { id: '2', text: 'Update src/untouched.ts guard', status: 'completed' },
      { id: '3', text: 'Run full test suite', status: 'in_progress' },
    ]),
    ...b.edit('edit-auth', '/repo/app/src/auth.ts', 24, 6),
    ...b.command(
      'cmd-vitest-fail',
      'pnpm vitest run src/auth.test.ts',
      'FAIL src/auth.test.ts\nAssertionError: expected token to expire',
      {
        exitCode: 1,
      },
    ),
    b.turnEnded('Updated src/auth.ts to enforce strict expiry. All tests pass.'),
    b.turnStarted('Delegate schema audit and tweak router'),
    b.subagentStarted('sub-1', 'research', 'Audit router contracts'),
    b.subagentEnded('sub-1', 'Router delegates auth checks cleanly.'),
    ...b.edit('edit-router', '/repo/app/src/router.ts', 12, 2),
    ...b.command('cmd-cat-env', 'cat .env', '[contents suppressed: sensitive file]', {
      exitCode: 0,
    }),
    b.turnEnded('Touched src/router.ts for middleware ordering.'),
  ];
  for (const ev of events) {
    applyEvent(state, ev);
  }

  const links: CanvasLinksInput = {
    repositories: [],
    files: [
      {
        path: '/repo/app/src/auth.ts',
        relativePath: 'src/auth.ts',
        status: 'linked',
        neighbours: [
          {
            direction: 'imported-by',
            edge: 'ts-relative',
            nodeKind: 'file',
            path: '/repo/app/src/middleware.ts',
            name: null,
            changed: false,
            role: null,
          },
        ],
      },
    ],
  };

  return { state, links };
}

describe('deterministic session query engine (querySession)', () => {
  it('routes "why auth.ts" to file inquiry instead of hijacking to unverified verification', () => {
    const { state, links } = buildFixtureState();
    const view = projectSession(state, Date.parse('2026-12-20T10:10:00.000Z'));

    const res = querySession('why auth.ts', view, { links, cwd: state.cwd });
    expect(res.intent).toBe('file');
    expect(res.matchedFiles.map((f) => f.path)).toContain('/repo/app/src/auth.ts');
    expect(res.summary).toContain('auth.ts');
    expect(res.matchedCallers.map((c) => c.callerPath)).toContain('/repo/app/src/middleware.ts');
    expect(res.summary).not.toContain('—');
    expect(res.summary).not.toContain('–');
  });

  it('surfaces failure excerpts for failure questions and marks synthesis queries as partial', () => {
    const { state, links } = buildFixtureState();
    const view = projectSession(state, Date.parse('2026-12-20T10:10:00.000Z'));

    const res = querySession('Why did tests fail?', view, { links, cwd: state.cwd });
    expect(res.intent).toBe('failure');
    expect(res.tone).toBe('bad');
    expect(res.coverage).toBe('partial');
    expect(res.matchedRuns.length).toBeGreaterThan(0);
    expect(res.evidence.some((e) => e.kind === 'check' && Boolean(e.ref))).toBe(true);
  });

  it('answers blast-radius caller questions from ExecutionLinks', () => {
    const { state, links } = buildFixtureState();
    const view = projectSession(state, Date.parse('2026-12-20T10:10:00.000Z'));

    const res = querySession('Which unedited callers depend on auth.ts?', view, {
      links,
      cwd: state.cwd,
    });
    expect(res.intent).toBe('blast-radius');
    expect(res.matchedCallers).toHaveLength(1);
    expect(res.matchedCallers[0]?.callerPath).toBe('/repo/app/src/middleware.ts');
    expect(
      res.evidence.some((e) => e.kind === 'caller' && e.path === '/repo/app/src/middleware.ts'),
    ).toBe(true);
  });

  it('puts what the agent said beside the record, without a verdict', () => {
    const { state, links } = buildFixtureState();
    const view = projectSession(state, Date.parse('2026-12-20T10:10:00.000Z'));

    const asked = 'What did the agent say, and what was recorded?';
    for (const question of [asked, 'Which claims were contradicted?']) {
      const res = querySession(question, view, { links, cwd: state.cwd });
      expect(res.intent).toBe('grounding');
      expect(res.tone).toBe('neutral');
      expect(res.summary).toContain('can be put beside what was recorded');
      expect(res.evidence.length).toBeGreaterThan(0);
      expect(res.evidence.every((e) => e.kind === 'claim' && e.tone === 'neutral')).toBe(true);
      expect(JSON.stringify(res.evidence)).not.toMatch(/contradict|announced|unverifiable|proven/i);
    }
  });

  it('answers subagent and turn-specific queries deterministically', () => {
    const { state, links } = buildFixtureState();
    const view = projectSession(state, Date.parse('2026-12-20T10:10:00.000Z'));

    const subRes = querySession('What did delegated subagents do?', view, {
      links,
      cwd: state.cwd,
    });
    expect(subRes.intent).toBe('subagents');
    expect(
      subRes.evidence.some((e) => e.kind === 'subagent' && e.label.includes('Audit router')),
    ).toBe(true);

    const turnRes = querySession('What happened in Turn 2?', view, { links, cwd: state.cwd });
    expect(turnRes.intent).toBe('delta');
    expect(turnRes.matchedTurns[0]?.index).toBe(1);
    expect(turnRes.matchedFiles.map((f) => f.path)).toContain('/repo/app/src/router.ts');
  });

  it('generates contextual starter questions and builds a bounded redacted EvidenceCatalog', () => {
    const { state, links } = buildFixtureState();
    const view = projectSession(state, Date.parse('2026-12-20T10:10:00.000Z'));

    const starters = buildSessionStarterQuestions(view, { links });
    expect(starters.length).toBeGreaterThanOrEqual(3);
    expect(starters[0]?.tone).toBe('bad');

    const catalog = buildSessionEvidenceCatalog(state, view, 'Why did vitest fail on auth.ts?', {
      links,
      maxItems: 12,
    });
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.length).toBeLessThanOrEqual(12);
    expect(catalog[0]?.id).toBe('E1');
    // Sensitive credential-dump command (`cat .env`) is excluded structurally.
    expect(catalog.some((c) => c.label.includes('.env') || c.snippet.includes('cat .env'))).toBe(
      false,
    );
  });

  it('routes structural invariant, contract, dataflow, and soundness queries with validated Explorer deep links and feeds steering briefs', () => {
    const { state } = buildFixtureState();
    const view = projectSession(state, Date.parse('2026-12-20T10:15:00.000Z'));
    const structural: SessionStructuralSummary = {
      repoId: '0123456789abcdef',
      displayName: 'salidium',
      riskLevel: 'high',
      couplingDelta: 0.5,
      edgesDelta: 2,
      cyclesDelta: 1,
      soundnessDelta: 3,
      soundnessRegressions: 1,
      invariantViolationsCount: 1,
      contractDiffsCount: 1,
      dataflowFindingsCount: 1,
      invariants: [
        {
          ruleId: 'ui-no-storage',
          severity: 'must',
          message: 'UI layer must not import storage directly.',
          path: 'src/ui/panel.ts',
          line: 4,
        },
      ],
      contracts: [
        {
          change: 'removed',
          kind: 'http',
          role: 'provide',
          key: 'GET /api/v1/orders',
          path: 'src/routes/orders.ts',
          line: 22,
          crossRepoCount: 2,
        },
      ],
      soundness: [
        {
          kind: 'regression',
          name: 'handleOrder',
          path: 'src/handler.ts',
          line: 12,
          beforeOpen: 0,
          afterOpen: 3,
        },
      ],
      dataflow: [
        {
          id: 'df-1',
          severity: 'high',
          sourceKind: 'http-query',
          sinkKind: 'sql-query',
          detail: 'Unvalidated req.query.id reaches db.query.',
          path: 'src/db.ts',
          line: 19,
        },
      ],
      newCycles: [['packages/ui', 'packages/daemon']],
      affectedTests: [
        {
          path: 'src/handler.test.ts',
          confidence: 'proved',
          reason: 'Calls handleOrder directly',
        },
      ],
    };

    const res = querySession('Which rules or contracts are broken?', view, { structural });
    expect(res.intent).toBe('structural');
    expect(res.tone).toBe('bad');
    expect(res.summary).toContain('1 broken invariant');
    expect(res.summary).toContain('1 dataflow finding');
    expect(res.summary).toContain('1 soundness regression');
    expect(res.summary).toContain('1 contract diff');
    expect(res.evidence.some((e) => e.label.includes('ui-no-storage'))).toBe(true);
    expect(
      res.evidence.some(
        (e) =>
          e.explorerHref ===
          '#/explore?repoId=0123456789abcdef&tab=edits&path=src%2Fui%2Fpanel.ts&line=4',
      ),
    ).toBe(true);
    expect(
      res.evidence.some(
        (e) =>
          e.explorerHref ===
          '#/explore?repoId=0123456789abcdef&tab=health&path=src%2Fdb.ts&line=19',
      ),
    ).toBe(true);

    // Path traversal and invalid repo IDs must be stripped from deep links
    expect(
      buildExplorerDeepLink('not-hex!!', { tab: 'edits', path: '../../etc/passwd', line: -5 }),
    ).toBe('#/explore?tab=edits');
    expect(buildExplorerDeepLink(undefined, { path: 'app\\..\\..\\secret' })).toBe('#/explore');
    // Dots inside a name lead nowhere else.
    expect(buildExplorerDeepLink(undefined, { path: 'app/[...slug]/page.ts' })).toBe(
      '#/explore?path=app%2F%5B...slug%5D%2Fpage.ts',
    );

    // Starter questions promote structural findings
    const starters = buildSessionStarterQuestions(view, { structural });
    expect(starters.some((s) => s.label.includes('structural rules or contracts'))).toBe(true);

    // Evidence catalog includes structural items for Layer 2 synthesis
    const catalog = buildSessionEvidenceCatalog(state, view, 'What invariants broke?', {
      structural,
    });
    expect(catalog.some((item) => item.label === 'Invariant ui-no-storage')).toBe(true);
    expect(catalog.some((item) => item.label.includes('Dataflow http-query -> sql-query'))).toBe(
      true,
    );

    // Counterfactual Steering includes concrete structural directives and affected tests
    const brief = compileSteeringBrief(view, [], { sessionId: 'claude-code:s1', structural });
    expect(brief.markdown).toContain('[INVARIANT]');
    expect(brief.markdown).toContain('ui-no-storage');
    expect(brief.markdown).toContain('[SECURITY]');
    expect(brief.markdown).toContain('[SOUNDNESS]');
    expect(brief.markdown).toContain('[CONTRACT]');
    expect(brief.markdown).toContain('[CYCLE]');
    expect(brief.markdown).toContain('src/handler.test.ts');
  });
});
