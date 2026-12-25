import { describe, expect, it } from 'vitest';
import { TriadStatusSchema } from './operations.ts';
import {
  CanvasDeltaVerificationTransitionSchema,
  ClaimGroundingStatusSchema,
  CrossLaneOverlapSchema,
  DaemonInfoSchema,
  SessionFreshnessSchema,
  SessionGroundingSummarySchema,
  SessionLinesSchema,
  SessionListSchema,
  SessionSummarySchema,
  VerificationProjectionSchema,
  WorktreeLaneInfoSchema,
} from './wire.ts';

const summary = {
  id: 'claude-code:abc',
  provider: 'claude-code',
  providerSessionId: 'abc',
  cwd: '/repo',
  status: 'ended',
  latestSeq: 3,
  counts: {
    turns: 1,
    toolCalls: 0,
    filesChanged: 0,
    linesAdded: 0,
    linesRemoved: 0,
    reviewOpen: 0,
    remaining: 0,
  },
};

const list = { sessions: [summary], matched: 76, total: 740, query: 'sample-app' };

describe('SessionSummarySchema and the row of the new list', () => {
  const row = { v: 1, requests: 1, state: 'answered', known: 'nothing', more: 0 };

  it('passes a row on as it comes, also one of another version', () => {
    const later = { ...row, v: 2, state: 'something new', extra: [1] };
    for (const one of [row, later])
      expect(SessionSummarySchema.parse({ ...summary, row: one }).row).toEqual(one);
  });

  it('keeps a session whose row cannot be read, and one that has none', () => {
    for (const one of [null, 'x', 4, [], {}, { ...row, v: '1' }]) {
      const parsed = SessionSummarySchema.parse({ ...summary, row: one });
      expect(parsed.id).toBe(summary.id);
      expect(parsed.row).toBeUndefined();
    }
    expect(Object.keys(SessionSummarySchema.parse(summary))).not.toContain('row');
  });

  it('says when a session was put away and when its record cannot be read', () => {
    const away = '2026-12-24T12:30:00.000Z';
    expect(SessionSummarySchema.parse({ ...summary, away, unreadable: true })).toMatchObject({
      away,
      unreadable: true,
    });
    expect(SessionSummarySchema.safeParse({ ...summary, away: 'today' }).success).toBe(false);
  });
});

describe('SessionLinesSchema', () => {
  const lines = { version: '7f3a:12', total: 740, waiting: 3, ids: ['a', 'claude-code:abc'] };

  it('names all sessions of the list and carries only those that changed', () => {
    const parsed = SessionLinesSchema.parse({ ...lines, sessions: [{ ...summary, row: null }] });
    expect(parsed).toMatchObject(lines);
    expect(parsed.sessions.map(({ id }) => id)).toEqual(['claude-code:abc']);
    expect(SessionLinesSchema.parse({ ...lines, sessions: [] }).ids).toHaveLength(2);
  });

  it('refuses an answer that leaves out how many there are, or which', () => {
    for (const drop of ['version', 'total', 'waiting', 'ids'] as const) {
      const { [drop]: _gone, ...rest } = lines;
      expect(SessionLinesSchema.safeParse({ ...rest, sessions: [] }).success).toBe(false);
    }
  });
});

