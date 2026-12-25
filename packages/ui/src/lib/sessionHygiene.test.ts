import type { FileRow, SessionView } from '@salidium/core';
import type { SessionSummary } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import {
  cleanModelLabel,
  coveragePercent,
  effectiveSessionStatus,
  formatCompactAge,
  formatCompactCount,
  groupSidebarSessions,
  isEphemeralProjectName,
  isNoisePath,
  partitionFiles,
  peerSessionLabel,
  resolveSessionProject,
  resolveSessionTrust,
  resolveSidebarTitle,
  resolveWorkspaceDisplay,
  splitDisplayPath,
  summarizeVerificationTruth,
} from './sessionHygiene.ts';
import { answerSessionQuery } from './sessionQuery.ts';

function fileRow(path: string, verifiedAfter: boolean, verifiedBy?: string): FileRow {
  return {
    path,
    changeCount: 1,
    linesAdded: 10,
    linesRemoved: 2,
    kinds: ['update'],
    firstChangedAt: '2026-04-01T12:00:00.000Z',
    lastChangedAt: '2026-04-01T12:00:00.000Z',
    lastCallId: `call-${path}`,
    verifiedAfter,
    ...(verifiedBy ? { verifiedBy } : {}),
    turnIndexes: [1],
  };
}

function baseView(files: FileRow[], runs: SessionView['verified']['runs'] = []): SessionView {
  return {
    strip: {
      status: 'ended',
      turns: 1,
      filesChanged: files.length,
      linesAdded: files.reduce((s, f) => s + f.linesAdded, 0),
      linesRemoved: files.reduce((s, f) => s + f.linesRemoved, 0),
      commits: 0,
      reviewOpen: 0,
      remaining: 0,
    },
    verdict: {
      headline: 'Test',
      tone: 'neutral',
      epistemic: 'observed',
      refs: [],
    },
    report: {
      files: files.map((f) => ({ path: f.path, mark: '~' })),
      plan: [],
    },
    review: { glance: '', items: [], groups: [], resolvedCount: 0 },
    changes: { glance: '', files, commands: [], commits: [] },
    verified: {
      glance: '',
      runs,
      summary: runs.map((r) => ({ ...r, laterUnreadable: 0 })),
      unverifiedFiles: files.filter((f) => !f.verifiedAfter).map((f) => f.path),
      claims: [],
    },
    left: { glance: '', items: [] },
    grounding: {
      planItems: [],
      claims: [],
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
    turns: [],
    subagents: [],
    ingest: { warnings: 0, redactions: 0, compactions: 0 },
  };
}

describe('sessionHygiene', () => {
  it('says 100 percent only when every file is covered', () => {
    const of = (covered: number) => coveragePercent(baseView([]), covered, 400);
    expect([of(0), of(399), of(400)]).toEqual([0, 99, 100]);
  });

  it('filters <synthetic> and sentinel model placeholders', () => {
    expect(cleanModelLabel('<synthetic>')).toBeUndefined();
    expect(cleanModelLabel('synthetic')).toBeUndefined();
    expect(cleanModelLabel('<unknown>')).toBeUndefined();
    expect(cleanModelLabel('  ')).toBeUndefined();
    expect(cleanModelLabel('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5-20250929');
  });

  it('classifies scratch and agent memory paths as noise', () => {
    expect(isNoisePath('/private/tmp/claude-123/scratch.txt')).toBe(true);
    expect(isNoisePath('/tmp/test-output.json')).toBe(true);
    expect(isNoisePath('/Users/alice/.claude/projects/-Users-alice-app/memory/MEMORY.md')).toBe(
      true,
    );
    expect(isNoisePath('/Users/alice/.claude/plans/plan-1.md')).toBe(true);
    expect(isNoisePath('/Users/alice/dev/salidium/packages/ui/src/App.tsx')).toBe(false);
  });

  it('counts the files of a clone in a temporary directory as the work it is', () => {
    const files = ['/private/tmp/fix/src/a.ts', '/private/tmp/notes.md', '/repo/b.ts'].map((p) =>
      fileRow(p, false),
    );
    const repo = (root?: string) => partitionFiles(files, root).repoFiles.map((f) => f.path);
    expect(repo('/tmp/fix')).toEqual(['/private/tmp/fix/src/a.ts', '/repo/b.ts']);
    expect(repo('/repo')).toEqual(['/repo/b.ts']);
    // The temporary directory itself is no project, and neither is a name that only starts alike.
    expect(repo('/private/tmp')).toEqual(['/repo/b.ts']);
    expect(repo('/tmp/fi')).toEqual(['/repo/b.ts']);
    expect(isNoisePath('/tmp/fix/.claude/plans/x.md', '/tmp/fix')).toBe(true);
    expect(isNoisePath('/var/folders/k4/x1/T/fix/a.ts', '/var/folders/k4/x1/T/fix')).toBe(false);
    expect(isNoisePath('/var/folders/k4/x1/T/a.ts', '/var/folders/k4/x1/T')).toBe(true);
  });

  it('partitions repo files from noise files cleanly', () => {
    const files = [
      fileRow('/repo/src/index.ts', true),
      fileRow('/private/tmp/notes.md', false),
      fileRow('/Users/alice/.claude/projects/-repo/memory/feedback.md', false),
    ];
    const { repoFiles, noiseFiles } = partitionFiles(files);
    expect(repoFiles.map((f) => f.path)).toEqual(['/repo/src/index.ts']);
    expect(noiseFiles).toHaveLength(2);
  });

  it('resolves workspace display away from /private/tmp when repo files exist', () => {
    const res = resolveWorkspaceDisplay('/private/tmp/run-42', [
      { path: '/Users/alice/dev/salidium/packages/ui/src/App.tsx' },
      { path: '/Users/alice/dev/salidium/packages/ui/src/main.tsx' },
    ]);
    expect(res.isTemporary).toBe(false);
    expect(res.name).toBe('src');
    expect(res.shortFull).toBe('~/dev/salidium/packages/ui/src');

    const fallback = resolveWorkspaceDisplay('/private/tmp/run-42', []);
    expect(fallback.isTemporary).toBe(true);
    expect(fallback.name).toBe('Temporary workspace');
  });

  it('splits paths cleanly for two-line file rows', () => {
    const split = splitDisplayPath(
      '/Users/alice/dev/salidium/packages/ui/src/components/SessionView.tsx',
      '/Users/alice/dev/salidium',
    );
    expect(split.name).toBe('SessionView.tsx');
    expect(split.dir).toBe('packages/ui/src/components');
  });

  it('never claims checks passed after edits when repo files remain unverified', () => {
    const files = [fileRow('/repo/src/a.ts', true, 'vitest'), fileRow('/repo/src/b.ts', false)];
    const passRun: SessionView['verified']['runs'][number] = {
      id: 'v1',
      callId: 'c1',
      at: '2026-04-01T12:01:00.000Z',
      label: '10/10 tests passed',
      method: 'test',
      runner: 'vitest',
      outcome: 'pass',
      scope: 'full',
      exit: { code: 0, observation: 'explicit' },
      epistemic: 'observed',
      caveats: [],
      stale: true,
      command: 'pnpm test',
      turnIndex: 1,
    };
    const truth = summarizeVerificationTruth(baseView(files, [passRun]), files);
    expect(truth.kind).toBe('unverified-after-check');
    expect(truth.tone).toBe('warn');
    expect(truth.sentence).toContain('1 of 2 edited files changed after the last passing check');
    expect(truth.sentence).not.toContain('Checks ran and passed after the edits');
  });

  it('says what a command may have changed after the checks that passed', () => {
    const files = [fileRow('/repo/src/pay.ts', true, 'Tests passed')];
    const view = baseView(files);
    const all = 'Passing checks covered all 1 edited file after the last';
    expect(summarizeVerificationTruth(view, files).sentence).toBe(`${all} edit.`);
    view.verified.mayHaveChanged =
      'scripts/fix.sh ran after this check and may have changed files.';
    const later = 'scripts/fix.sh ran after the last passing check and may have changed files.';
    expect(summarizeVerificationTruth(view, files).sentence).toBe(`${all} recorded edit. ${later}`);
    const [first] = files;
    if (first) first.verificationLevel = 'static-check';
    expect(summarizeVerificationTruth(view, files)).toMatchObject({
      kind: 'static-only',
      sentence: expect.stringContaining(later),
    });
  });

  it('gives the reason of core for unchecked files, not a guess of its own', () => {
    const files = [fileRow('/repo/src/a.ts', false), fileRow('/repo/src/b.ts', false)];
    const typecheck = {
      id: 'v1',
      callId: 'c1',
      at: '2026-04-01T12:01:00.000Z',
      label: 'Typecheck result not known (tsc)',
      method: 'typecheck',
      outcome: 'unknown',
      scope: 'full',
    } as SessionView['verified']['runs'][number];
    const truthOf = (outcome: 'pass' | 'unknown', because: string, shown = files) => {
      const view = baseView(files, [{ ...typecheck, outcome }]);
      view.verified.uncoveredBecause = because;
      return summarizeVerificationTruth(view, shown);
    };

    const pipe = 'tsc printed no errors, and the pipe hid its exit code.';
    expect(truthOf('unknown', pipe)).toMatchObject({
      headline: '2 of 2 edited files unchecked',
      sentence: pipe,
    });
    const elsewhere = 'The last passing check ran in another folder (Typecheck passed (tsc)).';
    expect(truthOf('pass', elsewhere).sentence).toBe(elsewhere);
    // The page leaves scratch files out, so a sentence that counts them does not fit.
    const later = '2 files changed after the last passing check began (Typecheck passed (tsc)).';
    expect(truthOf('pass', later).sentence).toBe(later);
    expect(truthOf('pass', later, files.slice(1)).sentence).toBe(
      '1 of 1 edited file changed after the last passing check.',
    );
  });

  it('demotes stale working sessions older than 30 minutes to idle', () => {
    const now = Date.parse('2026-05-01T12:00:00.000Z');
    const makeSummary = (overrides: Partial<SessionSummary>): SessionSummary => ({
      id: 'claude-code:1',
      provider: 'claude-code',
      providerSessionId: '1',
      cwd: '/Users/alice/dev/acme-checkout',
      repoRoot: '/Users/alice/dev/acme-checkout',
      status: 'working',
      lastEventAt: '2026-04-01T12:00:00.000Z',
      latestSeq: 10,
      counts: {
        turns: 2,
        toolCalls: 4,
        filesChanged: 1,
        linesAdded: 10,
        linesRemoved: 2,
        reviewOpen: 2,
        remaining: 0,
      },
      ...overrides,
    });

    expect(effectiveSessionStatus(makeSummary({}), now)).toBe('idle');
    expect(
      effectiveSessionStatus(makeSummary({ lastEventAt: '2026-05-01T11:50:00.000Z' }), now),
    ).toBe('working');
  });

  it('resolves distinct sidebar titles for background worktree and raw-path read sessions', () => {
    const base: SessionSummary = {
      id: 'claude-code:bg-1',
      provider: 'claude-code',
      providerSessionId: 'bg-1',
      cwd: '/Users/alice/dev/acme-checkout/.claude/worktrees/lane-receipts',
      status: 'idle',
      latestSeq: 5,
      counts: {
        turns: 2,
        toolCalls: 3,
        filesChanged: 2,
        linesAdded: 4254,
        linesRemoved: 311,
        reviewOpen: 8,
        remaining: 0,
      },
    };

    const bg = resolveSidebarTitle({
      ...base,
      title: 'Background (from the main orchestrator lane)',
      worktree: {
        root: '/w/lane-receipts',
        mainRoot: '/w/acme-checkout',
        name: 'lane-receipts',
        branch: 'lane-receipts',
      },
    });
    expect(bg.title).toBe('lane-receipts');
    expect(bg.subtitle).toBe('background');
    expect(resolveSessionProject(base)).toBe('acme-checkout');

    const readPath = resolveSidebarTitle({
      ...base,
      title: 'Read /Users/alice/dev/checkout/packages/ui/src/App.tsx',
      worktree: {
        root: '/w/refunds',
        mainRoot: '/w/acme-checkout',
        name: 'refunds',
        branch: 'refunds',
      },
    });
    expect(readPath.title).toBe('Read App.tsx');
    expect(readPath.subtitle).toBe('refunds');

    const dedup = resolveSidebarTitle(
      { ...base, title: undefined, repoRoot: '/Users/alice/dev/acme-gallery' },
      false,
      { insideProjectGroup: true },
    );
    expect(dedup.title).toBe('Edited 2 files');
    const more = { ...base, counts: { ...base.counts, filesAtLeast: true as const } };
    const inside = { insideProjectGroup: true };
    expect(
      resolveSidebarTitle(
        { ...more, title: undefined, repoRoot: '/Users/alice/dev/acme-gallery' },
        false,
        inside,
      ).title,
    ).toBe('Edited at least 2 files');
    expect(resolveSidebarTitle({ ...more, title: '[image]' }, false, inside).title).toBe(
      'Image prompt · at least 2 files',
    );

    const imgTitle = resolveSidebarTitle({ ...base, title: '[image]' }, false, {
      insideProjectGroup: true,
    });
    expect(imgTitle.title).toBe('Image prompt · 2 files');
    expect(resolveSidebarTitle({ ...base, title: '[audio]' }, false, inside).title).toBe(
      'Audio prompt · 2 files',
    );

    const urlTitle = resolveSidebarTitle(
      { ...base, title: 'https://www.example.com/gallery/1234567' },
      false,
      { insideProjectGroup: true },
    );
    expect(urlTitle.title).toBe('Shared example.com link');

    expect(
      resolveSessionProject({
        ...base,
        repoRoot: '/Users/alice/dev/scratch-2026-05-01-0a1b2c',
        cwd: '/Users/alice/dev/scratch-2026-05-01-0a1b2c',
      }),
    ).toBe('Scratch & temp');

    expect(formatCompactCount(65555)).toBe('66k');
    expect(formatCompactCount(4254)).toBe('4.3k');
    expect(
      formatCompactAge('2026-05-01T11:55:00.000Z', Date.parse('2026-05-01T12:00:00.000Z')),
    ).toBe('5m');
  });

  it('keeps a real project whose name only starts like a temporary one', () => {
    for (const name of ['templates', 'temporal-worker', 'tempo', 'tmpfs-tools', 'toml'])
      expect(isEphemeralProjectName(name), name).toBe(false);
    for (const name of [
      'tmp',
      'temp',
      'tmp-1',
      'temp_build',
      'tmp.Xa81',
      'a',
      'scratch-2026-01-02',
    ])
      expect(isEphemeralProjectName(name), name).toBe(true);
  });

  it('names a session the report points at by its request, else by when it began', () => {
    const peer = { sessionId: 'claude-code:4f2a91c07de8' };
    const startedAt = '2026-12-21T12:03:00.000Z';
    expect(peerSessionLabel({ ...peer, sessionTitle: 'Fix tax' }, { title: 'Other' })).toBe(
      'Fix tax',
    );
    expect(peerSessionLabel(peer, { title: 'Add the tax to the total', startedAt })).toBe(
      'Add the tax to the total',
    );
    expect(peerSessionLabel(peer, { startedAt })).toMatch(/^Started .*21/);
    expect(peerSessionLabel(peer)).toBe('Session 4f2a91c0');
  });

  it('groups sessions by project with active sessions pinned first, or by recency', () => {
    const now = Date.parse('2026-05-01T12:00:00.000Z');
    const mk = (
      id: string,
      repo: string,
      lastEventAt: string,
      status: SessionSummary['status'] = 'idle',
      reviewOpen = 0,
    ): SessionSummary => ({
      id,
      provider: 'claude-code',
      providerSessionId: id,
      cwd: `/Users/alice/dev/${repo}`,
      repoRoot: `/Users/alice/dev/${repo}`,
      status,
      lastEventAt,
      latestSeq: 5,
      counts: {
        turns: 1,
        toolCalls: 1,
        filesChanged: 1,
        linesAdded: 10,
        linesRemoved: 2,
        reviewOpen,
        remaining: 0,
      },
    });

    const list = [
      mk('live', 'acme-gallery', '2026-05-01T11:58:00.000Z', 'working', 1),
      mk('recent-a', 'acme-checkout', '2026-05-01T08:00:00.000Z', 'idle', 3),
      mk('old-a', 'acme-checkout', '2026-03-20T08:00:00.000Z', 'working', 8),
      mk('week-b', 'salidium', '2026-04-28T08:00:00.000Z', 'ended', 0),
    ];

    const byProject = groupSidebarSessions(list, { mode: 'project', filter: 'all', now });
    expect(byProject.map((g) => g.title)).toEqual(['Active', 'acme-checkout', 'salidium']);
    expect(byProject[0]?.items.map((s) => s.id)).toEqual(['live']);
    expect(byProject[1]?.items.map((s) => s.id)).toEqual(['recent-a', 'old-a']);

    const byTime = groupSidebarSessions(list, { mode: 'recent', filter: 'all', now });
    expect(byTime.map((g) => g.title)).toEqual(['Active', 'Today', 'This week', 'Earlier']);
  });

  it('answers plain-language session queries directly from observed files and truth', () => {
    const files = [
      fileRow('/repo/src/verified.ts', true, 'vitest'),
      fileRow('/repo/src/App.tsx', false),
    ];
    const view = baseView(files);
    const truth = summarizeVerificationTruth(view, files);

    const whyAns = answerSessionQuery('why unverified', view, files, truth, '/repo');
    expect(whyAns.summary).toContain('No test or build run is recorded');
    expect(whyAns.matchedFiles.map((f) => f.name)).toEqual(['App.tsx']);

    const fileAns = answerSessionQuery('App.tsx', view, files, truth, '/repo');
    expect(fileAns.matchedFiles.map((f) => f.name)).toEqual(['App.tsx']);
  });

  it('resolves sidebar trust from SessionSummary.trust and falls back cleanly for legacy summaries', () => {
    const now = Date.parse('2026-05-01T12:00:00.000Z');
    const base: SessionSummary = {
      id: 'claude-code:t1',
      provider: 'claude-code',
      providerSessionId: 't1',
      cwd: '/repo',
      repoRoot: '/repo',
      status: 'idle',
      lastEventAt: '2026-05-01T11:00:00.000Z',
      latestSeq: 5,
      counts: {
        turns: 4,
        toolCalls: 6,
        filesChanged: 3,
        linesAdded: 20,
        linesRemoved: 5,
        reviewOpen: 7,
        remaining: 0,
      },
    };

    const withTrust = resolveSessionTrust(
      {
        ...base,
        trust: {
          state: 'unchecked',
          warningGroups: 2,
          highestSeverity: 'medium',
          topWarning: 'Recursive force delete',
          topWarningCount: 6,
        },
      },
      now,
    );
    expect(withTrust.kind).toBe('unchecked');
    expect(withTrust.warningGroups).toBe(2);
    expect(withTrust.warningSummary).toBe('Recursive force delete (6x)');

    const legacyReadOnly = resolveSessionTrust(
      { ...base, counts: { ...base.counts, filesChanged: 0, reviewOpen: 0 } },
      now,
    );
    expect(legacyReadOnly.kind).toBe('readonly');

    // Both states come without anything to check, and neither says that nothing was changed.
    const nothingToCheck = (filesChanged: number, filesAtLeast?: true) =>
      resolveSessionTrust(
        {
          ...base,
          counts: { ...base.counts, filesChanged, filesAtLeast, reviewOpen: 0 },
          trust: { state: 'read-only', warningGroups: 0 },
        },
        now,
      ).label;
    expect(nothingToCheck(2)).toBe('Only documents changed');
    expect(nothingToCheck(2, true)).toBe('Documents changed');
    expect(nothingToCheck(0)).toBe('No edits recorded');
    expect(legacyReadOnly.label).toBe('No edits recorded');
  });
});
