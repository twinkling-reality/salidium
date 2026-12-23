import {
  buildExplorerDeepLink,
  formatBytes,
  ownEntry,
  projectSession,
  type RunState,
  reviveState,
  type SessionStructuralSummary,
} from '@salidium/core';
import type { StorageDeletionPreview } from '@salidium/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TopbarStatusPills } from '../App.tsx';
import type { UiExecutionLinks } from '../api/client.ts';
import { ExplorerClient, type SessionAttributionDto } from '../api/explorerClient.ts';
import { useLiveSession } from '../hooks/useLiveSession.ts';
import { buildFixIssuesPrompt } from '../lib/agentPrompts.ts';
import { copyText } from '../lib/copy.ts';
import { activeExplanationCadence } from '../lib/explanationMode.ts';
import { cleanSessionTitle, relativeTime, timeOfDay } from '../lib/format.ts';
import type { PaletteCommand } from '../lib/paletteSearch.ts';
import { entrypointMeta, providerIcon, providerKey, providerLabel } from '../lib/providerLabel.ts';
import { downloadSessionExport } from '../lib/sessionExport.ts';
import {
  attentionCount,
  cleanModelLabel,
  partitionFiles,
  resolveWorkspaceDisplay,
} from '../lib/sessionHygiene.ts';
import { usePublishedHeight } from '../lib/usePublishedHeight.ts';
import { useScrollState } from '../lib/useScrollState.ts';
import { type LiveError, useAppStore } from '../store/appStore.ts';
import { AgentCopyButton } from './AgentCopyButton.tsx';
import { ConnectionBadge, DOCS, ThemeToggle, ToolButton, useDismiss } from './Controls.tsx';
import type { SessionCanvasActionHandle } from './canvas/SessionCanvas.tsx';
import { type PrimarySessionTab, SessionViewTabs } from './canvas/SessionDock.tsx';
import { EvidenceSheet } from './EvidenceSheet.tsx';
import { HistoryRail } from './HistoryRail.tsx';
import { HistoryTable } from './HistoryTable.tsx';
import { Icon } from './Icon.tsx';
import { Loading } from './Loading.tsx';
import { Panel } from './Panel.tsx';
import { StatusColumn, VerdictBadge } from './Report.tsx';
import { SessionAskSheet } from './SessionAskSheet.tsx';
import { SessionCanvas } from './SessionCanvas.tsx';
import { statusGlyph } from './SessionList.tsx';
import { SheetPresence } from './SheetSurface.tsx';
import { formatDeletionRange } from './StorageComposition.tsx';
import { StudioSheet, type StudioSheetTab } from './StudioSheet.tsx';
import { Timeline } from './Timeline.tsx';
import { WhereItSitsPanel } from './WhereItSitsPanel.tsx';

/**
 * The session page, laid out as a written document rather than a dashboard.
 *
 * Product mark, session title, the facts that identify the run, the verdict where a README puts
 * its badges, a rule, and then the explanation — a description followed by the diagrams, given the
 * width of the page and room to breathe. Models and usage stay behind their own control, because
 * whichever of meaning and measurement sits on top is the one that gets read.
 *
 * Detail is section-level: Evidence and Rewind open independently, while Models & usage and History
 * share the supporting inspector beside the explanation.
 */
