import {
  compileSteeringBrief,
  composeCanvasBrief,
  computeSessionDelta,
  evaluateCanvasViewQuery,
  parseCanvasViewQuery,
  parseSteeringCommand,
  type SessionDeltaScope,
  type SessionStructuralSummary,
  type SessionView,
  type SteeringActionKind,
  type SteeringIntent,
} from '@salidium/core';
import type { ExecutionLinks } from '@salidium/project-map';
import type { CrossLaneOverlap, SessionFreshness } from '@salidium/protocol';
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type { UiExecutionLinks } from '../../api/client.ts';
import { basename, timeOfDay } from '../../lib/format.ts';
import { partitionFiles, summarizeVerificationTruth } from '../../lib/sessionHygiene.ts';
import { canvasStyleToOverrideVars, hasCustomCanvasPalette } from '../../lib/visualPresets.ts';
import { type CanvasLens, type CanvasStyle, useAppStore } from '../../store/appStore.ts';
import { PersonalizationSettings } from '../Personalization.tsx';
import { SheetPresence } from '../SheetSurface.tsx';
import { refetchDelay } from '../WhereItSits.tsx';
import { CanvasDesignInspector } from './CanvasDesignInspector.tsx';
import { ExecutionSequenceLens } from './ExecutionSequenceLens.tsx';
import { InlineEvidencePopover, type InlineInspectionTarget } from './InlineEvidencePopover.tsx';
import { ExplanationPending } from './NarrativeLens.tsx';
import { SessionCommandPalette } from './SessionCommandPalette.tsx';
import {
  type DockSheetId,
  type PrimarySessionTab,
  SessionDockedFooter,
  SessionTopbarActions,
  SessionViewTabs,
} from './SessionDock.tsx';
import { SystemArchitectureLens } from './SystemArchitectureLens.tsx';
import { TypographicBrief } from './TypographicBrief.tsx';
import { VerificationMatrixLens } from './VerificationMatrixLens.tsx';

export { ExplanationPending } from './NarrativeLens.tsx';

export interface SessionCanvasActionHandle {
  openCommandPalette: () => void;
  openSheet: (sheet: DockSheetId) => void;
  toggleSheet: (sheet: Exclude<DockSheetId, null>) => void;
  applyFilter: (query: string) => void;
  selectTab: (tab: PrimarySessionTab) => void;
}

export interface SessionCanvasProps {
  view: SessionView;
  sessionId: string;
  sessionTitle?: string;
  gitBranch?: string;
  provider: string;
  entrypoint?: string;
  cwd: string;
  displayedExplanation: SessionView['explained'];
  showingPersonalized: boolean;
  analogies?: { why: string | null; how: string | null };
  hasAlternate: boolean;
  onToggleVersion?: () => void;
  personalizerOpen: boolean;
  onTogglePersonalizer?: () => void;
  onClosePersonalizer: () => void;
  canPersonalize?: boolean;
  personalizationNote?: string;
  hasCurrentPresentation: boolean;
  explanationStatus: 'generating' | 'generated' | 'disabled' | 'unavailable' | 'failed' | undefined;
  explanationCadence: 'off' | 'session' | 'turn' | undefined;
  lens?: CanvasLens;
  style?: CanvasStyle;
  executionLinks?: UiExecutionLinks;
  structural?: SessionStructuralSummary | null;
  linksChangedKey?: string;
  deltaFromSeq?: number;
  initialDeltaScope?: SessionDeltaScope | null;
  initialViewQuery?: string;
  initialSteeringIntents?: ReadonlyArray<SteeringIntent>;
  topbarTabsHost?: HTMLElement | null;
  topbarActionsHost?: HTMLElement | null;
  dockHost?: HTMLElement | null;
  actionHandleRef?: RefObject<SessionCanvasActionHandle | null>;
  onBeforeSelectTab?: () => void;
  rewindOpen?: boolean;
  onToggleRewind?: () => void;
  scrubTs?: string;
  onLive?: () => void;
  rewindContent?: ReactNode;
  onAllowRepository?: (root: string) => void;
  allowingRepository?: string;
  allowError?: string;
  onOpenAsk?: (query?: string) => void;
  onLinksResolved?: (links: UiExecutionLinks | undefined) => void;
  onRef: (ref: string) => void;
}

function isSameDeltaScope(a: SessionDeltaScope | null, b: SessionDeltaScope | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'since-seq':
      return b.kind === 'since-seq' && a.sinceSeq === b.sinceSeq;
    case 'since-last-pass':
      return true;
    case 'turn':
      return b.kind === 'turn' && a.turnIndex === b.turnIndex;
    case 'subagent':
      return b.kind === 'subagent' && a.subagentId === b.subagentId;
  }
}

interface CollisionPeerDisplay {
  sessionId: string;
  /** The daemon saw this session working or waiting, not only that it once touched the same files. */
  live: boolean;
  sessionTitle?: string;
  sameWorktree: boolean;
  branch?: string;
  worktreeName?: string;
  sharedFiles: string[];
  sharedDependents: string[];
}

function collectCollisionPeers(
  freshness?: SessionFreshness,
  overlaps?: ReadonlyArray<CrossLaneOverlap>,
): CollisionPeerDisplay[] {
  const byId = new Map<string, CollisionPeerDisplay>();

  for (const item of freshness?.concurrentCollisions ?? []) {
    byId.set(item.sessionId, {
      sessionId: item.sessionId,
      live: true,
      sessionTitle: item.sessionTitle,
      sameWorktree: item.sameWorktree,
      branch: item.branch,
      worktreeName: item.worktreeName,
      sharedFiles: [...item.sharedFiles],
      sharedDependents: [...item.sharedDependents],
    });
  }

  for (const item of overlaps ?? []) {
    const existing = byId.get(item.sessionId);
    if (existing) {
      if (item.sameWorktree) existing.sameWorktree = true;
      if (!existing.sessionTitle && item.sessionTitle) existing.sessionTitle = item.sessionTitle;
      if (!existing.branch && item.branch) existing.branch = item.branch;
      if (!existing.worktreeName && item.worktreeName) existing.worktreeName = item.worktreeName;
      for (const f of item.sharedFiles) {
        if (!existing.sharedFiles.includes(f)) existing.sharedFiles.push(f);
      }
      for (const d of item.sharedDependents) {
        if (!existing.sharedDependents.includes(d)) existing.sharedDependents.push(d);
      }
    } else {
      byId.set(item.sessionId, {
        sessionId: item.sessionId,
        live: false,
        sessionTitle: item.sessionTitle,
        sameWorktree: Boolean(item.sameWorktree),
        branch: item.branch,
        worktreeName: item.worktreeName,
        sharedFiles: [...item.sharedFiles],
        sharedDependents: [...item.sharedDependents],
      });
    }
  }

  return [...byId.values()];
}