describe('SessionListSchema', () => {
  it('carries the rows, what matched, what was searched, and the query it answers', () => {
    const parsed = SessionListSchema.parse(list);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.matched).toBe(76);
    expect(parsed.total).toBe(740);
    expect(parsed.query).toBe('sample-app');
    expect(SessionSummarySchema.parse(parsed.sessions[0]).id).toBe('claude-code:abc');
  });

  it('accepts the shapes the panel actually has to render', () => {
    // Nothing matched: the rows are empty but the two counts are still facts about the store.
    expect(SessionListSchema.parse({ ...list, sessions: [], matched: 0 }).total).toBe(740);
    // The default view asks for the counts and no rows, so the query is the empty string.
    expect(
      SessionListSchema.parse({ sessions: [], matched: 740, total: 740, query: '' }).query,
    ).toBe('');
    // An empty store: every number is zero and none of them is missing.
    expect(SessionListSchema.parse({ sessions: [], matched: 0, total: 0, query: '' }).total).toBe(
      0,
    );
  });

  it('refuses counts that could not have been counted', () => {
    expect(() => SessionListSchema.parse({ ...list, matched: -1 })).toThrow();
    expect(() => SessionListSchema.parse({ ...list, total: 1.5 })).toThrow();
    expect(() => SessionListSchema.parse({ ...list, total: '740' })).toThrow();
  });

  it('refuses an envelope missing a field the panel would then have to invent', () => {
    for (const drop of ['sessions', 'matched', 'total', 'query'] as const) {
      const { [drop]: _gone, ...rest } = list;
      expect(() => SessionListSchema.parse(rest)).toThrow();
    }
  });

  it('validates worktree lane info, cross-lane overlaps, authRealm, design verification, and TriadStatus (including Noru Flow)', () => {
    const wt = WorktreeLaneInfoSchema.parse({
      root: '/repo/.worktrees/feat-auth',
      mainRoot: '/repo',
      name: 'feat-auth',
      branch: 'feat/auth',
    });
    expect(wt.name).toBe('feat-auth');

    const withWorktree = SessionSummarySchema.parse({
      ...summary,
      worktree: wt,
    });
    expect(withWorktree.worktree?.branch).toBe('feat/auth');

    const overlap = CrossLaneOverlapSchema.parse({
      sessionId: 'claude-code:other',
      sessionTitle: 'Refactor auth',
      worktreeRoot: '/repo/.worktrees/feat-auth',
      worktreeName: 'feat-auth',
      branch: 'feat/auth',
      sharedFiles: ['packages/core/src/auth.ts'],
      sharedDependents: ['packages/daemon/src/server.ts'],
    });
    expect(overlap.sharedFiles).toEqual(['packages/core/src/auth.ts']);

    const daemon = DaemonInfoSchema.parse({
      name: 'salidium',
      version: '0.8.0',
      pid: 1234,
      startedAt: '2026-11-01T10:00:00.000Z',
      home: '/Users/dev/.salidium',
      store: { sessions: 4, events: 100 },
      providers: [],
      authRealm: 'companion-readonly',
    });
    expect(daemon.authRealm).toBe('companion-readonly');

    const verProj = VerificationProjectionSchema.parse({
      byMethod: {
        test: { status: 'passed' },
        typecheck: { status: 'passed' },
        lint: { status: 'none' },
        build: { status: 'none' },
        design: { status: 'passed', command: 'palate:check_design' },
      },
    });
    expect(verProj.byMethod.design?.status).toBe('passed');

    const deltaTrans = CanvasDeltaVerificationTransitionSchema.parse({
      method: 'design',
      before: 'passed',
      after: 'unverified',
      transition: '✓ -> ?',
    });
    expect(deltaTrans.method).toBe('design');

    const triad = TriadStatusSchema.parse({
      checkedAt: '2026-11-01T10:00:00.000Z',
      seorak: {
        discovered: true,
        reachable: true,
        url: 'http://127.0.0.1:4319',
        activeSessions: 2,
        totalCostUsd: 1.42,
        rateLimitHeadroomPct: 84,
        lineSurvivalPct: 91,
      },
      palate: {
        discovered: true,
        mcpConfigured: true,
        designChecksCount: 3,
      },
      noru: {
        installed: true,
        discovered: true,
        detected: true,
        mcpConfigured: true,
        appPath: '/Applications/Noru Flow.app',
        configuredIn: ['claude-code'],
        visualCapturesCount: 5,
      },
    });
    expect(triad.noru?.visualCapturesCount).toBe(5);

    const sameTreeOverlap = CrossLaneOverlapSchema.parse({
      sessionId: 'claude-code:peer',
      sessionTitle: 'Concurrent edit',
      status: 'working',
      sameWorktree: true,
      sharedFiles: ['packages/core/src/state/reducer.ts'],
      sharedDependents: [],
    });
    expect(sameTreeOverlap.sameWorktree).toBe(true);
    expect(sameTreeOverlap.status).toBe('working');

    expect(ClaimGroundingStatusSchema.parse('announced-only')).toBe('announced-only');
    const grounding = SessionGroundingSummarySchema.parse({
      planItems: [
        {
          id: '1',
          text: 'Update src/foo.ts',
          status: 'completed',
          grounding: 'announced-only',
          epistemic: 'inferred',
          citedFiles: ['src/foo.ts'],
          matchedFiles: [],
          reason: 'Marked completed by agent, but named file was not modified',
          refs: [],
        },
      ],
      claims: [
        {
          id: 'claim:1',
          seq: 5,
          ts: '2026-11-01T10:00:00.000Z',
          kind: 'verification',
          text: 'All tests pass',
          grounding: 'superseded',
          epistemic: 'inferred',
          citedFiles: [],
          matchedFiles: [],
          supersededBySeq: 9,
          refs: ['call:c2'],
        },
      ],
      stalePlan: false,
      counts: {
        corroborated: 0,
        staticChecked: 0,
        implementedUnverified: 0,
        announcedOnly: 1,
        contradicted: 0,
        superseded: 1,
      },
    });
    expect(grounding.counts.announcedOnly).toBe(1);

    const freshness = SessionFreshnessSchema.parse({
      state: 'concurrent-collision',
      epistemic: 'observed',
      summary: '1 active peer modifying shared files in the same worktree',
      concurrentCollisions: [
        {
          sessionId: 'claude-code:peer',
          sameWorktree: true,
          sharedFiles: ['packages/core/src/state/reducer.ts'],
          sharedDependents: [],
        },
      ],
    });
    expect(freshness.state).toBe('concurrent-collision');
  });
});