export function SessionView({ sessionId, now }: { sessionId: string; now: number }) {
  const [attempt, setAttempt] = useState(0);
  useLiveSession(sessionId, attempt);
  const api = useAppStore((s) => s.api);
  const live = useAppStore((s) => s.live[sessionId]);
  const liveError = useAppStore((s) => s.liveErrors[sessionId]);
  const summary = useAppStore((s) => s.sessions[sessionId]);
  const openRaw = useAppStore((s) => s.openRaw);
  const rawOpen = useAppStore((s) => s.rawOpen);
  const setScrub = useAppStore((s) => s.setScrub);
  const markSeen = useAppStore((s) => s.markSeen);
  const panel = useAppStore((s) => s.panel);
  const openPanel = useAppStore((s) => s.openPanel);
  const closePanel = useAppStore((s) => s.closePanel);
  const openAsk = useAppStore((s) => s.openAsk);
  const askInitialQuery = useAppStore((s) => s.askInitialQuery);
  const askNonce = useAppStore((s) => s.askNonce);
  const rewindOpen = useAppStore((s) => s.rewindOpen);
  const toggleRewind = useAppStore((s) => s.toggleRewind);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const statsOpen = useAppStore((s) => s.statsOpen);
  const ingestOpen = useAppStore((s) => s.ingestOpen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const explainer = useAppStore((s) => s.explainer);
  const personalization = useAppStore((s) => s.personalization);
  const personalizedPresentation = useAppStore((s) => s.personalized[sessionId]);
  const explanationCadence = activeExplanationCadence(explainer);
  const historyMode = useAppStore((s) => s.historyMode);
  const setHistoryMode = useAppStore((s) => s.setHistoryMode);
  const authRealm = useAppStore((s) => s.authRealm);
  /**
   * The sequence "new" was counted from, frozen when the reader asks to see it. The badge clears
   * on the click — it has been answered — but the entries it was counting have to stay marked
   * while they are being read, and they are marked relative to `lastSeenSeq`, which the same click
   * moves. Holding the old value here keeps the highlight from vanishing at the moment it matters.
   */
  const [markedFrom, setMarkedFrom] = useState<number | undefined>(undefined);
  const [explanationVersion, setExplanationVersion] = useState<'original' | 'personalized'>(
    'personalized',
  );
  const [personalizerOpen, setPersonalizerOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [impactOpen, setImpactOpen] = useState(false);
  const [forgetOpen, setForgetOpen] = useState(false);
  const [forgetPreview, setForgetPreview] = useState<StorageDeletionPreview>();
  const [forgetting, setForgetting] = useState(false);
  const [forgetError, setForgetError] = useState<string>();
  const [structuralAttribution, setStructuralAttribution] = useState<SessionAttributionDto | null>(
    null,
  );
  const [structuralSummary, setStructuralSummary] = useState<SessionStructuralSummary | null>(null);
  const [canvasLinks, setCanvasLinks] = useState<UiExecutionLinks | undefined>(undefined);
  const [askTabPinned, setAskTabPinned] = useState(false);
  const [topbarTabsHostEl, setTopbarTabsHostEl] = useState<HTMLDivElement | null>(null);
  const [topbarActionsHostEl, setTopbarActionsHostEl] = useState<HTMLDivElement | null>(null);
  const [dockHostEl, setDockHostEl] = useState<HTMLDivElement | null>(null);
  const publishToolbar = usePublishedHeight('--topbar-space');
  const publishDock = usePublishedHeight('--dock-space');
  const dockHostRef = useCallback(
    (host: HTMLDivElement | null) => {
      setDockHostEl(host);
      const stopPublishing = publishDock(host);
      return () => {
        stopPublishing?.();
        setDockHostEl(null);
      };
    },
    [publishDock],
  );
  const canvasActionRef = useRef<SessionCanvasActionHandle | null>(null);
  const forgetSession = useAppStore((s) => s.forgetSession);
  const canvasLens = useAppStore((s) => s.canvasLens);
  const setCanvasLens = useAppStore((s) => s.setCanvasLens);
  const ingestTriggerRef = useRef<HTMLButtonElement>(null);
  const moreRef = useDismiss(moreOpen, () => setMoreOpen(false));
  const impactRef = useDismiss(impactOpen, () => setImpactOpen(false));
  const contentRef = useScrollState<HTMLDivElement>();

  // biome-ignore lint/correctness/useExhaustiveDependencies: every new overlay/profile/base explanation starts on the personalized version.
  useEffect(() => {
    setExplanationVersion('personalized');
  }, [
    personalizedPresentation?.generatedAt,
    personalization?.revision,
    live?.state.explained?.basedOnSeq,
  ]);

  useEffect(() => {
    if (live?.scrub?.seq !== undefined) setPersonalizerOpen(false);
  }, [live?.scrub?.seq]);

  useEffect(() => {
    if (panel === 'ask') {
      setAskTabPinned(true);
    } else if (settingsOpen || (panel !== 'evidence' && historyMode !== 'rail')) {
      setAskTabPinned(false);
    }
  }, [panel, settingsOpen, historyMode]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset pinned Ask tab when switching sessions.
  useEffect(() => {
    setAskTabPinned(false);
  }, [sessionId]);

  useEffect(() => {
    if (!forgetOpen || !api) {
      setForgetPreview(undefined);
      setForgetError(undefined);
      return;
    }
    let cancelled = false;
    void api
      .previewStorageDeletion({ kind: 'session', sessionId })
      .then((preview) => {
        if (!cancelled) setForgetPreview(preview);
      })
      .catch(() => {
        if (!cancelled) setForgetPreview(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [forgetOpen, api, sessionId]);

  const hasLiveState = Boolean(live?.state);
  const attributionKey = live?.state ? whereKey(live.state) : '';
  const explorerClient = useMemo(
    () => (api?.authToken ? new ExplorerClient(api.authToken) : null),
    [api?.authToken],
  );
  useEffect(() => {
    if (!explorerClient || authRealm === 'companion-readonly' || !hasLiveState) {
      setStructuralAttribution(null);
      setStructuralSummary(null);
      return;
    }
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(
      () => {
        void explorerClient
          .getSessionAttribution(sessionId, controller.signal)
          .then((res) => {
            if (!active || controller.signal.aborted) return;
            setStructuralAttribution(res.available && res.attribution ? res.attribution : null);
            setStructuralSummary(res.available && res.summary ? res.summary : null);
          })
          .catch(() => {
            if (!active || controller.signal.aborted) return;
            setStructuralAttribution(null);
            setStructuralSummary(null);
          });
      },
      attributionKey ? 220 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [explorerClient, authRealm, sessionId, attributionKey, hasLiveState]);

  const liveState: RunState | undefined = live?.state;
  const scrubState: RunState | undefined = live?.scrub?.state;
  const revision = live?.revision ?? 0;
  const scrubSeq = live?.scrub?.seq;
  /*
   * The run is projected twice while a handle is held, because the page is answering two questions
   * at once. The document reads the session as it stood at the handle. The timeline reads the whole
   * session: an axis drawn from the scrubbed projection restates where the handle is rather than
   * what the run was, so its right-hand label walked left as you dragged, and every check and
   * commit past the handle left the track entirely — where `.tl-future` exists precisely to dim
   * them and leave them where they are.
   *
   * The second pass only exists while a drag is in flight: with nothing scrubbed `scrubState` is
   * undefined and `view` is `liveView`, which is the one projection per render this always did.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: `liveState` is mutated in place by the reducer, so `revision` is the signal that it moved.
  const liveView = useMemo(
    () => (liveState ? projectSession(liveState, now) : undefined),
    [liveState, revision, now],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: a replay arrives as a fresh object, but `scrubSeq` is what names which replay it is.
  const scrubView = useMemo(
    () => (scrubState ? projectSession(scrubState, now) : undefined),
    [scrubState, scrubSeq, now],
  );

  const onRef = useCallback(
    (ref: string) => {
      const s = useAppStore.getState().live[sessionId]?.state;
      if (!s) return;
      const eventId = ref.includes('#')
        ? ref
        : (ownEntry(s.activities, ref)?.eventIds[0] ??
          s.claims.find((c) => c.id === ref)?.eventId ??
          s.claims.find((c) => c.id === ref)?.id);
      if (eventId) openRaw(sessionId, eventId);
    },
    [openRaw, sessionId],
  );

  // Scrub requests are ordered: only the most recent click may update the view, so rapid
  // clicks (or "back to live") can never be overtaken by an older response.
  const scrubRequest = useRef(0);
  const onScrub = useCallback(
    (ts: string, seq: number) => {
      const cur = useAppStore.getState().live[sessionId];
      if (!api || !cur) return;
      const req = ++scrubRequest.current;
      setScrub(sessionId, { ts, seq, state: cur.scrub?.state ?? cur.state, loading: true });
      api.stateAtTime(sessionId, ts).then(
        (r) => {
          if (scrubRequest.current !== req) return;
          // A replay crosses as JSON, so its records are revived like the live state's are.
          setScrub(sessionId, { ts, seq, state: reviveState(r.state as RunState), loading: false });
        },
        () => {
          if (scrubRequest.current !== req) return;
          setScrub(sessionId, undefined);
        },
      );
    },
    [api, sessionId, setScrub],
  );
  const onLive = useCallback(() => {
    scrubRequest.current++;
    setScrub(sessionId, undefined);
  }, [sessionId, setScrub]);

  /**
   * How much arrived while you were on another session. Counted over the facets that change what
   * you would do — an edit, a check, something now needing a human, something no longer left —
   * and not over `status`, `why` or `how`, which move whenever the agent narrates and would put a
   * number on the screen for a paragraph of prose. It used to count only edits and checks, so a
   * session that started needing you while you were away reported nothing new.
   */
  const freshCount = useMemo(() => {
    if (!live) return 0;
    return live.changes.filter(
      (c) =>
        c.seq > live.lastSeenSeq &&
        (c.facet === 'what' ||
          c.facet === 'verified' ||
          c.facet === 'review' ||
          c.facet === 'left'),
    ).length;
  }, [live]);
  useEffect(() => () => markSeen(sessionId), [sessionId, markSeen]);

  const showNew = useCallback(() => {
    setMarkedFrom(useAppStore.getState().live[sessionId]?.lastSeenSeq);
    const curPanel = useAppStore.getState().panel;
    if (curPanel === 'evidence' || curPanel === 'where' || curPanel === 'ask') {
      closePanel();
    }
    if (useAppStore.getState().settingsOpen) closeSettings();
    setHistoryMode('rail');
    markSeen(sessionId);
  }, [sessionId, markSeen, closePanel, setHistoryMode, closeSettings]);

  const toggleEvidence = useCallback(() => {
    if (useAppStore.getState().panel === 'evidence') {
      closePanel();
      return;
    }
    setMarkedFrom(undefined);
    if (useAppStore.getState().historyMode !== 'off') setHistoryMode('off');
    if (useAppStore.getState().settingsOpen) closeSettings();
    openPanel('evidence');
  }, [closePanel, openPanel, setHistoryMode, closeSettings]);

  /** Closing history ends the reading, so the scoping does not come back with it. */
  const toggleHistory = useCallback(() => {
    const cur = useAppStore.getState().historyMode;
    if (cur === 'off') {
      const curPanel = useAppStore.getState().panel;
      if (curPanel === 'evidence' || curPanel === 'where' || curPanel === 'ask') {
        closePanel();
      }
      if (useAppStore.getState().settingsOpen) closeSettings();
      setHistoryMode('rail');
    } else {
      setMarkedFrom(undefined);
      setHistoryMode('off');
    }
  }, [closePanel, setHistoryMode, closeSettings]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'h') toggleHistory();
      else if (e.key === 'l' && scrubSeq !== undefined) onLive();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [scrubSeq, onLive, toggleHistory]);

  if (!live || !liveState || !liveView) {
    if (liveError)
      return <SessionError error={liveError} onRetry={() => setAttempt((a) => a + 1)} />;
    return (
      <div className="main-empty">
        <div className="session-actions topbar" ref={publishToolbar}>
          <div className="toolbar session-actions-end topbar-right">
            <TopbarStatusPills />
          </div>
        </div>
        <div className="muted" role="status">
          <Loading label="Loading session" size="md" />
        </div>
      </div>
    );
  }

  const state: RunState = scrubState ?? liveState;
  const view = scrubView ?? liveView;
  const hasEvidence =
    view.changes.files.length > 0 ||
    view.verified.runs.length > 0 ||
    view.turns.length + view.subagents.length > 0;
  const st = statusGlyph(view.strip.status);
  /*
   * When the session ended is a fact about the run, not about the handle, so the axis's end label
   * is read off the live projection. Taken from the scrubbed one it moved with every drag and said
   * the session had ended wherever you happened to let go.
   */
  const ended = liveView.strip.status === 'ended' ? liveState.lastEventAt : undefined;
  const ex = view.explained;
  const personalized = Boolean(
    ex &&
      personalization?.enabled &&
      personalizedPresentation &&
      personalizedPresentation.profileRevision === personalization.revision &&
      personalizedPresentation.basedOnSeq === ex.basedOnSeq,
  );
  const showOriginalTerms = personalized && explanationVersion === 'original';
  const displayedExplanation =
    personalized && !showOriginalTerms && personalizedPresentation
      ? {
          basedOnSeq: personalizedPresentation.basedOnSeq,
          model: personalizedPresentation.model,
          at: personalizedPresentation.generatedAt,
          what: personalizedPresentation.what,
          why: personalizedPresentation.why,
          how: personalizedPresentation.how,
          approachChange: personalizedPresentation.approachChange,
        }
      : ex;
  const showingPersonalized = personalized && !showOriginalTerms;
  const { repoFiles } = partitionFiles(view.changes.files);
  const workspace = resolveWorkspaceDisplay(state.cwd, repoFiles);
  const cleanedModel = cleanModelLabel(state.model);
  const ep = entrypointMeta(state.entrypoint ?? summary?.entrypoint);
  const showSurface = Boolean(ep && ep.label !== 'CLI');
  const hasStructuralImpact = Boolean(
    structuralAttribution &&
      (structuralAttribution.couplingDelta !== 0 ||
        structuralAttribution.edgesDelta !== 0 ||
        (structuralAttribution.soundnessDelta !== null &&
          structuralAttribution.soundnessDelta !== 0) ||
        structuralAttribution.invariantViolations > 0 ||
        structuralAttribution.contractDiffs > 0 ||
        structuralAttribution.dataflowFindings > 0),
  );
  const impactSummaryLabel = structuralAttribution
    ? structuralAttribution.invariantViolations > 0
      ? `${structuralAttribution.invariantViolations} ${structuralAttribution.invariantViolations === 1 ? 'rule' : 'rules'} broken`
      : structuralAttribution.contractDiffs > 0
        ? `${structuralAttribution.contractDiffs} contract ${structuralAttribution.contractDiffs === 1 ? 'diff' : 'diffs'}`
        : structuralAttribution.couplingDelta !== 0
          ? `${structuralAttribution.couplingDelta > 0 ? '+' : ''}${structuralAttribution.couplingDelta.toFixed(2)} coupling`
          : structuralAttribution.edgesDelta !== 0
            ? `${structuralAttribution.edgesDelta > 0 ? '+' : ''}${structuralAttribution.edgesDelta} edges`
            : 'Impact'
    : 'Impact';

  const hasFloatingSheet = Boolean(
    settingsOpen ||
      ingestOpen ||
      panel === 'where' ||
      panel === 'ask' ||
      (panel === 'evidence' && hasEvidence) ||
      historyMode === 'rail' ||
      (statsOpen && authRealm !== 'companion-readonly'),
  );

  const activePrimaryTab: PrimarySessionTab =
    canvasLens === 'system'
      ? 'system'
      : canvasLens === 'sequence'
        ? 'sequence'
        : canvasLens === 'verification'
          ? 'verification'
          : 'brief';
  const openProjectMap = () => {
    setMarkedFrom(undefined);
    if (useAppStore.getState().historyMode !== 'off') setHistoryMode('off');
    if (useAppStore.getState().settingsOpen) closeSettings();
    openPanel('where');
  };
  const exportSession = () =>
    downloadSessionExport(
      {
        id: sessionId,
        provider: liveState.provider,
        title: liveState.title || summary?.title || liveState.cwd,
        cwd: liveState.cwd,
        ...(liveState.model ? { model: liveState.model } : {}),
      },
      liveView,
    );
  // Delete is left out: it asks its question in the masthead, which a palette would hide.
  const menuCommands: PaletteCommand[] = [
    {
      id: 'evidence',
      label: 'Evidence',
      icon: 'panel',
      keywords: 'files checks trail sheet',
      run: () => {
        if (useAppStore.getState().panel !== 'evidence') toggleEvidence();
      },
    },
    {
      id: 'history',
      label: 'History',
      icon: 'history',
      keywords: 'activity log events',
      run: () => {
        if (useAppStore.getState().historyMode === 'off') toggleHistory();
      },
    },
    ...(liveView.changes.files.length > 0
      ? [
          {
            id: 'map',
            label: 'Project Map',
            icon: 'where' as const,
            keywords: 'where it sits links',
            run: openProjectMap,
          },
        ]
      : []),
    ...(authRealm !== 'companion-readonly'
      ? [
          {
            id: 'models',
            label: 'Models and written summaries',
            icon: 'settings' as const,
            keywords: 'settings usage explainer local only provider',
            run: () => openSettings('models'),
          },
          {
            id: 'storage',
            label: 'Ingest & Storage',
            icon: 'storage' as const,
            keywords: 'settings disk size retention collection pause compact',
            run: () => openSettings('storage'),
          },
        ]
      : []),
    {
      id: 'export',
      label: 'Export JSON',
      icon: 'save',
      keywords: 'download save session',
      run: exportSession,
    },
    {
      id: 'docs',
      label: 'Documentation',
      icon: 'outbound',
      keywords: 'help manual docs',
      run: () => window.open(DOCS, '_blank', 'noreferrer'),
    },
  ];
  const canPersonalizeSession = authRealm !== 'companion-readonly' && scrubSeq === undefined;
  const repoUnverifiedCount = repoFiles.filter((f) => !f.verifiedAfter).length;
  const failingRunsCount = view.verified.runs.filter(
    (r) => r.outcome === 'fail' || r.outcome === 'partial',
  ).length;
  const fallbackAttentionCount = attentionCount(view, failingRunsCount, repoUnverifiedCount);
  const fallbackAttentionTone: 'bad' | 'warn' | undefined =
    failingRunsCount > 0 ? 'bad' : fallbackAttentionCount > 0 ? 'warn' : undefined;

  return (
    <div
      className={`session ${hasFloatingSheet ? 'has-inspector has-sheet' : ''} ${statsOpen ? 'has-models' : ''}`}
    >
      <div className={`session-main ${rewindOpen ? 'has-rewind' : ''}`}>
        <div className="session-surface">
          <div className="session-actions topbar" ref={publishToolbar}>
            <div className="session-topbar-start">
              {!sidebarOpen && (
                <ToolButton
                  icon="panel"
                  title="Show the session list ([)"
                  onClick={toggleSidebar}
                />
              )}
              <div className="session-topbar-tabs-host" ref={setTopbarTabsHostEl}>
                {historyMode === 'table' && (
                  <SessionViewTabs
                    activeTab={activePrimaryTab}
                    onSelectTab={(tab) => {
                      setHistoryMode('off');
                      setCanvasLens(tab);
                    }}
                    attentionCount={fallbackAttentionCount}
                    attentionTone={fallbackAttentionTone}
                  />
                )}
              </div>
            </div>
            <div className="toolbar session-actions-end topbar-right">
              {scrubSeq === undefined && freshCount > 0 && (
                <button
                  type="button"
                  className="fresh"
                  onClick={showNew}
                  title="Changes since you last had this session open. Opens History filtered to them."
                >
                  Show {freshCount} new
                </button>
              )}
              <div className="session-topbar-actions-host" ref={setTopbarActionsHostEl} />
              {hasEvidence && (
                <ToolButton
                  icon="table"
                  label="Evidence"
                  on={panel === 'evidence'}
                  title="Verification coverage, changed files, checks, and trail"
                  onClick={toggleEvidence}
                />
              )}
              <ToolButton
                icon="history"
                label="History"
                on={historyMode !== 'off'}
                title="Toggle history (h)"
                onClick={toggleHistory}
              />
              <AgentCopyButton
                sessionId={sessionId}
                title={state.title || summary?.title}
                cwd={state.cwd}
                gitBranch={state.gitBranch}
                provider={state.provider}
                view={view}
                structural={structuralSummary}
              />
              <TopbarStatusPills />
              <div className="pop" ref={moreRef}>
                <button
                  type="button"
                  className={`btn topbar-btn btn-icon ${moreOpen ? 'is-on' : ''}`}
                  data-testid="session-more-btn"
                  aria-expanded={moreOpen}
                  aria-haspopup="menu"
                  title="More session actions"
                  onClick={() => setMoreOpen((open) => !open)}
                >
                  <Icon name="more" />
                  <span className="sr-only">More session actions</span>
                </button>
                <div
                  className={`pop-panel is-narrow session-more-menu arrives ${moreOpen ? 'is-open' : ''}`}
                  role="menu"
                  aria-label="Session actions"
                  aria-hidden={!moreOpen || undefined}
                  inert={!moreOpen}
                >
                  {historyMode !== 'table' && (
                    <>
                      <button
                        type="button"
                        className="session-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          canvasActionRef.current?.openCommandPalette();
                        }}
                      >
                        <Icon name="search" />
                        <span>Command menu</span>
                        <span className="session-menu-kbd mono">⌘K</span>
                      </button>
                      <button
                        type="button"
                        className="session-menu-item"
                        role="menuitem"
                        data-testid="menu-ask-session"
                        onClick={() => {
                          setMoreOpen(false);
                          openAsk();
                        }}
                      >
                        <Icon name="help" />
                        <span>Ask about session</span>
                        <span className="session-menu-kbd mono">?</span>
                      </button>
                      <button
                        type="button"
                        className="session-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          canvasActionRef.current?.toggleSheet('filter');
                        }}
                      >
                        <Icon name="filter" />
                        <span>Filter and scope</span>
                        <span className="session-menu-kbd mono">F</span>
                      </button>
                      <button
                        type="button"
                        className="session-menu-item"
                        role="menuitem"
                        data-testid="steering-toggle"
                        onClick={() => {
                          setMoreOpen(false);
                          canvasActionRef.current?.toggleSheet('steer');
                        }}
                      >
                        <Icon name="edit" />
                        <span>Steer next turn</span>
                        <span className="session-menu-kbd mono">S</span>
                      </button>
                      <button
                        type="button"
                        className="session-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          canvasActionRef.current?.toggleSheet('rewind');
                        }}
                      >
                        <Icon name="history" />
                        <span>Rewind timeline</span>
                        <span className="session-menu-kbd mono">R</span>
                      </button>
                      {canPersonalizeSession && (
                        <button
                          type="button"
                          className="session-menu-item"
                          role="menuitem"
                          onClick={() => {
                            setMoreOpen(false);
                            canvasActionRef.current?.toggleSheet('terms');
                          }}
                        >
                          <Icon name="sparkles" />
                          <span>Personalize terms</span>
                          <span className="session-menu-kbd mono">P</span>
                        </button>
                      )}
                      <hr className="session-menu-sep" />
                    </>
                  )}
                  {liveView.changes.files.length > 0 && (
                    <button
                      type="button"
                      className="session-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        openProjectMap();
                      }}
                    >
                      <Icon name="where" />
                      <span>Project Map</span>
                    </button>
                  )}
                  {authRealm !== 'companion-readonly' && (
                    <button
                      ref={ingestTriggerRef}
                      type="button"
                      className={`session-menu-item ${ingestOpen ? 'is-on' : ''}`}
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        openSettings('storage');
                      }}
                    >
                      <Icon name="storage" />
                      <span>Ingest &amp; Storage</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="session-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      exportSession();
                    }}
                  >
                    <Icon name="save" />
                    <span>Export JSON</span>
                  </button>
                  <a
                    className="session-menu-item"
                    role="menuitem"
                    href={DOCS}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => setMoreOpen(false)}
                  >
                    <Icon name="outbound" />
                    <span>Documentation</span>
                  </a>
                  {authRealm !== 'companion-readonly' && (
                    <>
                      <hr className="session-menu-sep" />
                      <button
                        type="button"
                        className="session-menu-item is-danger"
                        role="menuitem"
                        data-testid="delete-session-btn"
                        onClick={() => {
                          setMoreOpen(false);
                          setForgetOpen((open) => !open);
                        }}
                      >
                        <Icon name="trash" />
                        <span>Delete session</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
              <ToolButton
                icon="settings"
                on={settingsOpen}
                title={
                  authRealm === 'companion-readonly' ? 'Appearance (Cmd+,)' : 'Settings (Cmd+,)'
                }
                testId="topbar-settings-btn"
                onClick={() => toggleSettings('appearance')}
              />
              <ThemeToggle />
              {live.connection !== 'open' && live.connection !== 'connecting' && (
                <>
                  <span className="toolbar-sep" aria-hidden="true" />
                  <ConnectionBadge status={live.connection} />
                </>
              )}
            </div>
          </div>

          {/* The table takes the pane: at 320 px a four-hundred-entry log is unreadable, and the
            session it belongs to is one click away on the toolbar. */}
          {historyMode === 'table' ? (
            <HistoryTable
              changes={live.changes}
              scrubTs={live.scrub?.ts}
              onScrub={onScrub}
              onLive={onLive}
              onRef={onRef}
            />
          ) : (
            <div className="session-content scroll-fade" ref={contentRef}>
              <article className="page">
                <header className="masthead">
                  <div className="masthead-top">
                    <h1 className="masthead-title">
                      {cleanSessionTitle(
                        state.title || summary?.title,
                        workspace.fullPath,
                        sessionId,
                      )}
                    </h1>
                    <VerdictBadge
                      verdict={view.verdict}
                      strip={view.strip}
                      reviewGroups={view.review.groups}
                      repoFileCount={repoFiles.length}
                      rawFileCount={view.changes.files.length}
                      onOpen={openPanel}
                      onOpenChecks={() => setCanvasLens('verification')}
                      onCopyFixPrompt={() =>
                        copyText(
                          buildFixIssuesPrompt({
                            sessionId,
                            title: state.title || summary?.title,
                            cwd: state.cwd,
                            gitBranch: state.gitBranch,
                            provider: state.provider,
                            view,
                          }),
                        )
                      }
                      onRef={onRef}
                    />
                  </div>
                  <div className="masthead-rail">
                    <span className="masthead-item is-status">
                      <span className={`status-dot ${st.cls}`} aria-hidden="true">
                        {st.glyph}
                      </span>
                      <span>
                        {st.label}
                        {view.strip.statusSince
                          ? ` ${relativeTime(view.strip.statusSince, now)}`
                          : ''}
                      </span>
                    </span>
                    <span
                      className={`masthead-item masthead-workspace ${workspace.isTemporary ? 'is-muted' : ''}`}
                      title={workspace.fullPath || undefined}
                    >
                      <Icon name="folder" />
                      <span className={workspace.isTemporary ? '' : 'mono'}>
                        <bdi>{workspace.name}</bdi>
                      </span>
                      {state.gitBranch && (
                        <span
                          className="masthead-branch-pill mono"
                          data-branch-kind={
                            state.gitBranch === 'main' || state.gitBranch === 'master'
                              ? 'default'
                              : 'feature'
                          }
                          title={`Git branch: ${state.gitBranch}`}
                        >
                          <Icon name="branch" />
                          <span>{state.gitBranch}</span>
                        </span>
                      )}
                    </span>
                    <span
                      className="masthead-item masthead-provider"
                      data-provider={providerKey(state.provider)}
                    >
                      <span className="provider-chip" data-provider={providerKey(state.provider)}>
                        <Icon name={providerIcon(state.provider)} />
                        <span>{providerLabel(state.provider)}</span>
                      </span>
                      {cleanedModel && <span className="mono masthead-model">{cleanedModel}</span>}
                      {showSurface && ep && (
                        <span
                          className="masthead-surface"
                          data-surface={ep.key}
                          data-tint-role={ep.tintRole}
                          title={`Surface: ${ep.label}`}
                        >
                          <Icon name={ep.icon} />
                          <span>{ep.label}</span>
                        </span>
                      )}
                    </span>
                    {structuralAttribution && hasStructuralImpact && (
                      <div className="pop masthead-impact-wrap" ref={impactRef}>
                        <button
                          type="button"
                          className={`masthead-impact-btn mono ${impactOpen ? 'is-on' : ''}`}
                          data-testid="session-structural-delta"
                          aria-expanded={impactOpen}
                          onClick={() => setImpactOpen((open) => !open)}
                        >
                          <span>{impactSummaryLabel}</span>
                        </button>
                        <div
                          className={`pop-panel is-narrow masthead-impact-pop arrives ${impactOpen ? 'is-open' : ''}`}
                          aria-hidden={!impactOpen || undefined}
                          inert={!impactOpen}
                        >
                          <div className="pop-head">
                            <span>Structural impact</span>
                          </div>
                          <dl className="masthead-impact-list mono">
                            {(structuralAttribution.couplingDelta !== 0 ||
                              structuralAttribution.edgesDelta !== 0) && (
                              <div>
                                <dt>Coupling</dt>
                                <dd>
                                  {structuralAttribution.couplingDelta > 0 ? '+' : ''}
                                  {structuralAttribution.couplingDelta.toFixed(2)} (
                                  {structuralAttribution.edgesDelta > 0 ? '+' : ''}
                                  {structuralAttribution.edgesDelta} edges)
                                </dd>
                              </div>
                            )}
                            {structuralAttribution.soundnessDelta !== null &&
                              structuralAttribution.soundnessDelta !== 0 && (
                                <div>
                                  <dt>Soundness</dt>
                                  <dd>
                                    {structuralAttribution.soundnessDelta > 0 ? '+' : ''}
                                    {structuralAttribution.soundnessDelta} open
                                  </dd>
                                </div>
                              )}
                            {structuralAttribution.invariantViolations > 0 && (
                              <div>
                                <dt>Rules</dt>
                                <dd>{structuralAttribution.invariantViolations} broken</dd>
                              </div>
                            )}
                            {structuralAttribution.contractDiffs > 0 && (
                              <div>
                                <dt>Contracts</dt>
                                <dd>
                                  {structuralAttribution.contractDiffs}{' '}
                                  {structuralAttribution.contractDiffs === 1 ? 'diff' : 'diffs'}
                                </dd>
                              </div>
                            )}
                            {structuralAttribution.dataflowFindings > 0 && (
                              <div>
                                <dt>Dataflow</dt>
                                <dd>{structuralAttribution.dataflowFindings}</dd>
                              </div>
                            )}
                            {structuralAttribution.turnBadges.length > 0 && (
                              <div>
                                <dt>Turns</dt>
                                <dd>{structuralAttribution.turnBadges.length} attributed</dd>
                              </div>
                            )}
                          </dl>
                          {structuralSummary &&
                            (structuralSummary.invariants.length > 0 ||
                              structuralSummary.dataflow.length > 0 ||
                              structuralSummary.soundness.length > 0 ||
                              structuralSummary.contracts.length > 0) && (
                              <ul className="masthead-impact-findings">
                                {structuralSummary.invariants.slice(0, 2).map((inv) => (
                                  <li key={`inv:${inv.ruleId}:${inv.path ?? ''}`}>
                                    <a
                                      href={buildExplorerDeepLink(structuralSummary.repoId, {
                                        tab: 'edits',
                                        path: inv.path,
                                        line: inv.line,
                                      })}
                                      className="masthead-impact-finding-link"
                                    >
                                      <span className="masthead-impact-finding-title">
                                        Rule {inv.ruleId}
                                      </span>
                                      {inv.path && (
                                        <span className="masthead-impact-finding-loc mono">
                                          {inv.path}
                                          {inv.line ? `:${inv.line}` : ''}
                                        </span>
                                      )}
                                    </a>
                                  </li>
                                ))}
                                {structuralSummary.dataflow.slice(0, 2).map((df) => (
                                  <li key={`df:${df.id}`}>
                                    <a
                                      href={buildExplorerDeepLink(structuralSummary.repoId, {
                                        tab: 'health',
                                        path: df.path,
                                        line: df.line,
                                      })}
                                      className="masthead-impact-finding-link"
                                    >
                                      <span className="masthead-impact-finding-title">
                                        {df.sourceKind} -&gt; {df.sinkKind}
                                      </span>
                                      <span className="masthead-impact-finding-loc mono">
                                        {df.path}
                                        {df.line ? `:${df.line}` : ''}
                                      </span>
                                    </a>
                                  </li>
                                ))}
                                {structuralSummary.soundness.slice(0, 1).map((sd) => (
                                  <li key={`sd:${sd.path}:${sd.name}`}>
                                    <a
                                      href={buildExplorerDeepLink(structuralSummary.repoId, {
                                        tab: 'edits',
                                        path: sd.path,
                                        line: sd.line,
                                      })}
                                      className="masthead-impact-finding-link"
                                    >
                                      <span className="masthead-impact-finding-title">
                                        Soundness: {sd.name}
                                      </span>
                                      <span className="masthead-impact-finding-loc mono">
                                        {sd.path}
                                        {sd.line ? `:${sd.line}` : ''}
                                      </span>
                                    </a>
                                  </li>
                                ))}
                                {structuralSummary.contracts.slice(0, 1).map((cd) => (
                                  <li key={`cd:${cd.change}:${cd.key}`}>
                                    <a
                                      href={buildExplorerDeepLink(structuralSummary.repoId, {
                                        tab: 'edits',
                                        path: cd.path,
                                        line: cd.line,
                                      })}
                                      className="masthead-impact-finding-link"
                                    >
                                      <span className="masthead-impact-finding-title">
                                        Contract {cd.change}: {cd.key}
                                      </span>
                                      {cd.path && (
                                        <span className="masthead-impact-finding-loc mono">
                                          {cd.path}
                                          {cd.line ? `:${cd.line}` : ''}
                                        </span>
                                      )}
                                    </a>
                                  </li>
                                ))}
                              </ul>
                            )}
                          <a
                            href={buildExplorerDeepLink(
                              structuralSummary?.repoId ?? structuralAttribution.sourceId,
                              { tab: 'drift' },
                            )}
                            className="masthead-impact-link"
                            data-testid="session-open-drift-link"
                          >
                            <span>Open in Explorer</span>
                            <Icon name="next" />
                          </a>
                        </div>
                      </div>
                    )}
                  </div>
                  {forgetOpen && (
                    <div className="operations-retention-confirm" role="alert">
                      <p>
                        Permanently delete this session
                        {forgetPreview && forgetPreview.sessions > 0 ? (
                          <>
                            {' '}
                            ({forgetPreview.eventCount.toLocaleString()}{' '}
                            {forgetPreview.eventCount === 1 ? 'event' : 'events'},{' '}
                            {formatBytes(forgetPreview.bytes)}
                            {formatDeletionRange(forgetPreview.oldestAt, forgetPreview.newestAt)
                              ? `, ${formatDeletionRange(forgetPreview.oldestAt, forgetPreview.newestAt)}`
                              : ''}
                            )
                          </>
                        ) : null}{' '}
                        from the local store? This cannot be undone, and a tombstone prevents the
                        transcript from being re-imported.
                      </p>
                      {forgetError && <p>{forgetError}</p>}
                      <button
                        type="button"
                        className="btn is-confirm"
                        disabled={forgetting}
                        onClick={() => {
                          setForgetting(true);
                          setForgetError(undefined);
                          void forgetSession(sessionId).catch((err) => {
                            setForgetting(false);
                            setForgetError(err instanceof Error ? err.message : String(err));
                          });
                        }}
                      >
                        {forgetting ? 'Deleting...' : 'Delete 1 session'}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={forgetting}
                        onClick={() => setForgetOpen(false)}
                      >
                        Keep session
                      </button>
                    </div>
                  )}
                </header>

                {scrubSeq !== undefined && (
                  <div className="scrub-note" role="status">
                    <span>
                      Viewing session at{' '}
                      <strong className="mono">{timeOfDay(live.scrub?.ts)}</strong>. Later changes
                      are hidden. {live.scrub?.loading && <Loading label="Replaying" />}
                    </span>
                    <button type="button" className="scrub-note-btn" onClick={onLive}>
                      Back to live
                    </button>
                  </div>
                )}

                <SessionCanvas
                  view={view}
                  sessionId={sessionId}
                  sessionTitle={state.title || summary?.title}
                  gitBranch={state.gitBranch}
                  provider={state.provider}
                  entrypoint={state.entrypoint ?? summary?.entrypoint}
                  cwd={state.cwd}
                  displayedExplanation={displayedExplanation}
                  showingPersonalized={showingPersonalized}
                  analogies={showingPersonalized ? personalizedPresentation?.analogies : undefined}
                  hasAlternate={personalized}
                  onToggleVersion={
                    personalized
                      ? () => setExplanationVersion(showOriginalTerms ? 'personalized' : 'original')
                      : undefined
                  }
                  personalizerOpen={personalizerOpen}
                  onTogglePersonalizer={() => setPersonalizerOpen((open) => !open)}
                  onClosePersonalizer={() => setPersonalizerOpen(false)}
                  canPersonalize={authRealm !== 'companion-readonly' && scrubSeq === undefined}
                  personalizationNote={personalization?.profile.guidance}
                  hasCurrentPresentation={personalized}
                  explanationStatus={summary?.explanationStatus}
                  explanationCadence={explanationCadence}
                  structural={structuralSummary}
                  linksChangedKey={whereKey(liveState)}
                  deltaFromSeq={markedFrom}
                  topbarTabsHost={topbarTabsHostEl}
                  topbarActionsHost={topbarActionsHostEl}
                  dockHost={dockHostEl}
                  actionHandleRef={canvasActionRef}
                  rewindOpen={rewindOpen}
                  onToggleRewind={toggleRewind}
                  scrubTs={live.scrub?.ts}
                  onLive={onLive}
                  rewindContent={
                    <Timeline
                      endedAt={ended}
                      changes={live.changes}
                      turns={liveView.turns}
                      checks={liveView.verified.runs}
                      commits={liveView.changes.commits}
                      scrubTs={live.scrub?.ts}
                      onScrub={onScrub}
                      onLive={onLive}
                    />
                  }
                  onOpenAsk={(q) => openAsk(q)}
                  onLinksResolved={setCanvasLinks}
                  onRef={onRef}
                  menuCommands={menuCommands}
                />
              </article>
            </div>
          )}
          {/* Conditional flat docked footer: 0px at rest; renders flush below `.session-content` only when Filter, Steer, Rewind, or Personalize is active. */}
          <div className="session-dock-host" ref={dockHostRef} hidden={historyMode === 'table'} />
        </div>
        <Panel id="checks" title="Verified">
          <StatusColumn which="checks" view={view} onRef={onRef} />
        </Panel>
        <Panel id="left" title="Remaining">
          <StatusColumn which="left" view={view} onRef={onRef} />
        </Panel>
        <Panel id="review" title="Warnings">
          <StatusColumn which="review" view={view} onRef={onRef} />
        </Panel>
        {/*
         * Always the live session's files, not a rewound moment's: the map is of a commit, and the
         * commit is chosen from what the whole session observed.
         */}
        <WhereItSitsPanel sessionId={sessionId} changedKey={whereKey(liveState)} />
      </div>
      <SheetPresence>
        {(() => {
          if (settingsOpen) return null;
          const activeSheetMode =
            panel === 'ask'
              ? 'ask'
              : panel === 'evidence' && hasEvidence
                ? 'evidence'
                : historyMode === 'rail'
                  ? 'history'
                  : null;

          if (!activeSheetMode) return null;

          const sheetTabs: StudioSheetTab[] = [];
          if (activeSheetMode === 'ask' || askTabPinned) {
            sheetTabs.push({
              key: 'ask',
              label: 'Ask',
              active: activeSheetMode === 'ask',
              onSelect: () => {
                if (activeSheetMode !== 'ask') openAsk();
              },
            });
          }
          if (hasEvidence) {
            sheetTabs.push({
              key: 'evidence',
              label: 'Evidence',
              badge:
                repoFiles.length > 0 ? repoFiles.length : view.changes.files.length || undefined,
              active: activeSheetMode === 'evidence',
              onSelect: () => {
                if (activeSheetMode !== 'evidence') toggleEvidence();
              },
            });
          }
          sheetTabs.push({
            key: 'history',
            label: 'History',
            badge: live.changes.length > 0 ? live.changes.length : undefined,
            active: activeSheetMode === 'history',
            onSelect: () => {
              if (activeSheetMode !== 'history') toggleHistory();
            },
          });

          const closeActiveSheet = () => {
            if (activeSheetMode === 'evidence' || activeSheetMode === 'ask') closePanel();
            else if (activeSheetMode === 'history') toggleHistory();
          };

          const ariaLabel =
            activeSheetMode === 'ask'
              ? 'Session Q&A'
              : activeSheetMode === 'evidence'
                ? 'Session evidence'
                : 'Session history';

          return (
            <StudioSheet
              ariaLabel={ariaLabel}
              tabs={sheetTabs}
              testId={`studio-sheet-${activeSheetMode}`}
              escapeEnabled={rawOpen === undefined}
              onClose={closeActiveSheet}
              actions={
                activeSheetMode === 'history' ? (
                  <button
                    type="button"
                    className="studio-sheet-icon-btn"
                    onClick={() => setHistoryMode('table')}
                    title="Expand history to full view"
                    aria-label="Expand history to full view"
                  >
                    <Icon name="expand" />
                  </button>
                ) : undefined
              }
            >
              {activeSheetMode === 'ask' && (
                <SessionAskSheet
                  sessionId={sessionId}
                  sessionTitle={state.title || summary?.title}
                  provider={state.provider}
                  cwd={state.cwd}
                  gitBranch={state.gitBranch}
                  view={view}
                  liveLatestSeq={liveState.latestSeq}
                  links={canvasLinks}
                  structural={structuralSummary}
                  initialQuery={askInitialQuery}
                  initialQueryNonce={askNonce}
                  onRef={onRef}
                  onFocusPath={(path) => {
                    const short = path.split('/').pop() ?? path;
                    canvasActionRef.current?.selectTab('system');
                    canvasActionRef.current?.applyFilter(short);
                  }}
                  onAction={(act) => {
                    if (act.kind === 'checks') canvasActionRef.current?.selectTab('verification');
                    else if (act.kind === 'steps') canvasActionRef.current?.selectTab('sequence');
                    else if (act.kind === 'overview') canvasActionRef.current?.selectTab('system');
                    else if (act.kind === 'steer') canvasActionRef.current?.openSheet('steer');
                    else if (act.kind === 'filter') {
                      canvasActionRef.current?.applyFilter(act.filterQuery ?? 'status:unverified');
                    }
                  }}
                  onOpenModels={() => openSettings('models')}
                />
              )}
              {activeSheetMode === 'evidence' && (
                <EvidenceSheet
                  view={view}
                  cwd={state.cwd}
                  onRef={onRef}
                  onOpenChecks={() => {
                    closePanel();
                    setCanvasLens('verification');
                  }}
                />
              )}
              {activeSheetMode === 'history' && (
                <HistoryRail
                  changes={live.changes}
                  scrubTs={live.scrub?.ts}
                  focusSeq={markedFrom}
                  onScrub={onScrub}
                  onLive={onLive}
                  onRef={onRef}
                />
              )}
            </StudioSheet>
          );
        })()}
      </SheetPresence>
    </div>
  );
}

