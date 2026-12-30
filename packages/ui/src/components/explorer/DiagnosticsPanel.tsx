/**
 * Gaps View (Repository Diagnostics).
 *
 * Flat 1px hairline list (zero card-inside-card nesting): separates soundness-honest
 * unreferenced exports (`Proved unused` vs `Withheld, not flagged dead`), collapsible
 * data flows, and the other findings.
 */
import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useState } from 'react';
import {
  type BoundaryDataflowDto,
  type ExplorerClient,
  findingsToLookAt,
  formatLocShort,
  type RepoDiagnosticsDto,
} from '../../api/explorerClient.ts';
import { DataflowTraceExplorer } from './DataflowTraceExplorer.tsx';
import { SoundnessBadge } from './UnderstandPanel.tsx';

export interface DiagnosticsPanelProps {
  client: ExplorerClient;
  repoId: string;
  refreshNonce?: number;
  workspaceRepoIds?: string[];
  initialCategory?: string | null;
  onOpenPack: (opts: { title: string; locs?: Loc[] }) => void;
}

const CATEGORY_LABELS: Record<string, string> = {
  all: 'All',
  'boundary-dataflow': 'Dataflow',
  'unmatched-contract': 'Contracts',
  'boundary-test-gap': 'Test gaps',
  'soundness-hotspot': 'Blind spots',
  'complexity-churn-hub': 'Hotspots',
  'unreferenced-export': 'Unused exports',
  'extension-point': 'Extension points',
};

