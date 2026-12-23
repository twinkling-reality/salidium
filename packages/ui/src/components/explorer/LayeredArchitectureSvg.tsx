/**
 * Modern Spatial Architecture Canvas (Pure Neutral Monochrome + Precision Dot-Grid).
 *
 * Designed around real architectural clarity (Vercel Geist / Linear / Railway / IcePanel):
 * - Open, unboxed dot-grid spatial field fading softly into the pure page ground.
 * - Elevated pure-white architectural containers showing real internal structure
 *   (sub-folders or key entry files extracted from verified `filePaths`), never redundant filler text.
 * - Smooth cubic Bezier wires anchored to crisp circular edge ports with exact curve-midpoint labels.
 * - Zero color on clean/unchanged containers; tiny semantic dots/strokes only for edits or broken rules.
 * - Clicking any container or sub-folder reveals an inline detail tray below the canvas without
 *   obscuring any node.
 */
import type { GuidedTourStep, Loc } from '@salidium/views';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  ChangeReviewDto,
  Depth0ConceptDto,
  DualBoundLabelDto,
  GraphEdgeDto,
  GraphExpandDto,
  GraphSubsystemDto,
  GraphTraceDto,
  RepoDiagnosticsDto,
} from '../../api/explorerClient.ts';
import { Icon } from '../Icon.tsx';
import {
  buildModuleCopyMap,
  formatEdgeKindShort,
  type InternalItem,
  isToolingSubsystem,
  type ModuleCardCopy,
} from './moduleCopy.ts';

export type ExplorerMapLens = 'structure' | 'changes' | 'health' | 'live';

export interface HighlightedSessionOverlay {
  readonly sessionId: string;
  readonly title: string;
  readonly turnIndex?: number;
  readonly changedFiles: readonly string[];
}

export interface LayeredArchitectureSvgProps {
  concepts: Depth0ConceptDto[];
  subsystems: GraphSubsystemDto[];
  edges: GraphEdgeDto[];
  projectedByNode: ReadonlyMap<string, DualBoundLabelDto>;
  framing: 'plain' | 'code' | 'tech';
  showMetrics?: boolean;
  showTooling: boolean;
  mapLens?: ExplorerMapLens;
  diagnostics?: RepoDiagnosticsDto | null;
  pulsingNodeIds?: ReadonlySet<string>;
  selectedNodeId: string | null;
  selectedFolderPrefix?: string | null;
  expandedNode: GraphExpandDto | null;
  expandLoading?: boolean;
  hideBottomTray?: boolean;
  changeReview?: ChangeReviewDto | null;
  activeTrace?: GraphTraceDto | null;
  activeTraceStepIdx?: number;
  activeTourStep?: GuidedTourStep | null;
  highlightedSession?: HighlightedSessionOverlay | null;
  onClearSessionHighlight?: () => void;
  onSelectNode: (nodeId: string | null) => void;
  onInspectFolder?: (nodeId: string, folderPrefix: string | null) => void;
  onInspectFile?: (nodeId: string, filePath: string) => void;
  onTraceSymbol: (symbolName: string) => void;
  onOpenPack: (opts: { title: string; locs?: Loc[]; symbolNames?: string[] }) => void;
  onOpenHistoryForSubsystem?: (subsystemLabel: string) => void;
}

const NODE_W = 272;
const NODE_H = 168;
const COL_GAP_TWO_COL = 188;
const COL_GAP_DEFAULT = 128;
const ROW_GAP = 26;
const STAGE_PAD_X = 32;
const STAGE_PAD_Y = 28;

interface AggregatedEdge {
  key: string;
  from: string;
  to: string;
  totalWeight: number;
  kinds: Set<string>;
  isContract: boolean;
  isViolation: boolean;
  label: string;
}

interface PlacedNode {
  sub: GraphSubsystemDto;
  copy: ModuleCardCopy;
  col: number;
  row: number;
  x: number;
  y: number;
  cx: number;
  cy: number;
}

interface RoutedEdge {
  edge: AggregatedEdge;
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  labelX: number;
  labelY: number;
}

function matchPathToSubsystem(filePath: string, sub: GraphSubsystemDto): boolean {
  if (sub.filePaths.includes(filePath)) return true;
  if (filePath === sub.label) return true;
  if (sub.label !== '(root)' && filePath.startsWith(`${sub.label}/`)) return true;
  return false;
}

/** Evaluates a cubic Bezier curve at parameter t in [0, 1]. */
function evalCubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const mt = 1 - t;
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
}

function buildSmoothEdge(
  from: PlacedNode,
  to: PlacedNode,
  topChannelY: number,
  bottomChannelY: number,
  channelSlot: number,
  allNodes: readonly PlacedNode[],
): Omit<RoutedEdge, 'edge'> {
  const forward = to.col > from.col;
  const adjacent = to.col === from.col + 1;

  if (adjacent) {
    const x1 = from.x + NODE_W;
    const y1 = from.cy;
    const x2 = to.x;
    const y2 = to.cy;
    const dx = x2 - x1;
    const cp = Math.max(48, dx * 0.52);
    const cx1 = x1 + cp;
    const cx2 = x2 - cp;
    const d = `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`;
    const t = 0.56;
    return {
      d,
      x1,
      y1,
      x2,
      y2,
      labelX: evalCubic(x1, cx1, cx2, x2, t),
      labelY: evalCubic(y1, y1, y2, y2, t),
    };
  }

  // Forward multi-column skip: use smooth curve if corridor is unobstructed
  if (forward) {
    const minCol = from.col + 1;
    const maxCol = to.col - 1;
    const blocked = allNodes.some(
      (n) =>
        n.col >= minCol &&
        n.col <= maxCol &&
        n.y - 12 <= Math.max(from.cy, to.cy) &&
        n.y + NODE_H + 12 >= Math.min(from.cy, to.cy),
    );
    const x1 = from.x + NODE_W;
    const y1 = from.cy;
    const x2 = to.x;
    const y2 = to.cy;
    if (!blocked) {
      const cp = (x2 - x1) * 0.45;
      const d = `M ${x1} ${y1} C ${x1 + cp} ${y1}, ${x2 - cp} ${y2}, ${x2} ${y2}`;
      return {
        d,
        x1,
        y1,
        x2,
        y2,
        labelX: (x1 + x2) / 2,
        labelY: (y1 + y2) / 2,
      };
    }

    // Route smoothly over top or under bottom around intermediate columns
    const useTop = from.row === 0 && to.row === 0;
    const railY = useTop ? topChannelY - channelSlot * 16 : bottomChannelY + channelSlot * 16;
    const d = `M ${x1} ${y1} C ${x1 + 56} ${y1}, ${x1 + 28} ${railY}, ${x1 + 88} ${railY} L ${x2 - 88} ${railY} C ${x2 - 28} ${railY}, ${x2 - 56} ${y2}, ${x2} ${y2}`;
    return {
      d,
      x1,
      y1,
      x2,
      y2,
      labelX: (x1 + x2) / 2,
      labelY: railY,
    };
  }

  // Backward or same-column link via clean bottom arc
  const x1 = from.cx;
  const y1 = from.y + NODE_H;
  const x2 = to.cx;
  const y2 = to.y + NODE_H;
  const railY = bottomChannelY + channelSlot * 16;
  const d = `M ${x1} ${y1} C ${x1} ${railY}, ${x2} ${railY}, ${x2} ${y2}`;
  return {
    d,
    x1,
    y1,
    x2,
    y2,
    labelX: (x1 + x2) / 2,
    labelY: railY - 8,
  };
}

