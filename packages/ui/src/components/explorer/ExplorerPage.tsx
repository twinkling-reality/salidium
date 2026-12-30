/**
 * Salidium Codebase Explorer (`#/explore`).
 *
 * Calm, centered, pure monochrome architecture workspace:
 * - Whisper-quiet 48px borderless top bar (repo switcher on left; Changes, Customize, Cmd+K, theme on right).
 * - Centered hero with arch mark, repo title, and one plain-English system sentence (zero tab bars, zero banners).
 * - Open architectural dot-grid spatial canvas showing real internal folder/file structure inside each module.
 */
import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import '../../styles/explorer.css';
import {
  type ChangeReviewDto,
  type ContextPackDto,
  type DualBoundLabelDto,
  ExplorerApiError,
  ExplorerClient,
  type ExplorerRepoSummary,
  type ExplorerSearchHitDto,
  findingsToLookAt,
  type GraphExpandDto,
  type GraphOverviewDto,
  type GraphTraceDto,
  type RepoDiagnosticsDto,
  type TourResponseDto,
} from '../../api/explorerClient.ts';
import { buildSetupAgentPrompt } from '../../lib/agentPrompts.ts';
import { copyText } from '../../lib/copy.ts';
import { needsWalkthrough } from '../../lib/explorerWalkthrough.ts';
import { useAppStore } from '../../store/appStore.ts';
import {
  type ExplorerDrawerTab,
  type RegisterRepoInput,
  useExplorerNavStore,
} from '../../store/explorerNavStore.ts';
import { BrandMark } from '../Brand.tsx';
import { Arrives, ThemeToggle, ToolButton, useDismiss } from '../Controls.tsx';
import { Icon } from '../Icon.tsx';
import { ActionSquircle } from './ActionSquircle.tsx';
import { ChangeReviewPanel } from './ChangeReviewPanel.tsx';
import { ComparePanel } from './CompareAndTourPanels.tsx';
import { ContextPackDrawer } from './ContextPackDrawer.tsx';
import { DiagnosticsPanel } from './DiagnosticsPanel.tsx';
import { DriftStudioPanel } from './DriftStudioPanel.tsx';
import {
  type ExplorerLearnMode,
  type ExplorerPreferences,
  loadExplorerPrefs,
  REFERENCE_TECH_OPTIONS,
  saveExplorerPrefs,
} from './explorerPrefs.ts';
import { JumpPaletteModal } from './JumpPaletteModal.tsx';
import type { ExplorerMapLens, HighlightedSessionOverlay } from './LayeredArchitectureSvg.tsx';
import { buildModuleNeighbors, ModuleInspectorPane } from './ModuleInspectorPane.tsx';
import { buildModuleCopyMap, buildSheetHeadline, isToolingSubsystem } from './moduleCopy.ts';
import { UnderstandPanel } from './UnderstandPanel.tsx';
import { SharedClientNote, shortZone, useZoneChoice, zoneText } from './zoneChoice.tsx';

export type ExplorerTabId = 'overview' | 'changes';

const PACK_NOT_READ_AGAIN = 'The code may have changed since, and could not be read again.';

const DRAWER_LABELS: Record<ExplorerDrawerTab, string> = {
  edits: 'Local edits',
  health: 'Repo health',
  history: 'History',
  compare: 'Compare',
};

export interface ExplorerPageProps {
  token: string;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onExitExplore?: () => void;
}

interface InitialExplorerRoute {
  drawerTab: ExplorerDrawerTab | null;
  repoId: string | null;
  repo: string | null;
  path: string | null;
  line: number | null;
}

function parseHashRoute(): InitialExplorerRoute {
  const hash = typeof window !== 'undefined' ? window.location.hash : '';
  const qIdx = hash.indexOf('?');
  const base: InitialExplorerRoute = {
    drawerTab: null,
    repoId: null,
    repo: null,
    path: null,
    line: null,
  };
  if (qIdx < 0) return base;
  const params = new URLSearchParams(hash.slice(qIdx + 1));
  const rawRepoId = params.get('repoId')?.trim() ?? '';
  if (/^[0-9a-f]{16}$/.test(rawRepoId)) base.repoId = rawRepoId;
  const rawRepo = params.get('repo')?.trim() ?? '';
  if (rawRepo.length > 0 && rawRepo.length <= 120 && !rawRepo.includes('..')) base.repo = rawRepo;
  const rawPath = params.get('path')?.trim() ?? '';
  if (
    rawPath.length > 0 &&
    rawPath.length <= 1024 &&
    !rawPath.startsWith('/') &&
    !rawPath.includes('..')
  ) {
    base.path = rawPath;
  }
  const rawLine = Number(params.get('line'));
  if (Number.isInteger(rawLine) && rawLine >= 1 && rawLine <= 10_000_000) base.line = rawLine;

  const tab = params.get('tab');
  if (tab === 'diagnostics' || tab === 'gaps' || tab === 'health') {
    return { ...base, drawerTab: 'health' };
  }
  if (tab === 'drift' || tab === 'history') {
    return { ...base, drawerTab: 'history' };
  }
  if (tab === 'compare') {
    return { ...base, drawerTab: 'compare' };
  }
  if (tab === 'edits' || tab === 'review' || tab === 'changes') {
    return { ...base, drawerTab: 'edits' };
  }
  return base;
}

/** As someone who installed it runs it. A checkout has `pnpm salidium` for the same thing. */
const RESTART_COMMAND = 'salidium restart --no-open';