function FreshnessBanner({
  freshness,
  overlaps,
}: {
  freshness?: SessionFreshness;
  overlaps?: ReadonlyArray<CrossLaneOverlap>;
}) {
  const collisionPeers = useMemo(
    () => collectCollisionPeers(freshness, overlaps),
    [freshness, overlaps],
  );

  const isCollision = freshness?.state === 'concurrent-collision' || collisionPeers.length > 0;

  if (isCollision) {
    const hasSameWorktree = collisionPeers.some((p) => p.sameWorktree);
    const isLive = collisionPeers.some((p) => p.sameWorktree && p.live);
    const sharedFileSet = new Set<string>();
    const sharedCallerSet = new Set<string>();
    for (const peer of collisionPeers) {
      for (const f of peer.sharedFiles) sharedFileSet.add(f);
      for (const c of peer.sharedDependents) sharedCallerSet.add(c);
    }
    const countParts: string[] = [];
    if (sharedFileSet.size > 0) {
      countParts.push(
        `${sharedFileSet.size} shared ${sharedFileSet.size === 1 ? 'file' : 'files'}`,
      );
    }
    if (sharedCallerSet.size > 0) {
      countParts.push(
        `${sharedCallerSet.size} shared ${sharedCallerSet.size === 1 ? 'caller' : 'callers'}`,
      );
    }
    const detailText = countParts.length > 0 ? countParts.join(' · ') : (freshness?.summary ?? '');

    return (
      <section
        className={`canvas-freshness-strip is-collision ${hasSameWorktree ? 'is-same-worktree' : 'is-cross-worktree'}`}
        role="status"
        aria-label="Multi-agent workspace overlap"
        data-freshness-state="concurrent-collision"
      >
        <div className="canvas-freshness-main">
          <span className="canvas-freshness-badge mono">
            {isLive
              ? 'Live collision in same worktree'
              : hasSameWorktree
                ? 'Overlap in same worktree'
                : 'Cross-worktree overlap'}
          </span>
          {detailText && <span className="canvas-freshness-summary mono">{detailText}</span>}
        </div>
        {collisionPeers.length > 0 && (
          <div className="canvas-freshness-links">
            {collisionPeers.map((peer) => (
              <a
                key={peer.sessionId}
                className="canvas-freshness-link mono"
                href={`#/s/${encodeURIComponent(peer.sessionId)}`}
                onClick={() => useAppStore.getState().select(peer.sessionId)}
                title={peer.sessionTitle || peer.sessionId}
              >
                <span>{peer.sessionTitle || peer.sessionId.slice(0, 12)}</span>
                {(peer.branch || peer.worktreeName) && (
                  <span className="canvas-freshness-branch">
                    ({peer.branch ?? peer.worktreeName})
                  </span>
                )}
              </a>
            ))}
          </div>
        )}
      </section>
    );
  }

  if (freshness?.state === 'superseded-by-session') {
    const superseding = freshness.supersedingSessions ?? [];
    const count = superseding.length || 1;
    const reverifiedNote =
      superseding.length > 0
        ? superseding.every((s) => s.verifiedAfter === true)
          ? 'Re-verified ✓'
          : superseding.some((s) => s.verifiedAfter === false)
            ? 'Later edits unverified ?'
            : superseding.some((s) => s.verifiedAfter === true)
              ? 'Partially re-verified'
              : undefined
        : undefined;

    return (
      <section
        className="canvas-freshness-strip is-superseded"
        aria-label="Session causal lineage"
        data-freshness-state="superseded-by-session"
      >
        <div className="canvas-freshness-main">
          <span className="canvas-freshness-badge mono">
            Session snapshot · Modified later by {count} {count === 1 ? 'session' : 'sessions'}
          </span>
          {reverifiedNote && (
            <span className="canvas-freshness-summary mono">{reverifiedNote}</span>
          )}
        </div>
        {superseding.length > 0 && (
          <div className="canvas-freshness-links">
            {superseding.map((peer) => (
              <a
                key={peer.sessionId}
                className="canvas-freshness-link mono"
                href={`#/s/${encodeURIComponent(peer.sessionId)}`}
                onClick={() => useAppStore.getState().select(peer.sessionId)}
                title={peer.sessionTitle || peer.sessionId}
              >
                <span>{peer.sessionTitle || peer.sessionId.slice(0, 12)}</span>
                {peer.verifiedAfter !== undefined && (
                  <span aria-hidden="true">{peer.verifiedAfter ? ' ✓' : ' ?'}</span>
                )}
              </a>
            ))}
          </div>
        )}
      </section>
    );
  }

  if (freshness?.state === 'head-drifted') {
    return (
      <section
        className="canvas-freshness-strip is-drifted"
        aria-label="Repository drift notice"
        data-freshness-state="head-drifted"
      >
        <div className="canvas-freshness-main">
          <span className="canvas-freshness-summary muted">
            Repository HEAD advanced since this session ended
            {freshness.anchoredHead && freshness.currentHead
              ? ` (${freshness.anchoredHead.slice(0, 7)} → ${freshness.currentHead.slice(0, 7)})`
              : ''}
          </span>
        </div>
      </section>
    );
  }

  return null;
}

