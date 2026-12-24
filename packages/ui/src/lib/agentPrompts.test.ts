import type { SessionView } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import {
  buildAskFollowUpPrompt,
  buildFixIssuesPrompt,
  buildSessionHandoffPrompt,
  buildSessionMarkdownSummary,
  buildSetupAgentPrompt,
  hasSessionOpenIssues,
} from './agentPrompts.ts';

function makeView(overrides?: Partial<SessionView>): SessionView {
  return {
    strip: {
      status: 'idle',
      statusSince: '2026-12-20T12:00:00.000Z',
      changed: 2,
      reviewOpen: 1,
      remaining: 0,
      waiting: undefined,
    },
    verdict: {
      tone: 'warn',
      headline: '1 of 2 files unchecked',
      because: 'Edited after the last passing test run',
      epistemic: 'observed',
    },
    changes: {
      files: [
        {
          path: '/repo/src/app.ts',
          linesAdded: 14,
          linesRemoved: 3,
          verifiedAfter: true,
          verifiedBy: 'vitest',
          touches: 1,
        },
        {
          path: '/repo/src/router.ts',
          linesAdded: 22,
          linesRemoved: 5,
          verifiedAfter: false,
          touches: 2,
        },
        {
          path: '/private/tmp/claude-501/scratch.sh',
          linesAdded: 8,
          linesRemoved: 0,
          verifiedAfter: false,
          touches: 1,
        },
      ],
    },
    verified: {
      runs: [
        {
          id: 'v1',
          at: '2026-12-20T12:05:00.000Z',
          method: 'test',
          label: 'vitest run',
          outcome: 'pass',
          epistemic: 'observed',
          counts: { passed: 12, total: 12 },
        },
      ],
    },
    review: {
      groups: [
        {
          rule: 'changes-unverified',
          label: 'Edited after last check',
          severity: 'warn',
          occurrences: 1,
          items: [
            {
              id: 'r1',
              rule: 'changes-unverified',
              severity: 'warn',
              summary: 'Edited after last check: src/router.ts',
              instance: 'src/router.ts',
              refs: ['ev-1'],
            },
          ],
        },
      ],
    },
    left: { items: [] },
    explained: {
      what: {
        summary: 'Refactored route matching and updated app bootstrap.',
        currently: null,
      },
      why: [],
      how: [],
    },
    ...overrides,
  } as unknown as SessionView;
}