export function ExplorerPage({ token, sidebarOpen = false, onToggleSidebar }: ExplorerPageProps) {
  const client = useMemo(() => new ExplorerClient(token), [token]);
  const [prefs, setPrefs] = useState<ExplorerPreferences>(() => loadExplorerPrefs());
  const initialRoute = useMemo(() => parseHashRoute(), []);

  const [repos, setRepos] = useState<ExplorerRepoSummary[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState<string>('');
  const [drawerTab, setDrawerTab] = useState<ExplorerDrawerTab | null>(initialRoute.drawerTab);
  const drawerWide = useExplorerNavStore((s) => s.drawerWide);
  const toggleDrawerWide = useExplorerNavStore((s) => s.toggleDrawerWide);
  const syncNavSnapshot = useExplorerNavStore((s) => s.syncSnapshot);
  const bindNavHandlers = useExplorerNavStore((s) => s.bindHandlers);
  const unbindNavHandlers = useExplorerNavStore((s) => s.unbindHandlers);
  const setNavRegisterError = useExplorerNavStore((s) => s.setRegisterError);
  const [announcement, setAnnouncement] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [explorerUnavailable, setExplorerUnavailable] = useState<boolean>(false);
  const [restartCmdCopied, setRestartCmdCopied] = useState<boolean>(false);
  const [restartPromptCopied, setRestartPromptCopied] = useState<boolean>(false);
  const [refreshNonce, setRefreshNonce] = useState<number>(0);
  const [attachedRepoIds, setAttachedRepoIds] = useState<string[]>([]);
  const [upgradingPrecise, setUpgradingPrecise] = useState<boolean>(false);

  const [overview, setOverview] = useState<GraphOverviewDto | null>(null);
  const [overviewLoading, setOverviewLoading] = useState<boolean>(false);
  const [changeReview, setChangeReview] = useState<ChangeReviewDto | null>(null);
  const [mapLens, setMapLens] = useState<ExplorerMapLens>(() =>
    initialRoute.drawerTab === 'edits'
      ? 'changes'
      : initialRoute.drawerTab === 'health'
        ? 'health'
        : 'structure',
  );
  const [diagnostics, setDiagnostics] = useState<RepoDiagnosticsDto | null>(null);
  const [pulsingNodeIds, setPulsingNodeIds] = useState<ReadonlySet<string>>(() => new Set());
  const prevChangedCountsRef = useRef<Map<string, number>>(new Map());
  const sessionsMap = useAppStore((s) => s.sessions);
  const sessionOrder = useAppStore((s) => s.sessionOrder);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const authRealm = useAppStore((s) => s.authRealm);

  const [repoMenuOpen, setRepoMenuOpen] = useState<boolean>(false);
  const [showRegister, setShowRegister] = useState<boolean>(false);
  const [regPath, setRegPath] = useState<string>('');
  const regZone = useZoneChoice(regPath, 'field');
  const [regNdaLock, setRegNdaLock] = useState<boolean>(false);
  const [registering, setRegistering] = useState<boolean>(false);
  const [zoneNote, setZoneNote] = useState<string | null>(null);
  /** What the person was asked about, because it opens a repository. The same input again means yes. */
  const askedAbout = useRef('');
  const repoTriggerRef = useRef<HTMLButtonElement>(null);
  const closeRepoMenu = useCallback(() => {
    setRepoMenuOpen(false);
    setShowRegister(false);
  }, []);
  const repoMenuRef = useDismiss(repoMenuOpen, closeRepoMenu);

  const [customizeOpen, setCustomizeOpen] = useState<boolean>(false);
  const customizeTriggerRef = useRef<HTMLButtonElement>(null);
  const closeCustomize = useCallback(() => setCustomizeOpen(false), []);
  const customizeRef = useDismiss(customizeOpen, closeCustomize);

  const [tour, setTour] = useState<TourResponseDto | null>(null);
  const [tourIdx, setTourIdx] = useState<number>(0);
  const [tourLoading, setTourLoading] = useState<boolean>(false);

  const [jumpOpen, setJumpOpen] = useState<boolean>(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [expandedNode, setExpandedNode] = useState<GraphExpandDto | null>(null);
  const [expandLoading, setExpandLoading] = useState<boolean>(false);
  const [selectedFolderPrefix, setSelectedFolderPrefix] = useState<string | null>(null);
  const [preferredFilePath, setPreferredFilePath] = useState<string | null>(null);
  const [preferredLine, setPreferredLine] = useState<number | null>(null);
  const [activeTrace, setActiveTrace] = useState<GraphTraceDto | null>(null);
  const [traceStepIdx, setTraceStepIdx] = useState<number>(0);
  const initialPathAppliedRef = useRef(false);
  const [diagCategoryHint, setDiagCategoryHint] = useState<string | null>(null);
  const [driftSubsystemFilter, setDriftSubsystemFilter] = useState<string | null>(null);
  const [highlightedSession, setHighlightedSession] = useState<HighlightedSessionOverlay | null>(
    null,
  );

  const [packOpen, setPackOpen] = useState<boolean>(false);
  const [packTitle, setPackTitle] = useState<string>('Code slice');
  const [packData, setPackData] = useState<ContextPackDto | null>(null);
  const [packLoading, setPackLoading] = useState<boolean>(false);
  const [packCopied, setPackCopied] = useState<boolean>(false);
  const [packQueryState, setPackQueryState] = useState<{
    locs?: Loc[];
    symbolNames?: string[];
    query?: string;
    shown: Loc[];
    /** What was on show before the present part, for reading that part again. */
    before: Loc[];
  }>({ shown: [], before: [] });
  const [packChanged, setPackChanged] = useState<string | null>(null);
  /** Counts what was asked for, so that a late answer does not take the place of a newer one. */
  const packAskRef = useRef(0);
  const packSeenRef = useRef(0);

  const updatePrefs = useCallback((patch: Partial<ExplorerPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveExplorerPrefs(next);
      return next;
    });
  }, []);

  const activeLens = useMemo(
    () =>
      prefs.framing === 'plain'
        ? { audience: 'plain' }
        : prefs.framing === 'tech' && prefs.referenceTech
          ? { audience: 'engineer', referenceTech: prefs.referenceTech }
          : undefined,
    [prefs.framing, prefs.referenceTech],
  );

  const loadRepos = useCallback(async () => {
    setError(null);
    setExplorerUnavailable(false);
    try {
      const res = await client.listRepos();
      const nextRepos = Array.isArray(res?.repos) ? res.repos : [];
      setRepos(nextRepos);
      if (nextRepos.length > 0) {
        let preferred: ExplorerRepoSummary | undefined;
        if (initialRoute.repoId) {
          preferred = nextRepos.find((r) => r.repoId === initialRoute.repoId);
        }
        if (!preferred && initialRoute.repo) {
          const needle = initialRoute.repo.toLowerCase();
          preferred = nextRepos.find((r) => r.displayName.toLowerCase() === needle);
        }
        setSelectedRepoId((cur) => {
          if (cur && nextRepos.some((r) => r.repoId === cur)) return cur;
          return preferred?.repoId ?? nextRepos[0]?.repoId ?? '';
        });
      }
    } catch (err) {
      if (err instanceof ExplorerApiError && err.code === 'explorer-unavailable') {
        setExplorerUnavailable(true);
        setRepos([]);
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load repositories.');
    }
  }, [client, initialRoute.repoId, initialRoute.repo]);

  useEffect(() => {
    void loadRepos();
  }, [loadRepos]);

  useEffect(() => {
    void refreshNonce;
    if (!selectedRepoId) {
      setOverview(null);
      return;
    }
    let cancelled = false;
    setOverviewLoading(true);
    void client
      .graphOverview({
        repoId: selectedRepoId,
        depth: 1,
        ...(activeLens ? { lens: activeLens } : {}),
        ...(attachedRepoIds.length > 0 ? { workspaceRepoIds: attachedRepoIds } : {}),
      })
      .then((res) => {
        if (!cancelled) setOverview(res.overview);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load repository structure.');
        }
      })
      .finally(() => {
        if (!cancelled) setOverviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, selectedRepoId, activeLens, attachedRepoIds, refreshNonce]);

  // Reset what was read, selection, trace, lens, and pulse baseline when switching repositories. The
  // new one may take long to open, or not open at all, and what is shown then stands under its name.
  useEffect(() => {
    void selectedRepoId;
    setOverview(null);
    setChangeReview(null);
    setError(null);
    setSelectedNodeId(null);
    setExpandedNode(null);
    setSelectedFolderPrefix(null);
    setPreferredFilePath(null);
    setPreferredLine(null);
    setActiveTrace(null);
    setTraceStepIdx(0);
    setMapLens('structure');
    setDiagnostics(null);
    setPulsingNodeIds(new Set());
    prevChangedCountsRef.current = new Map();
  }, [selectedRepoId]);

  const handleSelectNode = useCallback(
    async (
      nodeId: string | null,
      opts?: { folderPrefix?: string | null; filePath?: string | null; line?: number | null },
    ) => {
      if (!nodeId || !selectedRepoId) {
        setSelectedNodeId(null);
        setExpandedNode(null);
        setSelectedFolderPrefix(null);
        setPreferredFilePath(null);
        setPreferredLine(null);
        return;
      }
      setPackOpen(false);
      setSelectedNodeId(nodeId);
      setSelectedFolderPrefix(opts?.folderPrefix ?? null);
      setPreferredFilePath(opts?.filePath ?? null);
      setPreferredLine(opts?.line ?? null);
      setExpandLoading(true);
      setError(null);
      try {
        const res = await client.graphExpand({
          repoId: selectedRepoId,
          nodeId,
          ...(activeLens ? { lens: activeLens } : {}),
        });
        setExpandedNode(res.expanded);
        setAnnouncement(`Inspecting ${res.expanded.engineeringIdentity}`);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to inspect module.');
      } finally {
        setExpandLoading(false);
      }
    },
    [client, selectedRepoId, activeLens],
  );

  const openDrawer = useCallback((tab: ExplorerDrawerTab | null) => {
    setDrawerTab(tab);
    setPackOpen(false);
    if (tab !== null) {
      setSelectedNodeId(null);
      setExpandedNode(null);
      setSelectedFolderPrefix(null);
      setPreferredFilePath(null);
      setPreferredLine(null);
      if (tab === 'edits') setMapLens('changes');
      else if (tab === 'health') setMapLens('health');
    } else {
      setMapLens('structure');
    }
  }, []);

  const selectRepoById = useCallback((repoId: string) => {
    setSelectedRepoId(repoId);
    setPackOpen(false);
    setTour(null);
    setHighlightedSession(null);
    setSelectedNodeId(null);
    setExpandedNode(null);
    setSelectedFolderPrefix(null);
    setPreferredFilePath(null);
    setPreferredLine(null);
    setActiveTrace(null);
    setMapLens('structure');
    setDrawerTab(null);
    setRepoMenuOpen(false);
  }, []);

  const handleTraceSymbol = useCallback(
    async (symbolName: string) => {
      if (!symbolName.trim() || !selectedRepoId) return;
      setError(null);
      if (prefs.learnMode === 'reading') updatePrefs({ learnMode: 'diagram' });
      try {
        const res = await client.graphTrace({
          repoId: selectedRepoId,
          symbol: symbolName.trim(),
          maxHops: 5,
          ...(attachedRepoIds.length > 0 ? { workspaceRepoIds: attachedRepoIds } : {}),
        });
        setActiveTrace(res.trace);
        setTraceStepIdx(0);
        setAnnouncement(`Traced ${symbolName} (${res.trace.hops.length} steps)`);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to trace symbol.');
      }
    },
    [client, selectedRepoId, attachedRepoIds, prefs.learnMode, updatePrefs],
  );

  useEffect(() => {
    if (!overview || !initialRoute.path || initialPathAppliedRef.current) return;
    initialPathAppliedRef.current = true;
    const targetPath = initialRoute.path;
    const exactMatch = overview.subsystems.find(
      (s) => s.filePaths.includes(targetPath) || s.primaryLoc.path === targetPath,
    );
    const suffixFileMatch = exactMatch
      ? null
      : (() => {
          for (const s of overview.subsystems) {
            const hit = s.filePaths.find((f) => f.endsWith(`/${targetPath}`));
            if (hit) return { sub: s, resolvedPath: hit };
          }
          return null;
        })();
    const prefixMatch =
      exactMatch ??
      suffixFileMatch?.sub ??
      overview.subsystems
        .filter((s) => targetPath === s.label || targetPath.startsWith(`${s.label}/`))
        .sort((a, b) => b.label.length - a.label.length)[0];
    if (prefixMatch) {
      const resolvedPath = suffixFileMatch?.resolvedPath ?? targetPath;
      void handleSelectNode(prefixMatch.id, {
        filePath: resolvedPath,
        line: initialRoute.line,
      });
      setAnnouncement(`Focused ${resolvedPath} on map`);
    }
  }, [overview, initialRoute.path, initialRoute.line, handleSelectNode]);

  useEffect(() => {
    void refreshNonce;
    if (!selectedRepoId) {
      setChangeReview(null);
      return;
    }
    let cancelled = false;
    void client
      .changeReview({
        repoId: selectedRepoId,
        ...(attachedRepoIds.length > 0 ? { workspaceRepoIds: attachedRepoIds } : {}),
      })
      .then((res) => {
        if (!cancelled) setChangeReview(res.review);
      })
      .catch(() => {
        // Non-blocking
      });
    return () => {
      cancelled = true;
    };
  }, [client, selectedRepoId, attachedRepoIds, refreshNonce]);

  // Lazily fetch diagnostics when Health lens is active (or refreshed via SSE)
  useEffect(() => {
    void refreshNonce;
    if (mapLens !== 'health' || !selectedRepoId) return;
    let cancelled = false;
    void client
      .diagnostics({
        repoId: selectedRepoId,
        ...(attachedRepoIds.length > 0 ? { workspaceRepoIds: attachedRepoIds } : {}),
      })
      .then((res) => {
        if (!cancelled) setDiagnostics(res.diagnostics);
      })
      .catch(() => {
        // Non-blocking
      });
    return () => {
      cancelled = true;
    };
  }, [client, mapLens, selectedRepoId, attachedRepoIds, refreshNonce]);

  // One-shot SSE live pulse when a module's uncommitted edit count shifts on disk
  useEffect(() => {
    if (!overview || !changeReview) return;
    const nextCounts = new Map<string, number>();
    for (const sub of overview.subsystems) {
      let c = 0;
      for (const cf of changeReview.changedFiles) {
        if (
          cf.subsystem === sub.label ||
          cf.subsystem === sub.id ||
          cf.path === sub.label ||
          cf.path.startsWith(`${sub.label}/`)
        ) {
          c++;
        }
      }
      nextCounts.set(sub.id, c);
    }
    const prev = prevChangedCountsRef.current;
    if (prev.size > 0) {
      const changedIds: string[] = [];
      for (const [id, count] of nextCounts) {
        if ((prev.get(id) ?? 0) !== count) changedIds.push(id);
      }
      if (changedIds.length > 0) {
        setPulsingNodeIds(new Set(changedIds));
        if (mapLens === 'live' && changedIds[0]) {
          void handleSelectNode(changedIds[0]);
        }
        const t = window.setTimeout(() => setPulsingNodeIds(new Set()), 1800);
        prevChangedCountsRef.current = nextCounts;
        return () => window.clearTimeout(t);
      }
    }
    prevChangedCountsRef.current = nextCounts;
  }, [overview, changeReview, mapLens, handleSelectNode]);

  useEffect(() => {
    if (!selectedRepoId || !needsWalkthrough(prefs.learnMode, tour)) return;
    let cancelled = false;
    setTourLoading(true);
    void client
      .buildTour({ repoId: selectedRepoId, maxSteps: 6 })
      .then((res) => {
        if (!cancelled) {
          setTour(res);
          setTourIdx(0);
        }
      })
      .catch((err) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : 'Failed to build walkthrough.');
      })
      .finally(() => {
        if (!cancelled) setTourLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, prefs.learnMode, selectedRepoId, tour]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (!selectedRepoId) return;
        e.preventDefault();
        setJumpOpen((v) => !v);
        return;
      }
      const inField =
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement;
      if (inField || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '/') {
        if (!selectedRepoId) return;
        e.preventDefault();
        setJumpOpen(true);
        return;
      }
      if (e.key === 'Escape') {
        if (e.defaultPrevented || useAppStore.getState().settingsOpen) return;
        if (jumpOpen || customizeOpen || repoMenuOpen) return;
        if (packOpen) {
          e.preventDefault();
          setPackOpen(false);
          return;
        }
        if (activeTrace) {
          e.preventDefault();
          setActiveTrace(null);
          setTraceStepIdx(0);
          return;
        }
        if (selectedNodeId) {
          e.preventDefault();
          void handleSelectNode(null);
          return;
        }
        if (drawerTab !== null) {
          e.preventDefault();
          openDrawer(null);
          return;
        }
        if (mapLens !== 'structure') {
          e.preventDefault();
          setMapLens('structure');
          return;
        }
      }
      if (e.key === '1') {
        e.preventDefault();
        openDrawer(null);
        return;
      }
      if (e.key === '2') {
        e.preventDefault();
        setMapLens((cur) => (cur === 'changes' ? 'structure' : 'changes'));
        return;
      }
      if (e.key === '3') {
        e.preventDefault();
        setMapLens((cur) => (cur === 'health' ? 'structure' : 'health'));
        return;
      }
      if (e.key.toLowerCase() === 'l') {
        e.preventDefault();
        setPrefs((prev) => {
          const next: ExplorerPreferences = {
            ...prev,
            framing: prev.framing === 'code' ? 'plain' : 'code',
            referenceTech: '',
          };
          saveExplorerPrefs(next);
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    selectedRepoId,
    drawerTab,
    openDrawer,
    jumpOpen,
    customizeOpen,
    repoMenuOpen,
    packOpen,
    activeTrace,
    selectedNodeId,
    mapLens,
    handleSelectNode,
  ]);

  useEffect(() => {
    if (!selectedRepoId) return;
    const stop = client.subscribeEvents(selectedRepoId, {
      onConnected: (payload) => {
        setRepos((prev) =>
          prev.map((r) => (r.repoId === payload.repo.repoId ? { ...r, ...payload.repo } : r)),
        );
      },
      onWorkingTreeChanged: (payload) => {
        setRepos((prev) =>
          prev.map((r) =>
            r.repoId === payload.repoId
              ? { ...r, dirty: payload.dirty, commit: payload.commit ?? r.commit }
              : r,
          ),
        );
        setRefreshNonce((n) => n + 1);
      },
      onPreciseUpgraded: (payload) => {
        setRepos((prev) =>
          prev.map((r) =>
            r.repoId === payload.repoId
              ? {
                  ...r,
                  preciseStatus: 'ready',
                  compilerBacked: true,
                  compilerBuildComplete: payload.buildComplete,
                  compilerOpenSites: payload.openSites,
                  checkpointHit: payload.checkpointHit,
                  preciseNotes: payload.notes ?? [],
                }
              : r,
          ),
        );
        setRefreshNonce((n) => n + 1);
      },
      onPreciseStatus: (payload) => {
        setRepos((prev) =>
          prev.map((r) =>
            r.repoId === payload.repoId
              ? {
                  ...r,
                  preciseStatus: payload.preciseStatus,
                  preciseNotes: payload.notes,
                  compilerBacked: false,
                  compilerBuildComplete: null,
                  compilerOpenSites: null,
                }
              : r,
          ),
        );
      },
    });
    return stop;
  }, [client, selectedRepoId]);

  const activeRepo = repos.find((r) => r.repoId === selectedRepoId) ?? null;

  const compatibleSiblings = useMemo(() => {
    if (!activeRepo || activeRepo.ndaLock) return [];
    return repos.filter(
      (r) =>
        r.repoId !== activeRepo.repoId &&
        !r.ndaLock &&
        (r.trustZone === activeRepo.trustZone || r.trustZone === 'oss-reference'),
    );
  }, [repos, activeRepo]);

  const handleUpgradePrecise = async () => {
    if (!selectedRepoId) return;
    setUpgradingPrecise(true);
    try {
      const res = await client.upgradePrecise({ repoId: selectedRepoId, wait: true, force: true });
      setRepos((prev) => prev.map((r) => (r.repoId === res.repo.repoId ? res.repo : r)));
      setRefreshNonce((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run compiler index.');
    } finally {
      setUpgradingPrecise(false);
    }
  };

  const handleRegisterInput = useCallback(
    async (input: RegisterRepoInput): Promise<boolean> => {
      if (!input.path.trim()) return false;
      setRegistering(true);
      const asked = JSON.stringify(input);
      // Closing the form takes the question away, and with it the yes.
      const confirmed =
        askedAbout.current === asked && useExplorerNavStore.getState().registerError !== null;
      askedAbout.current = '';
      setError(null);
      setNavRegisterError(null);
      setZoneNote(null);
      try {
        const res = await client.registerRepo({
          path: input.path.trim(),
          ...(input.label ? { label: input.label } : {}),
          ...(input.trustZone ? { trustZone: input.trustZone } : {}),
          ...(input.client !== undefined ? { client: input.client } : {}),
          ndaLock: input.ndaLock,
          ...(confirmed ? { widen: true } : {}),
        });
        setZoneNote(res.notes?.join(' ') ?? null);
        await loadRepos();
        selectRepoById(res.repo.repoId);
        return true;
      } catch (err) {
        let msg = err instanceof Error ? err.message : 'Failed to add repository.';
        if (err instanceof ExplorerApiError && err.status === 409) {
          askedAbout.current = asked;
          msg += ' If you want that, press the button again.';
        }
        if (err instanceof ExplorerApiError && err.code === 'explorer-unavailable') {
          setExplorerUnavailable(true);
        } else {
          setError(msg);
        }
        setNavRegisterError(msg);
        return false;
      } finally {
        setRegistering(false);
      }
    },
    [client, loadRepos, selectRepoById, setNavRegisterError],
  );

  const zoneOf = useCallback((path: string) => client.zoneOf(path), [client]);

  const handleRegister = async () => {
    const ok = await handleRegisterInput({
      path: regPath,
      ...regZone.chosen,
      ndaLock: regNdaLock,
    });
    if (ok) {
      setShowRegister(false);
      setRepoMenuOpen(false);
      setRegPath('');
      regZone.reset();
      setRegNdaLock(false);
    }
  };

  const handleOpenPack = useCallback(
    async (opts: { title: string; locs?: Loc[]; symbolNames?: string[]; query?: string }) => {
      if (!selectedRepoId) return;
      const ask = ++packAskRef.current;
      setPackOpen(true);
      setPackTitle(opts.title);
      setPackLoading(true);
      setPackCopied(false);
      setPackChanged(null);
      try {
        const res = await client.contextPack({
          repoId: selectedRepoId,
          ...(opts.locs ? { locs: opts.locs } : {}),
          ...(opts.symbolNames ? { symbolNames: opts.symbolNames } : {}),
          ...(opts.query ? { query: opts.query } : {}),
          budgetTokens: 2_000,
        });
        if (ask !== packAskRef.current) return;
        setPackData(res.pack);
        setPackQueryState({
          locs: opts.locs,
          symbolNames: opts.symbolNames,
          query: opts.query,
          shown: res.pack.locs,
          before: [],
        });
      } catch (err) {
        if (ask === packAskRef.current)
          setError(err instanceof Error ? err.message : 'Failed to load code slice.');
      } finally {
        if (ask === packAskRef.current) setPackLoading(false);
      }
    },
    [client, selectedRepoId],
  );

  const handlePackMore = async () => {
    if (!selectedRepoId) return;
    const ask = ++packAskRef.current;
    setPackLoading(true);
    try {
      const res = await client.contextPack({
        repoId: selectedRepoId,
        ...(packQueryState.locs ? { locs: packQueryState.locs } : {}),
        ...(packQueryState.symbolNames ? { symbolNames: packQueryState.symbolNames } : {}),
        ...(packQueryState.query ? { query: packQueryState.query } : {}),
        alreadyShown: packQueryState.shown,
        budgetTokens: 2_000,
      });
      if (ask !== packAskRef.current) return;
      setPackData(res.pack);
      setPackChanged(null);
      setPackQueryState((prev) => ({
        ...prev,
        shown: [...prev.shown, ...res.pack.locs],
        before: prev.shown,
      }));
    } catch (err) {
      if (ask === packAskRef.current)
        setError(err instanceof Error ? err.message : 'Failed to load more lines.');
    } finally {
      if (ask === packAskRef.current) setPackLoading(false);
    }
  };

  // The map beside it follows an edit, so an open slice does too.
  const readPackAgain = useEffectEvent(async () => {
    if (!packOpen || !packData || !selectedRepoId) return;
    const ask = ++packAskRef.current;
    const { locs, symbolNames, query, before } = packQueryState;
    try {
      const { pack } = await client.contextPack({
        repoId: selectedRepoId,
        ...(locs ? { locs } : {}),
        ...(symbolNames ? { symbolNames } : {}),
        ...(query ? { query } : {}),
        ...(before.length > 0 ? { alreadyShown: before } : {}),
        budgetTokens: 2_000,
      });
      if (ask !== packAskRef.current) return;
      if (pack.text === packData.text) {
        setPackChanged((said) => (said === PACK_NOT_READ_AGAIN ? null : said));
        return;
      }
      setPackData(pack);
      setPackQueryState((prev) => ({ ...prev, shown: [...before, ...pack.locs] }));
      setPackChanged(
        pack.text
          ? 'The code changed, so this was read again.'
          : 'The code changed, and these lines are gone.',
      );
    } catch {
      if (ask === packAskRef.current) setPackChanged(PACK_NOT_READ_AGAIN);
    }
  });
  useEffect(() => {
    // An edit during a question is looked at after its answer, which can be from before it.
    if (packLoading || packSeenRef.current === refreshNonce) return;
    packSeenRef.current = refreshNonce;
    void readPackAgain();
  }, [refreshNonce, packLoading]);

  const handleCopyPack = async () => {
    if (!packData?.text) return;
    try {
      await navigator.clipboard?.writeText(packData.text);
      setPackCopied(true);
      setTimeout(() => setPackCopied(false), 2_000);
    } catch {
      // Ignore
    }
  };

  const handleSelectJumpHit = useCallback(
    (hit: ExplorerSearchHitDto) => {
      if (hit.kind === 'subsystem' && hit.nodeId) {
        if (prefs.learnMode === 'reading') updatePrefs({ learnMode: 'diagram' });
        void handleSelectNode(hit.nodeId);
        return;
      }
      if (hit.kind === 'diagnostic') {
        openDrawer('health');
        if (hit.category) setDiagCategoryHint(hit.category);
        if (hit.loc) void handleOpenPack({ title: hit.label, locs: [hit.loc] });
        return;
      }
      if (hit.loc) {
        void handleOpenPack({ title: hit.label, locs: [hit.loc] });
      }
    },
    [handleOpenPack, handleSelectNode, openDrawer, prefs.learnMode, updatePrefs],
  );

  const overviewCopyMap = useMemo(() => {
    if (!overview) return new Map();
    const projMap = new Map<string, DualBoundLabelDto>();
    for (const p of overview.projected ?? []) projMap.set(p.graphNodeId, p);
    const full = buildModuleCopyMap(overview.subsystems, overview.edges, projMap, prefs.framing);
    const core = overview.subsystems.filter((s) => !isToolingSubsystem(s));
    if (core.length >= 2) {
      const coreMap = buildModuleCopyMap(core.slice(0, 16), overview.edges, projMap, prefs.framing);
      for (const [id, copy] of coreMap) full.set(id, copy);
    }
    return full;
  }, [overview, prefs.framing]);

  const heroSubtitle = useMemo(() => {
    if (!overview) return '';
    const subs = overview.subsystems;
    const core = subs.filter((s) => !isToolingSubsystem(s));
    const active = core.length >= 2 ? core : subs;
    return buildSheetHeadline(active, overview.edges, overviewCopyMap, prefs.framing);
  }, [overview, overviewCopyMap, prefs.framing]);

  const activeLiveSession = useMemo(() => {
    if (!activeRepo) return null;
    const repoNeedle = activeRepo.displayName.toLowerCase();
    for (const id of sessionOrder) {
      const s = sessionsMap[id];
      if (!s || (s.status !== 'working' && s.status !== 'waiting')) continue;
      const rootName = (s.repoRoot || s.cwd || '').split('/').filter(Boolean).pop()?.toLowerCase();
      if (rootName === repoNeedle) return s;
    }
    return null;
  }, [activeRepo, sessionOrder, sessionsMap]);

  const changedFilesCount = changeReview?.summary?.changedFiles ?? 0;
  const notReadCount = changeReview?.notRead?.length ?? 0;
  const affectedSubsCount = changeReview?.summary?.affectedSubsystems ?? 0;
  const violationsCount = changeReview?.summary?.invariantViolationsCount ?? 0;
  const healthFindingsCount = diagnostics?.summary ? findingsToLookAt(diagnostics) : 0;

  const selectedSub = useMemo(() => {
    if (!overview || !selectedNodeId) return null;
    return overview.subsystems.find((s) => s.id === selectedNodeId) ?? null;
  }, [overview, selectedNodeId]);

  const selectedCopy = selectedSub ? (overviewCopyMap.get(selectedSub.id) ?? null) : null;
  const selectedNeighbors = useMemo(() => {
    if (!overview || !selectedSub) return [];
    return buildModuleNeighbors(
      selectedSub.id,
      overview.subsystems,
      overview.edges,
      (id) => overviewCopyMap.get(id)?.displayTitle ?? id,
    );
  }, [overview, selectedSub, overviewCopyMap]);

  const selectedDiagnostics = useMemo(() => {
    if (!selectedSub || !diagnostics) return [];
    return diagnostics.findings.filter(
      (f) =>
        f.subsystem === selectedSub.label ||
        f.subsystem === selectedSub.id ||
        selectedSub.filePaths.includes(f.path),
    );
  }, [selectedSub, diagnostics]);

  const showInspectorDock = !packOpen && Boolean(activeRepo && selectedSub && selectedCopy);
  const showStudioDock = !packOpen && !showInspectorDock && Boolean(activeRepo && drawerTab);

  // Keep adaptive left workspace sidebar live-synced with Explorer state and handlers
  useEffect(() => {
    syncNavSnapshot({
      repos,
      selectedRepoId,
      drawerTab,
      changedFilesCount,
      violationsCount,
      healthFindingsCount,
      registering,
    });
  }, [
    syncNavSnapshot,
    repos,
    selectedRepoId,
    drawerTab,
    changedFilesCount,
    violationsCount,
    healthFindingsCount,
    registering,
  ]);

  useEffect(() => {
    bindNavHandlers({
      onSelectRepo: selectRepoById,
      onOpenDrawer: openDrawer,
      onRegisterRepo: handleRegisterInput,
      onZoneOf: zoneOf,
    });
    return () => unbindNavHandlers();
  }, [bindNavHandlers, unbindNavHandlers, selectRepoById, openDrawer, handleRegisterInput, zoneOf]);

  const compilerStatusText = !activeRepo
    ? ''
    : activeRepo.preciseStatus === 'building'
      ? 'Compiler indexing...'
      : activeRepo.compilerBacked && activeRepo.compilerBuildComplete
        ? `Compiler complete (open: ${activeRepo.compilerOpenSites ?? 0})`
        : activeRepo.compilerBacked
          ? `Compiler partial (open: ${activeRepo.compilerOpenSites ?? 0})`
          : 'Name-based index';

  return (
    <div className="explorer-shell" data-testid="explorer-page">
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>

      {/* Whisper-quiet 48px borderless top bar */}
      <header className="ex-topbar">
        <div className="ex-topbar-left">
          {!sidebarOpen && onToggleSidebar && (
            <ToolButton icon="panel" title="Show sessions sidebar ([)" onClick={onToggleSidebar} />
          )}

          <div className="ex-repo-menu-wrap" ref={repoMenuRef}>
            <button
              ref={repoTriggerRef}
              type="button"
              className={`ex-repo-trigger ${repoMenuOpen ? 'is-open' : ''}`}
              aria-expanded={repoMenuOpen}
              aria-haspopup="dialog"
              aria-controls="ex-repo-popover"
              onClick={() => {
                setCustomizeOpen(false);
                setRepoMenuOpen((v) => !v);
              }}
              data-testid="explorer-repo-select"
            >
              {activeRepo?.ndaLock && (
                <>
                  <span className="ex-nda-dot" title="NDA lock active" aria-hidden="true" />
                  <span className="sr-only">NDA lock active </span>
                </>
              )}
              <span className="ex-repo-name">
                {activeRepo ? activeRepo.displayName : 'Select repository'}
              </span>
              <svg
                className={`ex-chevron ${repoMenuOpen ? 'is-open' : ''}`}
                width="11"
                height="11"
                viewBox="0 0 12 12"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3 4.5 6 7.5 9 4.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            <Arrives
              id="ex-repo-popover"
              open={repoMenuOpen}
              direction="down"
              role="dialog"
              ariaLabel="Repository settings"
              className="ex-repo-popover"
              testId="explorer-repo-popover"
            >
              <div className="ex-repo-pop-section">
                <div className="ex-repo-pop-head">
                  <span>Repositories</span>
                  <button
                    type="button"
                    className="ex-link-btn"
                    onClick={() => {
                      setShowRegister((v) => !v);
                      setNavRegisterError(null);
                    }}
                    data-testid="explorer-toggle-register"
                  >
                    {showRegister ? 'Cancel' : '+ Add local'}
                  </button>
                </div>

                {showRegister && (
                  <div className="ex-register-inline" data-testid="explorer-register-form">
                    <input
                      type="text"
                      className="field mono"
                      value={regPath}
                      placeholder="/path/to/git/repo"
                      onChange={(e) => setRegPath(e.target.value)}
                      data-testid="explorer-register-path"
                    />
                    <div className="ex-register-row">
                      {regZone.select}
                      <label className="ex-check-inline">
                        <input
                          type="checkbox"
                          checked={regNdaLock}
                          onChange={(e) => setRegNdaLock(e.target.checked)}
                        />
                        NDA lock
                      </label>
                    </div>
                    {regZone.clientName}
                    <button
                      type="button"
                      className="btn ex-btn-primary"
                      disabled={registering || !regPath.trim()}
                      onClick={() => void handleRegister()}
                      data-testid="explorer-register-submit"
                    >
                      {registering ? 'Indexing...' : 'Index repository'}
                    </button>
                  </div>
                )}

                <SharedClientNote repos={repos} />
                <div className="ex-repo-list">
                  {repos.map((r) => (
                    <button
                      key={r.repoId}
                      type="button"
                      className={`ex-repo-item ${r.repoId === selectedRepoId ? 'is-selected' : ''}`}
                      data-testid={`explorer-repo-option-${r.repoId}`}
                      onClick={() => selectRepoById(r.repoId)}
                    >
                      <span className="ex-repo-item-name">
                        {r.ndaLock && <span className="ex-nda-dot" aria-hidden="true" />}
                        {r.displayName}
                      </span>
                      <span className="ex-quiet mono" title={zoneText(r)}>
                        {shortZone(r)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {activeRepo && (
                <div className="ex-repo-pop-section">
                  <div className="ex-repo-meta-row">
                    <span className="ex-quiet">Commit</span>
                    <span className="mono">
                      {activeRepo.commit ? activeRepo.commit.slice(0, 7) : 'none'}
                    </span>
                  </div>
                  <div className="ex-repo-meta-row">
                    <span className="ex-quiet">TrustZone</span>
                    <span className="mono">{zoneText(activeRepo)}</span>
                  </div>
                  <div className="ex-repo-meta-row">
                    <span className="ex-quiet">Index</span>
                    <span className="mono">{compilerStatusText}</span>
                  </div>
                  {activeRepo.preciseStatus !== 'building' &&
                    activeRepo.preciseNotes?.map((note) => (
                      <p key={note} className="ex-quiet" data-testid="explorer-index-note">
                        {note}
                      </p>
                    ))}
                  {!activeRepo.compilerBacked &&
                    activeRepo.preciseStatus !== 'building' &&
                    activeRepo.preciseStatus !== 'unavailable' && (
                      <button
                        type="button"
                        className="btn ex-btn-secondary"
                        style={{ marginTop: 6, width: '100%' }}
                        disabled={upgradingPrecise}
                        onClick={() => void handleUpgradePrecise()}
                        data-testid="explorer-upgrade-precise-btn"
                      >
                        {upgradingPrecise
                          ? 'Indexing...'
                          : activeRepo.preciseStatus === 'failed'
                            ? 'Try the index again'
                            : 'Run compiler index'}
                      </button>
                    )}
                </div>
              )}

              {compatibleSiblings.length > 0 && (
                <div className="ex-repo-pop-section">
                  <div className="ex-repo-pop-head">
                    <span>Linked services</span>
                  </div>
                  <div className="ex-siblings-list">
                    {compatibleSiblings.slice(0, 4).map((sib) => (
                      <label key={sib.repoId} className="ex-check-inline">
                        <input
                          type="checkbox"
                          checked={attachedRepoIds.includes(sib.repoId)}
                          onChange={(e) =>
                            setAttachedRepoIds((prev) =>
                              e.target.checked
                                ? [...prev, sib.repoId]
                                : prev.filter((id) => id !== sib.repoId),
                            )
                          }
                        />
                        <span className="mono">{sib.displayName}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </Arrives>
          </div>
        </div>

        <div className="ex-topbar-right">
          {/* Quiet Changes studio drawer toggle in top bar */}
          {activeRepo && (
            <button
              type="button"
              className={`btn ex-changes-btn ${drawerTab !== null ? 'is-on' : ''}`}
              aria-pressed={drawerTab !== null}
              onClick={() => openDrawer(drawerTab !== null ? null : 'edits')}
              data-testid="explorer-tab-changes"
            >
              {violationsCount > 0 && (
                <span className="ex-status-dot is-violation" aria-hidden="true" />
              )}
              <span>Changes</span>
              {changedFilesCount > 0 && (
                <span className="ex-top-count mono">{changedFilesCount}</span>
              )}
            </button>
          )}

          {/* Single Customize popover */}
          <div className="ex-repo-menu-wrap" ref={customizeRef}>
            <button
              ref={customizeTriggerRef}
              type="button"
              className={`btn ex-personalize-btn ${customizeOpen ? 'is-on' : ''}`}
              aria-expanded={customizeOpen}
              aria-haspopup="dialog"
              aria-controls="ex-personalize-popover"
              onClick={() => {
                setRepoMenuOpen(false);
                setCustomizeOpen((v) => !v);
              }}
              data-testid="explorer-personalize-btn"
            >
              <Icon name="sliders" />
              <span>Customize</span>
            </button>

            <Arrives
              id="ex-personalize-popover"
              open={customizeOpen}
              direction="down"
              role="dialog"
              ariaLabel="Customize how this codebase is explained"
              className="ex-personalize-popover"
              testId="explorer-personalize-popover"
            >
              <div className="ex-pers-group">
                <div className="ex-pers-label">How to view</div>
                <fieldset className="ex-pers-seg" aria-label="Learning style">
                  {(
                    [
                      ['diagram', 'Canvas'],
                      ['reading', 'Reading'],
                      ['guided', 'Step-by-step'],
                    ] as readonly [ExplorerLearnMode, string][]
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`ex-pers-opt ${prefs.learnMode === id ? 'is-active' : ''}`}
                      aria-pressed={prefs.learnMode === id}
                      data-testid={`customize-mode-${id}`}
                      onClick={() => {
                        updatePrefs({ learnMode: id });
                        setDrawerTab(null);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </fieldset>
              </div>

              <div className="ex-pers-group">
                <div className="ex-pers-label">Language</div>
                <fieldset className="ex-pers-seg" aria-label="Explanation language">
                  <button
                    type="button"
                    className={`ex-pers-opt ${prefs.framing === 'plain' ? 'is-active' : ''}`}
                    aria-pressed={prefs.framing === 'plain'}
                    data-testid="customize-lang-plain"
                    onClick={() => updatePrefs({ framing: 'plain', referenceTech: '' })}
                  >
                    Plain
                  </button>
                  <button
                    type="button"
                    className={`ex-pers-opt ${prefs.framing === 'code' ? 'is-active' : ''}`}
                    aria-pressed={prefs.framing === 'code'}
                    data-testid="customize-lang-code"
                    onClick={() => updatePrefs({ framing: 'code', referenceTech: '' })}
                  >
                    Code
                  </button>
                  <button
                    type="button"
                    className={`ex-pers-opt ${prefs.framing === 'tech' ? 'is-active' : ''}`}
                    aria-pressed={prefs.framing === 'tech'}
                    data-testid="customize-lang-tech"
                    onClick={() =>
                      updatePrefs({
                        framing: 'tech',
                        referenceTech: prefs.referenceTech || 'react',
                      })
                    }
                  >
                    Compare to...
                  </button>
                </fieldset>

                {prefs.framing === 'tech' && (
                  <div className="ex-pers-chips">
                    {REFERENCE_TECH_OPTIONS.map((tech) => (
                      <button
                        key={tech.id}
                        type="button"
                        className={`ex-pers-chip ${prefs.referenceTech === tech.id ? 'is-active' : ''}`}
                        aria-pressed={prefs.referenceTech === tech.id}
                        data-testid={`customize-tech-${tech.id}`}
                        onClick={() => updatePrefs({ referenceTech: tech.id })}
                      >
                        {tech.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <label className="ex-pers-toggle">
                <input
                  type="checkbox"
                  checked={prefs.showMetrics}
                  onChange={(e) => updatePrefs({ showMetrics: e.target.checked })}
                  data-testid="customize-metrics-toggle"
                />
                <span>Show technical metrics</span>
              </label>
            </Arrives>
          </div>

          {activeRepo && (
            <button
              type="button"
              className="btn ex-kbd-btn"
              onClick={() => setJumpOpen(true)}
              aria-keyshortcuts="Meta+K Control+K /"
              title="Search modules, files, or symbols (Cmd+K)"
              data-testid="explorer-jump-btn"
            >
              <Icon name="search" />
              <span className="mono ex-kbd-hint">⌘K</span>
            </button>
          )}

          <ToolButton
            icon="settings"
            on={settingsOpen}
            title={authRealm === 'companion-readonly' ? 'Appearance (Cmd+,)' : 'Settings (Cmd+,)'}
            testId="topbar-settings-btn"
            onClick={() => toggleSettings('appearance')}
          />
          <ThemeToggle />
        </div>
      </header>

      {/* Persistent Live Map Stage + Flush-Docked Right Studio / Inspector / Code Slice */}
      <div
        className={`ex-workspace ${
          showStudioDock
            ? drawerWide
              ? 'has-studio is-wide'
              : 'has-studio'
            : packOpen || showInspectorDock
              ? 'has-pack'
              : ''
        }`}
      >
        <div className="ex-doc-scroll">
          {zoneNote && (
            <div className="ex-doc-column">
              <div className="ex-alert" role="status">
                <span>{zoneNote}</span>
                <button type="button" className="ex-alert-action" onClick={() => setZoneNote(null)}>
                  Close
                </button>
              </div>
            </div>
          )}
          {error && (
            <div className="ex-doc-column">
              <div className="ex-alert" role="alert">
                <span>{error}</span>
                <button type="button" className="ex-alert-action" onClick={() => void loadRepos()}>
                  Retry
                </button>
              </div>
            </div>
          )}

          {!activeRepo ? (
            explorerUnavailable ? (
              <div className="ex-empty-state ex-unavailable-state" role="status">
                <BrandMark size={24} decorative />
                <h2 className="ex-unavailable-title">Explorer needs a daemon restart</h2>
                <p className="ex-unavailable-copy">
                  The running Salidium daemon does not have the Explorer routes loaded yet. Restart
                  Salidium from this workspace, then retry.
                </p>
                <div className="ex-cmd-row">
                  <code className="mono ex-cmd-code">{RESTART_COMMAND}</code>
                  <button
                    type="button"
                    className="ex-cmd-copy"
                    onClick={() => {
                      void copyText(RESTART_COMMAND).then((res) => {
                        if (res === 'copied') {
                          setRestartCmdCopied(true);
                          window.setTimeout(() => setRestartCmdCopied(false), 1800);
                        }
                      });
                    }}
                    aria-label="Copy restart command"
                    title={restartCmdCopied ? 'Copied' : 'Copy command'}
                  >
                    <Icon name={restartCmdCopied ? 'check' : 'copy'} />
                  </button>
                </div>
                <div className="ex-unavailable-actions">
                  <button
                    type="button"
                    className="btn ex-btn-primary"
                    onClick={() => void loadRepos()}
                  >
                    Retry connection
                  </button>
                  <button
                    type="button"
                    className={`btn ex-btn-secondary ${restartPromptCopied ? 'is-copied' : ''}`}
                    onClick={() => {
                      void copyText(
                        buildSetupAgentPrompt('explorer-restart', { command: RESTART_COMMAND }),
                      ).then((res) => {
                        if (res === 'copied') {
                          setRestartPromptCopied(true);
                          window.setTimeout(() => setRestartPromptCopied(false), 1800);
                        }
                      });
                    }}
                  >
                    <Icon name={restartPromptCopied ? 'check' : 'copy'} />
                    <span>{restartPromptCopied ? 'Copied prompt' : 'Copy agent prompt'}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="ex-empty-state">
                <BrandMark size={24} decorative />
                <p>Add a local git repository to explore how it works.</p>
                <button
                  type="button"
                  className="btn ex-btn-primary"
                  onClick={() => {
                    setRepoMenuOpen(true);
                    setShowRegister(true);
                  }}
                >
                  Add repository
                </button>
              </div>
            )
          ) : (
            <div className="ex-overview-stage">
              {/* Serene Centered Hero with Living Plain-English Context Cue + Inline Squircle Actions */}
              <header className="ex-hero">
                <BrandMark size={18} className="ex-hero-mark" decorative />
                <h1 className="ex-hero-title">{activeRepo.displayName}</h1>
                <p className="ex-cue-line" data-testid="explorer-context-cue">
                  {mapLens === 'changes' ? (
                    <>
                      Highlighting {changedFilesCount} uncommitted{' '}
                      {changedFilesCount === 1 ? 'edit' : 'edits'}
                      {affectedSubsCount > 0
                        ? ` across ${affectedSubsCount} ${affectedSubsCount === 1 ? 'module' : 'modules'}`
                        : ''}{' '}
                      on the map. Click a lit module to read its code,{' '}
                      <span className="ex-inline-unit">
                        open&nbsp;
                        <ActionSquircle
                          label="local edits"
                          explanation="Open the full diff, contract changes, and affected tests drawer beside the map."
                          tone="change"
                          icon="diff"
                          active={drawerTab === 'edits'}
                          onClick={() => openDrawer('edits')}
                        />
                        ,
                      </span>{' '}
                      or{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="return to map"
                          explanation="Clear the changes lens and return to the open structure map."
                          tone="neutral"
                          icon="map"
                          shortcut="1"
                          onClick={() => openDrawer(null)}
                          testId="cue-return-map"
                        />
                        .
                      </span>
                    </>
                  ) : mapLens === 'health' ? (
                    <>
                      {diagnostics
                        ? `${healthFindingsCount} ${healthFindingsCount === 1 ? 'finding' : 'findings'} to look at.`
                        : 'Checking structural findings on the map.'}{' '}
                      Click a flagged module to inspect,{' '}
                      <span className="ex-inline-unit">
                        open&nbsp;
                        <ActionSquircle
                          label="repo health"
                          explanation="Open the diagnostics triage and boundary dataflow drawer beside the map."
                          tone="live"
                          icon="pulse"
                          active={drawerTab === 'health'}
                          onClick={() => openDrawer('health')}
                        />
                        ,
                      </span>{' '}
                      or{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="return to map"
                          explanation="Clear the health lens and return to the open structure map."
                          tone="neutral"
                          icon="map"
                          shortcut="1"
                          onClick={() => openDrawer(null)}
                          testId="cue-return-map"
                        />
                        .
                      </span>
                    </>
                  ) : mapLens === 'live' ? (
                    <>
                      Tracking live edits on the map as files change. Click any lit module for its
                      code,{' '}
                      <span className="ex-inline-unit">
                        open&nbsp;
                        <ActionSquircle
                          label="session history"
                          explanation="Review past coding sessions and structural drift beside the map."
                          tone="neutral"
                          icon="history"
                          active={drawerTab === 'history'}
                          onClick={() => openDrawer('history')}
                        />
                        ,
                      </span>{' '}
                      or{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="return to map"
                          explanation="Stop following live edits and return to the open map."
                          tone="neutral"
                          icon="map"
                          shortcut="1"
                          onClick={() => openDrawer(null)}
                          testId="cue-return-map"
                        />
                        .
                      </span>
                    </>
                  ) : prefs.learnMode === 'guided' ? (
                    <>
                      Stepping through how this repo handles requests.{' '}
                      <span className="ex-inline-unit">
                        Use&nbsp;
                        <ActionSquircle
                          label="exit walkthrough"
                          explanation="Close the step-by-step tour and explore the map freely."
                          tone="neutral"
                          icon="map"
                          onClick={() => updatePrefs({ learnMode: 'diagram' })}
                        />
                      </span>{' '}
                      any time.
                    </>
                  ) : activeLiveSession ? (
                    <>
                      {activeLiveSession.title
                        ? `Active session "${activeLiveSession.title}" is running here.`
                        : 'A coding session is active in this repo.'}{' '}
                      <span className="ex-inline-unit">
                        Use&nbsp;
                        <ActionSquircle
                          label="follow live"
                          explanation="Pulse edited modules and follow changes on the map in real time."
                          tone="live"
                          icon="live"
                          onClick={() => setMapLens('live')}
                          testId="cue-follow-live"
                        />
                      </span>{' '}
                      to track edits on the map, or{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="review changes"
                          explanation="Spotlight edited modules and downstream blast radius directly on the map."
                          tone="change"
                          icon="diff"
                          shortcut="2"
                          onClick={() => setMapLens('changes')}
                          testId="cue-review-changes"
                        />
                      </span>{' '}
                      for impact.
                    </>
                  ) : changedFilesCount > 0 ? (
                    <>
                      {changedFilesCount} uncommitted {changedFilesCount === 1 ? 'edit' : 'edits'}
                      {affectedSubsCount > 0
                        ? ` across ${affectedSubsCount} ${affectedSubsCount === 1 ? 'module' : 'modules'}`
                        : ''}
                      .{' '}
                      <span className="ex-inline-unit">
                        Use&nbsp;
                        <ActionSquircle
                          label="review changes"
                          explanation="Spotlight edited modules and blast-radius wires directly on the map."
                          tone="change"
                          icon="diff"
                          shortcut="2"
                          onClick={() => setMapLens('changes')}
                          testId="cue-review-changes"
                        />
                        ,
                      </span>{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="check health"
                          explanation="Project dataflow risks, soundness gaps, and hotspots onto the map."
                          tone="live"
                          icon="pulse"
                          shortcut="3"
                          onClick={() => setMapLens('health')}
                          testId="cue-check-health"
                        />
                        ,
                      </span>{' '}
                      or{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="walk the flow"
                          explanation="Step through the primary request path one module at a time."
                          tone="spatial"
                          icon="flow"
                          onClick={() => updatePrefs({ learnMode: 'guided' })}
                          testId="cue-walk-flow"
                        />
                        .
                      </span>
                    </>
                  ) : (
                    <>
                      {heroSubtitle ? `${heroSubtitle} ` : ''}
                      <span className="ex-inline-unit">
                        Use&nbsp;
                        <ActionSquircle
                          label="walk the flow"
                          explanation="Step through the primary request path one module at a time."
                          tone="spatial"
                          icon="flow"
                          onClick={() => updatePrefs({ learnMode: 'guided' })}
                          testId="cue-walk-flow"
                        />
                        ,
                      </span>{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="check health"
                          explanation="Project soundness gaps, coupling hubs, and dataflow risks onto the map."
                          tone="live"
                          icon="pulse"
                          shortcut="3"
                          onClick={() => setMapLens('health')}
                          testId="cue-check-health"
                        />
                        ,
                      </span>{' '}
                      or{' '}
                      <span className="ex-inline-unit">
                        <ActionSquircle
                          label="compare repos"
                          explanation="Compare this architecture side by side against another repository."
                          tone="neutral"
                          icon="table"
                          onClick={() => openDrawer('compare')}
                          testId="cue-compare-repos"
                        />
                        .
                      </span>
                    </>
                  )}
                </p>
                {notReadCount > 0 && (
                  <p className="ex-cue-line" data-testid="explorer-not-read">
                    {notReadCount} {notReadCount === 1 ? 'file was' : 'files were'} not read to the
                    end, so the map can miss something.{' '}
                    <button
                      type="button"
                      className="ex-loc-link"
                      onClick={() => openDrawer('edits')}
                    >
                      Show which
                    </button>
                  </p>
                )}
              </header>

              <UnderstandPanel
                client={client}
                repoId={activeRepo.repoId}
                overview={overview}
                loading={overviewLoading}
                prefs={prefs}
                mapLens={mapLens}
                diagnostics={diagnostics}
                pulsingNodeIds={pulsingNodeIds}
                selectedNodeId={selectedNodeId}
                selectedFolderPrefix={selectedFolderPrefix}
                expandedNode={expandedNode}
                expandLoading={expandLoading}
                activeTrace={activeTrace}
                traceStepIdx={traceStepIdx}
                highlightedSession={highlightedSession}
                changeReview={changeReview}
                tour={tour}
                tourIdx={tourIdx}
                tourLoading={tourLoading}
                onSelectNode={(id) => void handleSelectNode(id)}
                onInspectFolder={(nodeId, prefix) =>
                  void handleSelectNode(nodeId, { folderPrefix: prefix })
                }
                onInspectFile={(nodeId, filePath) => void handleSelectNode(nodeId, { filePath })}
                onTraceSymbol={(sym) => void handleTraceSymbol(sym)}
                onStepTrace={setTraceStepIdx}
                onCloseTrace={() => {
                  setActiveTrace(null);
                  setTraceStepIdx(0);
                }}
                onStepTour={setTourIdx}
                onExitGuided={() => updatePrefs({ learnMode: 'diagram' })}
                onSwitchToDiagram={() => updatePrefs({ learnMode: 'diagram' })}
                onClearSessionHighlight={() => setHighlightedSession(null)}
                onOpenHistoryForSubsystem={(label) => {
                  setDriftSubsystemFilter(label);
                  openDrawer('history');
                }}
                onOpenPack={(opts) => void handleOpenPack(opts)}
              />
            </div>
          )}
        </div>

        {packOpen ? (
          <ContextPackDrawer
            pack={packData}
            loading={packLoading}
            title={packTitle}
            backLabel={
              selectedCopy ? selectedCopy.displayTitle : drawerTab ? DRAWER_LABELS[drawerTab] : null
            }
            onPackMore={() => void handlePackMore()}
            onClose={() => setPackOpen(false)}
            onCopy={() => void handleCopyPack()}
            copied={packCopied}
            changed={packChanged}
          />
        ) : showInspectorDock && activeRepo && selectedSub && selectedCopy ? (
          <ModuleInspectorPane
            client={client}
            repoId={activeRepo.repoId}
            sub={selectedSub}
            copy={selectedCopy}
            expanded={expandedNode?.nodeId === selectedSub.id ? expandedNode : null}
            loading={expandLoading}
            folderFilter={selectedFolderPrefix}
            preferredFilePath={preferredFilePath}
            preferredLine={preferredLine}
            neighbors={selectedNeighbors}
            changeReview={changeReview}
            diagnosticsForSub={selectedDiagnostics}
            returnDrawerLabel={drawerTab ? DRAWER_LABELS[drawerTab] : null}
            onClearFolderFilter={() => setSelectedFolderPrefix(null)}
            onSelectNeighbor={(neighborId) => void handleSelectNode(neighborId)}
            onClose={() => void handleSelectNode(null)}
            onTraceSymbol={(sym) => void handleTraceSymbol(sym)}
            onOpenLocalEdits={() => openDrawer('edits')}
            onOpenRepoHealth={() => openDrawer('health')}
            onOpenHistory={(label) => {
              setDriftSubsystemFilter(label);
              openDrawer('history');
            }}
            onOpenPack={(opts) => void handleOpenPack(opts)}
          />
        ) : showStudioDock && activeRepo && drawerTab ? (
          <aside
            className={`ex-studio-drawer ${drawerWide ? 'is-wide' : ''}`}
            aria-label={DRAWER_LABELS[drawerTab]}
            data-testid="explorer-studio-drawer"
          >
            <div className="ex-studio-head">
              <div className="ex-sub-switch" role="tablist" aria-label="Change views">
                {(
                  [
                    ['edits', 'Local edits'],
                    ['health', 'Repo health'],
                    ['history', 'History'],
                    ['compare', 'Compare'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={drawerTab === id}
                    className={`ex-sub-btn ${drawerTab === id ? 'is-active' : ''}`}
                    onClick={() => openDrawer(id)}
                    data-testid={`review-sub-${id}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="ex-studio-controls">
                <button
                  type="button"
                  className="ex-mini-btn"
                  aria-pressed={drawerWide}
                  onClick={toggleDrawerWide}
                  title={drawerWide ? 'Return to split width beside map' : 'Expand drawer wider'}
                  data-testid="studio-drawer-expand-btn"
                >
                  {drawerWide ? 'Split' : 'Wide'}
                </button>
                <button
                  type="button"
                  className="btn btn-icon"
                  onClick={() => openDrawer(null)}
                  aria-label="Close panel and return to map"
                  data-testid="explorer-tab-overview"
                >
                  <Icon name="close" />
                </button>
              </div>
            </div>

            <div className="ex-studio-body">
              {drawerTab === 'edits' && (
                <ChangeReviewPanel
                  client={client}
                  repoId={activeRepo.repoId}
                  refreshNonce={refreshNonce}
                  workspaceRepoIds={attachedRepoIds}
                  onOpenPack={(opts) => void handleOpenPack(opts)}
                  onAnnounce={setAnnouncement}
                />
              )}
              {drawerTab === 'health' && (
                <DiagnosticsPanel
                  client={client}
                  repoId={activeRepo.repoId}
                  refreshNonce={refreshNonce}
                  workspaceRepoIds={attachedRepoIds}
                  initialCategory={diagCategoryHint}
                  onOpenPack={(opts) => void handleOpenPack(opts)}
                />
              )}
              {drawerTab === 'history' && (
                <DriftStudioPanel
                  client={client}
                  repoId={activeRepo.repoId}
                  refreshNonce={refreshNonce}
                  subsystemFilter={driftSubsystemFilter}
                  onClearSubsystemFilter={() => setDriftSubsystemFilter(null)}
                  onHighlightSessionOnMap={(overlay) => {
                    setSelectedNodeId(null);
                    setExpandedNode(null);
                    setHighlightedSession(overlay);
                    setMapLens('live');
                    setDrawerTab(null);
                    if (prefs.learnMode === 'reading') {
                      updatePrefs({ learnMode: 'diagram' });
                    }
                  }}
                  onOpenPack={(opts) => void handleOpenPack(opts)}
                  onAnnounce={setAnnouncement}
                />
              )}
              {drawerTab === 'compare' && (
                <ComparePanel
                  client={client}
                  activeRepo={activeRepo}
                  onOpenPack={(opts) => void handleOpenPack(opts)}
                  onAnnounce={setAnnouncement}
                />
              )}
            </div>
          </aside>
        ) : null}
      </div>

      {activeRepo && (
        <JumpPaletteModal
          open={jumpOpen}
          client={client}
          repoId={activeRepo.repoId}
          onClose={() => setJumpOpen(false)}
          onSelectHit={handleSelectJumpHit}
        />
      )}
    </div>
  );
}