export function DiagnosticsPanel({
  client,
  repoId,
  refreshNonce = 0,
  workspaceRepoIds,
  initialCategory = null,
  onOpenPack,
}: DiagnosticsPanelProps) {
  const [report, setReport] = useState<RepoDiagnosticsDto | null>(null);
  const [dataflow, setDataflow] = useState<BoundaryDataflowDto | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>(initialCategory ?? 'all');
  const [showUnproved, setShowUnproved] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialCategory && CATEGORY_LABELS[initialCategory]) {
      setSelectedCategory(initialCategory);
    }
  }, [initialCategory]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.diagnostics({
        repoId,
        maxPerCategory: 16,
        ...(workspaceRepoIds && workspaceRepoIds.length > 0 ? { workspaceRepoIds } : {}),
      });
      setReport(res.diagnostics);
      setDataflow(res.dataflow ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to compute diagnostics.');
    } finally {
      setLoading(false);
    }
  }, [client, repoId, workspaceRepoIds]);

  useEffect(() => {
    if (refreshNonce >= 0) void load();
  }, [load, refreshNonce]);

  if (loading && !report) {
    return <p className="ex-quiet">Checking repository structure...</p>;
  }
  if (error) {
    return (
      <div className="ex-alert" role="alert">
        {error}
      </div>
    );
  }
  if (!report) return null;

  const filtered =
    selectedCategory === 'all'
      ? report.findings
      : report.findings.filter((f) => f.category === selectedCategory);
  const found =
    selectedCategory === 'all'
      ? report.summary.totalFindings
      : (report.summary.byCategory[selectedCategory] ?? 0);
  const ue = report.unreferencedExports;
  const unprovedItems = (ue?.items ?? []).filter((i) => i.status === 'unproved');

  return (
    <div className="ex-view-stack" data-testid="explorer-diagnostics-panel">
      <div className="ex-page-head">
        <div>
          <h2 className="ex-page-title">Structural gaps</h2>
          <p className="ex-page-sub mono">
            {findingsToLookAt(report)} to look at,{' '}
            {report.summary.totalFindings - findingsToLookAt(report)} that describe the code
            {report.summary.notShown > 0 && `, ${report.findings.length} listed`} ·{' '}
            {report.elapsedMs.toFixed(0)} ms
          </p>
        </div>
      </div>

      {/* Category filter strip: bare text buttons, 1px hairline below */}
      <nav className="ex-filter-strip" aria-label="Filter gaps by category">
        {Object.entries(CATEGORY_LABELS).map(([key, label]) => {
          const count =
            key === 'all' ? report.summary.totalFindings : (report.summary.byCategory[key] ?? 0);
          return (
            <button
              key={key}
              type="button"
              className={`ex-filter-btn ${selectedCategory === key ? 'is-active' : ''}`}
              onClick={() => setSelectedCategory(key)}
            >
              <span>{label}</span>
              <span className="mono ex-filter-count">{count}</span>
            </button>
          );
        })}
      </nav>

      {/* Soundness-honest unreferenced exports summary line */}
      {ue && (selectedCategory === 'all' || selectedCategory === 'unreferenced-export') && (
        <section
          className="ex-hairline-block"
          aria-label="Unreferenced exports"
          data-testid="unreferenced-exports-summary"
        >
          <div className="ex-block-row">
            <div className="ex-block-main">
              <div className="ex-row-title">Unused exports</div>
              <div className="ex-quiet">
                Marked unused only when compiler coverage is complete with zero open call sites.
              </div>
            </div>
            <div className="ex-row-end mono">
              <span>Proved unused: {ue.provedUnusedCount}</span>
              <span className="ex-dot-sep">·</span>
              <span className="ex-partial-text">Withheld: {ue.unprovedCount}</span>
              {unprovedItems.length > 0 && (
                <button
                  type="button"
                  className="btn ex-btn-secondary"
                  onClick={() => setShowUnproved((v) => !v)}
                  data-testid="toggle-unproved-btn"
                >
                  {showUnproved ? 'Hide withheld' : 'Why withheld'}
                </button>
              )}
            </div>
          </div>

          {showUnproved && unprovedItems.length > 0 && (
            <div className="ex-hairline-list ex-nested-list">
              {unprovedItems.slice(0, 12).map((item) => (
                <div key={`${item.path}:${item.qualified}`} className="ex-list-row is-withheld">
                  <div className="ex-list-main">
                    <span className="mono ex-row-title">{item.qualified}</span>
                    <span className="ex-quiet">{item.reasons.join('; ')}</span>
                  </div>
                  <button
                    type="button"
                    className="ex-loc-link mono"
                    onClick={() => onOpenPack({ title: item.qualified, locs: [item.loc] })}
                  >
                    {formatLocShort(item.loc)}
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Data flows. With none, it says what the search knows. */}
      {dataflow && (selectedCategory === 'all' || selectedCategory === 'boundary-dataflow') && (
        <DataflowTraceExplorer
          findings={dataflow.findings}
          total={dataflow.summary.totalFindings}
          sanitizedCount={dataflow.summary.sanitizedFlowsRecognized}
          compilerBacked={dataflow.summary.compilerBacked}
          scope={dataflow.summary.scope}
          heading="Boundary dataflow"
          onOpenPack={onOpenPack}
        />
      )}

      {/* Flat 1px hairline findings list */}
      <section className="ex-section-block" aria-label="Findings">
        <div className="ex-section-bar">
          <h3 className="ex-section-label">
            {CATEGORY_LABELS[selectedCategory] ?? 'Findings'} ({found})
          </h3>
          {found > filtered.length && (
            <span className="ex-quiet mono">{found - filtered.length} not listed</span>
          )}
        </div>

        {filtered.length === 0 ? (
          <p className="ex-quiet">No findings in this category.</p>
        ) : (
          <div className="ex-hairline-list" data-testid="diagnostics-findings-list">
            {filtered.map((item) => (
              <div
                key={item.id}
                className={`ex-list-row ${item.severity === 'high' ? 'is-high' : ''}`}
                data-testid="diagnostic-item-card"
              >
                <div className="ex-list-main">
                  <div className="ex-list-headline">
                    <span
                      className={`ex-sev-dot is-${item.severity}`}
                      title={`Severity: ${item.severity}`}
                      aria-hidden="true"
                    />
                    <span className="ex-row-title">{item.title}</span>
                    <span className="ex-quiet mono">{item.category}</span>
                  </div>
                  <p className="ex-row-desc">{item.detail}</p>
                </div>
                <div className="ex-row-end">
                  <SoundnessBadge
                    backend={item.blastRadius.complete ? 'compiler' : 'syntax'}
                    complete={item.blastRadius.complete}
                    openSites={item.blastRadius.openSites}
                  />
                  {item.locs[0] && (
                    <button
                      type="button"
                      className="ex-loc-link mono"
                      onClick={() => onOpenPack({ title: item.title, locs: item.locs.slice(0, 3) })}
                      data-testid="diagnostic-pack-btn"
                    >
                      {formatLocShort(item.locs[0])}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
