import type { FileRow, SessionView } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import type { UiExecutionLinks } from '../api/client.ts';
import { summarizeVerificationTruth } from './sessionHygiene.ts';
import { answerSessionQuery, getSessionStarterQuestions } from './sessionQuery.ts';

function makeView(): { view: SessionView; repoFiles: FileRow[]; links: UiExecutionLinks } {
  const repoFiles: FileRow[] = [
    {
      path: '/repo/src/auth.ts',
      changeCount: 2,
      linesAdded: 24,
      linesRemoved: 5,
      kinds: ['update'],
      firstChangedAt: '2026-12-20T12:02:00.000Z',
      lastChangedAt: '2026-12-20T12:02:00.000Z',
      lastCallId: 'call-edit-auth',
      verifiedAfter: false,
      verificationLevel: 'none',
      turnIndexes: [0],
      reason: {
        text: 'Enforce token expiry check before session lookup.',
        epistemic: 'reported',
        refs: ['claim-1'],
      },
    },
  ];
  const view = {
    strip: {
      status: 'ended',
      turns: 1,
      filesChanged: 1,
      linesAdded: 24,
      linesRemoved: 5,
      commits: 0,
      reviewOpen: 1,
      remaining: 1,
    },
    verdict: {
      headline: '1 check failing',
      tone: 'fail',
      epistemic: 'observed',
      refs: ['call-vitest'],
    },
    report: { plan: [], files: [] },
    review: {
      glance: '1 warning',
      items: [],
      groups: [
        {
          rule: 'claim-without-evidence',
          label: 'Claimed tests passed without passing run',
          severity: 'high',
          occurrences: 1,
          createdAt: '2026-12-20T12:03:00.000Z',
          items: [
            {
              id: 'rev-1',
              rule: 'claim-without-evidence',
              severity: 'high',
              label: 'Claimed tests passed without passing run',
              summary: 'Agent claimed tests pass, but latest vitest failed',
              refs: ['call-vitest'],
              createdAt: '2026-12-20T12:03:00.000Z',
              epistemic: 'inferred',
              repeats: 1,
            },
          ],
        },
      ],
      resolvedCount: 0,
    },
    changes: {
      glance: '1 file',
      files: repoFiles,
      commands: [
        {
          callId: 'call-vitest',
          command: 'pnpm vitest run src/auth.test.ts',
          at: '2026-12-20T12:02:30.000Z',
          status: 'failed',
          exit: { code: 1, epistemic: 'observed' },
          isVerification: true,
          turnIndex: 0,
        },
      ],
      commits: [],
    },
    verified: {
      glance: '1 failed',
      runs: [
        {
          id: 'ver-1',
          callId: 'call-vitest',
          at: '2026-12-20T12:02:30.000Z',
          label: 'vitest run',
          method: 'test',
          outcome: 'fail',
          scope: 'partial',
          exit: { code: 1, epistemic: 'observed' },
          epistemic: 'observed',
          caveats: [],
          stale: false,
          command: 'pnpm vitest run src/auth.test.ts',
          failureExcerpt: 'AssertionError: expected expired token to throw 401',
        },
      ],
      summary: [],
      unverifiedFiles: ['/repo/src/auth.ts'],
      claims: [],
    },
    left: {
      items: [
        {
          id: 'left-1',
          text: 'Fix failing auth test',
          status: 'failing',
          epistemic: 'observed',
          source: 'verification',
          refs: ['call-vitest'],
        },
      ],
    },
    turns: [
      {
        id: 't1',
        index: 0,
        prompt: 'Enforce strict JWT expiry in auth.ts',
        headline: 'Updated auth.ts expiry check',
        startedAt: '2026-12-20T12:00:00.000Z',
        endedAt: '2026-12-20T12:03:00.000Z',
        outcome: 'completed',
        activityCount: 2,
        files: ['/repo/src/auth.ts'],
        linesAdded: 24,
        linesRemoved: 5,
        verifications: [],
        activities: [
          {
            callId: 'call-edit-auth',
            kind: 'fileEdit',
            title: 'Edit src/auth.ts',
            toolName: 'Edit',
            startedAt: '2026-12-20T12:01:00.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-1'],
          },
        ],
        claims: [],
      },
    ],
    subagents: [],
    grounding: {
      planItems: [],
      claims: [
        {
          id: 'claim-ver-1',
          seq: 4,
          ts: '2026-12-20T12:03:00.000Z',
          kind: 'verification',
          text: 'All tests pass.',
          grounding: 'unverifiable',
          epistemic: 'inferred',
          citedFiles: [],
          matchedFiles: [],
          reason: 'The last test run before this did not pass',
          refs: ['call-vitest'],
        },
      ],
      stalePlan: false,
      counts: {
        corroborated: 0,
        staticChecked: 0,
        implementedUnverified: 0,
        announcedOnly: 0,
        contradicted: 0,
        superseded: 0,
      },
    },
  } as unknown as SessionView;

  const links: UiExecutionLinks = {
    format: 'salidium.execution-links',
    version: 0,
    sessionId: 'claude-code:s1',
    repositories: [],
    files: [
      {
        path: '/repo/src/auth.ts',
        relativePath: 'src/auth.ts',
        status: 'linked',
        neighbours: [
          {
            direction: 'imported-by',
            edge: 'ts-relative',
            nodeKind: 'file',
            path: '/repo/src/middleware.ts',
            name: null,
            changed: false,
            role: null,
          },
        ],
      },
    ],
    modules: [],
  } as unknown as UiExecutionLinks;

  return { view, repoFiles, links };
}

describe('UI sessionQuery adapter', () => {
  it('answers file why-questions without hijacking to unverified and includes callers', () => {
    const { view, repoFiles, links } = makeView();
    const truth = summarizeVerificationTruth(view, repoFiles);
    const ans = answerSessionQuery('why did it change auth.ts?', view, repoFiles, truth, '/repo', {
      links,
    });
    expect(ans.intent).toBe('file');
    expect(ans.looksLikeQuestion).toBe(true);
    expect(ans.matchedFiles[0]?.name).toBe('auth.ts');
    expect(ans.matchedCallers).toHaveLength(1);
    expect(ans.detail).toContain('Enforce token expiry check');
    expect(ans.summary).not.toContain('—');
    expect(ans.summary).not.toContain('–');
  });

  it('produces contextual starter questions prioritizing failures, unverified files, callers, and what the agent said', () => {
    const { view, repoFiles, links } = makeView();
    const starters = getSessionStarterQuestions(view, repoFiles, links);
    expect(starters.length).toBe(4);
    expect(starters[0]?.label).toContain('fail');
    expect(starters.some((s) => s.label.includes('unverified'))).toBe(true);
    expect(starters.some((s) => s.label.includes('callers'))).toBe(true);
    expect(starters.some((s) => s.label.includes('What did the agent say'))).toBe(true);
  });
});
