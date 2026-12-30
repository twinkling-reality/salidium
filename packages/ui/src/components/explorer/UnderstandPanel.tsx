/**
 * Unified Overview Surface: hosts the open Dot-Grid Spatial Canvas, Reading List,
 * or Step-by-step Walkthrough seamlessly underneath the centered hero.
 *
 * Selection, trace, and inspection state are lifted cleanly so ExplorerPage can dock
 * ModuleInspectorPane flush on the right side of the viewport (1 click to real code).
 */
import type { Loc } from '@salidium/views';
import { useMemo, useState } from 'react';
import type {
  ChangeReviewDto,
  DualBoundLabelDto,
  ExplorerClient,
  GraphExpandDto,
  GraphOverviewDto,
  GraphTraceDto,
  RepoDiagnosticsDto,
  TourResponseDto,
} from '../../api/explorerClient.ts';
import { BriefView } from './BriefView.tsx';
import type { ExplorerPreferences } from './explorerPrefs.ts';
import {
  type ExplorerMapLens,
  type HighlightedSessionOverlay,
  LayeredArchitectureSvg,
} from './LayeredArchitectureSvg.tsx';
import { isToolingSubsystem } from './moduleCopy.ts';

export interface UnderstandPanelProps {
  client: ExplorerClient;
  repoId: string;
  overview: GraphOverviewDto | null;
  loading: boolean;
  prefs: ExplorerPreferences;
  mapLens: ExplorerMapLens;
  diagnostics?: RepoDiagnosticsDto | null;
  pulsingNodeIds?: ReadonlySet<string>;
  selectedNodeId: string | null;
  selectedFolderPrefix: string | null;
  expandedNode: GraphExpandDto | null;
  expandLoading: boolean;
  activeTrace: GraphTraceDto | null;
  traceStepIdx: number;
  highlightedSession?: HighlightedSessionOverlay | null;
  changeReview?: ChangeReviewDto | null;
  tour?: TourResponseDto | null;
  tourIdx?: number;
  tourLoading?: boolean;
  onSelectNode: (nodeId: string | null) => void;
  onInspectFolder: (nodeId: string, folderPrefix: string | null) => void;
  onInspectFile: (nodeId: string, filePath: string) => void;
  onTraceSymbol: (symbolName: string) => void;
  onStepTrace: (nextIdx: number) => void;
  onCloseTrace: () => void;
  onStepTour?: (idx: number) => void;
  onExitGuided?: () => void;
  onSwitchToDiagram?: () => void;
  onClearSessionHighlight?: () => void;
  onOpenHistoryForSubsystem?: (subsystemLabel: string) => void;
  onOpenPack: (opts: { title: string; locs?: Loc[]; symbolNames?: string[] }) => void;
}