export function SessionCanvas(props: SessionCanvasProps) {
  const {
    view,
    sessionId,
    provider,
    cwd,
    displayedExplanation,
    showingPersonalized,
    analogies,
    hasAlternate,
    onToggleVersion,
    personalizerOpen,
    onTogglePersonalizer,
    onClosePersonalizer,
    canPersonalize = true,
    personalizationNote,
    hasCurrentPresentation,
    explanationStatus,
    explanationCadence,
    topbarTabsHost,
    topbarActionsHost,
    dockHost,
    actionHandleRef,
    onBeforeSelectTab,
    rewindOpen = false,
    onToggleRewind,
    scrubTs,
    onLive,
    rewindContent,
    onRef,
  } = props;

  const api = useAppStore((s) => s.api);
  const summaryFreshness = useAppStore((s) => s.sessions[sessionId]?.freshness);
  const storeCanvasLens = useAppStore((s) => s.canvasLens);
  const setCanvasLens = useAppStore((s) => s.setCanvasLens);
  const storeCanvasStyle = useAppStore((s) => s.canvasStyle);
  const canvasDensity = useAppStore((s) => s.canvasDensity);
  const setCanvasDensity = useAppStore((s) => s.setCanvasDensity);
  const canvasBlastRadius = useAppStore((s) => s.canvasBlastRadius);
  const toggleCanvasBlastRadius = useAppStore((s) => s.toggleCanvasBlastRadius);
  const canvasVerification = useAppStore((s) => s.canvasVerification);
  const toggleCanvasVerification = useAppStore((s) => s.toggleCanvasVerification);
  const storeStyleConfig = useAppStore((s) => s.canvasStyleConfig);
  const updateCanvasStyleConfig = useAppStore((s) => s.updateCanvasStyleConfig);
  const resetCanvasStyleConfig = useAppStore((s) => s.resetCanvasStyleConfig);

  const liveStyleConfig = useAppStore.getState().canvasStyleConfig;
  const styleConfig = liveStyleConfig !== storeStyleConfig ? liveStyleConfig : storeStyleConfig;

  const [fetchedLinksState, setFetchedLinksState] = useState<
    { sessionId: string; links: UiExecutionLinks } | undefined
  >(undefined);
  const [loadingLinks, setLoadingLinks] = useState(false);
  const [linksError, setLinksError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [refetches, setRefetches] = useState(0);
  const [localAllowingRepo, setLocalAllowingRepo] = useState<string | undefined>(undefined);
  const [localAllowError, setLocalAllowError] = useState<string | undefined>(undefined);

  const onOpenAsk = props.onOpenAsk;
  const onLinksResolved = props.onLinksResolved;
  const fetchedLinks =
    fetchedLinksState?.sessionId === sessionId ? fetchedLinksState.links : undefined;
  const resolvedLinks: UiExecutionLinks | undefined = props.executionLinks ?? fetchedLinks;
  useEffect(() => {
    onLinksResolved?.(resolvedLinks);
  }, [onLinksResolved, resolvedLinks]);
  const effectiveFreshness =
    resolvedLinks?.freshness ?? (props.executionLinks === undefined ? summaryFreshness : undefined);

  const lastFetch = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seenKey = useRef(props.linksChangedKey);
  const seenSession = useRef(sessionId);

  if (seenSession.current !== sessionId) {
    seenSession.current = sessionId;
    seenKey.current = props.linksChangedKey;
    lastFetch.current = 0;
    if (pending.current !== undefined) {
      clearTimeout(pending.current);
      pending.current = undefined;
    }
  }

  const hasFiles = view.changes.files.length > 0;
  const shouldFetchLinks = props.executionLinks === undefined && Boolean(api) && hasFiles;

  useEffect(() => {
    if (!shouldFetchLinks || props.linksChangedKey === seenKey.current) return;
    seenKey.current = props.linksChangedKey;
    if (pending.current !== undefined) return;
    pending.current = setTimeout(
      () => {
        pending.current = undefined;
        setRefetches((n) => n + 1);
      },
      refetchDelay(lastFetch.current, Date.now()),
    );
  }, [props.linksChangedKey, shouldFetchLinks]);

  useEffect(
    () => () => {
      if (pending.current !== undefined) clearTimeout(pending.current);
      pending.current = undefined;
    },
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` and `refetches` trigger refetches of project-map execution links.
  useEffect(() => {
    if (!shouldFetchLinks || !api) return;
    const controller = new AbortController();
    lastFetch.current = Date.now();
    setLoadingLinks((prev) => (fetchedLinks ? prev : true));
    setLinksError(false);
    api
      .sessionLinks(sessionId, controller.signal)
      .then((nextLinks) => {
        setFetchedLinksState({ sessionId, links: nextLinks });
        setLoadingLinks(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoadingLinks(false);
          setLinksError(true);
        }
      });
    return () => controller.abort();
  }, [shouldFetchLinks, api, sessionId, attempt, refetches]);

  const handleAllowRepository = useCallback(
    (root: string) => {
      if (props.onAllowRepository) {
        props.onAllowRepository(root);
        return;
      }
      if (!api) return;
      setLocalAllowingRepo(root);
      setLocalAllowError(undefined);
      api
        .allowProjectMapRepository(root)
        .then(() => {
          setLocalAllowingRepo(undefined);
          setAttempt((a) => a + 1);
        })
        .catch((err) => {
          setLocalAllowError(err instanceof Error ? err.message : String(err));
        });
    },
    [props.onAllowRepository, api],
  );

  const retryLinks = useCallback(() => setAttempt((a) => a + 1), []);
  const effectiveAllowingRepo = props.allowingRepository ?? localAllowingRepo;
  const effectiveAllowError = props.allowError ?? localAllowError;

  const inspectorOpen = useAppStore((s) => s.canvasInspectorOpen);
  const setInspectorOpen = useAppStore((s) => s.setCanvasInspectorOpen);
  const [selectedDeltaScope, setSelectedDeltaScope] = useState<SessionDeltaScope | null>(() => {
    if (props.initialDeltaScope !== undefined) return props.initialDeltaScope;
    if (props.deltaFromSeq !== undefined) {
      return { kind: 'since-seq', sinceSeq: props.deltaFromSeq };
    }
    return null;
  });
  const [briefInspection, setBriefInspection] = useState<InlineInspectionTarget | null>(null);
  const [hoveredFile, setHoveredFile] = useState<string | null>(null);
  const [pinnedFile, setPinnedFile] = useState<string | null>(null);
  const activeBrushFile = pinnedFile ?? hoveredFile;

  const handleTogglePinFile = useCallback((filePath: string | null) => {
    if (!filePath) {
      setPinnedFile(null);
      return;
    }
    setPinnedFile((prev) => (prev === filePath ? null : filePath));
  }, []);

  // Docked bottom tool panels (at most one active at a time; zero chrome at rest)
  const [localSheet, setLocalSheet] = useState<Exclude<DockSheetId, 'rewind' | 'terms'>>(() => {
    if (props.initialSteeringIntents && props.initialSteeringIntents.length > 0) return 'steer';
    if (props.initialViewQuery) return 'filter';
    return null;
  });
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [localPersonalizerOpen, setLocalPersonalizerOpen] = useState(false);
  const [viewQueryText, setViewQueryText] = useState<string>(props.initialViewQuery ?? '');
  const [steerCommandText, setSteerCommandText] = useState<string>('');
  const [steerNotUnderstood, setSteerNotUnderstood] = useState(false);
  const [steeringIntents, setSteeringIntents] = useState<SteeringIntent[]>(() =>
    props.initialSteeringIntents ? [...props.initialSteeringIntents] : [],
  );
  const [copiedSteering, setCopiedSteering] = useState(false);
  const algebraInputRef = useRef<HTMLInputElement | null>(null);
  const steerInputRef = useRef<HTMLInputElement | null>(null);

  const effectivePersonalizerOpen = personalizerOpen || localPersonalizerOpen;
  const activeSheet: DockSheetId = rewindOpen
    ? 'rewind'
    : effectivePersonalizerOpen
      ? 'terms'
      : localSheet;

  const closeAllSheets = useCallback(() => {
    setLocalSheet(null);
    setLocalPersonalizerOpen(false);
    if (personalizerOpen) onClosePersonalizer();
    if (rewindOpen && onToggleRewind) onToggleRewind();
  }, [personalizerOpen, onClosePersonalizer, rewindOpen, onToggleRewind]);

  const handleOpenSheet = useCallback(
    (sheet: DockSheetId) => {
      if (sheet === null) {
        closeAllSheets();
        return;
      }
      if (rewindOpen && sheet !== 'rewind' && onToggleRewind) onToggleRewind();
      if (effectivePersonalizerOpen && sheet !== 'terms') {
        setLocalPersonalizerOpen(false);
        if (personalizerOpen) onClosePersonalizer();
      }
      if (sheet === 'rewind') {
        setLocalSheet(null);
        if (!rewindOpen) onToggleRewind?.();
        return;
      }
      if (sheet === 'terms') {
        setLocalSheet(null);
        if (!effectivePersonalizerOpen) {
          if (onTogglePersonalizer) onTogglePersonalizer();
          else setLocalPersonalizerOpen(true);
        }
        return;
      }
      setLocalSheet(sheet);
      if (sheet === 'filter') setTimeout(() => algebraInputRef.current?.focus(), 0);
      if (sheet === 'steer') setTimeout(() => steerInputRef.current?.focus(), 0);
    },
    [
      closeAllSheets,
      rewindOpen,
      onToggleRewind,
      effectivePersonalizerOpen,
      personalizerOpen,
      onClosePersonalizer,
      onTogglePersonalizer,
    ],
  );

  const hasRewind = Boolean(onToggleRewind && rewindContent);

  useEffect(() => {
    if (!actionHandleRef) return;
    actionHandleRef.current = {
      openCommandPalette: () => setCmdkOpen(true),
      openSheet: handleOpenSheet,
      toggleSheet: (sheet) => handleOpenSheet(activeSheet === sheet ? null : sheet),
      applyFilter: (query) => {
        setViewQueryText(query);
        handleOpenSheet('filter');
      },
      selectTab: (tab) => {
        onBeforeSelectTab?.();
        setCanvasLens(tab);
      },
    };
    return () => {
      if (actionHandleRef.current) actionHandleRef.current = null;
    };
  }, [actionHandleRef, handleOpenSheet, activeSheet, onBeforeSelectTab, setCanvasLens]);

  // Superhuman / Linear keyboard shortcuts: Cmd+K or / opens command menu; 1-4 switch views;
  // f, s, r, p toggle Filter, Steer, Rewind, and Personalize.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdkOpen((open) => !open);
        return;
      }
      if (cmdkOpen || useAppStore.getState().rawOpen !== undefined) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (e.key === '/') {
        e.preventDefault();
        setCmdkOpen(true);
      } else if (e.key === '?' && onOpenAsk) {
        e.preventDefault();
        onOpenAsk();
      } else if (e.key === '1') {
        onBeforeSelectTab?.();
        setCanvasLens('brief');
      } else if (e.key === '2') {
        onBeforeSelectTab?.();
        setCanvasLens('system');
      } else if (e.key === '3') {
        onBeforeSelectTab?.();
        setCanvasLens('sequence');
      } else if (e.key === '4') {
        onBeforeSelectTab?.();
        setCanvasLens('verification');
      } else if (key === 'f') {
        e.preventDefault();
        handleOpenSheet(activeSheet === 'filter' ? null : 'filter');
      } else if (key === 's') {
        e.preventDefault();
        handleOpenSheet(activeSheet === 'steer' ? null : 'steer');
      } else if (key === 'r' && hasRewind) {
        e.preventDefault();
        handleOpenSheet(activeSheet === 'rewind' ? null : 'rewind');
      } else if (key === 'p' && canPersonalize) {
        e.preventDefault();
        handleOpenSheet(activeSheet === 'terms' ? null : 'terms');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    cmdkOpen,
    onBeforeSelectTab,
    setCanvasLens,
    handleOpenSheet,
    activeSheet,
    hasRewind,
    canPersonalize,
    onOpenAsk,
  ]);

  useEffect(() => {
    if (props.deltaFromSeq !== undefined) {
      setSelectedDeltaScope({ kind: 'since-seq', sinceSeq: props.deltaFromSeq });
    }
  }, [props.deltaFromSeq]);

  const parsedSteeringCmd = useMemo(
    () => (viewQueryText.trim() ? parseSteeringCommand(viewQueryText, view, resolvedLinks) : null),
    [viewQueryText, view, resolvedLinks],
  );

  const parsedDirectSteerCmd = useMemo(
    () =>
      steerCommandText.trim() ? parseSteeringCommand(steerCommandText, view, resolvedLinks) : null,
    [steerCommandText, view, resolvedLinks],
  );

  const fallbackDeltaForQuery = useMemo(
    () =>
      computeSessionDelta(view, selectedDeltaScope ?? { kind: 'since-last-pass' }, resolvedLinks),
    [view, selectedDeltaScope, resolvedLinks],
  );

  const algebraResult = useMemo(() => {
    if (!viewQueryText.trim() || parsedSteeringCmd) return null;
    const parsed = parseCanvasViewQuery(viewQueryText, view);
    const baseResult = (
      evaluateCanvasViewQuery as (
        v: SessionView,
        q: ReturnType<typeof parseCanvasViewQuery>,
        l?: ExecutionLinks,
        d?: unknown,
      ) => ReturnType<typeof evaluateCanvasViewQuery>
    )(view, parsed, resolvedLinks, fallbackDeltaForQuery);

    const qNorm = viewQueryText.trim().toLowerCase();
    if (
      qNorm === 'drift:invalidated' ||
      qNorm === 'drift:regressed' ||
      qNorm === 'drift:blast-expanded' ||
      qNorm === 'status:unverified'
    ) {
      const matchedFiles = new Set<string>(baseResult.matchedFilePaths);
      const matchedCallers = new Set<string>(baseResult.matchedCallerPaths);
      if (qNorm === 'status:unverified') {
        for (const p of view.verified.unverifiedFiles) matchedFiles.add(p);
      } else if (fallbackDeltaForQuery) {
        const targetDrift =
          qNorm === 'drift:invalidated'
            ? 'invalidated'
            : qNorm === 'drift:regressed'
              ? 'regressed'
              : 'blast-expanded';
        for (const [path, drift] of Object.entries(fallbackDeltaForQuery.driftByPath)) {
          if (drift === targetDrift) {
            if (targetDrift === 'blast-expanded') {
              matchedCallers.add(path);
            } else {
              matchedFiles.add(path);
            }
          }
        }
        if (qNorm === 'drift:invalidated' && matchedFiles.size === 0) {
          for (const p of view.verified.unverifiedFiles) matchedFiles.add(p);
        }
      }
      return {
        ...baseResult,
        matchedFilePaths: [...matchedFiles],
        matchedCallerPaths: [...matchedCallers],
        inferredDeltaScope:
          baseResult.inferredDeltaScope ??
          (qNorm.startsWith('drift:') ? { kind: 'since-last-pass' as const } : undefined),
        summaryText: `${matchedFiles.size + matchedCallers.size} matched (${qNorm})`,
      };
    }

    return baseResult;
  }, [viewQueryText, view, resolvedLinks, parsedSteeringCmd, fallbackDeltaForQuery]);

  const effectiveDeltaScope = selectedDeltaScope ?? algebraResult?.inferredDeltaScope ?? null;

  const activeDelta = useMemo(
    () =>
      effectiveDeltaScope ? computeSessionDelta(view, effectiveDeltaScope, resolvedLinks) : null,
    [view, effectiveDeltaScope, resolvedLinks],
  );

  const algebraBrushedPaths = useMemo(() => {
    const activeSteerCmd = parsedSteeringCmd ?? parsedDirectSteerCmd;
    if (activeSteerCmd) {
      return new Set(
        [activeSteerCmd.targetPath, activeSteerCmd.viaPath].filter((p): p is string => Boolean(p)),
      );
    }
    if (!algebraResult) return null;
    const all = [...algebraResult.matchedFilePaths, ...algebraResult.matchedCallerPaths];
    return all.length > 0 ? new Set(all) : null;
  }, [algebraResult, parsedSteeringCmd, parsedDirectSteerCmd]);

  const effectiveBrushedPaths = useMemo(() => {
    if (!algebraBrushedPaths && !activeBrushFile) return null;
    const set = new Set<string>(algebraBrushedPaths ?? []);
    if (activeBrushFile) set.add(activeBrushFile);
    return set;
  }, [algebraBrushedPaths, activeBrushFile]);

  const handleAddSteeringIntent = useCallback(
    (input: {
      action: SteeringActionKind;
      targetPath: string;
      viaPath?: string;
      note?: string;
    }) => {
      setLocalSheet('steer');
      setSteeringIntents((prev) => {
        const existingIdx = prev.findIndex((i) => i.targetPath === input.targetPath);
        const nextIntent: SteeringIntent = {
          id: `steer:${input.action}:${input.targetPath}`,
          action: input.action,
          targetPath: input.targetPath,
          ...(input.viaPath ? { viaPath: input.viaPath } : {}),
          ...(input.note ? { note: input.note } : {}),
          epistemic: 'planned',
        };
        if (existingIdx >= 0) {
          const copy = [...prev];
          copy[existingIdx] = nextIntent;
          return copy;
        }
        return [...prev, nextIntent];
      });
    },
    [],
  );

  const handleUpdateSteeringIntent = useCallback(
    (id: string, patch: Partial<Pick<SteeringIntent, 'action' | 'viaPath' | 'note'>>) => {
      setSteeringIntents((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...patch } : item)),
      );
    },
    [],
  );

  const handleApplyParsedCommand = useCallback(() => {
    if (!parsedSteeringCmd) return;
    handleAddSteeringIntent(parsedSteeringCmd);
    setViewQueryText('');
  }, [parsedSteeringCmd, handleAddSteeringIntent]);

  const handleApplyDirectSteerCommand = useCallback(() => {
    if (!parsedDirectSteerCmd) return;
    handleAddSteeringIntent(parsedDirectSteerCmd);
    setSteerCommandText('');
  }, [parsedDirectSteerCmd, handleAddSteeringIntent]);

  const steeringViaCandidates = useMemo(() => {
    const set = new Set<string>();
    for (const f of view.changes.files) {
      set.add(f.path);
    }
    if (resolvedLinks) {
      for (const lf of resolvedLinks.files) {
        if (lf.relativePath) set.add(lf.relativePath);
        for (const n of lf.neighbours) {
          if (n.path) set.add(n.path);
        }
      }
    }
    return [...set].slice(0, 24);
  }, [view.changes.files, resolvedLinks]);

  const handleRemoveSteeringIntent = useCallback((id: string) => {
    setSteeringIntents((prev) => prev.filter((i) => i.id !== id));
  }, []);

  const compiledSteering = useMemo(
    () =>
      activeSheet === 'steer' || steeringIntents.length > 0
        ? compileSteeringBrief(view, steeringIntents, {
            sessionId,
            links: resolvedLinks,
            delta: activeDelta,
            structural: props.structural,
          })
        : null,
    [activeSheet, steeringIntents, view, sessionId, resolvedLinks, activeDelta, props.structural],
  );

  const handleCopySteering = useCallback(() => {
    if (!compiledSteering) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(compiledSteering.markdown).catch(() => {});
    }
    setCopiedSteering(true);
    setTimeout(() => setCopiedSteering(false), 1800);
  }, [compiledSteering]);

  const canvasLens = props.lens ?? storeCanvasLens;
  const canvasStyle = props.style ?? storeCanvasStyle;

  // Consolidate `narrative` and `auto` onto the adaptive `brief` view.
  const activePrimaryTab: PrimarySessionTab =
    canvasLens === 'system'
      ? 'system'
      : canvasLens === 'sequence'
        ? 'sequence'
        : canvasLens === 'verification'
          ? 'verification'
          : 'brief';

  const currentDetailLevel: 'summary' | 'standard' | 'full' =
    canvasDensity === 'modules' && !canvasBlastRadius
      ? 'summary'
      : canvasVerification && canvasDensity === 'files' && canvasBlastRadius
        ? 'full'
        : 'standard';

  const handleSelectDetailLevel = useCallback(
    (level: 'summary' | 'standard' | 'full') => {
      if (level === 'summary') {
        setCanvasDensity('modules');
        if (canvasBlastRadius) toggleCanvasBlastRadius();
        if (canvasVerification) toggleCanvasVerification();
      } else if (level === 'standard') {
        setCanvasDensity('files');
        if (!canvasBlastRadius) toggleCanvasBlastRadius();
        if (canvasVerification) toggleCanvasVerification();
      } else {
        setCanvasDensity('files');
        if (!canvasBlastRadius) toggleCanvasBlastRadius();
        if (!canvasVerification) toggleCanvasVerification();
      }
    },
    [
      setCanvasDensity,
      canvasBlastRadius,
      toggleCanvasBlastRadius,
      canvasVerification,
      toggleCanvasVerification,
    ],
  );

  const inlineStyle = useMemo(
    () => canvasStyleToOverrideVars(styleConfig) as React.CSSProperties,
    [styleConfig],
  );

  const isDefaultPalette = !hasCustomCanvasPalette(styleConfig);

  const { repoFiles } = useMemo(() => partitionFiles(view.changes.files), [view.changes.files]);
  const verificationTruth = useMemo(
    () => summarizeVerificationTruth(view, repoFiles),
    [view, repoFiles],
  );

  const hasPassAndUnverified =
    view.verified.unverifiedFiles.length > 0 &&
    view.verified.runs.some((r) => r.outcome === 'pass' && r.scope !== 'partial');
  const lastTurn = view.turns[view.turns.length - 1];
  const showDeltaSelector =
    props.deltaFromSeq !== undefined ||
    hasPassAndUnverified ||
    view.turns.length > 1 ||
    view.subagents.length > 0;

  // The warning that files are unchecked is the same fact as those files, which are counted already.
  const openReviewsCount = view.review.groups.filter(
    (g) =>
      g.severity !== 'info' &&
      !(g.rule === 'changes-unverified' && verificationTruth.repoUnverified > 0),
  ).length;
  const attentionCount =
    verificationTruth.failingRuns.length + verificationTruth.repoUnverified + openReviewsCount;
  const attentionTone: 'bad' | 'warn' | undefined =
    verificationTruth.failingRuns.length > 0 ? 'bad' : attentionCount > 0 ? 'warn' : undefined;

  const briefView = useMemo<SessionView>(() => {
    if (repoFiles.length === 0 || repoFiles.length >= view.changes.files.length) return view;
    const repoPaths = new Set(repoFiles.map((f) => f.path));
    const repoAdded = repoFiles.reduce((sum, f) => sum + f.linesAdded, 0);
    const repoRemoved = repoFiles.reduce((sum, f) => sum + f.linesRemoved, 0);
    return {
      ...view,
      strip: {
        ...view.strip,
        filesChanged: repoFiles.length,
        linesAdded: repoAdded,
        linesRemoved: repoRemoved,
      },
      changes: {
        ...view.changes,
        files: repoFiles,
      },
      verified: {
        ...view.verified,
        unverifiedFiles: view.verified.unverifiedFiles.filter((p) => repoPaths.has(p)),
      },
    };
  }, [view, repoFiles]);

  const briefSpec = useMemo(
    () =>
      composeCanvasBrief(briefView, {
        links: resolvedLinks,
        explanation: displayedExplanation,
        delta: activeDelta,
        crossLaneOverlaps: resolvedLinks?.crossLaneOverlaps,
        freshness: effectiveFreshness,
      }),
    [briefView, resolvedLinks, displayedExplanation, activeDelta, effectiveFreshness],
  );

  // Build docked panel body for filter / steer / personalize / rewind
  const { sheetTitle, sheetContent } = useMemo(() => {
    if (activeSheet === 'filter') {
      return {
        sheetTitle: 'Filter and scope',
        sheetContent: (
          <section
            className="canvas-algebra-bar canvas-query-bar"
            aria-label="Grounded view algebra and steering"
          >
            <div className="canvas-algebra-input-row">
              <input
                ref={algebraInputRef}
                type="search"
                className="canvas-algebra-field mono"
                value={viewQueryText}
                onChange={(e) => setViewQueryText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && parsedSteeringCmd) {
                    e.preventDefault();
                    handleApplyParsedCommand();
                  }
                }}
                placeholder='Filter ("drift:invalidated", "status:unverified") or steer ("revert X", "reroute X via Y")...'
                aria-label="Filter canvas with view algebra or enter a steering directive"
              />
              {parsedSteeringCmd && (
                <button
                  type="button"
                  className="ev-popover-action-btn is-planned mono"
                  onClick={handleApplyParsedCommand}
                >
                  + Apply Steer: [{parsedSteeringCmd.action.toUpperCase()}]{' '}
                  {basename(parsedSteeringCmd.targetPath)}
                  {parsedSteeringCmd.viaPath ? ` → ${basename(parsedSteeringCmd.viaPath)}` : ''} ↵
                </button>
              )}
              <div className="canvas-algebra-presets canvas-query-presets">
                {(
                  [
                    'drift:invalidated',
                    'drift:regressed',
                    'drift:blast-expanded',
                    'status:unverified',
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    data-testid="view-algebra-preset"
                    className={`canvas-algebra-chip canvas-query-chip mono ${viewQueryText === preset ? 'is-active' : ''}`}
                    onClick={() => setViewQueryText(viewQueryText === preset ? '' : preset)}
                  >
                    {preset}
                  </button>
                ))}
                {[
                  { label: 'Unverified', query: 'unverified files' },
                  { label: 'Unedited callers', query: 'unedited callers' },
                  { label: 'Since pass', query: 'since last pass' },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className={`canvas-algebra-chip canvas-query-chip mono ${viewQueryText === preset.query ? 'is-active' : ''}`}
                    onClick={() =>
                      setViewQueryText((cur) => (cur === preset.query ? '' : preset.query))
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {algebraResult && (
              <div className="canvas-delta-bar-left">
                <span className="canvas-delta-kicker">Filter</span>
                <span className="mono">{algebraResult.summaryText}</span>
                {algebraResult.query.recommendedLens &&
                  algebraResult.query.recommendedLens !== activePrimaryTab && (
                    <button
                      type="button"
                      className="canvas-algebra-chip mono"
                      onClick={() =>
                        algebraResult.query.recommendedLens &&
                        setCanvasLens(algebraResult.query.recommendedLens)
                      }
                    >
                      Switch to {algebraResult.query.recommendedLens} →
                    </button>
                  )}
              </div>
            )}

            {showDeltaSelector && (
              <fieldset className="studio-dock-scope-row" aria-label="Change scope">
                <legend className="sr-only">Change scope</legend>
                <span className="studio-dock-scope-label">Scope</span>
                <button
                  type="button"
                  className={`canvas-algebra-chip canvas-delta-pill ${selectedDeltaScope === null ? 'is-active' : ''}`}
                  aria-pressed={selectedDeltaScope === null}
                  onClick={() => setSelectedDeltaScope(null)}
                >
                  All
                </button>
                {props.deltaFromSeq !== undefined && (
                  <button
                    type="button"
                    className={`canvas-algebra-chip canvas-delta-pill ${isSameDeltaScope(selectedDeltaScope, { kind: 'since-seq', sinceSeq: props.deltaFromSeq }) ? 'is-active' : ''}`}
                    aria-pressed={isSameDeltaScope(selectedDeltaScope, {
                      kind: 'since-seq',
                      sinceSeq: props.deltaFromSeq,
                    })}
                    onClick={() =>
                      props.deltaFromSeq !== undefined &&
                      setSelectedDeltaScope({ kind: 'since-seq', sinceSeq: props.deltaFromSeq })
                    }
                  >
                    Since Seen
                  </button>
                )}
                {hasPassAndUnverified && (
                  <button
                    type="button"
                    className={`canvas-algebra-chip canvas-delta-pill ${isSameDeltaScope(selectedDeltaScope, { kind: 'since-last-pass' }) ? 'is-active' : ''}`}
                    aria-pressed={isSameDeltaScope(selectedDeltaScope, {
                      kind: 'since-last-pass',
                    })}
                    onClick={() => setSelectedDeltaScope({ kind: 'since-last-pass' })}
                  >
                    Since Pass
                  </button>
                )}
                {view.turns.length > 1 && lastTurn && (
                  <button
                    type="button"
                    className={`canvas-algebra-chip canvas-delta-pill ${isSameDeltaScope(selectedDeltaScope, { kind: 'turn', turnIndex: lastTurn.index }) ? 'is-active' : ''}`}
                    aria-pressed={isSameDeltaScope(selectedDeltaScope, {
                      kind: 'turn',
                      turnIndex: lastTurn.index,
                    })}
                    onClick={() =>
                      setSelectedDeltaScope({ kind: 'turn', turnIndex: lastTurn.index })
                    }
                  >
                    Turn {lastTurn.index + 1}
                  </button>
                )}
                {view.subagents.length > 0 &&
                  view.subagents.length <= 3 &&
                  view.subagents.map((sub, idx) => {
                    const scope: SessionDeltaScope = { kind: 'subagent', subagentId: sub.id };
                    const active = isSameDeltaScope(selectedDeltaScope, scope);
                    const pillLabel =
                      view.subagents.length === 1 ? 'Subagent' : `Subagent ${idx + 1}`;
                    return (
                      <button
                        key={sub.id}
                        type="button"
                        className={`canvas-algebra-chip canvas-delta-pill ${active ? 'is-active' : ''}`}
                        aria-pressed={active}
                        onClick={() => setSelectedDeltaScope(scope)}
                      >
                        {pillLabel}
                      </button>
                    );
                  })}
                {view.subagents.length > 3 && (
                  <select
                    className={`canvas-algebra-chip canvas-delta-pill canvas-subagent-select ${selectedDeltaScope?.kind === 'subagent' ? 'is-active' : ''}`}
                    aria-label="Select subagent delta scope"
                    value={
                      selectedDeltaScope?.kind === 'subagent' ? selectedDeltaScope.subagentId : ''
                    }
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedDeltaScope(
                        nextId ? { kind: 'subagent', subagentId: nextId } : null,
                      );
                    }}
                  >
                    <option value="">Subagent (1 to {view.subagents.length})</option>
                    {view.subagents.map((sub, idx) => (
                      <option key={sub.id} value={sub.id}>
                        Subagent {idx + 1}
                        {sub.agentType ? ` · ${sub.agentType}` : ''}
                      </option>
                    ))}
                  </select>
                )}
              </fieldset>
            )}
          </section>
        ),
      };
    }

    if (activeSheet === 'steer' && compiledSteering) {
      return {
        sheetTitle: 'Next instructions (planned)',
        sheetContent: (
          <section
            className="canvas-steering-panel"
            data-epistemic="planned"
            aria-label="Counterfactual steering brief"
          >
            <div className="canvas-steering-head">
              <span className="canvas-steering-kicker">
                <span className="mono">{compiledSteering.headline}</span>
              </span>
              <div className="canvas-algebra-presets">
                <button
                  type="button"
                  className="ev-popover-action-btn is-planned"
                  onClick={handleCopySteering}
                >
                  {copiedSteering ? 'Copied ✓' : 'Copy instructions'}
                </button>
                {steeringIntents.length > 0 && (
                  <button
                    type="button"
                    className="canvas-delta-clear"
                    onClick={() => setSteeringIntents([])}
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            <div className="canvas-algebra-input-row">
              <input
                ref={steerInputRef}
                type="text"
                className="canvas-algebra-field mono"
                value={steerCommandText}
                onChange={(e) => {
                  setSteerCommandText(e.target.value);
                  setSteerNotUnderstood(false);
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  if (parsedDirectSteerCmd) {
                    e.preventDefault();
                    handleApplyDirectSteerCommand();
                  } else if (steerCommandText.trim()) setSteerNotUnderstood(true);
                }}
                placeholder='Add directive ("revert X", "reroute X via Y", "verify X first")...'
                aria-label="Enter counterfactual steering directive"
              />
              {parsedDirectSteerCmd && (
                <button
                  type="button"
                  className="ev-popover-action-btn is-planned mono"
                  onClick={handleApplyDirectSteerCommand}
                >
                  + Add Directive: [{parsedDirectSteerCmd.action.toUpperCase()}]{' '}
                  {basename(parsedDirectSteerCmd.targetPath)}
                  {parsedDirectSteerCmd.viaPath
                    ? ` → ${basename(parsedDirectSteerCmd.viaPath)}`
                    : ''}{' '}
                  ↵
                </button>
              )}
            </div>
            {steerNotUnderstood && (
              <p className="session-steer-miss" role="status">
                Not understood. This field takes only these forms, with a file of this session:
                revert X, reroute X via Y, decouple X, verify X first.
              </p>
            )}

            <datalist id={`steer-via-list-${sessionId}`}>
              {steeringViaCandidates.map((cand) => (
                <option key={cand} value={cand} />
              ))}
            </datalist>

            {steeringIntents.length > 0 && (
              <ul className="canvas-steering-list" aria-label="Planned steering directives">
                {steeringIntents.map((intent) => (
                  <li key={intent.id} className="canvas-steering-item mono">
                    <div className="canvas-steering-item-main">
                      <select
                        className="canvas-steer-select mono"
                        aria-label={`Steering action for ${basename(intent.targetPath)}`}
                        value={intent.action}
                        onChange={(e) =>
                          handleUpdateSteeringIntent(intent.id, {
                            action: e.target.value as SteeringActionKind,
                          })
                        }
                      >
                        <option value="revert-edit">Revert edit</option>
                        <option value="reroute-via">Reroute via</option>
                        <option value="decouple-caller">Decouple caller</option>
                        <option value="verify-first">Verify first</option>
                      </select>
                      <strong className="canvas-steer-target" title={intent.targetPath}>
                        {basename(intent.targetPath)}
                      </strong>
                      {intent.action === 'reroute-via' && (
                        <label className="canvas-steer-inline-field">
                          <span>via</span>
                          <input
                            type="text"
                            list={`steer-via-list-${sessionId}`}
                            className="canvas-steer-inline-input mono"
                            value={intent.viaPath ?? ''}
                            placeholder="adapter / boundary file..."
                            onChange={(e) =>
                              handleUpdateSteeringIntent(intent.id, { viaPath: e.target.value })
                            }
                          />
                        </label>
                      )}
                      <input
                        type="text"
                        className="canvas-steer-inline-input is-note"
                        value={intent.note ?? ''}
                        placeholder="Add rationale / constraint note..."
                        aria-label={`Rationale note for ${basename(intent.targetPath)}`}
                        onChange={(e) =>
                          handleUpdateSteeringIntent(intent.id, { note: e.target.value })
                        }
                      />
                    </div>
                    <button
                      type="button"
                      className="canvas-delta-clear"
                      onClick={() => handleRemoveSteeringIntent(intent.id)}
                      aria-label={`Remove directive for ${intent.targetPath}`}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <pre className="canvas-steering-preview mono">{compiledSteering.markdown}</pre>
          </section>
        ),
      };
    }

    if (activeSheet === 'terms') {
      return {
        sheetTitle: 'Personalize terms and examples',
        sheetContent: (
          <PersonalizationSettings
            sessionId={sessionId}
            hasCurrentPresentation={hasCurrentPresentation}
            onDone={() => {
              setLocalPersonalizerOpen(false);
              onClosePersonalizer();
            }}
          />
        ),
      };
    }

    if (activeSheet === 'rewind' && rewindContent) {
      return {
        sheetTitle: 'Rewind session timeline',
        sheetContent: (
          <fieldset id="rewind-tray" aria-label="Rewind controls" className="rewind is-open">
            {rewindContent}
          </fieldset>
        ),
      };
    }

    return { sheetTitle: undefined, sheetContent: undefined };
  }, [
    activeSheet,
    viewQueryText,
    parsedSteeringCmd,
    handleApplyParsedCommand,
    algebraResult,
    activePrimaryTab,
    setCanvasLens,
    showDeltaSelector,
    selectedDeltaScope,
    props.deltaFromSeq,
    hasPassAndUnverified,
    view.turns.length,
    lastTurn,
    view.subagents,
    compiledSteering,
    copiedSteering,
    steeringIntents,
    steerCommandText,
    steerNotUnderstood,
    parsedDirectSteerCmd,
    handleApplyDirectSteerCommand,
    sessionId,
    steeringViaCandidates,
    handleUpdateSteeringIntent,
    handleRemoveSteeringIntent,
    hasCurrentPresentation,
    onClosePersonalizer,
    rewindContent,
    handleCopySteering,
  ]);

  const handleSelectViewTab = useCallback(
    (tab: PrimarySessionTab) => {
      onBeforeSelectTab?.();
      setCanvasLens(tab);
    },
    [onBeforeSelectTab, setCanvasLens],
  );

  const viewTabsElement = (
    <SessionViewTabs
      activeTab={activePrimaryTab}
      onSelectTab={handleSelectViewTab}
      attentionCount={attentionCount}
      attentionTone={attentionTone}
    />
  );

  const topbarActionsElement = (
    <SessionTopbarActions
      onOpenCommandPalette={() => setCmdkOpen(true)}
      filterOpen={activeSheet === 'filter'}
      filterActive={Boolean(viewQueryText || activeDelta)}
      onToggleFilter={() => handleOpenSheet(activeSheet === 'filter' ? null : 'filter')}
    />
  );

  const dockedFooterElement = (
    <SessionDockedFooter
      activeSheet={activeSheet}
      sheetTitle={sheetTitle}
      sheetContent={sheetContent}
      onOpenSheet={handleOpenSheet}
      onCloseSheet={closeAllSheets}
      activeFilterLabel={viewQueryText ? viewQueryText.slice(0, 26) : undefined}
      onClearFilter={() => setViewQueryText('')}
      hasActiveScope={Boolean(activeDelta)}
      onClearScope={() => setSelectedDeltaScope(null)}
      steerCount={steeringIntents.length}
      onClearSteer={() => setSteeringIntents([])}
      scrubLabel={scrubTs ? `Snapshot ${timeOfDay(scrubTs)}` : undefined}
      onLive={onLive}
    />
  );

  const commandPaletteElement = (
    <SessionCommandPalette
      open={cmdkOpen}
      onClose={() => setCmdkOpen(false)}
      activeTab={activePrimaryTab}
      onSelectTab={handleSelectViewTab}
      view={view}
      repoFiles={repoFiles}
      truth={verificationTruth}
      cwd={cwd}
      resolvedLinks={resolvedLinks}
      activeDelta={activeDelta}
      structural={props.structural}
      activeFilterQuery={viewQueryText}
      hasActiveScope={Boolean(activeDelta)}
      steerCount={steeringIntents.length}
      canPersonalize={canPersonalize}
      personalized={showingPersonalized}
      hasRewind={hasRewind}
      rewoundActive={Boolean(scrubTs)}
      detailLevel={currentDetailLevel}
      onSelectDetailLevel={handleSelectDetailLevel}
      onOpenFilter={(presetQuery) => {
        if (presetQuery !== undefined) setViewQueryText(presetQuery);
        handleOpenSheet('filter');
      }}
      onClearFilter={() => {
        setViewQueryText('');
        setSelectedDeltaScope(null);
      }}
      onOpenSteer={() => handleOpenSheet('steer')}
      onApplySteeringCommand={handleAddSteeringIntent}
      onOpenRewind={() => handleOpenSheet('rewind')}
      onLive={onLive}
      onOpenPersonalize={() => handleOpenSheet('terms')}
      onOpenAppearance={() => useAppStore.getState().openSettings('appearance')}
      onOpenAsk={onOpenAsk}
      onRef={onRef}
    />
  );

  return (
    <div
      className="canvas-shell"
      data-canvas-style={canvasStyle}
      data-canvas-lens={activePrimaryTab}
      data-canvas-density={canvasDensity}
      data-section-marker={styleConfig.sectionMarker}
      data-connector-style={styleConfig.connectorStyle}
      data-default-palette={isDefaultPalette ? 'true' : 'false'}
      data-delta-active={activeDelta ? 'true' : 'false'}
      style={inlineStyle}
    >
      {topbarTabsHost ? createPortal(viewTabsElement, topbarTabsHost) : null}
      {topbarActionsHost ? createPortal(topbarActionsElement, topbarActionsHost) : null}
      {!topbarTabsHost && !topbarActionsHost && (
        <div className="canvas-standalone-bar">
          {viewTabsElement}
          <div className="canvas-standalone-actions">{topbarActionsElement}</div>
        </div>
      )}
      <FreshnessBanner freshness={effectiveFreshness} overlaps={resolvedLinks?.crossLaneOverlaps} />

      {activeDelta && (
        <section className="canvas-delta-bar" aria-label="Epistemic delta summary">
          <div className="canvas-delta-bar-left">
            <span className="canvas-delta-kicker">Scope</span>
            <strong className="canvas-delta-label mono">{activeDelta.label}</strong>
            <div className="canvas-delta-badges">
              {activeDelta.counts.regressed > 0 && (
                <span className="ev-word-drift" data-tone="bad">
                  {activeDelta.counts.regressed} regressed
                </span>
              )}
              {activeDelta.counts.invalidated > 0 && (
                <span className="ev-word-drift" data-tone="warn">
                  {activeDelta.counts.invalidated} invalidated (✓→?)
                </span>
              )}
              {activeDelta.counts.blastExpanded > 0 && (
                <span className="ev-word-drift" data-tone="warn">
                  {activeDelta.counts.blastExpanded} blast-radius
                </span>
              )}
              {activeDelta.counts.newlyProven > 0 && (
                <span className="ev-word-drift" data-tone="good">
                  {activeDelta.counts.newlyProven} newly proven (?→✓)
                </span>
              )}
              {activeDelta.counts.newlyTouched > 0 && (
                <span className="ev-word-drift" data-tone="accent">
                  {activeDelta.counts.newlyTouched} newly touched
                </span>
              )}
              {activeDelta.activeFiles.length === 0 && (
                <span className="where-quiet mono">0 files modified in this scope</span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="canvas-delta-clear"
            onClick={() => {
              setSelectedDeltaScope(null);
              if (algebraResult?.inferredDeltaScope) setViewQueryText('');
            }}
          >
            Show all
          </button>
        </section>
      )}

      {inspectorOpen && (
        <CanvasDesignInspector
          config={styleConfig}
          onChange={updateCanvasStyleConfig}
          onReset={resetCanvasStyleConfig}
          onClose={() => setInspectorOpen(false)}
        />
      )}

      {activePrimaryTab === 'brief' &&
        (view.turns.length === 0 && !displayedExplanation ? (
          <ExplanationPending turns={0} status={explanationStatus} cadence={explanationCadence} />
        ) : (
          <>
            <TypographicBrief
              view={view}
              brief={briefSpec}
              mode="standalone"
              cwd={cwd}
              links={resolvedLinks}
              delta={activeDelta}
              displayedExplanation={displayedExplanation}
              personalized={showingPersonalized}
              analogies={analogies}
              hasAlternate={hasAlternate}
              onToggleVersion={onToggleVersion}
              personalizationNote={personalizationNote}
              canPersonalize={canPersonalize}
              explanationStatus={explanationStatus}
              explanationCadence={explanationCadence}
              onOpenModels={() => useAppStore.getState().toggleStats()}
              onOpenPersonalizer={() => handleOpenSheet('terms')}
              onSelectLens={(nextLens) => setCanvasLens(nextLens)}
              hoveredPath={activeBrushFile}
              hoveredPaths={effectiveBrushedPaths}
              pinnedFile={pinnedFile}
              onHoverPath={setHoveredFile}
              onHoverFile={setHoveredFile}
              onPinFile={handleTogglePinFile}
              onInspectToken={(token) => setBriefInspection({ kind: 'token', token })}
              onInspectPath={(path, callId) =>
                setBriefInspection({
                  kind: 'node',
                  nodeKind: 'modified',
                  path,
                  callId,
                })
              }
              onRef={onRef}
            />
            <SheetPresence>
              {briefInspection ? (
                <InlineEvidencePopover
                  target={briefInspection}
                  view={view}
                  links={resolvedLinks}
                  delta={activeDelta}
                  cwd={cwd}
                  onClose={() => setBriefInspection(null)}
                  onRef={onRef}
                  onAddSteeringIntent={handleAddSteeringIntent}
                  onSelectPath={(path) =>
                    setBriefInspection({
                      kind: 'node',
                      nodeKind: 'modified',
                      path,
                    })
                  }
                />
              ) : null}
            </SheetPresence>
          </>
        ))}

      {activePrimaryTab === 'system' && (
        <SystemArchitectureLens
          view={view}
          sessionId={sessionId}
          provider={provider}
          entrypoint={props.entrypoint}
          cwd={cwd}
          displayedExplanation={displayedExplanation}
          density={canvasDensity}
          showBlastRadius={canvasBlastRadius}
          showVerification={canvasVerification}
          detailLevel={currentDetailLevel}
          delta={activeDelta}
          steeringIntents={steeringIntents}
          externalBrushedPaths={effectiveBrushedPaths}
          activeBrushFile={activeBrushFile}
          pinnedFile={pinnedFile}
          onHoverFile={setHoveredFile}
          onPinFile={handleTogglePinFile}
          onAddSteeringIntent={handleAddSteeringIntent}
          styleConfig={styleConfig}
          executionLinks={resolvedLinks}
          linksChangedKey={props.linksChangedKey}
          linksManagedByParent={true}
          loadingLinks={loadingLinks}
          linksError={linksError}
          onRetryLinks={retryLinks}
          onAllowRepository={handleAllowRepository}
          allowingRepository={effectiveAllowingRepo}
          allowError={effectiveAllowError}
          onOpenStandaloneBrief={() => setCanvasLens('brief')}
          onRef={onRef}
        />
      )}

      {activePrimaryTab === 'sequence' && (
        <ExecutionSequenceLens
          view={view}
          cwd={cwd}
          links={resolvedLinks}
          delta={activeDelta}
          steeringIntents={steeringIntents}
          compiledSteering={compiledSteering}
          onAddSteeringIntent={handleAddSteeringIntent}
          onSelectChecks={() => setCanvasLens('verification')}
          onRef={onRef}
        />
      )}

      {activePrimaryTab === 'verification' && (
        <VerificationMatrixLens
          view={view}
          sessionId={sessionId}
          sessionTitle={props.sessionTitle}
          gitBranch={props.gitBranch}
          cwd={cwd}
          links={resolvedLinks}
          delta={activeDelta}
          activeBrushFile={activeBrushFile}
          onHoverFile={setHoveredFile}
          onAddSteeringIntent={handleAddSteeringIntent}
          onRef={onRef}
        />
      )}

      {dockHost ? createPortal(dockedFooterElement, dockHost) : dockedFooterElement}
      {commandPaletteElement}
    </div>
  );
}