describe('agentPrompts', () => {
  it('filters scratch noise paths from handoff prompts and includes verified/unverified status', () => {
    const prompt = buildSessionHandoffPrompt({
      sessionId: 'claude-code:s1',
      title: 'Fix routing fallback',
      cwd: '/repo',
      gitBranch: 'main',
      view: makeView(),
    });
    expect(prompt).toContain('Fix routing fallback');
    expect(prompt).toContain('`src/app.ts` (+14 -3, verified)');
    expect(prompt).toContain('`src/router.ts` (+22 -5, unverified)');
    expect(prompt).not.toContain('/private/tmp/claude-501/scratch.sh');
    expect(prompt).toContain('Open warnings (1)');
    expect(prompt).not.toContain('—');
    expect(prompt).not.toContain('–');
  });

  it('builds a focused fix prompt targeting only unverified files, failures, and warnings', () => {
    const view = makeView();
    expect(hasSessionOpenIssues(view)).toBe(true);
    const fix = buildFixIssuesPrompt({
      sessionId: 'claude-code:s1',
      title: 'Fix routing fallback',
      cwd: '/repo',
      gitBranch: 'main',
      view,
    });
    expect(fix).toContain('Unverified edited files (1)');
    expect(fix).toContain('`src/router.ts`');
    expect(fix).not.toContain('`src/app.ts`');
    expect(fix).not.toContain('/private/tmp/');
    expect(fix).toContain('Edited after last check');
  });

  it('lists what still fails first, then the newest checks, and says how many more ran', () => {
    // Nine failures with a pass between them, the newest first as in every view.
    const runs = Array.from({ length: 10 }, (_, index) => ({
      ...makeView().verified.runs[0],
      callId: `run-${index}`,
      at: `2026-12-20T12:0${9 - index}:00.000Z`,
      command: 'npx vitest run',
      outcome: index === 4 ? 'pass' : 'fail',
      label: index === 4 ? 'the pass' : `failure ${index}`,
    }));
    const lint = { ...runs[9], method: 'lint', command: 'npm run lint', label: 'the lint' };
    const listed = (rows: unknown[]) => {
      const view = makeView({ verified: { runs: rows } as unknown as SessionView['verified'] });
      const [handoff, summary] = [buildSessionHandoffPrompt, buildSessionMarkdownSummary].map(
        (build) =>
          build({ sessionId: 'sess-1', view, cwd: '/repo' })
            .split('\n')
            .filter((line) => /^- (failure \d|the |\.\.\.and)/.test(line))
            .map((line) => line.replace(/^- |:.*$/g, '')),
      );
      expect(summary).toEqual(handoff);
      return handoff;
    };
    const newest = ['failure 0', 'failure 1', 'failure 2', 'failure 3', 'the pass', 'failure 5'];
    expect(listed(runs)).toEqual([...newest, 'failure 6', 'failure 7', '...and 2 more checks']);
    // Old, but no pass has answered it.
    expect(listed([...runs, lint])).toEqual([
      'failure 0',
      'the lint',
      ...newest.slice(1),
      'failure 6',
      '...and 3 more checks',
    ]);
    expect(listed(runs.slice(4))).toHaveLength(6);
  });

  it('builds clean Markdown summaries without em or en dashes', () => {
    const md = buildSessionMarkdownSummary({
      sessionId: 'claude-code:s1',
      title: 'Fix routing fallback',
      cwd: '/repo',
      view: makeView(),
    });
    expect(md).toContain('# Fix routing fallback');
    expect(md).toContain('## Changed files (2)');
    expect(md).toContain('## Verification');
    expect(md).not.toContain('—');
    expect(md).not.toContain('–');
  });

  it('names the files of a clone in a temporary directory when the session worked there', () => {
    const base = makeView();
    const view = makeView({
      changes: {
        ...base.changes,
        files: base.changes.files
          .slice(0, 1)
          .map((f) => ({ ...f, path: '/private/tmp/fix/src/router.ts', verifiedAfter: false })),
      },
    });
    const input = { sessionId: 'claude-code:s1', title: 'Fix', cwd: '/tmp/fix', view };
    for (const build of [
      buildSessionHandoffPrompt,
      buildFixIssuesPrompt,
      buildSessionMarkdownSummary,
    ])
      expect(build(input), build.name).toContain('src/router.ts');
    const quiet = {
      ...view,
      left: { ...view.left, items: [] },
      review: { ...view.review, items: [], groups: [] },
    };
    expect(hasSessionOpenIssues(quiet, null, '/tmp/fix')).toBe(true);
    expect(hasSessionOpenIssues(quiet, null, '/repo')).toBe(false);
  });

  it('gives commands that work after npx salidium', () => {
    for (const kind of [
      'repo-map-allow',
      'connect-gate',
      'setup-first-run',
      'service-install',
      'storage-cleanup',
      'explorer-restart',
    ] as const) {
      const commands = /```bash\n([\s\S]*?)```/.exec(buildSetupAgentPrompt(kind))?.[1]?.trim();
      for (const line of commands?.split('\n') ?? ['none'])
        expect(line, kind).toMatch(/^npx salidium [a-z]/);
    }
  });

  it('builds paste-ready setup and maintenance prompts', () => {
    const restart = buildSetupAgentPrompt('explorer-restart');
    expect(restart).toContain('npx salidium restart --no-open');
    const cleanup = buildSetupAgentPrompt('storage-cleanup', { storageSize: '14.00 GB' });
    expect(cleanup).toContain('14.00 GB');
    expect(cleanup).toContain('salidium storage compact');
    const allow = buildSetupAgentPrompt('repo-map-allow', {
      command: 'salidium map allow /Users/dev/app',
    });
    expect(allow).toContain('salidium map allow /Users/dev/app');
  });

  it('builds a grounded follow-up prompt from a Q&A inspection with cited records and no dashes', () => {
    const prompt = buildAskFollowUpPrompt({
      sessionId: 'claude-code:s1',
      title: 'Fix routing fallback',
      cwd: '/repo',
      gitBranch: 'feat/router',
      view: makeView(),
      question: 'Why is router.ts still unverified?',
      deterministicSummary: 'router.ts changed after the last passing check.',
      citations: [
        {
          kind: 'file',
          label: 'router.ts',
          detail: 'unchecked since last edit',
          path: '/repo/src/router.ts',
        },
      ],
      modelAnswer: 'router.ts was edited in Turn 2 after vitest finished.',
      suggestedFollowUp: 'Run pnpm vitest run covering src/router.ts and fix any failures.',
    });
    expect(prompt).toContain('## Question inspected');
    expect(prompt).toContain('Why is router.ts still unverified?');
    expect(prompt).toContain('`src/router.ts`');
    expect(prompt).toContain('## Synthesis context (generated from session evidence)');
    expect(prompt).toContain('Run pnpm vitest run covering src/router.ts and fix any failures.');
    expect(prompt).not.toContain('—');
    expect(prompt).not.toContain('–');
  });

  it('includes @salidium/engine structural findings in handoff, fix, and follow-up prompts', () => {
    const structural = {
      repoId: '0123456789abcdef',
      riskLevel: 'high' as const,
      couplingDelta: 0.4,
      edgesDelta: 1,
      cyclesDelta: 0,
      soundnessDelta: 2,
      soundnessRegressions: 1,
      invariantViolationsCount: 1,
      contractDiffsCount: 1,
      dataflowFindingsCount: 1,
      invariants: [
        {
          ruleId: 'ui-no-storage',
          severity: 'must' as const,
          message: 'UI must not import storage directly.',
          path: 'src/ui/panel.ts',
          line: 8,
        },
      ],
      contracts: [
        {
          change: 'removed' as const,
          kind: 'http',
          role: 'provide',
          key: 'GET /api/orders',
          path: 'src/orders.ts',
          line: 14,
        },
      ],
      soundness: [
        {
          kind: 'regression' as const,
          name: 'loadOrder',
          path: 'src/orders.ts',
          line: 18,
          beforeOpen: 0,
          afterOpen: 2,
        },
      ],
      dataflow: [
        {
          id: 'df-1',
          severity: 'high' as const,
          sourceKind: 'http-query',
          sinkKind: 'sql-query',
          detail: 'Raw query flows to SQL.',
          path: 'src/orders.ts',
          line: 25,
        },
      ],
      newCycles: [],
    };
    const handoff = buildSessionHandoffPrompt({
      sessionId: 'claude-code:s1',
      title: 'Update orders',
      cwd: '/repo',
      view: makeView(),
      structural,
    });
    expect(handoff).toContain('## Structural impact (high risk)');
    expect(handoff).toContain('ui-no-storage');
    expect(handoff).toContain('src/ui/panel.ts:8');
    expect(handoff).toContain('GET /api/orders');
    expect(handoff).toContain('http-query -> sql-query');
    expect(handoff).not.toContain('\u2014');

    const fix = buildFixIssuesPrompt({
      sessionId: 'claude-code:s1',
      title: 'Update orders',
      cwd: '/repo',
      view: makeView(),
      structural,
    });
    expect(fix).toContain('## Structural findings');
    expect(fix).toContain('src/orders.ts:18');
  });
});

describe('prompts about the local workspace', () => {
  it('never ask an agent for the access token', () => {
    for (const kind of ['connect-gate', 'explorer-restart'] as const)
      expect(buildSetupAgentPrompt(kind)).not.toMatch(/with token|#token/i);
  });
});
