import type { Explanation, SessionView } from '@salidium/core';
import type { ExecutionLinks } from '@salidium/project-map';
import type { SessionSummary } from '@salidium/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient, UiExecutionLinks } from '../api/client.ts';
import {
  buildFixIssuesPrompt,
  buildSessionHandoffPrompt,
  buildSessionMarkdownSummary,
  hasSessionOpenIssues,
} from '../lib/agentPrompts.ts';
import { summarizeVerificationTruth } from '../lib/sessionHygiene.ts';
import {
  buildConnectorPath,
  canvasStyleToInlineVars,
  contrastRatio,
  DEFAULT_CANVAS_STYLE_CONFIG,
  oklabLightness,
  parseHexRgb,
} from '../lib/visualPresets.ts';
import { useAppStore } from '../store/appStore.ts';
import { LastExchange } from './AgentText.tsx';
import { DRIFT_BADGE_META, InlineEvidencePopover } from './canvas/InlineEvidencePopover.tsx';
import { EvidenceSheet } from './EvidenceSheet.tsx';
import { RepoAccessCard } from './RepoAccessCard.tsx';
import { SessionCanvas } from './SessionCanvas.tsx';
import { SessionRow } from './SessionList.tsx';
import { WhereItSitsPanel } from './WhereItSitsPanel.tsx';

function makeSessionView(): SessionView {
  return {
    strip: {
      status: 'ended',
      turns: 2,
      filesChanged: 2,
      linesAdded: 48,
      linesRemoved: 12,
      commits: 1,
      reviewOpen: 1,
      remaining: 1,
    },
    verdict: {
      headline: 'Tests passed, 1 file edited after last check',
      tone: 'attention',
      epistemic: 'observed',
      because: '42/42 tests passed, then packages/ui/src/App.tsx changed',
      refs: ['ev-test-1'],
    },
    report: {
      ask: {
        text: 'Add modular diagram lenses and studio canvas styling',
        epistemic: 'observed',
        refs: ['ev-prompt-1'],
        author: 'user',
      },
      whatNow: {
        text: 'Added System, Execution, and Verification lenses alongside Narrative.',
        epistemic: 'reported',
        refs: ['ev-msg-2'],
        author: 'agent',
      },
      plan: [{ text: 'Add unit tests for SessionCanvas', status: 'in_progress' }],
      files: [
        { path: '/repo/packages/daemon/src/daemon.ts', mark: '~' },
        { path: '/repo/packages/ui/src/App.tsx', mark: '~' },
      ],
      runtimeMs: 14_000,
    },
    review: {
      glance: '1 open review item',
      items: [
        {
          id: 'rev-1',
          rule: 'unverified_edits',
          severity: 'medium',
          label: 'Edited after last verification',
          summary: 'packages/ui/src/App.tsx was modified after the last test run.',
          refs: ['call-edit-2'],
          createdAt: '2026-04-01T12:04:00.000Z',
          epistemic: 'observed',
        },
      ],
      groups: [
        {
          rule: 'unverified_edits',
          label: 'Edited after last verification',
          severity: 'medium',
          occurrences: 1,
          createdAt: '2026-04-01T12:04:00.000Z',
          items: [
            {
              id: 'rev-1',
              rule: 'unverified_edits',
              severity: 'medium',
              label: 'Edited after last verification',
              summary: 'packages/ui/src/App.tsx was modified after the last test run.',
              refs: ['call-edit-2'],
              createdAt: '2026-04-01T12:04:00.000Z',
              epistemic: 'observed',
              repeats: 1,
            },
          ],
        },
      ],
      resolvedCount: 0,
    },
    changes: {
      glance: '2 files (+48/-12)',
      files: [
        {
          path: '/repo/packages/daemon/src/daemon.ts',
          changeCount: 2,
          linesAdded: 30,
          linesRemoved: 8,
          kinds: ['update'],
          firstChangedAt: '2026-04-01T12:01:00.000Z',
          lastChangedAt: '2026-04-01T12:01:00.000Z',
          lastCallId: 'call-edit-1',
          verifiedAfter: true,
          verifiedBy: '42/42 tests passed (vitest)',
          turnIndexes: [1],
        },
        {
          path: '/repo/packages/ui/src/App.tsx',
          changeCount: 1,
          linesAdded: 18,
          linesRemoved: 4,
          kinds: ['update'],
          firstChangedAt: '2026-04-01T12:04:00.000Z',
          lastChangedAt: '2026-04-01T12:04:00.000Z',
          lastCallId: 'call-edit-2',
          verifiedAfter: false,
          turnIndexes: [2],
        },
      ],
      commands: [
        {
          callId: 'call-cmd-1',
          command: 'pnpm test',
          at: '2026-04-01T12:02:00.000Z',
          status: 'completed',
          exit: { code: 0, observation: 'explicit' },
          durationMs: 2100,
          isVerification: true,
          turnIndex: 1,
        },
      ],
      commits: [
        {
          sha: 'a1b2c3d4e5f6',
          at: '2026-04-01T12:05:00.000Z',
          callId: 'call-commit-1',
        },
      ],
    },
    verified: {
      glance: '1 pass',
      runs: [
        {
          id: 'ver-1',
          callId: 'call-cmd-1',
          at: '2026-04-01T12:02:00.000Z',
          label: '42/42 tests passed (vitest)',
          method: 'test',
          runner: 'vitest',
          outcome: 'pass',
          counts: { passed: 42, failed: 0, total: 42 },
          scope: 'full',
          exit: { code: 0, observation: 'explicit' },
          epistemic: 'observed',
          caveats: [],
          stale: true,
          command: 'pnpm test',
          turnIndex: 1,
        },
      ],
      summary: [
        {
          id: 'ver-1',
          callId: 'call-cmd-1',
          at: '2026-04-01T12:02:00.000Z',
          label: '42/42 tests passed (vitest)',
          method: 'test',
          runner: 'vitest',
          outcome: 'pass',
          counts: { passed: 42, failed: 0, total: 42 },
          scope: 'full',
          exit: { code: 0, observation: 'explicit' },
          epistemic: 'observed',
          caveats: [],
          stale: true,
          command: 'pnpm test',
          turnIndex: 1,
          laterUnreadable: 0,
        },
      ],
      unverifiedFiles: ['/repo/packages/ui/src/App.tsx'],
      claims: [],
    },
    left: {
      glance: '1 item left',
      items: [
        {
          id: 'left-1',
          text: 'Run final verification after UI edit',
          status: 'in_progress',
          epistemic: 'observed',
          source: 'plan',
          refs: [],
        },
      ],
    },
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
    turns: [
      {
        id: 'turn-1',
        index: 1,
        prompt: 'Inspect daemon storage lifecycle and run tests',
        headline: 'Inspect daemon storage lifecycle and run tests',
        startedAt: '2026-04-01T12:00:00.000Z',
        endedAt: '2026-04-01T12:02:30.000Z',
        outcome: 'completed',
        activityCount: 3,
        files: ['/repo/packages/daemon/src/daemon.ts'],
        linesAdded: 30,
        linesRemoved: 8,
        verifications: [
          {
            id: 'ver-1',
            callId: 'call-cmd-1',
            at: '2026-04-01T12:02:00.000Z',
            label: '42/42 tests passed (vitest)',
            method: 'test',
            runner: 'vitest',
            outcome: 'pass',
            counts: { passed: 42, failed: 0, total: 42 },
            scope: 'full',
            exit: { code: 0, observation: 'explicit' },
            epistemic: 'observed',
            caveats: [],
            stale: true,
            command: 'pnpm test',
            turnIndex: 1,
          },
        ],
        activities: [
          {
            callId: 'call-read-1',
            kind: 'fileRead',
            title: 'Read packages/daemon/src/daemon.ts',
            toolName: 'Read',
            startedAt: '2026-04-01T12:00:10.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-read-1'],
          },
          {
            callId: 'call-edit-1',
            kind: 'fileEdit',
            title: 'Edit packages/daemon/src/daemon.ts',
            toolName: 'Edit',
            startedAt: '2026-04-01T12:01:00.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-edit-1'],
          },
          {
            callId: 'call-cmd-1',
            kind: 'command',
            title: 'pnpm test',
            toolName: 'Bash',
            startedAt: '2026-04-01T12:02:00.000Z',
            status: 'completed',
            isVerification: true,
            exit: { code: 0, observation: 'explicit' },
            eventIds: ['ev-cmd-1'],
          },
        ],
        claims: [],
      },
      {
        id: 'turn-2',
        index: 2,
        prompt: 'Update App.tsx and commit',
        headline: 'Update App.tsx and commit',
        startedAt: '2026-04-01T12:03:00.000Z',
        endedAt: '2026-04-01T12:05:10.000Z',
        outcome: 'completed',
        activityCount: 1,
        files: ['/repo/packages/ui/src/App.tsx'],
        linesAdded: 18,
        linesRemoved: 4,
        verifications: [],
        activities: [
          {
            callId: 'call-edit-2',
            kind: 'fileEdit',
            title: 'Edit packages/ui/src/App.tsx',
            toolName: 'Edit',
            startedAt: '2026-04-01T12:04:00.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-edit-2'],
          },
        ],
        claims: [],
      },
    ],
    subagents: [
      {
        id: 'sub-1',
        agentType: 'research',
        description: 'Audit storage endpoints',
        startedAt: '2026-04-01T12:00:20.000Z',
        endedAt: '2026-04-01T12:01:30.000Z',
        toolCalls: 4,
        eventId: 'ev-sub-1',
      },
    ],
    ingest: { warnings: 0, redactions: 0, compactions: 0 },
  };
}

function makeExplanation(): Explanation {
  return {
    basedOnSeq: 12,
    model: 'claude-sonnet-4-6',
    at: '2026-04-01T12:05:30.000Z',
    what: {
      summary:
        'Added multi-lens session canvas with deterministic system, execution, and verification diagrams.',
      currently: null,
    },
    why: {
      summary:
        'Users needed technical architecture and execution views even when model explanations are off.',
      lanes: [],
      chain: [
        'Single hardcoded diagram',
        'Blank canvas when Local only',
        'Modular multi-lens canvas',
      ],
    },
    how: {
      summary: 'Grouped observed session records into switchable lenses and visual styles.',
      root: 'SessionCanvas',
      steps: ['SystemArchitectureLens', 'ExecutionSequenceLens', 'VerificationMatrixLens'],
    },
    approachChange: null,
  };
}