export function LayeredArchitectureSvg({
  subsystems,
  edges,
  projectedByNode,
  framing,
  showMetrics = false,
  showTooling,
  mapLens = 'structure',
  diagnostics = null,
  pulsingNodeIds,
  selectedNodeId,
  selectedFolderPrefix = null,
  expandedNode,
  expandLoading = false,
  hideBottomTray = false,
  changeReview = null,
  activeTrace = null,
  activeTraceStepIdx = 0,
  activeTourStep = null,
  highlightedSession = null,
  onClearSessionHighlight,
  onSelectNode,
  onInspectFolder,
  onInspectFile,
  onTraceSymbol,
  onOpenPack,
  onOpenHistoryForSubsystem,
}: LayeredArchitectureSvgProps) {
  const markerId = useId().replace(/:/g, '');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [folderFilter, setFolderFilter] = useState<{ nodeId: string; prefix: string } | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [fieldWidth, setFieldWidth] = useState<number>(0);
  const fieldRef = useRef<HTMLDivElement>(null);
  const panStartRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const headerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const activeFolderPrefix =
    folderFilter && folderFilter.nodeId === selectedNodeId ? folderFilter.prefix : null;

  useEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    const update = () => setFieldWidth(el.clientWidth);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!selectedNodeId || hideBottomTray) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onSelectNode(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedNodeId, hideBottomTray, onSelectNode]);

  const changeOverlay = useMemo(() => {
    const changedCounts = new Map<string, number>();
    const violatedSubsystems = new Set<string>();
    const violatedPairs = new Set<string>();
    if (!changeReview) return { changedCounts, violatedSubsystems, violatedPairs };

    for (const cf of changeReview.changedFiles) {
      for (const sub of subsystems) {
        if (matchPathToSubsystem(cf.path, sub) || cf.subsystem === sub.label) {
          changedCounts.set(sub.id, (changedCounts.get(sub.id) ?? 0) + 1);
          break;
        }
      }
    }
    for (const v of changeReview.invariantReport?.violations ?? []) {
      const matched: string[] = [];
      for (const loc of v.evidence) {
        const sub = subsystems.find((s) => matchPathToSubsystem(loc.path, s));
        if (sub) {
          violatedSubsystems.add(sub.id);
          if (!matched.includes(sub.id)) matched.push(sub.id);
        }
      }
      if (matched.length >= 2) {
        violatedPairs.add(`${matched[0]}->${matched[1]}`);
        violatedPairs.add(`${matched[1]}->${matched[0]}`);
      }
    }
    return { changedCounts, violatedSubsystems, violatedPairs };
  }, [changeReview, subsystems]);

  const visibleSubsystems = useMemo(() => {
    const core = subsystems.filter((s) => !isToolingSubsystem(s));
    if (showTooling || core.length < 2) {
      return subsystems.slice(0, 20);
    }
    return core.slice(0, 16);
  }, [subsystems, showTooling]);

  const copyMap = useMemo(
    () => buildModuleCopyMap(visibleSubsystems, edges, projectedByNode, framing),
    [visibleSubsystems, edges, projectedByNode, framing],
  );

  const layout = useMemo(() => {
    const subById = new Map(visibleSubsystems.map((s) => [s.id, s]));

    const aggMap = new Map<string, AggregatedEdge>();
    for (const e of edges) {
      if (e.from === e.to || !subById.has(e.from) || !subById.has(e.to)) continue;
      const key = `${e.from}->${e.to}`;
      const existing = aggMap.get(key);
      const isContract = e.kind !== 'import' && e.kind !== 'imports';
      if (existing) {
        existing.totalWeight += Math.max(1, e.weight);
        existing.kinds.add(e.kind);
        if (isContract) existing.isContract = true;
      } else {
        aggMap.set(key, {
          key,
          from: e.from,
          to: e.to,
          totalWeight: Math.max(1, e.weight),
          kinds: new Set([e.kind]),
          isContract,
          isViolation: changeOverlay.violatedPairs.has(key),
          label: '',
        });
      }
    }

    const aggEdges: AggregatedEdge[] = [...aggMap.values()]
      .map((ae) => ({ ...ae, label: formatEdgeKindShort(ae.kinds, ae.totalWeight) }))
      .sort((a, b) => b.totalWeight - a.totalWeight || a.key.localeCompare(b.key))
      .slice(0, 28);

    const connectedIds = new Set<string>();
    for (const ae of aggEdges) {
      connectedIds.add(ae.from);
      connectedIds.add(ae.to);
    }

    const connectedSubs =
      connectedIds.size >= 2
        ? visibleSubsystems.filter((s) => connectedIds.has(s.id))
        : visibleSubsystems;
    const standaloneSubs =
      connectedIds.size >= 2 ? visibleSubsystems.filter((s) => !connectedIds.has(s.id)) : [];

    const inDeg = new Map<string, number>();
    const outDeg = new Map<string, number>();
    for (const s of connectedSubs) {
      inDeg.set(s.id, 0);
      outDeg.set(s.id, 0);
    }
    for (const ae of aggEdges) {
      if (inDeg.has(ae.to)) inDeg.set(ae.to, (inDeg.get(ae.to) ?? 0) + 1);
      if (outDeg.has(ae.from)) outDeg.set(ae.from, (outDeg.get(ae.from) ?? 0) + 1);
    }

    const colOf = new Map<string, number>();
    for (const s of connectedSubs) {
      const i = inDeg.get(s.id) ?? 0;
      const o = outDeg.get(s.id) ?? 0;
      if (i === 0 && o > 0) colOf.set(s.id, 0);
      else if (o === 0 && i > 0) colOf.set(s.id, 3);
      else colOf.set(s.id, 1);
    }

    for (let pass = 0; pass < 4; pass++) {
      for (const ae of aggEdges) {
        const cf = colOf.get(ae.from);
        const ct = colOf.get(ae.to);
        const targetIsSink = (outDeg.get(ae.to) ?? 0) === 0;
        if (cf !== undefined && ct !== undefined && !targetIsSink && cf >= ct && cf < 2) {
          colOf.set(ae.to, Math.min(2, cf + 1));
        }
      }
    }

    const usedCols = [...new Set(colOf.values())].sort((a, b) => a - b);
    const colRemap = new Map(usedCols.map((c, idx) => [c, idx]));

    const cols: GraphSubsystemDto[][] = usedCols.map(() => []);
    for (const s of connectedSubs) {
      const mapped = colRemap.get(colOf.get(s.id) ?? 0) ?? 0;
      cols[mapped]?.push(s);
    }

    for (const col of cols) {
      col.sort(
        (a, b) =>
          b.metrics.fanIn +
            b.metrics.fanOut +
            b.fileCount * 0.1 -
            (a.metrics.fanIn + a.metrics.fanOut + a.fileCount * 0.1) ||
          a.label.localeCompare(b.label),
      );
    }

    const colGap = cols.length === 2 ? COL_GAP_TWO_COL : COL_GAP_DEFAULT;
    const contentWidth = cols.length * NODE_W + Math.max(0, cols.length - 1) * colGap;
    const stageWidth = Math.max(800, contentWidth + STAGE_PAD_X * 2);
    const originX = Math.round((stageWidth - contentWidth) / 2);

    const maxRows = Math.max(1, ...cols.map((c) => c.length));
    const mainHeight = maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP;
    const baseTopY = showMetrics ? 46 : STAGE_PAD_Y;

    const placedNodes: PlacedNode[] = [];
    const nodeById = new Map<string, PlacedNode>();

    cols.forEach((colSubs, colIdx) => {
      const colHeight = colSubs.length * NODE_H + Math.max(0, colSubs.length - 1) * ROW_GAP;
      const offsetY = Math.round((mainHeight - colHeight) / 2);
      colSubs.forEach((sub, rowIdx) => {
        const copy = copyMap.get(sub.id) ?? {
          id: sub.id,
          identity: sub.label,
          humanTitle: sub.label,
          displayTitle: sub.label,
          badgePath: null,
          langBadge: '',
          summary: sub.role,
          items: [],
          remainingFiles: 0,
        };
        const x = originX + colIdx * (NODE_W + colGap);
        const y = baseTopY + offsetY + rowIdx * (NODE_H + ROW_GAP);
        const node: PlacedNode = {
          sub,
          copy,
          col: colIdx,
          row: rowIdx,
          x,
          y,
          cx: x + NODE_W / 2,
          cy: y + NODE_H / 2,
        };
        placedNodes.push(node);
        nodeById.set(sub.id, node);
      });
    });

    const topChannelY = Math.max(14, baseTopY - 14);
    const bottomChannelY = baseTopY + mainHeight + 24;

    let outerSlot = 0;
    const routedEdges: RoutedEdge[] = aggEdges
      .map((ae) => {
        const f = nodeById.get(ae.from);
        const t = nodeById.get(ae.to);
        if (!f || !t) return null;
        const needsOuter = t.col !== f.col + 1;
        const slot = needsOuter ? outerSlot++ : 0;
        const geom = buildSmoothEdge(f, t, topChannelY, bottomChannelY, slot, placedNodes);
        return { edge: ae, ...geom };
      })
      .filter((x): x is RoutedEdge => x !== null);

    const stageHeight =
      baseTopY + mainHeight + (outerSlot > 0 ? 24 + outerSlot * 16 : 0) + STAGE_PAD_Y;

    const colHeaders = cols.map((_, colIdx) => {
      if (cols.length === 1) return 'Modules';
      if (cols.length === 2) return colIdx === 0 ? 'Entry' : 'Core';
      if (cols.length === 3) {
        return colIdx === 0 ? 'Entry' : colIdx === 1 ? 'Middle' : 'Core';
      }
      return ['Entry', 'Surfaces', 'Services', 'Core'][colIdx] ?? `Layer ${colIdx + 1}`;
    });

    return {
      cols,
      colHeaders,
      originX,
      colGap,
      placedNodes,
      nodeById,
      routedEdges,
      standaloneSubs,
      stageWidth,
      stageHeight,
    };
  }, [visibleSubsystems, edges, copyMap, changeOverlay, showMetrics]);

  const fitZoom = useMemo(() => {
    if (!fieldWidth || layout.stageWidth <= fieldWidth - 24) return 1;
    return Math.max(0.38, Math.floor(((fieldWidth - 24) / layout.stageWidth) * 100) / 100);
  }, [fieldWidth, layout.stageWidth]);

  useEffect(() => {
    void layout.stageWidth;
    setZoom(fitZoom);
    setPan({ x: 0, y: 0 });
  }, [fitZoom, layout.stageWidth]);

  const isMoved = Math.abs(zoom - fitZoom) > 0.01 || pan.x !== 0 || pan.y !== 0;

  const resetCamera = () => {
    setZoom(fitZoom);
    setPan({ x: 0, y: 0 });
  };

  const stepZoom = (delta: number) => {
    setZoom((z) => Math.max(0.5, Math.min(1.5, Math.round((z + delta) * 100) / 100)));
  };

  const traceSpotlight = useMemo(() => {
    const nodeSteps = new Map<string, number[]>();
    const edgeKeys = new Set<string>();
    if (!activeTrace || activeTrace.hops.length === 0) {
      return { active: false, activeNodeId: null as string | null, nodeSteps, edgeKeys };
    }
    const orderedIds: string[] = [];
    let activeNodeId: string | null = null;
    activeTrace.hops.forEach((hop, idx) => {
      const sub = subsystems.find((s) => matchPathToSubsystem(hop.loc.path, s));
      if (!sub) return;
      const list = nodeSteps.get(sub.id) ?? [];
      list.push(hop.step);
      nodeSteps.set(sub.id, list);
      orderedIds.push(sub.id);
      if (idx === activeTraceStepIdx) activeNodeId = sub.id;
    });
    for (let i = 0; i < orderedIds.length - 1; i++) {
      const a = orderedIds[i];
      const b = orderedIds[i + 1];
      if (a && b && a !== b) {
        edgeKeys.add(`${a}->${b}`);
        edgeKeys.add(`${b}->${a}`);
      }
    }
    return { active: nodeSteps.size > 0, activeNodeId, nodeSteps, edgeKeys };
  }, [activeTrace, activeTraceStepIdx, subsystems]);

  const tourNodeId = useMemo(() => {
    if (!activeTourStep) return null;
    const sub = subsystems.find((s) => matchPathToSubsystem(activeTourStep.loc.path, s));
    return sub?.id ?? null;
  }, [activeTourStep, subsystems]);

  // Smoothly recenter pan when a walkthrough or trace spotlight moves focus
  useEffect(() => {
    if (tourNodeId || traceSpotlight.activeNodeId) {
      setPan((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
    }
  }, [tourNodeId, traceSpotlight.activeNodeId]);

  const sessionNodeIds = useMemo(() => {
    const set = new Set<string>();
    if (!highlightedSession || highlightedSession.changedFiles.length === 0) return set;
    for (const sub of subsystems) {
      if (highlightedSession.changedFiles.some((fp) => matchPathToSubsystem(fp, sub))) {
        set.add(sub.id);
      }
    }
    return set;
  }, [highlightedSession, subsystems]);

  // Diegetic Changes lens: project edited modules, downstream blast radius, and connecting wires onto the map
  const changesLensSpotlight = useMemo(() => {
    const touched = new Set<string>();
    const impacted = new Set<string>();
    const edgeKeys = new Set<string>();
    if (mapLens !== 'changes' || !changeReview) {
      return { active: false, touched, impacted, edgeKeys };
    }
    for (const [id, count] of changeOverlay.changedCounts) {
      if (count > 0) touched.add(id);
    }
    const impactedNames = new Set([
      ...(changeReview.blastRadius?.impactedSubsystems ?? []),
      ...(changeReview.blastRadius?.affectedEntrypoints ?? []).map((e) => e.subsystem),
    ]);
    for (const sub of subsystems) {
      if (!touched.has(sub.id) && (impactedNames.has(sub.label) || impactedNames.has(sub.id))) {
        impacted.add(sub.id);
      }
    }
    for (const { edge } of layout.routedEdges) {
      if (
        (touched.has(edge.from) || impacted.has(edge.from)) &&
        (touched.has(edge.to) || impacted.has(edge.to))
      ) {
        edgeKeys.add(edge.key);
      }
    }
    return { active: touched.size > 0 || impacted.size > 0, touched, impacted, edgeKeys };
  }, [mapLens, changeReview, changeOverlay.changedCounts, subsystems, layout.routedEdges]);

  // Diegetic Health lens: project diagnostics & boundary dataflow risk counts onto modules
  const healthLensSpotlight = useMemo(() => {
    const counts = new Map<string, number>();
    const highRisk = new Set<string>();
    const edgeKeys = new Set<string>();
    const matchSub = (subsystemLabel: string, path?: string) =>
      subsystems.find(
        (s) =>
          s.label === subsystemLabel ||
          s.id === subsystemLabel ||
          (path ? matchPathToSubsystem(path, s) : false),
      );
    for (const f of diagnostics?.findings ?? []) {
      const sub = matchSub(f.subsystem, f.path);
      if (!sub) continue;
      counts.set(sub.id, (counts.get(sub.id) ?? 0) + 1);
      if (f.severity === 'high') highRisk.add(sub.id);
    }
    for (const df of changeReview?.dataflowFindings ?? []) {
      const sub = matchSub(df.subsystem, df.path);
      if (!sub) continue;
      counts.set(sub.id, (counts.get(sub.id) ?? 0) + 1);
      if (df.severity === 'high') highRisk.add(sub.id);
    }
    if (mapLens === 'health') {
      for (const { edge } of layout.routedEdges) {
        if (counts.has(edge.from) || counts.has(edge.to)) {
          edgeKeys.add(edge.key);
        }
      }
    }
    return { active: mapLens === 'health' && counts.size > 0, counts, highRisk, edgeKeys };
  }, [mapLens, diagnostics, changeReview?.dataflowFindings, subsystems, layout.routedEdges]);

  const liveLensSpotlight = useMemo(() => {
    const activeNodes = new Set<string>();
    if (mapLens !== 'live') return { active: false, nodes: activeNodes };
    for (const id of sessionNodeIds) activeNodes.add(id);
    if (activeNodes.size === 0) {
      for (const [id, c] of changeOverlay.changedCounts) {
        if (c > 0) activeNodes.add(id);
      }
    }
    return { active: activeNodes.size > 0, nodes: activeNodes };
  }, [mapLens, sessionNodeIds, changeOverlay.changedCounts]);

  // Smoothly recenter pan whenever selection changes so the focused node stays cleanly framed
  useEffect(() => {
    if (selectedNodeId) {
      setPan((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
    }
  }, [selectedNodeId]);

  const hoverOrFocusId = hoveredNodeId ?? focusedNodeId ?? selectedNodeId;

  const connectedToFocus = useMemo(() => {
    const nodes = new Set<string>();
    const edgeKeys = new Set<string>();
    if (!hoverOrFocusId) return { nodes, edgeKeys };
    nodes.add(hoverOrFocusId);
    for (const { edge } of layout.routedEdges) {
      if (edge.from === hoverOrFocusId || edge.to === hoverOrFocusId) {
        edgeKeys.add(edge.key);
        nodes.add(edge.from);
        nodes.add(edge.to);
      }
    }
    return { nodes, edgeKeys };
  }, [hoverOrFocusId, layout.routedEdges]);

  const selectedNodeCopy = useMemo(() => {
    if (!selectedNodeId) return null;
    const sub = visibleSubsystems.find((s) => s.id === selectedNodeId);
    if (!sub) return null;
    const copy = copyMap.get(sub.id);
    if (!copy) return null;
    return { sub, copy };
  }, [selectedNodeId, visibleSubsystems, copyMap]);

  const focusNode = (id: string) => {
    const el = headerRefs.current.get(id);
    if (el) {
      el.focus();
      setFocusedNodeId(id);
    }
  };

  const handleKeyNav = (e: KeyboardEvent<HTMLButtonElement>, node: PlacedNode) => {
    const colNodes = layout.placedNodes.filter((n) => n.col === node.col);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = colNodes[(node.row + 1) % colNodes.length];
      if (next) focusNode(next.sub.id);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = colNodes[(node.row - 1 + colNodes.length) % colNodes.length];
      if (prev) focusNode(prev.sub.id);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const nextCol = layout.placedNodes.filter(
        (n) => n.col === (node.col + 1) % layout.cols.length,
      );
      const target = nextCol[Math.min(node.row, Math.max(0, nextCol.length - 1))];
      if (target) focusNode(target.sub.id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prevColIdx = (node.col - 1 + layout.cols.length) % layout.cols.length;
      const prevCol = layout.placedNodes.filter((n) => n.col === prevColIdx);
      const target = prevCol[Math.min(node.row, Math.max(0, prevCol.length - 1))];
      if (target) focusNode(target.sub.id);
    }
  };

  const handleClickInternalItem = (sub: GraphSubsystemDto, item: InternalItem) => {
    if (item.kind === 'file') {
      if (onInspectFile) {
        onInspectFile(sub.id, item.pathPrefix);
        return;
      }
      onOpenPack({
        title: item.pathPrefix,
        locs: [{ path: item.pathPrefix, startLine: 1, endLine: 80 }],
      });
      return;
    }
    if (onInspectFolder) {
      onInspectFolder(sub.id, item.pathPrefix);
      return;
    }
    if (selectedNodeId !== sub.id) {
      onSelectNode(sub.id);
    }
    setFolderFilter({ nodeId: sub.id, prefix: item.pathPrefix });
  };

  if (visibleSubsystems.length === 0) return null;

  const arrowBase = `ex-arrow-${markerId}`;
  const arrowLit = `ex-arrow-lit-${markerId}`;
  const arrowBad = `ex-arrow-bad-${markerId}`;
  const alwaysLabelEdges = layout.routedEdges.length <= 6;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: canvas background click clears selection; Escape handles keyboard dismissal
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key handler clears selection for keyboard users
    <div
      className="ex-canvas-wrap"
      data-testid="layered-architecture-map"
      onClick={(e) => {
        if ((e.target as HTMLElement).dataset.canvasBg === 'true') {
          onSelectNode(null);
        }
      }}
    >
      {highlightedSession && (
        <div className="ex-session-pill" data-testid="canvas-session-highlight-banner">
          <span>
            Session: <strong>{highlightedSession.title}</strong>
            {highlightedSession.turnIndex !== undefined
              ? ` (T${highlightedSession.turnIndex})`
              : ''}
          </span>
          {onClearSessionHighlight && (
            <button
              type="button"
              className="ex-link-btn"
              onClick={onClearSessionHighlight}
              data-testid="clear-session-highlight-btn"
            >
              Clear
            </button>
          )}
        </div>
      )}

      {/* Open Cool Studio Mist Dot-Grid Canvas with smooth drag-to-pan and auto-fit zoom */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer drag-to-pan canvas field with dedicated zoom/reset buttons for keyboard users */}
      <div
        ref={fieldRef}
        className={`ex-canvas-field ${isPanning ? 'is-panning' : ''}`}
        style={{
          backgroundPosition: `calc(50% + ${Math.round(pan.x)}px) calc(50% + ${Math.round(pan.y)}px)`,
        }}
        data-canvas-bg="true"
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).dataset.canvasBg === 'true' && isMoved) {
            resetCamera();
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          if ((e.target as HTMLElement).closest('button')) return;
          panStartRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
          setIsPanning(true);
        }}
        onPointerMove={(e) => {
          const start = panStartRef.current;
          if (!start) return;
          setPan({
            x: start.px + (e.clientX - start.x),
            y: start.py + (e.clientY - start.y),
          });
        }}
        onPointerUp={() => {
          panStartRef.current = null;
          setIsPanning(false);
        }}
        onPointerLeave={() => {
          if (panStartRef.current) {
            panStartRef.current = null;
            setIsPanning(false);
          }
        }}
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey) return;
          e.preventDefault();
          stepZoom(e.deltaY < 0 ? 0.1 : -0.1);
        }}
      >
        <div
          className="ex-stage-scroll"
          style={{ minHeight: Math.round(layout.stageHeight * zoom) }}
          data-canvas-bg="true"
        >
          <div
            className="ex-stage-fit-box"
            style={{
              width: Math.round(layout.stageWidth * zoom),
              height: Math.round(layout.stageHeight * zoom),
            }}
            data-canvas-bg="true"
          >
            <div
              className={`ex-map-stage ${isPanning ? 'is-panning' : ''}`}
              style={{
                width: layout.stageWidth,
                height: layout.stageHeight,
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                transformOrigin: 'top center',
              }}
              data-canvas-bg="true"
            >
              {showMetrics &&
                layout.colHeaders.map((heading, colIdx) => (
                  <div
                    key={heading}
                    className="ex-col-heading"
                    style={{
                      left: layout.originX + colIdx * (NODE_W + layout.colGap),
                      width: NODE_W,
                    }}
                  >
                    {heading}
                  </div>
                ))}

              <svg
                className="ex-edges-svg"
                width={layout.stageWidth}
                height={layout.stageHeight}
                viewBox={`0 0 ${layout.stageWidth} ${layout.stageHeight}`}
                aria-hidden="true"
                data-testid="layered-architecture-svg"
              >
                <defs>
                  <marker
                    id={arrowBase}
                    viewBox="0 0 10 10"
                    refX="7.5"
                    refY="5"
                    markerWidth="5.5"
                    markerHeight="5.5"
                    orient="auto"
                  >
                    <path d="M 1.5 2 L 8 5 L 1.5 8 z" className="ex-arrow-base" />
                  </marker>
                  <marker
                    id={arrowLit}
                    viewBox="0 0 10 10"
                    refX="7.5"
                    refY="5"
                    markerWidth="5.5"
                    markerHeight="5.5"
                    orient="auto"
                  >
                    <path d="M 1.5 2 L 8 5 L 1.5 8 z" className="ex-arrow-lit" />
                  </marker>
                  <marker
                    id={arrowBad}
                    viewBox="0 0 10 10"
                    refX="7.5"
                    refY="5"
                    markerWidth="5.5"
                    markerHeight="5.5"
                    orient="auto"
                  >
                    <path d="M 1.5 2 L 8 5 L 1.5 8 z" className="ex-arrow-bad" />
                  </marker>
                </defs>

                {layout.routedEdges.map(({ edge, d, x1, y1, x2, y2, labelX, labelY }) => {
                  const isTraceEdge =
                    traceSpotlight.active && traceSpotlight.edgeKeys.has(edge.key);
                  const isChangesEdge =
                    changesLensSpotlight.active && changesLensSpotlight.edgeKeys.has(edge.key);
                  const isHealthEdge =
                    healthLensSpotlight.active && healthLensSpotlight.edgeKeys.has(edge.key);
                  const isFocusEdge =
                    Boolean(hoverOrFocusId) && connectedToFocus.edgeKeys.has(edge.key);
                  const isLit = isTraceEdge || isChangesEdge || isHealthEdge || isFocusEdge;
                  const isDim =
                    (traceSpotlight.active && !isTraceEdge) ||
                    (!traceSpotlight.active &&
                      changesLensSpotlight.active &&
                      !isChangesEdge &&
                      !isFocusEdge) ||
                    (!traceSpotlight.active &&
                      healthLensSpotlight.active &&
                      !isHealthEdge &&
                      !isFocusEdge) ||
                    (!traceSpotlight.active &&
                      !changesLensSpotlight.active &&
                      !healthLensSpotlight.active &&
                      Boolean(hoverOrFocusId) &&
                      !isFocusEdge) ||
                    (sessionNodeIds.size > 0 &&
                      !hoverOrFocusId &&
                      !sessionNodeIds.has(edge.from) &&
                      !sessionNodeIds.has(edge.to));

                  const stateClass = [
                    'ex-edge',
                    edge.isContract ? 'is-contract' : '',
                    edge.isViolation ? 'is-violation' : '',
                    isChangesEdge ? 'is-lens-change-edge' : '',
                    isHealthEdge ? 'is-lens-health-edge' : '',
                    isLit ? 'is-lit' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  const markerEnd = edge.isViolation
                    ? `url(#${arrowBad})`
                    : isLit
                      ? `url(#${arrowLit})`
                      : `url(#${arrowBase})`;

                  const showPill = alwaysLabelEdges || isLit || edge.isViolation;
                  const pillW = Math.max(54, edge.label.length * 6.4 + 16);

                  return (
                    <g key={edge.key} className={isDim ? 'ex-edge-group is-dim' : 'ex-edge-group'}>
                      <path
                        d={d}
                        className={stateClass}
                        markerEnd={markerEnd}
                        data-edge-state={
                          edge.isViolation
                            ? 'violation'
                            : isLit
                              ? 'lit'
                              : isDim
                                ? 'dimmed'
                                : 'default'
                        }
                      />
                      {(isTraceEdge || isChangesEdge) && !edge.isViolation && (
                        <path
                          d={d}
                          className={`ex-edge-flow ${isChangesEdge && !isTraceEdge ? 'is-change' : ''}`}
                        />
                      )}
                      <circle
                        cx={x1}
                        cy={y1}
                        r={3.5}
                        className={`ex-port ${isLit ? 'is-lit' : ''} ${edge.isViolation ? 'is-violation' : ''}`}
                      />
                      <circle
                        cx={x2}
                        cy={y2}
                        r={3.5}
                        className={`ex-port ${isLit ? 'is-lit' : ''} ${edge.isViolation ? 'is-violation' : ''}`}
                      />
                      {showPill && (
                        <g className="ex-edge-pill" transform={`translate(${labelX}, ${labelY})`}>
                          <rect
                            x={-pillW / 2}
                            y={-10}
                            width={pillW}
                            height={20}
                            rx={5}
                            className={`ex-edge-pill-bg ${edge.isViolation ? 'is-violation' : isLit ? 'is-lit' : ''}`}
                          />
                          <text textAnchor="middle" y={3.5} className="ex-edge-pill-text">
                            {edge.label}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>

              {/* Crisp Monochrome Architectural Containers */}
              {layout.placedNodes.map((node, idx) => {
                const { sub, copy } = node;
                const isSelected = selectedNodeId === sub.id;
                const isViolated = changeOverlay.violatedSubsystems.has(sub.id);
                const changedCount = changeOverlay.changedCounts.get(sub.id) ?? 0;
                const healthCount = healthLensSpotlight.counts.get(sub.id) ?? 0;
                const isLensChange = changesLensSpotlight.touched.has(sub.id);
                const isLensImpact = changesLensSpotlight.impacted.has(sub.id);
                const isLensHealth = healthLensSpotlight.active && healthCount > 0;
                const isLensLive = liveLensSpotlight.nodes.has(sub.id);
                const isPulsing = Boolean(pulsingNodeIds?.has(sub.id));
                const traceSteps = traceSpotlight.nodeSteps.get(sub.id);
                const isTourTarget = tourNodeId === sub.id;
                const isSessionTarget = sessionNodeIds.has(sub.id);
                const isActiveStep =
                  isTourTarget || (traceSpotlight.active && traceSpotlight.activeNodeId === sub.id);

                const isDim =
                  (traceSpotlight.active && !traceSteps) ||
                  (tourNodeId !== null && !isTourTarget) ||
                  (!traceSpotlight.active &&
                    tourNodeId === null &&
                    changesLensSpotlight.active &&
                    !isLensChange &&
                    !isLensImpact &&
                    !isSelected &&
                    !connectedToFocus.nodes.has(sub.id)) ||
                  (!traceSpotlight.active &&
                    tourNodeId === null &&
                    healthLensSpotlight.active &&
                    !isLensHealth &&
                    !isSelected &&
                    !connectedToFocus.nodes.has(sub.id)) ||
                  (!traceSpotlight.active &&
                    tourNodeId === null &&
                    liveLensSpotlight.active &&
                    !isLensLive &&
                    !isSelected) ||
                  (!traceSpotlight.active &&
                    tourNodeId === null &&
                    !changesLensSpotlight.active &&
                    !healthLensSpotlight.active &&
                    !liveLensSpotlight.active &&
                    sessionNodeIds.size > 0 &&
                    !hoverOrFocusId &&
                    !isSessionTarget) ||
                  (!traceSpotlight.active &&
                    tourNodeId === null &&
                    !changesLensSpotlight.active &&
                    !healthLensSpotlight.active &&
                    !liveLensSpotlight.active &&
                    Boolean(hoverOrFocusId) &&
                    !connectedToFocus.nodes.has(sub.id));

                const isFirstFocusable = selectedNodeId ? isSelected : idx === 0;
                const effectiveFolderPrefix =
                  selectedFolderPrefix ??
                  (folderFilter?.nodeId === sub.id ? folderFilter.prefix : null);

                const classes = [
                  'ex-arch-node',
                  isSelected ? 'is-selected' : '',
                  isViolated ? 'is-violation' : '',
                  isLensChange ? 'is-lens-change' : '',
                  isLensImpact ? 'is-lens-impact' : '',
                  isLensHealth ? 'is-lens-health' : '',
                  isLensLive ? 'is-lens-live' : '',
                  isPulsing ? 'is-live-pulse' : '',
                  isTourTarget || isSessionTarget || traceSteps ? 'is-spotlight' : '',
                  isActiveStep ? 'is-active-step' : '',
                  isDim ? 'is-dim' : '',
                ]
                  .filter(Boolean)
                  .join(' ');

                return (
                  // biome-ignore lint/a11y/noStaticElementInteractions: hover spotlight tracks pointer while inner button handles focus and activation
                  <div
                    key={sub.id}
                    className={classes}
                    style={{ left: node.x, top: node.y, width: NODE_W, height: NODE_H }}
                    onMouseEnter={() => setHoveredNodeId(sub.id)}
                    onMouseLeave={() => setHoveredNodeId((cur) => (cur === sub.id ? null : cur))}
                    data-session-touched={isSessionTarget ? 'true' : 'false'}
                    data-active-step={isActiveStep ? 'true' : undefined}
                    data-map-lens={mapLens}
                  >
                    {traceSteps && traceSteps.length > 0 && (
                      <span className="ex-step-marker mono" title={`Trace step ${traceSteps[0]}`}>
                        <span className="sr-only">Trace step </span>
                        {String(traceSteps[0]).padStart(2, '0')}
                      </span>
                    )}

                    {/* Clickable Container Header */}
                    <button
                      ref={(el) => {
                        if (el) headerRefs.current.set(sub.id, el);
                        else headerRefs.current.delete(sub.id);
                      }}
                      type="button"
                      className="ex-arch-head"
                      tabIndex={isFirstFocusable ? 0 : -1}
                      aria-pressed={isSelected}
                      onFocus={() => setFocusedNodeId(sub.id)}
                      onBlur={() => setFocusedNodeId((cur) => (cur === sub.id ? null : cur))}
                      onClick={() => {
                        setFolderFilter(null);
                        onSelectNode(isSelected ? null : sub.id);
                      }}
                      onKeyDown={(e) => handleKeyNav(e, node)}
                      data-testid={`svg-node-${sub.id}`}
                    >
                      <div className="ex-arch-title-row">
                        <span className={`ex-arch-title ${copy.badgePath ? '' : 'mono'}`}>
                          {copy.displayTitle}
                        </span>
                        {copy.langBadge && (
                          <span className="ex-lang-tag mono">{copy.langBadge}</span>
                        )}
                      </div>
                      <div className="ex-arch-meta-row mono">
                        <span className="ex-truncate">
                          {copy.badgePath ? `${copy.badgePath} · ` : ''}
                          {sub.fileCount} {sub.fileCount === 1 ? 'file' : 'files'}
                          {showMetrics && (sub.metrics.fanIn > 0 || sub.metrics.fanOut > 0)
                            ? ` · ${sub.metrics.fanIn}↓ ${sub.metrics.fanOut}↑`
                            : ''}
                        </span>
                        {isViolated ? (
                          <span
                            className="ex-status-dot is-violation"
                            title="Architectural rule broken"
                          />
                        ) : isLensHealth ? (
                          <span
                            className="ex-status-pill is-health"
                            title={`${healthCount} structural ${healthCount === 1 ? 'finding' : 'findings'}`}
                          >
                            <span className="ex-status-dot is-health" aria-hidden="true" />
                            {healthCount} {healthCount === 1 ? 'risk' : 'risks'}
                          </span>
                        ) : isLensImpact ? (
                          <span
                            className="ex-status-pill is-impact"
                            title="Downstream blast radius"
                          >
                            impacted
                          </span>
                        ) : changedCount > 0 ? (
                          <span
                            className="ex-status-pill"
                            title={`${changedCount} uncommitted ${changedCount === 1 ? 'edit' : 'edits'}`}
                          >
                            <span className="ex-status-dot is-dirty" aria-hidden="true" />
                            {changedCount}
                          </span>
                        ) : null}
                      </div>
                    </button>

                    {/* Real Verified Internal Structure (sub-folders or key files) */}
                    <div className="ex-arch-body">
                      {copy.analog && (
                        <div className="ex-arch-analog">
                          Like <strong>{copy.analog}</strong>
                        </div>
                      )}
                      {copy.items.length > 0 ? (
                        <div className="ex-arch-items">
                          {copy.items.map((item) => (
                            <button
                              key={item.pathPrefix}
                              type="button"
                              className={`ex-arch-item mono ${isSelected && effectiveFolderPrefix === item.pathPrefix ? 'is-active' : ''}`}
                              onClick={() => handleClickInternalItem(sub, item)}
                              title={item.pathPrefix}
                            >
                              <span className="ex-truncate">{item.label}</span>
                              {item.fileCount !== undefined && (
                                <span className="ex-arch-item-count">{item.fileCount}</span>
                              )}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="ex-arch-empty">{copy.summary}</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {layout.standaloneSubs.length > 0 && (
            <section className="ex-standalone-shelf" aria-label="Supporting modules">
              <span className="ex-standalone-label">
                Other modules ({layout.standaloneSubs.length})
              </span>
              <div className="ex-standalone-row">
                {layout.standaloneSubs.map((sub) => {
                  const isSelected = selectedNodeId === sub.id;
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      className={`ex-shelf-chip ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => {
                        setFolderFilter(null);
                        onSelectNode(isSelected ? null : sub.id);
                      }}
                      data-testid={`svg-node-${sub.id}`}
                    >
                      <span className="mono">{sub.label}</span>
                      <span className="ex-quiet mono">{sub.fileCount}f</span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        {/* Quiet planted hardware zoom rail in bottom-right of canvas */}
        <fieldset className="ex-zoom-rail" aria-label="Canvas zoom">
          <button
            type="button"
            className="ex-zoom-btn"
            disabled={zoom <= 0.5}
            onClick={() => stepZoom(-0.15)}
            aria-label="Zoom out"
            data-testid="canvas-zoom-out"
          >
            −
          </button>
          <button
            type="button"
            className={`ex-zoom-readout mono ${isMoved ? 'is-moved' : ''}`}
            onClick={resetCamera}
            title={isMoved ? 'Reset view (double-click canvas)' : `${Math.round(zoom * 100)}%`}
            aria-label="Reset zoom and position"
            data-testid="canvas-zoom-reset"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="ex-zoom-btn"
            disabled={zoom >= 1.5}
            onClick={() => stepZoom(0.15)}
            aria-label="Zoom in"
            data-testid="canvas-zoom-in"
          >
            +
          </button>
        </fieldset>
      </div>

      {/* Optional fallback bottom tray when not using the flush-docked right Inspector */}
      {!hideBottomTray &&
        (selectedNodeCopy ? (
          <ModuleDetailTray
            sub={selectedNodeCopy.sub}
            copy={selectedNodeCopy.copy}
            expanded={expandedNode?.nodeId === selectedNodeCopy.sub.id ? expandedNode : null}
            loading={expandLoading}
            folderFilter={activeFolderPrefix}
            onClearFolderFilter={() => setFolderFilter(null)}
            onClose={() => {
              setFolderFilter(null);
              onSelectNode(null);
            }}
            onTraceSymbol={onTraceSymbol}
            onOpenPack={onOpenPack}
            onOpenHistory={onOpenHistoryForSubsystem}
          />
        ) : (
          <p className="ex-canvas-hint">Click any module or folder to inspect its code</p>
        ))}
    </div>
  );
}

function ModuleDetailTray({
  sub,
  copy,
  expanded,
  loading,
  folderFilter,
  onClearFolderFilter,
  onClose,
  onTraceSymbol,
  onOpenPack,
  onOpenHistory,
}: {
  sub: GraphSubsystemDto;
  copy: ModuleCardCopy;
  expanded: GraphExpandDto | null;
  loading: boolean;
  folderFilter: string | null;
  onClearFolderFilter: () => void;
  onClose: () => void;
  onTraceSymbol: (symbolName: string) => void;
  onOpenPack: (opts: { title: string; locs?: Loc[]; symbolNames?: string[] }) => void;
  onOpenHistory?: (subsystemLabel: string) => void;
}) {
  const allChildFiles = expanded?.childFiles ?? [];
  const filteredFiles = folderFilter
    ? allChildFiles.filter((f) => f.path.startsWith(folderFilter))
    : allChildFiles;
  const shownFiles = (filteredFiles.length > 0 ? filteredFiles : allChildFiles).slice(0, 6);
  const firstSymbol = shownFiles.find((f) => f.declarations.length > 0)?.declarations[0]?.name;

  const soundnessText = expanded
    ? expanded.soundness.backend === 'compiler' &&
      expanded.soundness.buildComplete &&
      expanded.soundness.openSites === 0
      ? 'Checked end to end (open: 0)'
      : expanded.soundness.backend === 'compiler'
        ? `Partial proof (${expanded.soundness.openSites.toLocaleString()} open paths)`
        : 'Syntax index (best-effort match)'
    : null;
  const isPartial = Boolean(
    expanded &&
      (expanded.soundness.backend !== 'compiler' ||
        !expanded.soundness.buildComplete ||
        expanded.soundness.openSites > 0),
  );

  return (
    <section
      className="ex-detail-tray"
      aria-label={`Details for ${copy.identity}`}
      data-testid="explorer-node-inspector"
    >
      <div key={`${sub.id}:${folderFilter ?? ''}`} className="ex-tray-body-swap">
        <div className="ex-tray-head">
          <div className="ex-tray-title-group">
            <div className="ex-tray-title-row">
              <strong className={copy.badgePath ? '' : 'mono'}>{copy.displayTitle}</strong>
              <span className="ex-tray-id mono" data-testid="inspector-engineering-identity">
                {folderFilter ? folderFilter.replace(/\/$/, '') : copy.identity}
              </span>
              {folderFilter && (
                <button type="button" className="ex-link-btn" onClick={onClearFolderFilter}>
                  Show all
                </button>
              )}
              {soundnessText && (
                <span
                  className={`ex-soundness-inline ${isPartial ? 'is-partial' : ''}`}
                  data-testid="soundness-badge"
                >
                  <svg
                    width="16"
                    height="4"
                    viewBox="0 0 16 4"
                    aria-hidden="true"
                    className="ex-soundness-svg"
                  >
                    <line
                      x1="0"
                      y1="2"
                      x2="16"
                      y2="2"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeDasharray={isPartial ? '3.5 2.5' : undefined}
                    />
                  </svg>
                  <span className="mono">{soundnessText}</span>
                </span>
              )}
            </div>
            <p className="ex-tray-sub">{copy.summary}</p>
          </div>

          <button
            type="button"
            className="btn btn-icon"
            onClick={onClose}
            aria-label="Close details"
          >
            <Icon name="close" />
          </button>
        </div>

        {loading && !expanded ? (
          <p className="ex-quiet" style={{ padding: '14px 18px', margin: 0 }}>
            Loading files...
          </p>
        ) : shownFiles.length > 0 ? (
          <div className="ex-tray-files">
            {shownFiles.map((f) => {
              const shortFile = f.path.startsWith(`${sub.label}/`)
                ? f.path.slice(sub.label.length + 1)
                : f.path;
              return (
                <div key={f.id} className="ex-tray-file-row">
                  <button
                    type="button"
                    className="ex-tray-file-btn mono"
                    onClick={() =>
                      onOpenPack({
                        title: f.path,
                        locs: [
                          {
                            path: f.path,
                            startLine: 1,
                            endLine: Math.min(80, Math.max(1, f.lines)),
                          },
                        ],
                      })
                    }
                  >
                    <span className="ex-truncate">{shortFile}</span>
                    <span className="ex-quiet">{f.lines.toLocaleString()} lines</span>
                  </button>
                  {f.declarations[0] && (
                    <button
                      type="button"
                      className="btn ex-mini-btn"
                      onClick={() => onTraceSymbol(f.declarations[0]?.name ?? '')}
                      data-testid="trace-symbol-btn"
                    >
                      Trace
                    </button>
                  )}
                </div>
              );
            })}
            {(expanded?.totalChildFiles ?? allChildFiles.length) > shownFiles.length && (
              <div className="ex-quiet mono ex-tray-more">
                +{(expanded?.totalChildFiles ?? allChildFiles.length) - shownFiles.length} more
                files in {sub.label}
              </div>
            )}
          </div>
        ) : null}

        <div className="ex-tray-foot">
          <div className="ex-tray-foot-left">
            {firstSymbol && (
              <button
                type="button"
                className="btn ex-btn-secondary"
                onClick={() => onTraceSymbol(firstSymbol)}
                data-testid="inspector-trace-btn"
              >
                Trace flow
              </button>
            )}
            {onOpenHistory && (
              <button
                type="button"
                className="btn"
                onClick={() => onOpenHistory(sub.label)}
                data-testid="filter-drift-sessions-btn"
              >
                History
              </button>
            )}
          </div>
          <button
            type="button"
            className="btn ex-btn-primary"
            onClick={() =>
              onOpenPack({
                title: expanded?.engineeringIdentity ?? copy.identity,
                locs: expanded?.contextPackHints.locs.slice(0, 6) ?? [sub.primaryLoc],
                symbolNames: expanded?.contextPackHints.symbolNames.slice(0, 6),
              })
            }
            data-testid="inspector-open-pack-btn"
          >
            View code
          </button>
        </div>
      </div>
    </section>
  );
}