export function UnderstandPanel({
  client,
  repoId,
  overview,
  loading,
  prefs,
  mapLens,
  diagnostics = null,
  pulsingNodeIds,
  selectedNodeId,
  selectedFolderPrefix,
  expandedNode,
  expandLoading,
  activeTrace,
  traceStepIdx,
  highlightedSession = null,
  changeReview = null,
  tour = null,
  tourIdx = 0,
  tourLoading = false,
  onSelectNode,
  onInspectFolder,
  onInspectFile,
  onTraceSymbol,
  onStepTrace,
  onCloseTrace,
  onStepTour,
  onExitGuided,
  onSwitchToDiagram,
  onClearSessionHighlight,
  onOpenHistoryForSubsystem,
  onOpenPack,
}: UnderstandPanelProps) {
  const [showTooling, setShowTooling] = useState<boolean>(false);

  const projectedByNode = useMemo(() => {
    const map = new Map<string, DualBoundLabelDto>();
    for (const p of overview?.projected ?? []) {
      map.set(p.graphNodeId, p);
    }
    return map;
  }, [overview]);

  const toolingCount = useMemo(() => {
    if (!overview) return 0;
    const core = overview.subsystems.filter((s) => !isToolingSubsystem(s));
    if (core.length < 2) return 0;
    return overview.subsystems.length - core.length;
  }, [overview]);

  const activeTourStep =
    prefs.learnMode === 'guided' && tour?.view.steps[tourIdx] ? tour.view.steps[tourIdx] : null;
  const activeHop = activeTrace?.hops[traceStepIdx] ?? null;

  return (
    <div className="ex-overview-wrap" data-testid="explorer-understand-panel">
      {/* Step-by-step walkthrough bar when Guided mode is selected */}
      {prefs.learnMode === 'guided' && (
        <div className="ex-inline-stepper" data-testid="map-tour-dock">
          {tourLoading && !activeTourStep ? (
            <span className="ex-quiet">Building walkthrough...</span>
          ) : activeTourStep && tour ? (
            <>
              <div key={activeTourStep.id} className="ex-stepper-copy">
                <span className="ex-stepper-idx mono">
                  Step {tourIdx + 1} of {tour.view.steps.length}
                </span>
                <strong>{activeTourStep.title}</strong>
                <span className="ex-quiet">{activeTourStep.summary}</span>
              </div>
              <div className="ex-stepper-actions">
                <button
                  type="button"
                  className="btn ex-btn-secondary"
                  disabled={tourIdx <= 0}
                  onClick={() => onStepTour?.(Math.max(0, tourIdx - 1))}
                  data-testid="tour-prev-btn"
                >
                  Prev
                </button>
                <button
                  type="button"
                  className="btn ex-btn-secondary"
                  disabled={tourIdx >= tour.view.steps.length - 1}
                  onClick={() => onStepTour?.(Math.min(tour.view.steps.length - 1, tourIdx + 1))}
                  data-testid="tour-next-btn"
                >
                  Next
                </button>
                <button
                  type="button"
                  className="btn ex-btn-primary"
                  onClick={() =>
                    onOpenPack({
                      title: activeTourStep.title,
                      locs: [activeTourStep.loc],
                    })
                  }
                  data-testid="tour-open-slice-btn"
                >
                  Code
                </button>
                {onExitGuided && (
                  <button
                    type="button"
                    className="btn btn-icon"
                    onClick={onExitGuided}
                    aria-label="Exit step-by-step mode"
                    data-testid="tour-exit-btn"
                  >
                    ×
                  </button>
                )}
              </div>
            </>
          ) : (
            <span className="ex-quiet">No walkthrough stops available for this repository.</span>
          )}
        </div>
      )}

      {/* Inline Trace bar when tracing a symbol */}
      {activeTrace && activeHop && (
        <div className="ex-inline-stepper" data-testid="explorer-trace-result">
          <div key={`${activeHop.step}-${activeHop.loc.path}`} className="ex-stepper-copy">
            <span className="ex-stepper-idx mono">
              Step {traceStepIdx + 1}/{activeTrace.hops.length}
            </span>
            <strong className="mono">{activeHop.symbolName || activeHop.label}</strong>
            <span className="ex-quiet mono">{activeHop.loc.path}</span>
          </div>
          <div className="ex-stepper-actions">
            <button
              type="button"
              className="btn ex-btn-secondary"
              disabled={traceStepIdx <= 0}
              onClick={() => onStepTrace(Math.max(0, traceStepIdx - 1))}
              data-testid="trace-prev-btn"
            >
              Prev
            </button>
            <button
              type="button"
              className="btn ex-btn-secondary"
              disabled={traceStepIdx >= activeTrace.hops.length - 1}
              onClick={() => onStepTrace(Math.min(activeTrace.hops.length - 1, traceStepIdx + 1))}
              data-testid="trace-next-btn"
            >
              Next
            </button>
            <button
              type="button"
              className="btn ex-btn-primary"
              onClick={() =>
                onOpenPack({
                  title: activeHop.symbolName || activeHop.label,
                  locs: [activeHop.loc],
                })
              }
              data-testid="trace-open-code-btn"
            >
              Code
            </button>
            <button
              type="button"
              className="btn btn-icon"
              onClick={onCloseTrace}
              aria-label="Close trace"
              data-testid="trace-close-btn"
            >
              ×
            </button>
          </div>
        </div>
      )}
      {(activeTrace?.notes ?? []).map((note) => (
        <p key={note} className="ex-quiet" data-testid="trace-note">
          {note}
        </p>
      ))}

      {loading && !overview ? (
        <div className="ex-canvas-loading">Mapping repository structure...</div>
      ) : overview && prefs.learnMode === 'reading' ? (
        <BriefView
          client={client}
          repoId={repoId}
          overview={overview}
          prefs={prefs}
          showTooling={showTooling}
          changeReview={changeReview}
          onOpenPack={onOpenPack}
          onShowOnDiagram={(nodeId) => {
            onSwitchToDiagram?.();
            onSelectNode(nodeId);
          }}
        />
      ) : overview ? (
        <LayeredArchitectureSvg
          concepts={overview.concepts}
          subsystems={overview.subsystems}
          edges={overview.edges}
          projectedByNode={projectedByNode}
          framing={prefs.framing}
          showMetrics={prefs.showMetrics}
          showTooling={showTooling}
          mapLens={mapLens}
          diagnostics={diagnostics}
          pulsingNodeIds={pulsingNodeIds}
          selectedNodeId={selectedNodeId}
          selectedFolderPrefix={selectedFolderPrefix}
          expandedNode={expandedNode}
          expandLoading={expandLoading}
          hideBottomTray
          changeReview={changeReview}
          activeTrace={activeTrace}
          activeTraceStepIdx={traceStepIdx}
          activeTourStep={activeTourStep}
          highlightedSession={highlightedSession}
          onClearSessionHighlight={onClearSessionHighlight}
          onSelectNode={onSelectNode}
          onInspectFolder={onInspectFolder}
          onInspectFile={onInspectFile}
          onTraceSymbol={onTraceSymbol}
          onOpenPack={onOpenPack}
          onOpenHistoryForSubsystem={onOpenHistoryForSubsystem}
        />
      ) : null}

      {overview?.leftOut && (
        <p className="ex-quiet" data-testid="overview-left-out">
          {overview.leftOut.text}
        </p>
      )}

      {toolingCount > 0 && (
        <div className="ex-below-sheet">
          <button
            type="button"
            className="ex-link-btn"
            onClick={() => setShowTooling((v) => !v)}
            data-testid="toggle-tooling-nodes-btn"
          >
            {showTooling
              ? `Hide ${toolingCount} test and tooling folders`
              : `Show ${toolingCount} test and tooling folders`}
          </button>
        </div>
      )}
    </div>
  );
}

export function SoundnessBadge({
  backend,
  complete,
  openSites,
}: {
  backend: string;
  complete: boolean;
  openSites: number;
}) {
  const isProved = backend === 'compiler' && complete && openSites === 0;
  const label = isProved
    ? 'Checked end to end (open: 0)'
    : backend === 'compiler'
      ? `Partial proof (${openSites.toLocaleString()} open)`
      : 'Syntax index (best-effort)';
  return (
    <span
      className={`ex-soundness-inline ${isProved ? '' : 'is-partial'}`}
      data-testid="soundness-badge"
    >
      <svg width="16" height="4" viewBox="0 0 16 4" aria-hidden="true" className="ex-soundness-svg">
        <line
          x1="0"
          y1="2"
          x2="16"
          y2="2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray={isProved ? undefined : '3.5 2.5'}
        />
      </svg>
      <span className="mono">{label}</span>
    </span>
  );
}