describe('SessionCanvas', () => {
  beforeEach(() => {
    useAppStore.setState({
      api: undefined,
      sessions: {},
      canvasLens: 'auto',
      canvasStyleConfig: DEFAULT_CANVAS_STYLE_CONFIG,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults Auto lens to adaptive Brief view when no failing check exists, and renders Overview cleanly when selected', () => {
    const view = makeSessionView();
    const autoHtml = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        entrypoint="antigravity"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        onRef={() => {}}
      />,
    );

    expect(autoHtml).toContain('data-canvas-lens="brief"');
    expect(autoHtml).toContain('ev-brief-grid');
    expect(autoHtml).toContain('ev-brief-ledger');
    expect(autoHtml).toContain('1 of 2 edited files changed after the last passing check.');
    expect(autoHtml).toContain('Observed directly from this session');
    expect(autoHtml).toContain('session-topbar-tabs');
    expect(autoHtml).toContain('session-cmdk-btn');
    expect(autoHtml).not.toContain('session-docked-panel');
    expect(autoHtml).not.toContain('session-docked-status');

    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        entrypoint="antigravity"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        onRef={() => {}}
      />,
    );

    expect(html).toContain('data-canvas-lens="system"');
    expect(html).toContain('Overview');
    expect(html).toContain('Agent and tools');
    expect(html).toContain('Antigravity');
    expect(html).toContain('Tools used');
    expect(html).toContain('Terminal');
    expect(html).toContain('Edit');
    expect(html).toContain('Read');
    expect(html).toContain('Subagent');
    expect(html).toContain('Edited files (2)');
    expect(html).toContain('Checks and review');
    expect(html).toContain('Observed directly from this session');
  });

  it('defaults Auto lens to Brief with generated explanation sections when an explanation exists', () => {
    const view = makeSessionView();
    const explanation = makeExplanation();
    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={explanation}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="generated"
        explanationCadence="turn"
        onRef={() => {}}
      />,
    );

    expect(html).toContain('data-canvas-lens="brief"');
    expect(html).toContain(
      'Added multi-lens session canvas with deterministic system, execution, and verification diagrams.',
    );
    expect(html).toContain('Generated by claude-sonnet-4-6');
    expect(html).toContain('sec-why');
    expect(html).toContain('sec-how');
  });

  it('names the newest check that still fails, on the Brief and the Overview, and no fixed one', () => {
    const view = makeSessionView();
    const [base] = view.verified.runs;
    if (!base) throw new Error('no run');
    const run = (id: string, minute: number, over: Partial<typeof base>) => ({
      ...base,
      id,
      callId: id,
      at: `2026-04-01T12:0${minute}:00.000Z`,
      counts: undefined,
      ...over,
    });
    const lint = { method: 'lint', runner: 'biome', command: 'biome lint' } as const;
    view.verified.runs = [
      run('d', 6, { ...lint, outcome: 'fail', failureExcerpt: 'the newest lint error' }),
      run('c', 5, {}),
      run('b', 4, { outcome: 'fail', failureExcerpt: 'a test that was fixed' }),
      run('a', 3, { ...lint, outcome: 'fail', failureExcerpt: 'an old lint error' }),
    ];
    for (const lens of ['brief', 'system'] as const) {
      const html = renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens={lens}
          onRef={() => {}}
        />,
      );
      expect(html).toContain('the newest lint error');
      expect(html).not.toContain('an old lint error');
      expect(html).not.toContain('a test that was fixed');
      if (lens === 'system') expect(html).toContain('1 failing check');
    }
  });

  it('shows what limits the result of a check wherever the result is read', () => {
    const failed = 'The printed results passed, but the command ended with an error.';
    const reason = 'vitest ran out of time.';
    const view = makeSessionView();
    const [run] = view.verified.runs;
    const [turn] = view.turns;
    if (!run || !turn) throw new Error('no run');
    Object.assign(run, { outcome: 'partial', note: failed, failureExcerpt: undefined });
    view.verified.uncoveredBecause = reason;
    view.left.items = [
      {
        id: `verification:${run.id}`,
        text: run.label,
        status: 'failing',
        epistemic: 'observed',
        source: 'verification',
        refs: [run.callId],
      },
    ];
    const unread = { ...run, id: 'u', callId: 'u', outcome: 'unknown' as const, note: reason };
    view.turns = [{ ...turn, files: [], activities: [], verifications: [unread] }];
    const page = (lens: 'brief' | 'system' | 'verification' | 'sequence') =>
      renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens={lens}
          onRef={() => {}}
        />,
      );
    const line = (text: string) => `<span class="check-note">${text}</span>`;
    expect(page('verification')).toContain(line(reason));
    expect(page('verification')).toContain(line(failed));
    expect(page('sequence')).toContain(line(reason));
    for (const lens of ['brief', 'system'] as const) {
      expect(page(lens)).toContain(line(failed));
      expect(page(lens)).not.toContain('failure status');
    }

    Object.assign(view.changes, { files: [], unrecorded: 'Commands ran that may write files.' });
    view.review.groups = [];
    view.left.items = [];
    expect(page('verification')).toContain('Commands ran that may write files.');
    expect(page('verification')).not.toContain('Every edited file');
  });

  it('prints no lines for a file only a command names, and says where its name comes from', () => {
    const view = makeSessionView();
    const [first, second] = view.changes.files;
    if (!first || !second) throw new Error('the view has two files');
    const named = {
      ...first,
      linesAdded: 0,
      linesRemoved: 0,
      linesUnknown: true as const,
      inferred: true as const,
      verifiedAfter: false,
    };
    const floor = { ...second, linesAdded: 7, linesRemoved: 0, linesUnknown: true as const };
    const unread = 'A command may have changed more files: make.';
    view.changes = {
      ...view.changes,
      files: [named, floor],
      unread: { text: unread, epistemic: 'inferred', refs: [] },
    };
    const page = (lens: 'brief' | 'system' | 'verification') =>
      renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens={lens}
          onRef={() => {}}
        />,
      );
    const inspector = renderToStaticMarkup(
      <InlineEvidencePopover
        target={{ nodeKind: 'modified', path: named.path }}
        view={view}
        onClose={() => {}}
        onRef={() => {}}
      />,
    );
    const sheet = renderToStaticMarkup(<EvidenceSheet view={view} cwd="/repo" onRef={() => {}} />);
    for (const html of [page('brief'), page('system'), page('verification'), inspector, sheet]) {
      expect(html.match(/.{0,80}\+0/)?.[0]).toBeUndefined();
      expect(html).toContain('named by a command');
    }
    expect(sheet).toContain('at least <span class="add">+7</span>');
    expect(sheet.indexOf(named.path)).toBeLessThan(sheet.indexOf(floor.path));
    expect(page('brief').split(unread)).toHaveLength(2);
    for (const build of [buildFixIssuesPrompt, buildSessionHandoffPrompt])
      expect(build({ view, cwd: '/repo', sessionId: 'sess-1' })).not.toContain('+0');
  });

  it('says that the number of files is a floor wherever the page counts them', () => {
    const view = makeSessionView();
    const [first, second] = view.changes.files;
    if (!first || !second) throw new Error('the view has two files');
    const pages = (secondIsChecked: boolean, runs: boolean, atLeast?: true) => {
      const verified = { verifiedAfter: true, verificationLevel: 'test' as const };
      const shown: SessionView = {
        ...view,
        changes: {
          ...view.changes,
          files: [
            { ...first, ...(runs ? verified : { verifiedAfter: false }) },
            { ...second, ...(secondIsChecked ? verified : { verifiedAfter: false }) },
          ],
          ...(atLeast ? { atLeast } : {}),
        },
        verified: {
          ...view.verified,
          runs: runs ? view.verified.runs.filter((run) => run.outcome === 'pass') : [],
          summary: [],
          byMethod: runs ? view.verified.byMethod : undefined,
          unverifiedFiles: secondIsChecked ? [] : [second.path],
        },
        review: { ...view.review, items: [], groups: [] },
        left: { ...view.left, items: [] },
      };
      const page = (lens: 'brief' | 'system' | 'verification') =>
        renderToStaticMarkup(
          <SessionCanvas
            view={shown}
            sessionId="sess-1"
            provider="claude-code"
            cwd="/repo"
            displayedExplanation={undefined}
            showingPersonalized={false}
            hasAlternate={false}
            personalizerOpen={false}
            onClosePersonalizer={() => {}}
            hasCurrentPresentation={false}
            explanationStatus="disabled"
            explanationCadence="off"
            lens={lens}
            onRef={() => {}}
          />,
        );
      return {
        brief: page('brief'),
        system: page('system'),
        checks: page('verification'),
        sheet: renderToStaticMarkup(<EvidenceSheet view={shown} cwd="/repo" onRef={() => {}} />),
        prompts: [buildSessionHandoffPrompt, buildSessionMarkdownSummary].map((build) =>
          build({ view: shown, cwd: '/repo', sessionId: 'sess-1' }),
        ),
      };
    };

    const whole = pages(true, true);
    for (const text of [whole.brief, whole.system, whole.checks, whole.sheet, ...whole.prompts])
      expect(text).not.toMatch(/at least|known/i);

    const covered = pages(true, true, true);
    expect(covered.brief).toContain('All 2 known edited files verified');
    expect(covered.brief).toContain('ev-ledger-count">at least 2<');
    expect(covered.brief).toContain('2/2 known · 100%');
    expect(covered.system).toContain('Edited files (at least 2)');
    expect(covered.system).toContain('2/2 known · 100%');
    expect(covered.checks).toContain('2 of 2 known edited files verified after last edit');
    expect(covered.checks).toContain('Every known edited file was followed by a passing check');
    expect(covered.sheet).toMatch(/2 of 2<\/strong> known files verified since last edit/);
    expect(covered.prompts[0]).toContain('## Edited files (at least 2)');
    expect(covered.prompts[1]).toContain('## Changed files (at least 2)');

    expect(pages(false, true, true).brief).toContain('1 of at least 2 edited files unchecked');
    const unchecked = pages(false, false, true);
    expect(unchecked.prompts[1]).toContain('recorded after editing at least 2 files.');
    expect(unchecked.system).toContain('At least 2 modified files have no recorded test');
    expect(unchecked.system).toContain('No check recorded<');
  });

  it('asks for no check of a document that changed after the checks', () => {
    const view = makeSessionView();
    const [first, second] = view.changes.files;
    if (!first || !second) throw new Error('the view has two files');
    const readme = {
      ...second,
      path: '/repo/README.md',
      aside: true as const,
      verificationLevel: 'none' as const,
    };
    const code = { ...first, verifiedAfter: true, verificationLevel: 'test' as const };
    const pages = (files: SessionView['changes']['files'], checked: boolean) => {
      const runs = checked ? view.verified.runs.filter((run) => run.outcome === 'pass') : [];
      const shown: SessionView = {
        ...view,
        changes: { ...view.changes, files },
        verified: { ...view.verified, runs, summary: [], unverifiedFiles: [] },
        review: { ...view.review, items: [], groups: [] },
        left: { ...view.left, items: [] },
      };
      const page = (lens: 'brief' | 'system' | 'verification') =>
        renderToStaticMarkup(
          <SessionCanvas
            view={shown}
            sessionId="sess-1"
            provider="claude-code"
            cwd="/repo"
            displayedExplanation={undefined}
            showingPersonalized={false}
            hasAlternate={false}
            personalizerOpen={false}
            onClosePersonalizer={() => {}}
            hasCurrentPresentation={false}
            explanationStatus="disabled"
            explanationCadence="off"
            lens={lens}
            onRef={() => {}}
          />,
        );
      return {
        brief: page('brief'),
        system: page('system'),
        checks: page('verification'),
        sheet: renderToStaticMarkup(<EvidenceSheet view={shown} cwd="/repo" onRef={() => {}} />),
        inspector: renderToStaticMarkup(
          <InlineEvidencePopover
            target={{ nodeKind: 'modified', path: readme.path }}
            view={shown}
            onClose={() => {}}
            onRef={() => {}}
          />,
        ),
        prompts: [buildSessionHandoffPrompt, buildSessionMarkdownSummary].map((build) =>
          build({ view: shown, cwd: '/repo', sessionId: 'sess-1' }),
        ),
        open: hasSessionOpenIssues(shown, null, '/repo'),
      };
    };

    const both = pages([readme, code], true);
    expect(both.inspector).toContain('No check has to cover it.');
    expect(both.inspector).not.toContain('A command may have changed it');
    expect(both.checks).toContain(
      'Every change that a check has to cover was followed by a passing',
    );

    const only = 'Only documents changed, and no check has to cover them.';
    for (const checked of [false, true]) {
      const { inspector, open, ...rest } = pages([readme], checked);
      expect(inspector).toContain('No check has to cover it.');
      expect(open).toBe(false);
      for (const text of [rest.brief, rest.system, rest.checks, rest.sheet, ...rest.prompts])
        expect(text).not.toMatch(
          /unchecked|Unverified|0\/1|0 of 1|No check recorded after|No passing check is recorded/,
        );
      expect(rest.checks).toContain(only);
      for (const prompt of rest.prompts) expect(prompt).toContain(only);
      if (!checked) expect(rest.system).toContain(only);
    }
  });

  it('gives no all-clear where a command may have changed more than the documents', () => {
    const view = makeSessionView();
    const [first] = view.changes.files;
    if (!first) throw new Error('the view has a file');
    const readme = {
      ...first,
      path: '/repo/README.md',
      aside: true as const,
      verifiedAfter: false,
      verifiedBy: undefined,
    };
    const more = 'A command may have changed more files: npm run codegen.';
    const known = `Only documents are known to have changed. ${more}`;
    const passing = view.verified.runs.filter((run) => run.outcome === 'pass');
    for (const runs of [[], passing]) {
      const shown: SessionView = {
        ...view,
        changes: {
          ...view.changes,
          files: [readme],
          atLeast: true,
          unread: { text: more, epistemic: 'inferred', refs: [] },
        },
        verified: { ...view.verified, runs, unverifiedFiles: [], uncoveredBecause: undefined },
        review: { ...view.review, items: [], groups: [] },
        left: { ...view.left, items: [] },
      };
      const page = (lens: 'brief' | 'system' | 'verification') =>
        renderToStaticMarkup(
          <SessionCanvas
            view={shown}
            sessionId="sess-1"
            provider="claude-code"
            cwd="/repo"
            displayedExplanation={undefined}
            showingPersonalized={false}
            hasAlternate={false}
            personalizerOpen={false}
            onClosePersonalizer={() => {}}
            hasCurrentPresentation={false}
            explanationStatus="disabled"
            explanationCadence="off"
            lens={lens}
            onRef={() => {}}
          />,
        );
      const [overview, checks] = [page('system'), page('verification')];
      const prompts = [buildSessionHandoffPrompt, buildSessionMarkdownSummary].map((build) =>
        build({ view: shown, cwd: '/repo', sessionId: 'sess-1' }),
      );
      const sheet = renderToStaticMarkup(
        <EvidenceSheet view={shown} cwd="/repo" onRef={() => {}} />,
      );
      for (const text of [page('brief'), overview, checks, sheet, ...prompts])
        expect(text).not.toMatch(/No check needed|Only documents changed|Unverified|unchecked/);
      for (const text of [checks, sheet, ...prompts]) expect(text).toContain(known);
      expect(overview).toContain('ev-brief-archetype">Documents changed<');
      expect(hasSessionOpenIssues(shown, null, '/repo')).toBe(false);
    }
  });

  it('names the files that are not counted, also when no other file changed', () => {
    const view = makeSessionView();
    const text = '4 scratch files not counted: d.py, run.log and 2 more.';
    const brief = (files: SessionView['changes']['files']) =>
      renderToStaticMarkup(
        <SessionCanvas
          view={{
            ...view,
            changes: { ...view.changes, files, scratch: { text, epistemic: 'inferred', refs: [] } },
          }}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens="brief"
          onRef={() => {}}
        />,
      );
    expect(brief(view.changes.files).split(text)).toHaveLength(2);
    expect(brief([]).split(text)).toHaveLength(2);
  });

  it('says beside a covered file that a command may have changed it after its check', () => {
    const view = makeSessionView();
    const [first] = view.changes.files;
    if (!first) throw new Error('the view has files');
    const mayHaveChanged = 'A command may have changed daemon.ts after this check.';
    const file = {
      ...first,
      verifiedAfter: true,
      verificationLevel: 'test' as const,
      mayHaveChanged,
    };
    const shown: SessionView = {
      ...view,
      changes: { ...view.changes, files: [file] },
      verified: { ...view.verified, unverifiedFiles: [], mayHaveChanged },
    };
    const checks = renderToStaticMarkup(
      <SessionCanvas
        view={shown}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="verification"
        onRef={() => {}}
      />,
    );
    const inspector = renderToStaticMarkup(
      <InlineEvidencePopover
        target={{ nodeKind: 'modified', path: file.path }}
        view={shown}
        onClose={() => {}}
        onRef={() => {}}
      />,
    );
    expect(checks.split(mayHaveChanged)).toHaveLength(2);
    expect(inspector.split(mayHaveChanged)).toHaveLength(2);
  });

  it('says that a file may be the work of another session', () => {
    const view = makeSessionView();
    const [first, second] = view.changes.files;
    if (!first || !second) throw new Error('the view has two files');
    const words = 'changed while another session worked here';
    view.changes = {
      ...view.changes,
      files: [
        { ...first, verifiedAfter: true, verificationLevel: 'test' },
        { ...second, inferred: true, shared: true, aside: true, verificationLevel: 'none' },
      ],
    };
    const sheet = renderToStaticMarkup(<EvidenceSheet view={view} cwd="/repo" onRef={() => {}} />);
    const inspector = renderToStaticMarkup(
      <InlineEvidencePopover
        target={{ nodeKind: 'modified', path: second.path }}
        view={view}
        onClose={() => {}}
        onRef={() => {}}
      />,
    );
    const prompt = buildSessionHandoffPrompt({ view, cwd: '/repo', sessionId: 'sess-1' });
    for (const text of [sheet, inspector, prompt]) {
      expect(text).toContain(words);
      expect(text).not.toContain('named by a command');
    }
    expect(sheet).not.toContain('Read from the words of a command');
    expect(inspector).toContain('It may be the work of the other session. No check covers that.');
    expect(inspector).not.toContain('A command may have changed it');
  });

  it('calls a session neither read-only nor verified when the record does not say so', () => {
    const base = makeSessionView();
    const [first] = base.changes.files;
    if (!first) throw new Error('the view has files');
    const texts = (changes: Partial<SessionView['changes']>, checked: boolean) => {
      const runs = checked ? base.verified.runs.filter((run) => run.outcome === 'pass') : [];
      const view: SessionView = {
        ...base,
        changes: { ...base.changes, files: [], ...changes },
        verified: { ...base.verified, runs, summary: [], unverifiedFiles: [] },
        review: { ...base.review, items: [], groups: [] },
        left: { ...base.left, items: [] },
      };
      const overview = renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens="system"
          onRef={() => {}}
        />,
      );
      const prompts = [buildSessionHandoffPrompt, buildSessionMarkdownSummary].map((build) =>
        build({ view, cwd: '/repo', sessionId: 'sess-1' }),
      );
      return { overview, prompts, all: [overview, ...prompts] };
    };

    const unrecorded =
      'No edits recorded by edit tools. Commands ran that may have changed files: make generate.';
    for (const checked of [false, true]) {
      const { overview, prompts, all } = texts({ unrecorded }, checked);
      for (const text of all) expect(text).not.toMatch(/Read-only|No repository files were edited/);
      expect(overview).toContain('ev-brief-archetype">No edits recorded<');
      expect(overview).toContain(`sys-card-meta">${unrecorded}`);
      for (const prompt of prompts) expect(prompt).toContain(unrecorded);
      if (checked) expect(prompts[0]).toContain('1 check ran and passed.');
    }
    expect(texts({}, false).overview).toContain('ev-brief-archetype">Read-only session<');

    const readme = {
      ...first,
      path: '/repo/README.md',
      aside: true as const,
      verifiedAfter: false,
    };
    for (const checked of [false, true]) {
      const { overview } = texts({ files: [readme] }, checked);
      expect(overview).toContain('ev-brief-archetype">No check needed<');
      expect(overview).not.toContain('Verified change');
    }
  });

  it('says of which changed file a check knows nothing, beside a full coverage', () => {
    const view = makeSessionView();
    const [first, second] = view.changes.files;
    if (!first || !second) throw new Error('the view has two files');
    const code = { ...first, verifiedAfter: true, verificationLevel: 'test' as const };
    const later = { ...second, path: '/repo/README.md', aside: true as const };
    const passing = view.verified.runs.filter((run) => run.outcome === 'pass');
    const truth = (files: SessionView['changes']['files']) =>
      summarizeVerificationTruth({
        ...view,
        changes: { ...view.changes, files },
        verified: { ...view.verified, runs: passing, unverifiedFiles: [] },
      });
    expect(truth([code])).toMatchObject({
      headline: 'All 1 edited file verified',
      sentence: 'Passing checks covered all 1 edited file after the last edit.',
    });
    expect(truth([later, code])).toMatchObject({
      kind: 'verified',
      headline: 'All files that need a check verified',
      sentence: 'Passing checks covered 1 of 2 edited files. README.md changed later.',
    });
    const typed = { ...code, verificationLevel: 'static-check' as const };
    expect(truth([later, typed]).sentence).toBe(
      'Static checks passed across 1 of 2 edited files; no test run is recorded after the last edit. README.md changed later.',
    );
    const shared = { ...later, path: '/repo/src/cart.ts', inferred: true, shared: true } as const;
    expect(truth([shared, code]).sentence).toBe(
      'Passing checks covered 1 of 2 edited files. cart.ts: changed while another session worked here, and no recorded check covers it.',
    );
    const list = { ...shared, path: '/repo/src/list.ts' };
    expect(truth([shared, later, list, code]).sentence).toBe(
      'Passing checks covered 1 of 4 edited files. cart.ts and list.ts: changed while another session worked here, and no recorded check covers them. README.md changed later.',
    );
  });

  it('counts beside the result the files of another session that no recorded check covers', () => {
    const base = makeSessionView();
    const [first, second] = base.changes.files;
    if (!first || !second) throw new Error('the view has two files');
    const code = { ...first, verifiedAfter: true, verificationLevel: 'test' as const };
    const other = (name: string, verifiedAfter = false) => ({
      ...second,
      path: `/repo/src/${name}`,
      inferred: true as const,
      shared: true as const,
      aside: true as const,
      verifiedAfter,
    });
    const pages = (files: SessionView['changes']['files']) => {
      const view: SessionView = {
        ...base,
        changes: { ...base.changes, files },
        verified: {
          ...base.verified,
          runs: base.verified.runs.filter((run) => run.outcome === 'pass'),
          unverifiedFiles: [],
        },
        review: { ...base.review, items: [], groups: [] },
        left: { ...base.left, items: [] },
      };
      const page = (lens: 'brief' | 'system' | 'verification') =>
        renderToStaticMarkup(
          <SessionCanvas
            view={view}
            sessionId="sess-1"
            provider="claude-code"
            cwd="/repo"
            displayedExplanation={undefined}
            showingPersonalized={false}
            hasAlternate={false}
            personalizerOpen={false}
            onClosePersonalizer={() => {}}
            hasCurrentPresentation={false}
            explanationStatus="disabled"
            explanationCadence="off"
            lens={lens}
            onRef={() => {}}
          />,
        );
      return [
        page('brief'),
        page('system'),
        page('verification'),
        renderToStaticMarkup(<EvidenceSheet view={view} cwd="/repo" onRef={() => {}} />),
      ];
    };

    const words = 'changed while another session worked here, and no recorded check covers';
    for (const html of pages([other('cart.ts'), other('tax.ts'), other('sum.ts', true), code]))
      expect(html.split(`2 files ${words} them.`)).toHaveLength(2);
    for (const html of pages([other('cart.ts'), code]))
      expect(html.split(`1 file ${words} it.`)).toHaveLength(2);
    for (const html of pages([other('sum.ts', true), code])) expect(html).not.toContain(words);
  });

  it('stays green when only a command names a file that changed after the check, and says so', () => {
    const view = makeSessionView();
    const [first, second] = view.changes.files;
    if (!first || !second) throw new Error('the view has two files');
    const because = 'A command may have changed App.tsx after this check.';
    view.changes.files = [
      { ...first, verifiedAfter: true, verificationLevel: 'test' },
      {
        ...second,
        linesAdded: 0,
        linesRemoved: 0,
        linesUnknown: true,
        inferred: true,
        aside: true,
        verifiedAfter: false,
        verificationLevel: 'none',
      },
    ];
    view.verified.unverifiedFiles = [];
    view.verified.runs = view.verified.runs.filter((run) => run.outcome === 'pass');
    view.review = { ...view.review, items: [], groups: [] };
    view.left = { ...view.left, items: [] };
    view.verdict = { ...view.verdict, tone: 'pass', because };
    const page = (lens: 'brief' | 'system' | 'verification' | 'sequence') =>
      renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens={lens}
          onRef={() => {}}
        />,
      );
    const [brief, system, checks, steps] = [
      page('brief'),
      page('system'),
      page('verification'),
      page('sequence'),
    ];
    const sheet = renderToStaticMarkup(<EvidenceSheet view={view} cwd="/repo" onRef={() => {}} />);
    expect(brief).not.toContain('No passing check recorded');
    expect(brief).toContain('1/1 · 100%');
    expect(brief).toContain('named by a command');
    expect(system).toContain('1/1 · 100%');
    expect(checks).toContain('1 of 1 edited file');
    expect(checks).toContain('Needs attention (0)');
    expect(checks).toContain(because);
    expect(checks).toContain('Every recorded edit was followed by a passing check');
    expect(sheet).toContain('1 of 1');
    for (const html of [brief, system, checks, steps, sheet])
      expect(html).not.toMatch(/>\?<|unchecked|Unverified/);
    expect(summarizeVerificationTruth(view).kind).toBe('verified');
    expect(buildSessionHandoffPrompt({ view, cwd: '/repo', sessionId: 'sess-1' })).not.toContain(
      'unverified',
    );
  });

  it('says in the evidence sheet what limits the result of the latest run of a check', async () => {
    const view = makeSessionView();
    const [run] = view.verified.runs;
    if (!run) throw new Error('the view has no run');
    const checks = async (older?: string, latest?: string) => {
      view.verified.runs = [
        { ...run, id: 'c1', callId: 'c1', at: '2026-04-01T12:00:00.000Z', note: older },
        { ...run, id: 'c2', callId: 'c2', at: '2026-04-01T12:05:00.000Z', note: latest },
      ];
      const mounted = await mountWithMiniDom(
        <EvidenceSheet view={view} cwd="/repo" onRef={() => {}} />,
      );
      await act(async () => mounted.findButtonByText('Checks2')?.dispatchClick());
      const html = mounted.html();
      await mounted.unmount();
      expect(html).toContain('2 runs');
      return html;
    };
    const note = 'Only the end of its output was kept';
    expect(await checks(undefined, note)).toContain(note);
    expect(await checks(note, undefined)).not.toContain(note);
  });

  it('says beside its result that a check ran only a part, wherever the result stands', async () => {
    const view = makeSessionView();
    const [run] = view.verified.runs;
    const [row] = view.verified.summary;
    const [turn] = view.turns;
    if (!run || !row || !turn) throw new Error('no run');
    const pages = async () => {
      view.turns = [{ ...turn, verifications: [run] }];
      const page = (lens: 'brief' | 'system' | 'sequence') =>
        renderToStaticMarkup(
          <SessionCanvas
            view={view}
            sessionId="sess-1"
            provider="claude-code"
            cwd="/repo"
            displayedExplanation={undefined}
            showingPersonalized={false}
            hasAlternate={false}
            personalizerOpen={false}
            onClosePersonalizer={() => {}}
            hasCurrentPresentation={false}
            explanationStatus="disabled"
            explanationCadence="off"
            lens={lens}
            onRef={() => {}}
          />,
        );
      const mounted = await mountWithMiniDom(
        <EvidenceSheet view={view} cwd="/repo" onRef={() => {}} />,
      );
      await act(async () => mounted.findButtonByText('Checks1')?.dispatchClick());
      const evidence = mounted.html();
      await mounted.unmount();
      return [page('brief'), page('system'), page('sequence'), evidence];
    };
    for (const html of await pages()) {
      expect(html).toContain('42/42');
      expect(html).not.toContain('part only');
    }

    const part = {
      scope: 'partial',
      caveats: ['scope-partial'],
      note: 'It ran a part only.',
    } as const;
    Object.assign(run, part);
    Object.assign(row, part);
    const [brief, system, steps, evidence] = await pages();
    for (const html of [brief, system, steps, evidence])
      expect(html).toContain('42/42 · part only');
    // Said once: the sentence under the result would only repeat it.
    expect(evidence).not.toContain('It ran a part only.');

    for (const uncounted of [run, row]) Object.assign(uncounted, { counts: undefined });
    const [, overview] = await pages();
    expect(overview).toContain('pass · part only');
    expect(steps).toContain('Check, part only');

    // A script of the project ran it: that it was a part only is as little known as the rest.
    const note = 'A script of the project ran it, and what it covers is not known.';
    for (const one of [run, row]) Object.assign(one, { caveats: ['scope-unknown'], note });
    const script = await pages();
    for (const html of script) {
      expect(html).toContain('coverage not known');
      expect(html).not.toContain('part only');
    }
    expect(script[2]).toContain('Check, coverage not known');
    expect(script[3]).not.toContain(note);
  });

  it('shows how full the coverage is only while no check fails', () => {
    const view = makeSessionView();
    const [run] = view.verified.runs;
    if (!run) throw new Error('no run');
    for (const file of view.changes.files) file.verifiedAfter = true;
    const page = (lens: 'brief' | 'system' | 'verification') =>
      renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens={lens}
          onRef={() => {}}
        />,
      );
    const sheet = () =>
      renderToStaticMarkup(<EvidenceSheet view={view} cwd="/repo" onRef={() => {}} />);
    for (const html of [page('brief'), page('system'), page('verification'), sheet()]) {
      expect(html).toMatch(/100%.*(?:ver-meter|ev-sheet)-(?:bar-)?fill/);
      expect(html).not.toContain('still failing');
    }

    const later = { at: '2026-04-01T12:09:00.000Z', outcome: 'fail' as const, stale: false };
    view.verified.runs = [
      { ...run, ...later, id: 'v3', callId: 'v3', method: 'typecheck', command: 'npx tsc' },
      { ...run, ...later, id: 'v2', callId: 'v2', method: 'lint', command: 'npx eslint .' },
      run,
    ];
    expect(page('brief')).toContain('2 checks failing');
    expect(page('brief')).not.toMatch(/· \d+%|ver-meter-fill/);
    for (const html of [page('system'), page('verification'), sheet()]) {
      expect(html).not.toMatch(/\d% covered|· \d+%|num">\d+%|(?:ver-meter|ev-sheet)-(?:bar-)?fill/);
      expect(html).toContain('The typecheck and lint are still failing.');
    }
  });

  it('counts a file that a command changed as no use of the edit tool', () => {
    const view = makeSessionView();
    const chip = () => {
      const html = renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens="system"
          onRef={() => {}}
        />,
      );
      return html.match(/<span>Edit<\/span><span class="sys-tool-count num">(\d+)/)?.[1];
    };
    const [file] = view.changes.files;
    const [turn] = view.turns;
    const [call] = turn?.activities ?? [];
    if (!file || !turn || !call) throw new Error('no file, turn or call');
    const edit = { ...call, callId: 'edit', kind: 'fileEdit' as const };
    const command = { ...call, callId: 'format', kind: 'command' as const };
    view.turns = [{ ...turn, activities: [edit, command] }];
    view.changes.files = [
      { ...file, path: '/repo/a.ts', changeCount: 1, lastCallId: 'edit' },
      { ...file, path: '/repo/b.ts', changeCount: 1, lastCallId: 'format', linesUnknown: true },
      { ...file, path: '/repo/c.ts', changeCount: 1, lastCallId: 'format', linesUnknown: true },
    ];
    expect(chip()).toBe('1');
    view.turns = [{ ...turn, activities: [command] }];
    expect(chip()).toBeUndefined();
  });

  it('lists before a failure the files that were changed before it, checked or not', () => {
    const view = makeSessionView();
    const [file] = view.changes.files;
    const [run] = view.verified.runs;
    if (!file || !run) throw new Error('no file or run');
    const at = (minute: string) => `2026-04-01T12:${minute}:00.000Z`;
    const changed = (name: string, first: string, last = first) => ({
      ...file,
      path: `/repo/src/${name}.ts`,
      firstChangedAt: at(first),
      lastChangedAt: at(last),
      lastCallId: name,
      verifiedAfter: false,
    });
    view.changes.files = [
      { ...changed('built', '01'), verifiedAfter: true },
      changed('twice', '02', '08'),
      changed('three', '03'),
      changed('four', '03'),
      changed('five', '03'),
      changed('meanwhile', '05'),
      changed('after', '07'),
      { ...changed('written', '06'), lastCallId: 'v2', lastChangePlace: 0 },
      { ...changed('generated', '06'), lastCallId: 'v2', lastChangePlace: 2 },
      changed('written-then-edited', '06', '09'),
      { ...changed('named', '03'), aside: true as const },
    ];
    const failed = { id: 'v2', callId: 'v2', startedAt: at('04'), at: at('06'), place: 1 };
    view.verified.runs = [{ ...run, ...failed, outcome: 'fail' }];
    const before = () => {
      const html = renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens="system"
          onRef={() => {}}
        />,
      );
      return html.split('data-dil-block="failure-chain"')[1]?.split('2. Failing Command')[0] ?? '';
    };
    const list = before();
    expect(list).toContain('1. Edited Before Failure (7)');
    const names = [...list.matchAll(/sys-node-name mono">([^<]+)</g)].map((match) => match[1]);
    expect(names).toEqual(['built.ts', 'twice.ts', 'three.ts', 'four.ts']);
    expect(list).toContain('+3 more');

    // A count of none would deny an edit that nothing recorded.
    view.changes.files = [changed('after', '07')];
    expect(before()).toContain('No edit is recorded before it.');
    expect(before()).not.toContain('(0)');
  });

  it('aliases Narrative lens to adaptive Brief without rigid boilerplate Why/How diagrams when no model explanation exists', () => {
    const view = makeSessionView();
    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="narrative"
        onRef={() => {}}
      />,
    );

    expect(html).toContain('data-canvas-lens="brief"');
    expect(html).toContain('Turn on written summaries');
    expect(html).toContain('Observed directly from this session');
    expect(html).not.toContain('fd-chain');
  });

  it('offers nothing that changes something to a device that can only read', async () => {
    const page = async () => {
      const mounted = await mountWithMiniDom(
        <>
          <SessionCanvas
            view={makeSessionView()}
            sessionId="sess-1"
            provider="claude-code"
            cwd="/repo"
            displayedExplanation={undefined}
            showingPersonalized={false}
            hasAlternate={false}
            personalizerOpen={false}
            onClosePersonalizer={() => {}}
            hasCurrentPresentation={false}
            explanationStatus="disabled"
            explanationCadence="off"
            lens="brief"
            onRef={() => {}}
          />
          <RepoAccessCard root="/repo" onAllowRepository={() => {}} />
        </>,
      );
      const html = mounted.html();
      await mounted.unmount();
      return html;
    };
    const offers = /Turn on written summaries|Allow this repository|map allow|prompt/;
    expect(await page()).toMatch(offers);
    useAppStore.setState({ authRealm: 'companion-readonly' });
    try {
      const html = await page();
      expect(html).not.toMatch(offers);
      expect(html).toContain('on the computer that runs Salidium');
    } finally {
      useAppStore.setState({ authRealm: 'owner' });
    }
  });

  it('renders scannable milestone timeline and collapses consecutive exploration chatter in Steps lens', async () => {
    const view = makeSessionView();
    const [firstTurn, secondTurn] = view.turns;
    if (!firstTurn || !secondTurn) throw new Error('expected baseline turns');
    view.turns = [
      firstTurn,
      {
        id: 'turn-chatter-1',
        index: 2,
        prompt: 'Read helper utils',
        headline: 'Read helper utils',
        startedAt: '2026-04-01T12:02:40.000Z',
        endedAt: '2026-04-01T12:02:45.000Z',
        outcome: 'completed',
        activityCount: 2,
        files: [],
        linesAdded: 0,
        linesRemoved: 0,
        verifications: [],
        activities: [
          {
            callId: 'call-r-1',
            kind: 'fileRead',
            title: 'Read a.ts',
            toolName: 'Read',
            startedAt: '2026-04-01T12:02:41.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-r-1'],
          },
          {
            callId: 'call-r-2',
            kind: 'search',
            title: 'Grep foo',
            toolName: 'Grep',
            startedAt: '2026-04-01T12:02:42.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-r-2'],
          },
        ],
        claims: [],
      },
      {
        id: 'turn-chatter-2',
        index: 3,
        prompt: 'Inspect config',
        headline: 'Inspect config',
        startedAt: '2026-04-01T12:02:50.000Z',
        endedAt: '2026-04-01T12:02:55.000Z',
        outcome: 'completed',
        activityCount: 1,
        files: [],
        linesAdded: 0,
        linesRemoved: 0,
        verifications: [],
        activities: [
          {
            callId: 'call-r-3',
            kind: 'fileRead',
            title: 'Read tsconfig.json',
            toolName: 'Read',
            startedAt: '2026-04-01T12:02:51.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-r-3'],
          },
        ],
        claims: [],
      },
      { ...secondTurn, index: 4 },
    ];

    const mounted = await mountWithMiniDom(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="sequence"
        onRef={() => {}}
      />,
    );

    try {
      const html = mounted.html();
      expect(html).toContain('data-canvas-lens="sequence"');
      expect(html).toContain('Milestones');
      expect(html).toContain('Inspect daemon storage lifecycle and run tests');
      expect(html).toContain('Update App.tsx and commit');
      expect(html).toContain('2 exploration turns collapsed');
      expect(html).toContain('3 reads');
      expect(html).not.toContain('Read helper utils');

      const expandChatter = mounted.findByAttr('class', 'ms-chatter-toggle');
      expect(expandChatter).toBeDefined();
      await act(async () => {
        expandChatter?.dispatchClick();
      });
      expect(mounted.html()).toContain('Read helper utils');
      expect(mounted.html()).toContain('Inspect config');
    } finally {
      await mounted.unmount();
    }
  });

  it('renders coverage meter, two-line file rows, and excludes scratch/memory paths in Verification lens', () => {
    const view = makeSessionView();
    view.changes.files.push({
      path: '/Users/alice/.claude/projects/-Users-alice-repo/memory/MEMORY.md',
      changeCount: 1,
      linesAdded: 6,
      linesRemoved: 0,
      kinds: ['update'],
      firstChangedAt: '2026-04-01T12:04:30.000Z',
      lastChangedAt: '2026-04-01T12:04:30.000Z',
      lastCallId: 'call-mem-1',
      verifiedAfter: false,
      turnIndexes: [2],
    });
    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="verification"
        onRef={() => {}}
      />,
    );

    expect(html).toContain('data-canvas-lens="verification"');
    expect(html).toContain('Verification coverage');
    expect(html).toContain('1 of 2 edited files verified after last edit');
    expect(html).toContain('50% covered');
    expect(html).toContain('Verified files (1)');
    expect(html).toContain('Needs attention (3)');
    expect(html).toContain('ver-file-name');
    expect(html).toContain('ver-file-dir');
    expect(html).toContain('1 scratch or memory file excluded from repository coverage');
    expect(html).toContain('Edited after last verification');
    expect(html).toContain('Run final verification after UI edit');
  });

  it('integrates @salidium/project-map dependency edges and Ring 1 / Ring 2 blast-radius neighbors into the System lens', () => {
    const view = makeSessionView();
    const links: ExecutionLinks = {
      format: 'salidium.execution-links',
      version: 0,
      experimental: true,
      sessionId: 'sess-1',
      generatedAt: '2026-04-01T12:05:30.000Z',
      anchors: {
        atStart: null,
        atLatestTurnEnd: null,
      },
      repositories: [
        {
          root: '/repo',
          worktrees: ['/repo'],
          status: 'mapped',
          unavailable: null,
          commit: {
            id: 'a1b2c3d4e5f60123456789abcdef0123456789ab',
            chosen: 'latest-turn-end',
            provenance: 'observed',
          },
          commitTime: '2026-04-01T12:05:00.000Z',
          mapComplete: true,
        },
      ],
      files: [
        {
          path: '/repo/packages/daemon/src/daemon.ts',
          relativePath: 'packages/daemon/src/daemon.ts',
          repository: '/repo',
          worktree: '/repo',
          status: 'linked',
          node: 'file:packages/daemon/src/daemon.ts',
          role: null,
          modules: [
            {
              module: {
                id: 'module:package.json:packages/daemon',
                name: '@salidium/daemon',
                manifest: 'packages/daemon/package.json',
                ecosystem: 'npm',
              },
              kind: 'contains',
              provenance: 'observed',
              rule: 'nearest-package-json',
            },
          ],
          neighbours: [
            {
              direction: 'imports',
              edge: 'e:0000000000000001',
              kind: 'imports',
              provenance: 'observed',
              rule: 'ts-relative',
              node: 'file:packages/daemon/src/store.ts',
              nodeKind: 'file',
              path: 'packages/daemon/src/store.ts',
              name: null,
              role: null,
              changed: false,
              evidence: [{ path: 'packages/daemon/src/daemon.ts', line: 14 }],
            },
            {
              direction: 'imported-by',
              edge: 'e:0000000000000002',
              kind: 'imports',
              provenance: 'observed',
              rule: 'ts-relative',
              node: 'file:packages/daemon/src/daemon.test.ts',
              nodeKind: 'file',
              path: 'packages/daemon/src/daemon.test.ts',
              name: null,
              role: { value: 'test', provenance: 'inferred', rule: 'suffix:.test.ts' },
              changed: false,
              evidence: [{ path: 'packages/daemon/src/daemon.test.ts', line: 3 }],
            },
            {
              direction: 'imports',
              edge: 'e:0000000000000003',
              kind: 'imports',
              provenance: 'observed',
              rule: 'package-specifier',
              node: 'package:@salidium/core',
              nodeKind: 'external-package',
              path: null,
              name: '@salidium/core',
              role: null,
              changed: false,
              evidence: [{ path: 'packages/daemon/src/daemon.ts', line: 1 }],
            },
          ],
          neighboursTotal: 3,
          neighboursTruncated: false,
        },
        {
          path: '/repo/packages/ui/src/App.tsx',
          relativePath: 'packages/ui/src/App.tsx',
          repository: '/repo',
          worktree: '/repo',
          status: 'linked',
          node: 'file:packages/ui/src/App.tsx',
          role: null,
          modules: [
            {
              module: {
                id: 'module:package.json:packages/ui',
                name: '@salidium/ui',
                manifest: 'packages/ui/package.json',
                ecosystem: 'npm',
              },
              kind: 'contains',
              provenance: 'observed',
              rule: 'nearest-package-json',
            },
          ],
          neighbours: [
            {
              direction: 'imports',
              edge: 'e:0000000000000004',
              kind: 'imports-type',
              provenance: 'observed',
              rule: 'workspace-export',
              node: 'file:packages/daemon/src/daemon.ts',
              nodeKind: 'file',
              path: 'packages/daemon/src/daemon.ts',
              name: null,
              role: null,
              changed: true,
              evidence: [{ path: 'packages/ui/src/App.tsx', line: 8 }],
            },
          ],
          neighboursTotal: 1,
          neighboursTruncated: false,
        },
      ],
      filesTotal: 2,
      filesOmitted: 0,
      modules: [
        {
          repository: '/repo',
          module: {
            id: 'module:package.json:packages/daemon',
            name: '@salidium/daemon',
            manifest: 'packages/daemon/package.json',
            ecosystem: 'npm',
          },
          changedFiles: ['packages/daemon/src/daemon.ts'],
          dependents: [
            {
              module: {
                id: 'module:package.json:packages/cli',
                name: 'salidium',
                manifest: 'packages/cli/package.json',
                ecosystem: 'npm',
              },
              edge: 'e:0000000000000005',
              provenance: 'observed',
              rule: 'package-json-dependency',
            },
          ],
          dependentsTotal: 1,
          dependentsTruncated: false,
        },
      ],
      mapElementsWithheld: 0,
      modulesTruncated: false,
    };

    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        executionLinks={links}
        onRef={() => {}}
      />,
    );

    expect(html).toContain('Code Map &amp; Impact');
    expect(html).toContain('a1b2c3d');
    expect(html).toContain('Latest Turn End');
    expect(html).toContain('Imports (2)');
    expect(html).toContain('1 file · 1 pkg');
    expect(html).toContain('Edited Files (2)');
    expect(html).toContain('1 Linked Edit');
    expect(html).toContain('packages/ui/src/App.tsx');
    expect(html).toContain('packages/daemon/src/store.ts');
    expect(html).not.toContain('workspace-export');
    expect(html).not.toContain('L8');
    expect(html).toContain('↳ daemon.ts');
    expect(html).toContain('↑ App.tsx');
    expect(html).toContain('@salidium/core');
    expect(html).toContain('Dependents &amp; Tests (2)');
    expect(html).toContain('1 Unedited Caller');
    expect(html).toContain('packages/daemon/src/daemon.test.ts');
    expect(html).toContain('Test Suite');
    expect(html).toContain('Dependent Package');
    expect(html).toContain('packages/cli/package.json');
    expect(html).not.toContain('package-json-dependency');
  });

  it('renders unmapped repository opt-in action in the System lens when project-map is not yet allowed', () => {
    const view = makeSessionView();
    const links: ExecutionLinks = {
      format: 'salidium.execution-links',
      version: 0,
      experimental: true,
      sessionId: 'sess-1',
      generatedAt: '2026-04-01T12:05:30.000Z',
      anchors: {
        atStart: null,
        atLatestTurnEnd: null,
      },
      repositories: [
        {
          root: '/repo',
          worktrees: ['/repo'],
          status: 'not-opted-in',
          unavailable: null,
          commit: null,
          commitTime: null,
          mapComplete: null,
        },
      ],
      files: [
        {
          path: '/repo/packages/daemon/src/daemon.ts',
          relativePath: 'packages/daemon/src/daemon.ts',
          repository: '/repo',
          worktree: '/repo',
          status: 'repository-not-mapped',
          node: null,
          role: null,
          modules: [],
          neighbours: [],
          neighboursTotal: 0,
          neighboursTruncated: false,
        },
      ],
      filesTotal: 1,
      filesOmitted: 0,
      modules: [],
      mapElementsWithheld: 0,
      modulesTruncated: false,
    };

    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        executionLinks={links}
        onRef={() => {}}
      />,
    );

    expect(html).toContain('Allow local read-only mapping');
    expect(html).toContain('Allow repository');
    expect(html).toContain('npx salidium map allow /repo');
  });

  it('promotes 0. Failure Causal Chain via salidium.canvas-spec/v1 when a verification check fails', () => {
    const view = makeSessionView();
    view.verified.runs.push({
      id: 'ver-fail-1',
      callId: 'call-fail-test',
      at: '2026-04-01T12:04:00.000Z',
      label: '1/15 tests failed (vitest)',
      method: 'test',
      runner: 'vitest',
      outcome: 'fail',
      counts: { passed: 14, failed: 1, total: 15 },
      scope: 'full',
      exit: { code: 1, observation: 'explicit' },
      epistemic: 'observed',
      caveats: [],
      stale: false,
      command: 'npx vitest run',
      failureExcerpt: 'AssertionError: expected SessionCanvas to include blast-radius edge',
      turnIndex: 2,
    });

    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        onRef={() => {}}
      />,
    );

    expect(html).toContain('data-dil-block="failure-chain"');
    expect(html).toContain('Failing Check');
    expect(html).toContain('1. Edited Before Failure');
    expect(html).toContain('2. Failing Command');
    expect(html).toContain('3. Error Output');
    expect(html).toContain('AssertionError: expected SessionCanvas to include blast-radius edge');
  });

  it('applies direct Webflow-style canvas layout, surface, connector, and block visibility controls', () => {
    const view = makeSessionView();
    useAppStore.getState().updateCanvasStyleConfig({
      fillMode: 'gradient',
      canvasBgPrimary: '#182436',
      canvasBgSecondary: '#0f1722',
      cardBgColor: '#1e2c42',
      cardBgOpacity: 82,
      cardBlurPx: 18,
      cornerRadiusPx: 20,
      cardPaddingPx: 22,
      cardGapPx: 14,
      connectorStyle: 'step',
      connectorColor: '#5899e2',
      connectorWidthPx: 2,
      sectionMarker: 'number',
      sections: {
        ...DEFAULT_CANVAS_STYLE_CONFIG.sections,
        checksAndReview: false,
      },
    });

    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        onRef={() => {}}
      />,
    );

    expect(html).toContain('data-section-marker="number"');
    expect(html).toContain('data-connector-style="step"');
    expect(html).toContain('--custom-radius:20px');
    expect(html).toContain('--custom-card-blur:18px');
    expect(html).toContain('data-testid="session-cmdk-btn"');
    // Verification block hidden via direct layout toggle
    expect(html).not.toContain('Checks &amp; Review');
    // No hardcoded preset names
    expect(html).not.toContain('Noveuis Mist');
    expect(html).not.toContain('Obsidian Cosmos');

    expect(buildConnectorPath('step', 0, 10, 100, 50)).toBe('M 0 10 L 50 10 L 50 50 L 100 50');
    expect(buildConnectorPath('straight', 0, 10, 100, 50)).toBe('M 0 10 L 100 50');

    const vars = canvasStyleToInlineVars(useAppStore.getState().canvasStyleConfig);
    expect(vars['--custom-radius']).toBe('20px');
    expect(vars['--custom-card-blur']).toBe('18px');
  });

  it('enforces perceptual contrast guardrails across all 3 elevation tiers for white-on-white and dark-on-dark configs', () => {
    const whiteOnWhite = canvasStyleToInlineVars({
      ...DEFAULT_CANVAS_STYLE_CONFIG,
      canvasBgPrimary: '#ffffff',
      cardBgColor: '#ffffff',
      cardBgOpacity: 100,
      borderColor: '#ffffff',
      borderWidthPx: 0,
      textColor: '#f5f5f5',
      mutedTextColor: '#eeeeee',
    });

    // Even when borderWidthPx is 0, effective hairline border width is preserved
    expect(whiteOnWhite['--custom-border-width']).toBe('0.75px');
    // Card fill is nudged off pure #ffffff so Tier 1 is distinct from Tier 0
    expect(whiteOnWhite['--custom-card-bg']).not.toBe('rgba(255, 255, 255, 1.00)');

    const tier2Rgb = parseHexRgb(whiteOnWhite['--custom-card-subtle-bg'] ?? '');
    const borderRgb = parseHexRgb(whiteOnWhite['--custom-border-color'] ?? '');
    const innerBorderRgb = parseHexRgb(whiteOnWhite['--custom-inner-border-color'] ?? '');
    const textRgb = parseHexRgb(whiteOnWhite['--custom-text-color'] ?? '');
    const mutedRgb = parseHexRgb(whiteOnWhite['--custom-muted-color'] ?? '');
    expect(tier2Rgb).not.toBeNull();
    expect(borderRgb).not.toBeNull();
    expect(innerBorderRgb).not.toBeNull();
    expect(textRgb).not.toBeNull();
    expect(mutedRgb).not.toBeNull();

    if (tier2Rgb && innerBorderRgb && textRgb && mutedRgb) {
      expect(contrastRatio(innerBorderRgb, tier2Rgb)).toBeGreaterThanOrEqual(1.3);
      expect(contrastRatio(textRgb, tier2Rgb)).toBeGreaterThanOrEqual(4.2);
      expect(contrastRatio(mutedRgb, tier2Rgb)).toBeGreaterThanOrEqual(2.8);
    }

    const darkOnDark = canvasStyleToInlineVars({
      ...DEFAULT_CANVAS_STYLE_CONFIG,
      canvasBgPrimary: '#0d1117',
      cardBgColor: '#0d1117',
      cardBgOpacity: 100,
      borderColor: '#0d1117',
      textColor: '#111827',
    });
    const darkTier2Rgb = parseHexRgb(darkOnDark['--custom-card-subtle-bg'] ?? '');
    const darkTextRgb = parseHexRgb(darkOnDark['--custom-text-color'] ?? '');
    expect(darkTier2Rgb).not.toBeNull();
    expect(darkTextRgb).not.toBeNull();
    if (darkTier2Rgb && darkTextRgb) {
      expect(oklabLightness(darkTier2Rgb)).toBeGreaterThan(oklabLightness([13, 17, 23]) + 0.04);
      expect(contrastRatio(darkTextRgb, darkTier2Rgb)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('shows the last request and the last answer whole, and no sentence made from file names', () => {
    const view = makeSessionView();
    const request = `Add studio lenses.\n\n${'Keep every name as it is. '.repeat(30)}THE END`;
    const answer = `## Done\n\n${'The lenses are in. '.repeat(100)}\n\n- \`App.tsx\` has **both**\n\n| Test | Result |\n|---|---|\n| lens | passed |\n\n\`\`\`\nnpm test\n\`\`\`\n\nNot pushed.`;
    if (view.report.ask) view.report.ask.text = request;
    const [last] = view.turns.slice(-1);
    if (last) last.lastMessage = answer;
    const page = (lens: 'brief' | 'system', explained?: Explanation) =>
      renderToStaticMarkup(
        <SessionCanvas
          view={view}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={explained}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus={explained ? 'generated' : 'disabled'}
          explanationCadence="off"
          lens={lens}
          onRef={() => {}}
        />,
      );
    for (const html of [page('brief'), page('system'), page('brief', makeExplanation())]) {
      expect(html).toContain(request);
      expect(html).toContain('The lenses are in. '.repeat(100).trim());
      for (const part of [
        '<h3>Done</h3>',
        '<code>App.tsx</code> has <strong>both</strong>',
        '<th>Result</th>',
        '<td>passed</td>',
        '<pre>npm test</pre>',
        '<p>Not pushed.</p>',
      ])
        expect(html).toContain(part);
      expect(html).not.toMatch(/data-move-kind|No answer to this request|Modified <|Removed </);
    }
    const brief = page('brief');
    for (const part of ['Session brief', 'Changed files', 'Observed directly from this session'])
      expect(brief).toContain(part);
  });

  it('says when the last request has no recorded answer, and whose answer it shows then', () => {
    const view = makeSessionView();
    const [first, last] = view.turns;
    if (!first || !last) throw new Error('the session has two turns');
    first.lastMessage = 'The first part is in.';
    last.lastMessage = undefined;
    if (view.report.ask) view.report.ask.at = last.startedAt;
    const page = () => renderToStaticMarkup(<LastExchange view={view} />);
    expect(page()).toContain('No answer to this request is recorded.');
    expect(page()).toMatch(/Answer to an earlier request.*The first part is in\./);
    view.strip.status = 'working';
    expect(page()).toContain('No answer to this request is recorded yet.');
    last.lastMessage = 'All of it is in.';
    expect(page()).toMatch(/Last answer.*All of it is in\./);
    expect(page()).not.toMatch(/No answer|earlier|The first part/);
  });

  it('renders Summary lead card in Overview and supports toggling it via sections.briefLead', () => {
    const view = makeSessionView();
    const htmlWithBriefLead = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        onRef={() => {}}
      />,
    );

    expect(htmlWithBriefLead).toContain('ev-brief-lead-card');
    expect(htmlWithBriefLead).toContain('Needs verification');
    expect(htmlWithBriefLead).toContain('Open brief');

    useAppStore.getState().updateCanvasStyleConfig({
      sections: {
        ...DEFAULT_CANVAS_STYLE_CONFIG.sections,
        briefLead: false,
      },
    });

    const htmlWithoutBriefLead = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        onRef={() => {}}
      />,
    );

    expect(htmlWithoutBriefLead).not.toContain('ev-brief-lead-card');
  });

  it('says that a check fails now, and that it passed before only when it did', () => {
    const view = makeSessionView();
    const [file] = view.changes.files;
    const [test] = view.verified.runs;
    if (!file || !test) throw new Error('the view has a file and a run');
    const failed = {
      ...test,
      callId: 'f',
      turnIndex: 2,
      at: '2026-04-01T13:00:00.000Z',
      outcome: 'fail' as const,
    };
    const shown = (runs: SessionView['verified']['runs'], lens: 'system' | 'sequence') =>
      renderToStaticMarkup(
        <SessionCanvas
          view={{ ...view, verified: { ...view.verified, runs } }}
          sessionId="sess-1"
          provider="claude-code"
          cwd="/repo"
          displayedExplanation={undefined}
          showingPersonalized={false}
          hasAlternate={false}
          personalizerOpen={false}
          onClosePersonalizer={() => {}}
          hasCurrentPresentation={false}
          explanationStatus="disabled"
          explanationCadence="off"
          lens={lens}
          initialDeltaScope={{ kind: 'turn', turnIndex: 2 }}
          onRef={() => {}}
        />,
      );
    expect(shown([failed], 'system')).toContain('changed, and a check fails now');
    expect(shown([failed, test], 'system')).toContain(
      'changed, and a check that passed before fails now',
    );
    expect(shown([failed], 'sequence')).toContain('check fails');
    for (const lens of ['system', 'sequence'] as const)
      expect(shown([failed], lens)).not.toMatch(/regressed/i);
    expect(DRIFT_BADGE_META.regressed.label).toBe('A check fails now');
  });

  it('renders epistemic Delta Scope bar, invalidated (✓→?) drift badges, Checks lens tab, and InlineEvidencePopover', () => {
    const view = makeSessionView();
    const firstFile = view.changes.files[0];
    if (firstFile) {
      firstFile.reason = {
        text: 'Extracted topology brushing state into SessionCanvas',
        epistemic: 'reported',
        refs: ['claim-1'],
        at: '2026-04-01T12:01:00.000Z',
        author: 'agent',
      };
    }

    const htmlDelta = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        initialDeltaScope={{ kind: 'since-last-pass' }}
        onRef={() => {}}
      />,
    );

    expect(htmlDelta).toContain('data-delta-active="true"');
    expect(htmlDelta).toContain('canvas-delta-bar');
    expect(htmlDelta).toContain('Since last passing check');
    expect(htmlDelta).toContain('1 invalidated (✓→?)');
    expect(htmlDelta).toContain('Checks');

    const popoverHtml = renderToStaticMarkup(
      <InlineEvidencePopover
        target={{
          nodeKind: 'modified',
          path: '/repo/packages/daemon/src/daemon.ts',
          callId: 'call-1',
        }}
        view={view}
        cwd="/repo"
        onClose={() => {}}
        onRef={() => {}}
        onAddSteeringIntent={() => {}}
      />,
    );

    expect(popoverHtml).toContain('ev-inline-popover');
    expect(popoverHtml).toContain('Agent note');
    expect(popoverHtml).toContain('Extracted topology brushing state into SessionCanvas');
    expect(popoverHtml).toContain('Open Raw Diff Record');
    expect(popoverHtml).toContain('+ Steer: Revert Edit');
    expect(popoverHtml).toContain('+ Steer: Reroute Boundary');
  });

  it('renders Grounded View Algebra bar and Counterfactual Steering Brief panel with planned epistemic posture and SVG topology simulation', () => {
    const view = makeSessionView();
    const links: ExecutionLinks = {
      format: 'salidium.execution-links',
      version: 0,
      experimental: true,
      sessionId: 'sess-1',
      generatedAt: '2026-04-01T12:05:30.000Z',
      anchors: { atStart: null, atLatestTurnEnd: null },
      repositories: [
        {
          root: '/repo',
          worktrees: ['/repo'],
          status: 'mapped',
          unavailable: null,
          commit: null,
          commitTime: null,
          mapComplete: true,
        },
      ],
      files: [
        {
          path: '/repo/packages/daemon/src/daemon.ts',
          relativePath: 'packages/daemon/src/daemon.ts',
          repository: '/repo',
          worktree: '/repo',
          status: 'linked',
          node: 'file:packages/daemon/src/daemon.ts',
          role: null,
          modules: [],
          neighbours: [
            {
              direction: 'imported-by',
              edge: 'e:caller-cli',
              kind: 'imports',
              provenance: 'observed',
              rule: 'ts-relative',
              node: 'file:packages/cli/src/daemonLaunch.ts',
              nodeKind: 'file',
              path: 'packages/cli/src/daemonLaunch.ts',
              name: null,
              role: null,
              changed: false,
              evidence: [{ path: 'packages/cli/src/daemonLaunch.ts', line: 9 }],
            },
          ],
          neighboursTotal: 1,
          neighboursTruncated: false,
        },
      ],
      filesTotal: 1,
      filesOmitted: 0,
      mapElementsWithheld: 0,
      modules: [],
      modulesTruncated: false,
    };

    const htmlFilter = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        executionLinks={links}
        initialViewQuery="revert App.tsx"
        onRef={() => {}}
      />,
    );

    expect(htmlFilter).toContain('canvas-algebra-bar');
    expect(htmlFilter).toContain('+ Apply Steer: [REVERT-EDIT] App.tsx');

    const htmlSteer = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        executionLinks={links}
        initialSteeringIntents={[
          {
            id: 'steer-1',
            action: 'reroute-via',
            targetPath: '/repo/packages/daemon/src/daemon.ts',
            viaPath: 'packages/daemon/src/adapter.ts',
            note: 'Preserve daemonLaunch contract',
            epistemic: 'planned',
          },
        ]}
        onRef={() => {}}
      />,
    );

    expect(htmlSteer).toContain('canvas-steering-panel');
    expect(htmlSteer).toContain('data-epistemic="planned"');
    expect(htmlSteer).toContain('Next instructions');
    expect(htmlSteer).toContain(
      'Reroute `/repo/packages/daemon/src/daemon.ts` changes through `packages/daemon/src/adapter.ts`',
    );
    expect(htmlSteer).toContain('is-counterfactual-severed');
    expect(htmlSteer).toContain('is-counterfactual-reroute');
    expect(htmlSteer).toContain('via adapter.ts');
    expect(htmlSteer).toContain('is-steer-protected');
    expect(htmlSteer).toContain('PROTECTED');
    expect(htmlSteer).toContain('Decoupled (planned)');
    expect(htmlSteer).toContain('Copy instructions');

    const htmlSequenceSteer = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="sequence"
        executionLinks={links}
        initialSteeringIntents={[
          {
            id: 'steer-1',
            action: 'reroute-via',
            targetPath: '/repo/packages/daemon/src/daemon.ts',
            viaPath: 'packages/daemon/src/adapter.ts',
            epistemic: 'planned',
          },
        ]}
        onRef={() => {}}
      />,
    );

    expect(htmlSequenceSteer).toContain('Planned next step');
    expect(htmlSequenceSteer).toContain('✓ protected daemonLaunch.ts');
    expect(htmlSequenceSteer).toContain('daemon.ts via adapter.ts');
    expect(htmlSequenceSteer).toContain('run pnpm test');
  });

  it('renders touch-first View Algebra toggle, 1-tap preset chips, tap-to-pin hooks, and a capture of the screen among the checks', () => {
    const view = makeSessionView();
    const capture = {
      id: 'ver-noru-1',
      callId: 'call-noru-cap',
      at: '2026-04-01T12:04:30.000Z',
      label: 'capture_01J9NORUFLOW · main_display · 2732x2048',
      method: 'test',
      runner: 'noru',
      outcome: 'pass',
      scope: 'full',
      exit: { code: 0, observation: 'explicit' },
      epistemic: 'observed',
      caveats: [],
      stale: false,
      command: 'noru:get_latest_capture',
      turnIndex: 2,
    } satisfies SessionView['verified']['runs'][number];
    view.verified.runs.push(capture);
    view.verified.summary.push({ ...capture, laterUnreadable: 0 });

    const html = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        initialViewQuery="drift:invalidated"
        onRef={() => {}}
      />,
    );

    expect(html).toContain('data-testid="view-algebra-toggle"');
    expect(html).toContain('data-testid="dock-tray-filter"');
    expect(html).toContain('data-testid="view-algebra-preset"');
    for (const words of ['Unverified files', 'Failed checks', 'Unedited callers'])
      expect(html).toContain(`>${words}</button>`);
    // The one that was typed is shown as it was typed.
    expect(html.match(/(?:drift|status):[\w-]+/g)).toEqual([
      'drift:invalidated',
      'drift:invalidated',
    ]);
    expect(html).toContain('title="noru:get_latest_capture"');
  });

  it('fetches api.sessionLinks when executionLinks prop is omitted, lighting up Brief and View Algebra with AST callers', async () => {
    const view = makeSessionView();
    const fetchedLinks: UiExecutionLinks = {
      format: 'salidium.execution-links',
      version: 0,
      experimental: true,
      sessionId: 'sess-live-fetch',
      generatedAt: '2026-04-01T12:05:30.000Z',
      anchors: { atStart: null, atLatestTurnEnd: null },
      repositories: [
        {
          root: '/repo',
          worktrees: ['/repo'],
          status: 'mapped',
          unavailable: null,
          commit: null,
          commitTime: null,
          mapComplete: true,
        },
      ],
      files: [
        {
          path: '/repo/packages/daemon/src/daemon.ts',
          relativePath: 'packages/daemon/src/daemon.ts',
          repository: '/repo',
          worktree: '/repo',
          status: 'linked',
          node: 'file:packages/daemon/src/daemon.ts',
          role: null,
          modules: [],
          neighbours: [
            {
              direction: 'imported-by',
              edge: 'e:caller-open',
              kind: 'imports',
              provenance: 'observed',
              rule: 'ts-relative',
              node: 'file:packages/cli/src/daemonLaunch.ts',
              nodeKind: 'file',
              path: 'packages/cli/src/daemonLaunch.ts',
              name: null,
              role: null,
              changed: false,
              evidence: [{ path: 'packages/cli/src/daemonLaunch.ts', line: 9 }],
            },
          ],
          neighboursTotal: 1,
          neighboursTruncated: false,
        },
      ],
      filesTotal: 1,
      filesOmitted: 0,
      mapElementsWithheld: 0,
      modules: [],
      modulesTruncated: false,
    };

    const sessionLinksMock = vi.fn(async () => fetchedLinks);
    useAppStore.setState({
      api: { sessionLinks: sessionLinksMock } as unknown as ApiClient,
    });

    const mounted = await mountWithMiniDom(
      <SessionCanvas
        view={view}
        sessionId="sess-live-fetch"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        initialViewQuery="unedited callers"
        onRef={() => {}}
      />,
    );

    expect(sessionLinksMock).toHaveBeenCalledTimes(1);
    expect(sessionLinksMock).toHaveBeenCalledWith('sess-live-fetch', expect.any(AbortSignal));

    const html = mounted.html();
    expect(html).toContain('daemonLaunch.ts');
    expect(html).toContain('Filter');
    await mounted.unmount();

    // When executionLinks IS passed explicitly, zero network calls occur
    sessionLinksMock.mockClear();
    const explicitMount = await mountWithMiniDom(
      <SessionCanvas
        view={view}
        sessionId="sess-explicit"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        executionLinks={fetchedLinks}
        onRef={() => {}}
      />,
    );
    expect(sessionLinksMock).not.toHaveBeenCalled();
    await explicitMount.unmount();

    // At an earlier moment the links of the whole session would name later files
    for (const lens of ['system', 'brief', 'sequence', 'verification'] as const) {
      const at = async (scrubTs: string | undefined) => {
        const canvas = await mountWithMiniDom(
          <SessionCanvas
            view={view}
            sessionId={`sess-${lens}-${scrubTs}`}
            provider="claude-code"
            cwd="/repo"
            displayedExplanation={undefined}
            showingPersonalized={false}
            hasAlternate={false}
            personalizerOpen={false}
            onClosePersonalizer={() => {}}
            hasCurrentPresentation={false}
            explanationStatus="disabled"
            explanationCadence="off"
            lens={lens}
            scrubTs={scrubTs}
            onRef={() => {}}
          />,
        );
        const said = canvas.html();
        await canvas.unmount();
        return said;
      };
      const sentence =
        'The code map covers the whole session, so it is left out at an earlier moment.';
      sessionLinksMock.mockClear();
      const past = await at('2026-04-01T12:01:00.000Z');
      expect(sessionLinksMock).not.toHaveBeenCalled();
      expect(past).not.toContain('daemonLaunch.ts');
      expect(past.includes(sentence)).toBe(lens === 'system');
      expect(await at(undefined)).not.toContain(sentence);
      expect(sessionLinksMock).toHaveBeenCalledTimes(1);
    }
  });

  it('opens the Project Map in the past with a sentence, and with the map again in the present', async () => {
    const sessionLinks = vi.fn(() => new Promise<never>(() => {}));
    useAppStore.setState({ api: { sessionLinks } as unknown as ApiClient, panel: 'where' });
    const said = async (past: boolean) => {
      const panel = await mountWithMiniDom(
        <WhereItSitsPanel sessionId="sess-1" changedKey="1" past={past} />,
      );
      const html = panel.html();
      await panel.unmount();
      return html;
    };
    expect(await said(true)).toContain('covers the whole session');
    expect(sessionLinks).not.toHaveBeenCalled();
    expect(await said(false)).toContain('Loading project map');
    expect(sessionLinks).toHaveBeenCalledTimes(1);
    useAppStore.setState({ panel: undefined });
  });

  it('renders causal freshness banners for concurrent-collision, superseded-by-session, and head-drifted while staying silent when current', () => {
    const view = makeSessionView();
    const baseLinks: UiExecutionLinks = {
      format: 'salidium.execution-links',
      version: 0,
      experimental: true,
      sessionId: 'sess-1',
      generatedAt: '2026-04-01T12:05:30.000Z',
      anchors: { atStart: null, atLatestTurnEnd: null },
      repositories: [],
      files: [],
      filesTotal: 0,
      filesOmitted: 0,
      mapElementsWithheld: 0,
      modules: [],
      modulesTruncated: false,
    };

    const currentHtml = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        executionLinks={{
          ...baseLinks,
          freshness: {
            state: 'current',
            epistemic: 'observed',
            summary: 'Current with working tree',
          },
        }}
        onRef={() => {}}
      />,
    );
    expect(currentHtml).not.toContain('canvas-freshness-strip');

    const sameWorktreeCollisionHtml = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        executionLinks={{
          ...baseLinks,
          freshness: {
            state: 'concurrent-collision',
            epistemic: 'observed',
            summary: 'Concurrent edit in main worktree',
            concurrentCollisions: [
              {
                sessionId: 'claude-code:peer-live',
                sessionTitle: 'Refactor daemon store',
                status: 'working',
                sameWorktree: true,
                branch: 'feat/store',
                sharedFiles: ['packages/daemon/src/daemon.ts'],
                sharedDependents: ['packages/cli/src/open.ts'],
              },
            ],
          },
        }}
        onRef={() => {}}
      />,
    );
    expect(sameWorktreeCollisionHtml).toContain('canvas-freshness-strip');
    expect(sameWorktreeCollisionHtml).toContain('Live collision in same worktree');
    expect(sameWorktreeCollisionHtml).toContain('1 shared file · 1 shared caller');
    expect(sameWorktreeCollisionHtml).toContain('href="#/s/claude-code%3Apeer-live"');
    expect(sameWorktreeCollisionHtml).toContain('Refactor daemon store');

    const idlePeerHtml = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        executionLinks={{
          ...baseLinks,
          crossLaneOverlaps: [
            {
              sessionId: 'claude-code:peer-idle',
              status: 'idle',
              sameWorktree: true,
              sharedFiles: ['packages/daemon/src/daemon.ts'],
              sharedDependents: [],
            },
          ],
        }}
        onRef={() => {}}
      />,
    );
    expect(idlePeerHtml).toContain('Overlap in same worktree');
    expect(idlePeerHtml).not.toContain('Live collision');

    const crossWorktreeHtml = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        executionLinks={{
          ...baseLinks,
          crossLaneOverlaps: [
            {
              sessionId: 'codex:lane-2',
              sessionTitle: 'CLI flag update',
              status: 'working',
              sameWorktree: false,
              worktreeName: 'wt-cli',
              sharedFiles: [],
              sharedDependents: ['packages/cli/src/main.ts'],
            },
          ],
        }}
        onRef={() => {}}
      />,
    );
    expect(crossWorktreeHtml).toContain('Cross-worktree overlap');
    expect(crossWorktreeHtml).toContain('href="#/s/codex%3Alane-2"');

    const supersededHtml = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        executionLinks={{
          ...baseLinks,
          freshness: {
            state: 'superseded-by-session',
            epistemic: 'observed',
            summary: 'Modified later by 1 session',
            supersedingSessions: [
              {
                sessionId: 'codex:followup-9',
                sessionTitle: 'Fix App.tsx regression',
                status: 'ended',
                sharedFiles: ['/repo/packages/ui/src/App.tsx'],
                verifiedAfter: true,
              },
            ],
          },
        }}
        onRef={() => {}}
      />,
    );
    expect(supersededHtml).toContain('Session snapshot · Modified later by 1 session');
    expect(supersededHtml).toContain('Re-verified ✓');
    expect(supersededHtml).toContain('href="#/s/codex%3Afollowup-9"');

    const driftedHtml = renderToStaticMarkup(
      <SessionCanvas
        view={view}
        sessionId="sess-1"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="brief"
        executionLinks={{
          ...baseLinks,
          freshness: {
            state: 'head-drifted',
            epistemic: 'observed',
            summary: 'HEAD advanced',
            anchoredHead: '11111112222222',
            currentHead: '88888889999999',
          },
        }}
        onRef={() => {}}
      />,
    );
    expect(driftedHtml).toContain('Repository HEAD advanced since this session ended');
    expect(driftedHtml).toContain('1111111 → 8888888');
  });

  it('renders VerificationMatrixLens Plan & Claim Grounding badges, static-check ◇ glyph, and full-disclosure +N more expanders', async () => {
    const view = makeSessionView();
    view.changes.files = Array.from({ length: 14 }, (_, i) => ({
      path: `/repo/packages/daemon/src/mod-${i + 1}.ts`,
      changeCount: 1,
      linesAdded: 5,
      linesRemoved: 1,
      kinds: ['update'],
      firstChangedAt: '2026-04-01T12:01:00.000Z',
      lastChangedAt: '2026-04-01T12:01:00.000Z',
      lastCallId: `call-mod-${i + 1}`,
      verifiedAfter: true,
      verificationLevel: i === 0 ? 'static-check' : 'test',
      verifiedBy: i === 0 ? 'tsc --build' : '42/42 tests passed',
      turnIndexes: [1],
    }));

    view.grounding = {
      stalePlan: true,
      counts: {
        corroborated: 1,
        staticChecked: 1,
        implementedUnverified: 0,
        announcedOnly: 0,
        contradicted: 0,
        superseded: 0,
      },
      planItems: [
        {
          id: 'plan-1',
          text: 'Harden mod-2.ts and run unit tests',
          status: 'completed',
          grounding: 'corroborated',
          epistemic: 'observed',
          citedFiles: ['packages/daemon/src/mod-2.ts'],
          matchedFiles: ['/repo/packages/daemon/src/mod-2.ts'],
          refs: ['call-mod-2'],
        },
        {
          id: 'plan-2',
          text: 'Migrate packages/cli/src/neverTouched.ts',
          status: 'completed',
          grounding: 'unverifiable',
          reason: 'No edit of neverTouched.ts was recorded',
          epistemic: 'reported',
          citedFiles: ['packages/cli/src/neverTouched.ts'],
          matchedFiles: [],
          refs: [],
        },
      ],
      claims: [
        {
          id: 'claim-1',
          seq: 8,
          ts: '2026-04-01T12:03:00.000Z',
          kind: 'verification',
          text: 'Typechecked mod-1.ts cleanly',
          grounding: 'static-checked',
          epistemic: 'reported',
          citedFiles: ['packages/daemon/src/mod-1.ts'],
          matchedFiles: ['/repo/packages/daemon/src/mod-1.ts'],
          refs: ['call-mod-1'],
        },
        {
          id: 'claim-2',
          seq: 9,
          ts: '2026-04-01T12:04:00.000Z',
          kind: 'verification',
          text: 'All integration suites passed',
          grounding: 'unverifiable',
          reason: 'No test run was recorded before this',
          epistemic: 'reported',
          citedFiles: [],
          matchedFiles: [],
          refs: [],
        },
      ],
    };

    const mounted = await mountWithMiniDom(
      <SessionCanvas
        view={view}
        sessionId="sess-grounding"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="verification"
        onRef={() => {}}
      />,
    );

    const initialHtml = mounted.html();
    const said = initialHtml.slice(initialHtml.indexOf('What the agent said'));
    expect(said).toContain('All integration suites passed');
    expect(said).toContain('No test run was recorded before this.');
    expect(said).toContain('Migrate packages/cli/src/neverTouched.ts');
    expect(said).toContain('No edit of neverTouched.ts was recorded.');
    expect(said).toContain('mod-2.ts was changed. ');
    expect(initialHtml).not.toMatch(/contradict|announced|grounding|proven/i);
    expect(initialHtml).toContain(
      'Static check passed (typecheck/build) · no test run is recorded after the edit',
    );
    expect(initialHtml).toContain('◇');
    expect(initialHtml).toContain('Show all 14 files (+2 more)');
    expect(initialHtml).not.toContain('mod-14.ts');

    const expandBtn = mounted.findButtonByText('Show all 14 files (+2 more)');
    expect(expandBtn).toBeDefined();
    await act(async () => {
      expandBtn?.dispatchClick();
    });

    const expandedHtml = mounted.html();
    expect(expandedHtml).toContain('mod-13.ts');
    expect(expandedHtml).toContain('mod-14.ts');
    await mounted.unmount();
  });

  it('supports multi-subagent (Subagent 2) Delta Scope selection, independent Filter vs Steer toggles, and symbol/overlay topology indicators', async () => {
    const view = makeSessionView();
    const secondFile = view.changes.files[1];
    if (secondFile) {
      secondFile.lastAgentId = 'sub-2';
    }
    view.subagents.push({
      id: 'sub-2',
      agentType: 'implementer',
      description: 'Update UI App shell',
      startedAt: '2026-04-01T12:03:10.000Z',
      endedAt: '2026-04-01T12:04:15.000Z',
      toolCalls: 3,
      filesChanged: ['/repo/packages/ui/src/App.tsx'],
      eventId: 'ev-sub-2',
    });

    const links: UiExecutionLinks = {
      format: 'salidium.execution-links',
      version: 0,
      experimental: true,
      sessionId: 'sess-subagents',
      generatedAt: '2026-04-01T12:05:30.000Z',
      anchors: { atStart: null, atLatestTurnEnd: null },
      repositories: [
        {
          root: '/repo',
          worktrees: ['/repo'],
          status: 'mapped',
          unavailable: null,
          commit: null,
          commitTime: null,
          mapComplete: true,
        },
      ],
      files: [
        {
          path: '/repo/packages/daemon/src/daemon.ts',
          relativePath: 'packages/daemon/src/daemon.ts',
          repository: '/repo',
          worktree: '/repo',
          status: 'linked',
          node: 'file:packages/daemon/src/daemon.ts',
          role: null,
          surfaceChanged: 'internal-only',
          overlay: 'working-tree',
          modules: [],
          neighbours: [
            {
              direction: 'imported-by',
              edge: 'e:sym-1',
              kind: 'imports',
              provenance: 'observed',
              rule: 'ts-relative',
              node: 'file:packages/cli/src/open.ts',
              nodeKind: 'file',
              path: 'packages/cli/src/open.ts',
              name: null,
              role: null,
              changed: false,
              impactKind: 'symbol-impacted',
              importedSymbols: ['startDaemon'],
              overlay: 'working-tree',
              evidence: [{ path: 'packages/cli/src/open.ts', line: 4 }],
            },
            {
              direction: 'imported-by',
              edge: 'e:sym-2',
              kind: 'imports',
              provenance: 'observed',
              rule: 'ts-relative',
              node: 'file:packages/cli/src/status.ts',
              nodeKind: 'file',
              path: 'packages/cli/src/status.ts',
              name: null,
              role: null,
              changed: false,
              impactKind: 'file-coupled',
              importedSymbols: ['DAEMON_VERSION'],
              evidence: [{ path: 'packages/cli/src/status.ts', line: 2 }],
            },
          ],
          neighboursTotal: 2,
          neighboursTruncated: false,
        },
      ],
      filesTotal: 1,
      filesOmitted: 0,
      mapElementsWithheld: 0,
      modules: [],
      modulesTruncated: false,
    };

    const mounted = await mountWithMiniDom(
      <SessionCanvas
        view={view}
        sessionId="sess-subagents"
        provider="claude-code"
        cwd="/repo"
        displayedExplanation={undefined}
        showingPersonalized={false}
        hasAlternate={false}
        personalizerOpen={false}
        onClosePersonalizer={() => {}}
        hasCurrentPresentation={false}
        explanationStatus="disabled"
        explanationCadence="off"
        lens="system"
        executionLinks={links}
        onRef={() => {}}
      />,
    );

    try {
      const baseHtml = mounted.html();
      expect(baseHtml).toContain('Live Uncommitted');
      expect(baseHtml).toContain('Internal Edit');
      expect(baseHtml).toContain('Symbol Impact');
      expect(baseHtml).toContain('imports startDaemon');
      expect(baseHtml).toContain('Other Symbol');

      // All 4 primary views are immediately visible in the single topbar without a dropdown
      expect(baseHtml).toContain('data-dock-view="brief"');
      expect(baseHtml).toContain('data-dock-view="system"');
      expect(baseHtml).toContain('data-dock-view="sequence"');
      expect(baseHtml).toContain('data-dock-view="verification"');

      // Touch-first Filter toggle is directly visible (1 tap, zero Options menu nesting)
      const filterBtn = mounted.findByAttr('data-testid', 'view-algebra-toggle');
      expect(filterBtn).toBeDefined();
      await act(async () => {
        filterBtn?.dispatchClick();
      });
      expect(mounted.html()).toContain('Subagent 1');
      expect(mounted.html()).toContain('Subagent 2');

      // Select Subagent 2 Delta Scope
      const sub2Btn = mounted.findButtonByText('Subagent 2');
      expect(sub2Btn).toBeDefined();
      await act(async () => {
        sub2Btn?.dispatchClick();
      });
      expect(mounted.html()).toContain('data-delta-active="true"');
      expect(sub2Btn?.getAttribute('aria-pressed')).toBe('true');

      // Open Cmd+K Command Palette and launch Steer to confirm only one docked panel is open
      const cmdkBtn = mounted.findByAttr('data-testid', 'session-cmdk-btn');
      expect(cmdkBtn).toBeDefined();
      await act(async () => {
        cmdkBtn?.dispatchClick();
      });
      expect(mounted.html()).toContain('data-testid="session-cmdk-palette"');
      const steerOption = mounted.findButtonByText('Draft next instructions (Steer)S');
      expect(steerOption).toBeDefined();
      await act(async () => {
        steerOption?.dispatchClick();
      });
      expect(mounted.html()).toContain('canvas-steering-panel');
      expect(mounted.html()).not.toContain('canvas-algebra-bar');
      expect(mounted.html()).not.toContain('data-testid="session-cmdk-palette"');
    } finally {
      await mounted.unmount();
    }
  });

  it('says in the session list that a line total is a floor', () => {
    const counts = {
      turns: 1,
      toolCalls: 3,
      filesChanged: 2,
      linesAdded: 1240,
      linesRemoved: 5,
      reviewOpen: 0,
      remaining: 0,
    };
    const row = (extra: { linesUnknown?: true; filesAtLeast?: true }, cwd = '/repo') =>
      renderToStaticMarkup(
        <SessionRow
          s={{
            id: 'claude-code:s-row',
            provider: 'claude-code',
            providerSessionId: 's-row',
            cwd,
            title: 'Format the project',
            status: 'ended',
            lastEventAt: '2026-04-01T12:05:00.000Z',
            latestSeq: 12,
            counts: { ...counts, ...extra },
          }}
          selected
          now={Date.parse('2026-04-01T12:10:00.000Z')}
          onSelect={() => {}}
        />,
      );
    expect(row({})).not.toContain('at least');
    const html = row({ linesUnknown: true });
    expect(html).toContain('at least <span class="add">');
    expect(html).toMatch(/title="[^"]*at least \+1240 -5/);
    // Without a project to name, the row says how many files changed.
    expect(row({}, '')).toContain('>2 files<');
    expect(row({ filesAtLeast: true }, '')).toContain('>at least 2 files<');
  });

  it('tightens SessionRow ✓ badge to full-scope code-covering methods and renders worktree branch in sub-row', () => {
    const baseSummary: SessionSummary = {
      id: 'claude-code:s-row',
      provider: 'claude-code',
      providerSessionId: 's-row',
      cwd: '/repo',
      repoRoot: '/repo',
      worktree: {
        root: '/repo/.worktrees/agent-2',
        mainRoot: '/repo',
        name: 'agent-2',
        branch: 'feat/multi-lane',
      },
      title: 'Implement grounding matrix',
      status: 'ended',
      startedAt: '2026-04-01T12:00:00.000Z',
      lastEventAt: '2026-04-01T12:05:00.000Z',
      latestSeq: 12,
      counts: {
        turns: 2,
        toolCalls: 6,
        filesChanged: 2,
        linesAdded: 24,
        linesRemoved: 5,
        reviewOpen: 0,
        remaining: 0,
      },
    };

    const lintOnlyHtml = renderToStaticMarkup(
      <SessionRow
        s={{
          ...baseSummary,
          lastVerification: {
            outcome: 'pass',
            method: 'lint',
            scope: 'full',
            at: '2026-04-01T12:04:00.000Z',
            epistemic: 'observed',
          },
        }}
        selected={false}
        now={Date.parse('2026-04-01T12:10:00.000Z')}
        onSelect={() => {}}
      />,
    );
    expect(lintOnlyHtml).not.toContain('session-verified-mark');
    expect(lintOnlyHtml).toContain('feat/multi-lane');

    const partialTestHtml = renderToStaticMarkup(
      <SessionRow
        s={{
          ...baseSummary,
          lastVerification: {
            outcome: 'pass',
            method: 'test',
            scope: 'partial',
            at: '2026-04-01T12:04:00.000Z',
            epistemic: 'observed',
          },
        }}
        selected={false}
        now={Date.parse('2026-04-01T12:10:00.000Z')}
        onSelect={() => {}}
      />,
    );
    expect(partialTestHtml).not.toContain('session-verified-mark');

    const fullTestHtml = renderToStaticMarkup(
      <SessionRow
        s={{
          ...baseSummary,
          lastVerification: {
            outcome: 'pass',
            method: 'test',
            scope: 'full',
            at: '2026-04-01T12:04:00.000Z',
            epistemic: 'observed',
          },
        }}
        selected={false}
        now={Date.parse('2026-04-01T12:10:00.000Z')}
        onSelect={() => {}}
      />,
    );
    expect(fullTestHtml).toContain('session-verified-mark');
  });
});