function SessionError({ error, onRetry }: { error: LiveError; onRetry: () => void }) {
  const select = useAppStore((s) => s.select);
  return (
    <div className="main-empty">
      <div className="session-error" role="alert">
        {error.kind === 'not-found' && (
          <>
            <p className="session-error-title">This session is not in the store</p>
            <p className="muted">
              It may have been forgotten, or the daemon was restarted with a fresh store. Pick
              another session from the list.
            </p>
          </>
        )}
        {error.kind === 'unreachable' && (
          <>
            <p className="session-error-title">Cannot reach the Salidium daemon</p>
            <p className="muted">
              {error.message}. Start it again with <code>salidium</code> in a terminal.
            </p>
          </>
        )}
        {error.kind === 'failed' && (
          <>
            <p className="session-error-title">Could not load this session</p>
            <p className="muted mono">{error.message}</p>
          </>
        )}
        <div className="session-error-actions">
          <button type="button" className="btn btn-accent" onClick={onRetry}>
            Try again
          </button>
          {error.kind === 'not-found' && (
            <button type="button" className="btn" onClick={() => select(undefined)}>
              Back to sessions
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * What the Where it sits document is computed from: the changed files, where they were found, and
 * the turn-end anchor. Every event would refetch a document that a live session rarely changes.
 */
function whereKey(state: RunState): string {
  return [
    Object.keys(state.files).length,
    Object.keys(state.fileLocations ?? {}).length,
    state.git.atTurnEnd?.at ?? '',
    state.git.atStart?.at ?? '',
  ].join('|');
}