interface MiniListener {
  fn: (event: unknown) => void;
  capture: boolean;
}

class MiniDomNode {
  readonly nodeType: number;
  readonly tagName: string;
  readonly nodeName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  childNodes: MiniDomNode[] = [];
  parentNode: MiniDomNode | null = null;
  ownerDocument: unknown = null;
  nodeValue: string | null = null;
  attributes = new Map<string, string>();
  listeners: Record<string, MiniListener[]> = {};
  style: Record<string, unknown> = {
    setProperty(k: string, v: string) {
      (this as Record<string, unknown>)[k] = v;
    },
    removeProperty(k: string) {
      delete (this as Record<string, unknown>)[k];
    },
  };

  constructor(nodeType: number, tagName = '') {
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName || (nodeType === 8 ? '#comment' : '#text');
  }

  get firstChild(): MiniDomNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    if (this.nodeType === 8) return '';
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    if (this.nodeType === 3) {
      this.nodeValue = String(val);
      return;
    }
    this.childNodes = [];
    if (val !== '') {
      const textNode = new MiniDomNode(3);
      textNode.nodeValue = String(val);
      textNode.ownerDocument = this.ownerDocument;
      this.appendChild(textNode);
    }
  }

  appendChild(child: MiniDomNode): MiniDomNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: MiniDomNode): MiniDomNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore(child: MiniDomNode, ref: MiniDomNode | null): MiniDomNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  setAttribute(key: string, value: string): void {
    this.attributes.set(key, String(value));
  }

  setAttributeNS(_ns: string | null, key: string, value: string): void {
    this.attributes.set(key, String(value));
  }

  removeAttribute(key: string): void {
    this.attributes.delete(key);
  }

  getAttribute(key: string): string | null {
    return this.attributes.get(key) ?? null;
  }

  focus(): void {}

  addEventListener(type: string, fn: (event: unknown) => void, capture?: boolean): void {
    const list = this.listeners[type] ?? [];
    list.push({ fn, capture: Boolean(capture) });
    this.listeners[type] = list;
  }

  removeEventListener(type: string, fn: (event: unknown) => void, capture?: boolean): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter(
      (item) => !(item.fn === fn && item.capture === Boolean(capture)),
    );
  }

  dispatchClick(): void {
    const path: MiniDomNode[] = [];
    let cur: MiniDomNode | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    const ev = {
      type: 'click',
      bubbles: true,
      cancelable: true,
      target: this,
      srcElement: this,
      currentTarget: null as MiniDomNode | null,
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const node of [...path].reverse()) {
      ev.currentTarget = node;
      for (const l of (node.listeners.click ?? []).filter((x) => x.capture)) l.fn(ev);
    }
    for (const node of path) {
      ev.currentTarget = node;
      for (const l of (node.listeners.click ?? []).filter((x) => !x.capture)) l.fn(ev);
    }
  }

  findAll(predicate: (node: MiniDomNode) => boolean, acc: MiniDomNode[] = []): MiniDomNode[] {
    if (this.nodeType === 1 && predicate(this)) acc.push(this);
    for (const child of this.childNodes) child.findAll(predicate, acc);
    return acc;
  }

  get innerHTML(): string {
    if (this.nodeType === 3) return escapeHtml(this.nodeValue ?? '');
    if (this.nodeType === 8) return '';
    return this.childNodes.map((c) => c.outerHTML).join('');
  }

  get outerHTML(): string {
    if (this.nodeType === 3) return escapeHtml(this.nodeValue ?? '');
    if (this.nodeType === 8) return '';
    const tag = this.tagName.toLowerCase();
    const attrs = [...this.attributes.entries()]
      .map(([k, v]) => `${k}="${escapeAttr(v)}"`)
      .join(' ');
    const open = attrs ? `<${tag} ${attrs}>` : `<${tag}>`;
    return `${open}${this.innerHTML}</${tag}>`;
  }
}

class MiniIFrameElement extends MiniDomNode {}

function escapeHtml(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeAttr(raw: string): string {
  return escapeHtml(raw).replaceAll('"', '&quot;');
}

async function mountWithMiniDom(element: React.ReactElement) {
  const doc = {
    nodeType: 9,
    documentElement: new MiniDomNode(1, 'html'),
    body: new MiniDomNode(1, 'body'),
    activeElement: null,
    defaultView: null as unknown,
    createElement(tag: string) {
      const n = new MiniDomNode(1, tag);
      n.ownerDocument = doc;
      return n;
    },
    createElementNS(ns: string, tag: string) {
      const n = new MiniDomNode(1, tag);
      n.namespaceURI = ns;
      n.ownerDocument = doc;
      return n;
    },
    createTextNode(text: string) {
      const n = new MiniDomNode(3);
      n.nodeValue = String(text);
      n.ownerDocument = doc;
      return n;
    },
    createComment(text: string) {
      const n = new MiniDomNode(8);
      n.nodeValue = String(text);
      n.ownerDocument = doc;
      return n;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement.ownerDocument = doc;
  doc.body.ownerDocument = doc;

  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: MiniDomNode,
    HTMLIFrameElement: MiniIFrameElement,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', win.navigator);
  vi.stubGlobal('HTMLElement', MiniDomNode);
  vi.stubGlobal('HTMLIFrameElement', MiniIFrameElement);

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  await act(async () => {
    root.render(element);
  });

  // The whole body, because a surface that has to clear the toolbar is put there and not in the root.
  return {
    html: () => doc.body.innerHTML,
    findByAttr: (attr: string, value: string) =>
      doc.body.findAll((el) => el.getAttribute(attr) === value)[0],
    findButtonByText: (text: string) =>
      doc.body.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0],
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}
