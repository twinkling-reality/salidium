/**
 * Structural Change Review Panel (hosted inside the Details modal).
 *
 * Replaces boxed KPI tile grids and green badges on clean rows with a bare tabular summary strip,
 * monochrome clean rows, crimson/amber emphasis strictly on broken rules or uncovered boundaries,
 * and single-click constraint / SARIF / Markdown exports.
 */
import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useState } from 'react';
import {
  type AffectedTestsDto,
  type ChangeReviewDto,
  type ExplorerClient,
  type ExportedConstraintsDto,
  formatLocShort,
  type ImpactPathDto,
} from '../../api/explorerClient.ts';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { ActionSquircle } from './ActionSquircle.tsx';
import { BlastRadiusPathMap } from './BlastRadiusPathMap.tsx';
import { DataflowTraceExplorer } from './DataflowTraceExplorer.tsx';
import { SoundnessBadge } from './UnderstandPanel.tsx';

export interface ChangeReviewPanelProps {
  client: ExplorerClient;
  repoId: string;
  refreshNonce?: number;
  workspaceRepoIds?: string[];
  onOpenPack: (opts: { title: string; locs?: Loc[]; query?: string }) => void;
  onAnnounce: (msg: string) => void;
}

export function ChangeReviewPanel({
  client,
  repoId,
  refreshNonce = 0,
  workspaceRepoIds,
  onOpenPack,
  onAnnounce,
}: ChangeReviewPanelProps) {
  const [review, setReview] = useState<ChangeReviewDto | null>(null);
  const [affectedTests, setAffectedTests] = useState<AffectedTestsDto | null>(null);
  const [constraints, setConstraints] = useState<ExportedConstraintsDto | null>(null);
  const [showConstraints, setShowConstraints] = useState<boolean>(false);
  const [copiedConstraints, setCopiedConstraints] = useState<boolean>(false);
  const [copiedTestCmd, setCopiedTestCmd] = useState<boolean>(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'sarif' | 'markdown' | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const loadReview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.changeReview({
        repoId,
        ...(workspaceRepoIds && workspaceRepoIds.length > 0 ? { workspaceRepoIds } : {}),
      });
      setReview(res.review);
      setAffectedTests(res.affectedTests ?? null);
      setConstraints(res.constraints);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run change review.');
    } finally {
      setLoading(false);
    }
  }, [client, repoId, workspaceRepoIds]);

  useEffect(() => {
    if (refreshNonce >= 0) void loadReview();
  }, [loadReview, refreshNonce]);

  const handleCopyTestCmd = async () => {
    const cmd = affectedTests?.suggestedCommand;
    if (!cmd) return;
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopiedTestCmd(true);
      onAnnounce('Copied affected test command');
      setTimeout(() => setCopiedTestCmd(false), 2_000);
    } catch {
      onAnnounce(`Test command: ${cmd}`);
    }
  };

  const handleExportFormat = async (format: 'sarif' | 'markdown') => {
    setExportingFormat(format);
    setExportStatus(null);
    try {
      const res = await client.exportChangeReview({ repoId, format });
      try {
        await navigator.clipboard?.writeText(res.content);
      } catch {
        // Clipboard may be unavailable in headless environments
      }
      if (typeof window !== 'undefined' && typeof Blob !== 'undefined') {
        const mime = format === 'sarif' ? 'application/sarif+json' : 'text/markdown;charset=utf-8';
        const blob = new Blob([res.content], { type: mime });
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = res.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(href), 1_000);
      }
      const label = format === 'sarif' ? 'SARIF 2.1.0' : 'Markdown';
      setExportStatus(`Exported ${label} (${res.filename})`);
      onAnnounce(`Exported ${label}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to export ${format}.`);
    } finally {
      setExportingFormat(null);
    }
  };

  const handleExportConstraints = async () => {
    setShowConstraints((v) => !v);
    if (constraints?.promptText) {
      try {
        await navigator.clipboard?.writeText(constraints.promptText);
        setCopiedConstraints(true);
        onAnnounce(`Copied ${constraints.constraints.length} constraints`);
        setTimeout(() => setCopiedConstraints(false), 2_000);
      } catch {
        onAnnounce(`Opened ${constraints.constraints.length} constraints`);
      }
    }
  };

  if (loading && !review) {
    return <p className="ex-quiet">Analyzing working tree diff...</p>;
  }
  if (error) {
    return (
      <div className="ex-alert" role="alert">
        {error}
      </div>
    );
  }
  if (!review) return null;

  const s = review.summary;
  const notRead = review.notRead ?? [];
  const testGapsCount =
    s.testGapsCount ?? s.boundaryTestGapsCount ?? review.boundaryTestGaps.length;

  return (
    <div className="ex-view-stack" data-testid="explorer-review-panel">
      {/* Calm plain-English studio header with inline hairline-icon ActionSquircles */}
      <div className="ex-page-head ex-page-head--stacked">
        <div className="ex-list-headline">
          <h2 className="ex-page-title">
            {review.dirty ? 'Working tree diff' : 'Clean working tree'}
          </h2>
          {s.riskLevel !== 'low' && (
            <span
              className={`ex-text-flag ${s.riskLevel === 'high' ? 'is-violation' : 'is-partial'} mono`}
              data-testid="review-risk-badge"
            >
              {s.riskLevel} risk
            </span>
          )}
        </div>
        <p className="ex-inspector-cue">
          {s.changedFiles} {s.changedFiles === 1 ? 'file' : 'files'} changed
          {s.invariantViolationsCount > 0
            ? `, ${s.invariantViolationsCount} broken ${s.invariantViolationsCount === 1 ? 'rule' : 'rules'}`
            : ''}
          {s.contractDiffsCount > 0
            ? `, ${s.contractDiffsCount} contract ${s.contractDiffsCount === 1 ? 'diff' : 'diffs'}`
            : ''}
          {testGapsCount > 0
            ? `, ${testGapsCount} test ${testGapsCount === 1 ? 'gap' : 'gaps'}`
            : ''}
          {notRead.length > 0 ? `, ${notRead.length} not read to the end` : ''}.{' '}
          <span className="ex-inline-unit">
            Use&nbsp;
            <ActionSquircle
              label={copiedConstraints ? 'copied constraints' : 'export constraints'}
              explanation="Copy agent guardrails derived from this diff and preview them below."
              tone="spatial"
              icon="copy"
              count={constraints?.constraints.length}
              onClick={() => void handleExportConstraints()}
              testId="export-constraints-btn"
            />
            ,
          </span>{' '}
          <span className="ex-inline-unit">
            <ActionSquircle
              label="export SARIF"
              explanation="Download and copy a SARIF 2.1.0 findings report."
              tone="neutral"
              icon="save"
              disabled={exportingFormat !== null}
              onClick={() => void handleExportFormat('sarif')}
              testId="export-sarif-btn"
            />
            ,
          </span>{' '}
          or{' '}
          <span className="ex-inline-unit">
            <ActionSquircle
              label="export Markdown"
              explanation="Download and copy a Markdown review summary."
              tone="neutral"
              icon="record"
              disabled={exportingFormat !== null}
              onClick={() => void handleExportFormat('markdown')}
              testId="export-markdown-btn"
            />
            .
          </span>
        </p>
      </div>

      {exportStatus && (
        <p className="ex-quiet mono" data-testid="review-export-status">
          {exportStatus}
        </p>
      )}

      {notRead.length > 0 && (
        <section className="ex-section-block" aria-label="Not read to the end">
          <div className="ex-section-bar">
            <h3 className="ex-section-label">Not read to the end ({notRead.length})</h3>
          </div>
          <p className="ex-row-desc">This page can miss what is in them or depends on them.</p>
          <div className="ex-hairline-list" data-testid="review-not-read">
            {notRead.map((edit) => (
              <div key={`${edit.path ?? ''}:${edit.reason}`} className="ex-list-row">
                <div className="ex-list-main">
                  <div className="ex-list-headline mono">
                    <span className="ex-row-title">{edit.path ?? 'The folder'}</span>
                  </div>
                  <p className="ex-row-desc">{edit.reason}</p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Exported constraints preview */}
      {showConstraints && constraints && (
        <section
          className="ex-section-block"
          aria-label="Exported structural constraints"
          data-testid="constraints-preview"
        >
          <div className="ex-section-bar">
            <h3 className="ex-section-label">
              Agent constraints ({constraints.constraints.length})
            </h3>
            <button type="button" className="btn" onClick={() => setShowConstraints(false)}>
              Hide
            </button>
          </div>
          {constraints.constraints.length === 0 ? (
            <p className="ex-quiet">
              {notRead.length === 0
                ? 'No blocking constraints for this diff.'
                : 'No blocking constraints in the edits that were read.'}
            </p>
          ) : (
            <div className="ex-hairline-list">
              {constraints.constraints.map((c) => (
                <div key={c.id} className={`ex-list-row ${c.severity === 'must' ? 'is-high' : ''}`}>
                  <div className="ex-list-main">
                    <div className="ex-list-headline">
                      <span
                        className={`ex-sev-dot is-${c.severity === 'must' ? 'high' : 'medium'}`}
                        aria-hidden="true"
                      />
                      <span className="ex-row-title">{c.rule}</span>
                      <span className="ex-quiet mono">{c.category}</span>
                    </div>
                  </div>
                  {c.evidence[0] && (
                    <button
                      type="button"
                      className="ex-loc-link mono"
                      onClick={() =>
                        onOpenPack({ title: `Constraint ${c.id}`, locs: c.evidence.slice(0, 3) })
                      }
                    >
                      {formatLocShort(c.evidence[0])}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Broken rules (Invariant violations) */}
      {review.invariantReport && review.invariantReport.violations.length > 0 && (
        <section className="ex-section-block" aria-label="Broken rules">
          <div className="ex-section-bar">
            <h3 className="ex-section-label">
              Broken rules ({review.invariantReport.violations.length})
            </h3>
          </div>
          <div className="ex-hairline-list" data-testid="review-invariant-violations">
            {review.invariantReport.violations.map((v) => (
              <div
                key={`${v.ruleId}-${v.message}-${v.evidence[0]?.path ?? ''}-${v.evidence[0]?.startLine ?? 0}`}
                className="ex-list-row is-high"
              >
                <div className="ex-list-main">
                  <div className="ex-list-headline">
                    <span className="ex-sev-dot is-high" aria-hidden="true" />
                    <span className="mono ex-row-title">{v.ruleId}</span>
                  </div>
                  <p className="ex-row-desc">{v.message}</p>
                </div>
                {v.evidence[0] && (
                  <button
                    type="button"
                    className="ex-loc-link mono"
                    onClick={() =>
                      onOpenPack({ title: `Rule ${v.ruleId}`, locs: v.evidence.slice(0, 3) })
                    }
                  >
                    {formatLocShort(v.evidence[0])}
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Affected tests & uncovered boundaries */}
      {affectedTests && (
        <section
          className="ex-section-block"
          aria-label="Affected tests"
          data-testid="review-affected-tests-bar"
        >
          <div className="ex-section-bar">
            <h3 className="ex-section-label">
              Affected tests
              <span className="ex-quiet mono" style={{ marginLeft: 8, fontWeight: 400 }}>
                <span data-testid="affected-tests-proved-count">
                  {affectedTests.provedTests.length} proved
                </span>{' '}
                ·{' '}
                <span data-testid="affected-tests-heuristic-count">
                  {affectedTests.heuristicTests.length} heuristic
                </span>{' '}
                ·{' '}
                <span
                  className={affectedTests.uncoveredEntrypoints.length > 0 ? 'ex-partial-text' : ''}
                  data-testid="affected-tests-uncovered-count"
                >
                  {affectedTests.uncoveredEntrypoints.length} uncovered
                </span>
              </span>
            </h3>
            {affectedTests.suggestedCommand && (
              <button
                type="button"
                className="btn ex-btn-secondary"
                onClick={() => void handleCopyTestCmd()}
                data-testid="copy-minimal-tests-btn"
              >
                {copiedTestCmd ? 'Copied command' : 'Copy test command'}
              </button>
            )}
          </div>

          {affectedTests.suggestedCommand && (
            <div
              className="ex-cmd-well mono"
              data-testid="minimal-test-command-preview"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: horizontally scrollable command requires keyboard focus
              tabIndex={0}
            >
              {affectedTests.suggestedCommand}
            </div>
          )}

          {affectedTests.gaps && affectedTests.gaps.length > 0 && (
            <p className="ex-row-desc">
              A test can be missing from this list. {affectedTests.gaps.join(' ')}
            </p>
          )}

          {(affectedTests.uncoveredEntrypoints.length > 0 ||
            affectedTests.provedTests.length > 0 ||
            affectedTests.heuristicTests.length > 0) && (
            <div className="ex-hairline-list">
              {/* Surface uncovered entrypoints FIRST (calm left-hairline emphasis, zero noisy dots) */}
              {affectedTests.uncoveredEntrypoints.slice(0, 6).map((u) => (
                <div key={`uncov-${u.path}`} className="ex-list-row is-gap">
                  <div className="ex-list-main">
                    <div className="ex-list-headline">
                      <span className="mono ex-row-title">{u.path}</span>
                      <span className="ex-text-flag is-partial mono">0 tests</span>
                    </div>
                    <p className="ex-row-desc">{u.reason}</p>
                  </div>
                  <button
                    type="button"
                    className="ex-loc-link mono"
                    onClick={() => onOpenPack({ title: u.path, locs: [u.loc] })}
                  >
                    {formatLocShort(u.loc)}
                  </button>
                </div>
              ))}
              {/* Clean proved & heuristic tests remain calm monochrome */}
              {affectedTests.provedTests.slice(0, 6).map((t) => (
                <div key={`proved-${t.path}`} className="ex-list-row">
                  <div className="ex-list-main">
                    <div className="ex-list-headline">
                      <span className="mono ex-row-title">{t.path}</span>
                      <span className="ex-quiet mono">proved</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ex-loc-link mono"
                    onClick={() => onOpenPack({ title: t.path, locs: [t.loc] })}
                  >
                    {formatLocShort(t.loc)}
                  </button>
                </div>
              ))}
              {affectedTests.heuristicTests.slice(0, 4).map((t) => (
                <div key={`heur-${t.path}`} className="ex-list-row">
                  <div className="ex-list-main">
                    <div className="ex-list-headline">
                      <span className="mono ex-row-title">{t.path}</span>
                      <span className="ex-quiet mono">heuristic</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ex-loc-link mono"
                    onClick={() => onOpenPack({ title: t.path, locs: [t.loc] })}
                  >
                    {formatLocShort(t.loc)}
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Boundary Dataflow in diff */}
      {(review.dataflowFindings?.length || review.summary.dataflowScope) && (
        <DataflowTraceExplorer
          findings={review.dataflowFindings ?? []}
          total={review.summary.dataflowFindingsCount}
          scope={review.summary.dataflowScope}
          heading="Boundary dataflow in diff"
          onOpenPack={onOpenPack}
        />
      )}

      {/* Contract Boundary Diffs */}
      {review.contractDiffs.length > 0 && (
        <section className="ex-section-block" aria-label="Contract diffs">
          <div className="ex-section-bar">
            <h3 className="ex-section-label">Contract diffs ({review.contractDiffs.length})</h3>
          </div>
          <div className="ex-table-wrap">
            <table className="ex-table" data-testid="contract-diff-table">
              <thead>
                <tr>
                  <th>Change</th>
                  <th>Kind</th>
                  <th>Key</th>
                  <th>Location</th>
                </tr>
              </thead>
              <tbody>
                {review.contractDiffs.slice(0, 20).map((cd) => {
                  const loc = cd.afterLoc ?? cd.beforeLoc;
                  return (
                    <tr
                      key={`${cd.change}-${cd.kind}-${cd.role}-${cd.key}-${loc?.path ?? ''}-${loc?.startLine ?? 0}`}
                    >
                      <td className="mono">{cd.change}</td>
                      <td className="mono ex-quiet">
                        {cd.kind} · {cd.role}
                      </td>
                      <td className="mono">{cd.key}</td>
                      <td>
                        {loc ? (
                          <button
                            type="button"
                            className="ex-loc-link mono"
                            onClick={() => onOpenPack({ title: cd.key, locs: [loc] })}
                          >
                            {formatLocShort(loc)}
                          </button>
                        ) : (
                          <span className="ex-quiet mono">removed</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Soundness deltas */}
      {review.soundnessDeltas.length > 0 && (
        <section className="ex-section-block" aria-label="Soundness deltas">
          <div className="ex-section-bar">
            <h3 className="ex-section-label">
              Soundness changes ({review.soundnessDeltas.length})
            </h3>
          </div>
          <div className="ex-hairline-list">
            {review.soundnessDeltas.map((sd) => (
              <div key={`${sd.name}-${sd.path}-${sd.loc.startLine}`} className="ex-list-row">
                <div className="ex-list-main">
                  <span className="mono ex-row-title">{sd.name}</span>
                  <span className="ex-quiet mono">
                    open: {sd.beforeOpen} -&gt; {sd.afterOpen}
                  </span>
                </div>
                <button
                  type="button"
                  className="ex-loc-link mono"
                  onClick={() => onOpenPack({ title: sd.name, locs: [sd.loc] })}
                >
                  {formatLocShort(sd.loc)}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {(review.blastRadius.notes ?? []).map((note) => (
        <p key={note} className="ex-quiet" data-testid="review-impact-note">
          {note}
        </p>
      ))}

      {/* Impact paths */}
      {(() => {
        const paths: ImpactPathDto[] =
          review.blastRadius.transitiveImpactPaths &&
          review.blastRadius.transitiveImpactPaths.length > 0
            ? review.blastRadius.transitiveImpactPaths
            : review.blastRadius.affectedEntrypoints.map((ep) => ({
                direction: 'reverse' as const,
                targetKind: ep.kind,
                targetLabel: ep.label,
                targetSubsystem: ep.subsystem,
                targetLoc: ep.loc,
                hopCount: ep.minHops,
                pathComplete: ep.pathComplete,
                totalOpenSites: ep.openSites,
                hops: ep.shortestPath,
              }));
        if (paths.length === 0) return null;
        return (
          <section className="ex-section-block" aria-label="Impact paths">
            {review.blastRadius.transitiveSoundness && (
              <div className="ex-section-bar">
                <span className="ex-quiet mono">
                  {review.blastRadius.impactedFiles.length} impacted files across{' '}
                  {review.blastRadius.impactedSubsystems.length} modules
                </span>
                <SoundnessBadge
                  backend={review.blastRadius.transitiveSoundness.backend}
                  complete={review.blastRadius.transitiveSoundness.complete}
                  openSites={review.blastRadius.transitiveSoundness.openSites}
                />
              </div>
            )}
            <BlastRadiusPathMap
              paths={paths}
              affectedSubsystems={review.blastRadius.impactedSubsystems}
              maxDepth={review.blastRadius.maxImpactDepth}
              title="Shortest impact paths"
              onOpenPack={onOpenPack}
              testId="review-impact-paths"
            />
          </section>
        );
      })()}

      {/* Deleted files and removed names that something still uses */}
      {review.blastRadius.stillUsed && review.blastRadius.stillUsed.length > 0 && (
        <section className="ex-section-block" aria-label="Gone but still used">
          <div className="ex-section-bar">
            <h3 className="ex-section-label">
              Gone but still used ({review.blastRadius.stillUsed.length})
            </h3>
          </div>
          <div className="ex-hairline-list">
            {review.blastRadius.stillUsed.slice(0, 12).map((gone) => (
              <div key={`${gone.path}:${gone.name}`} className="ex-list-row is-gap">
                <div className="ex-list-main">
                  <span className="mono ex-row-title">
                    {gone.name === gone.path ? gone.path : `${gone.name} of ${gone.path}`}
                  </span>
                  <p className="ex-row-desc">
                    Used in{' '}
                    {gone.uses
                      .slice(0, 20)
                      .map((l) => l.path)
                      .join(', ')}
                    {gone.uses.length > 20 && `, and ${gone.uses.length - 20} more`}
                  </p>
                </div>
                <button
                  type="button"
                  className="ex-loc-link mono"
                  onClick={() => onOpenPack({ title: gone.name, locs: gone.uses.slice(0, 6) })}
                >
                  {gone.uses[0] ? formatLocShort(gone.uses[0]) : 'View'}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Changed files */}
      <section className="ex-section-block" aria-label="Changed files">
        <div className="ex-section-bar">
          <h3 className="ex-section-label">Changed files ({review.changedFiles.length})</h3>
        </div>
        {review.changedFiles.length === 0 ? (
          <p className="ex-quiet">
            {!review.dirty ? 'Working tree matches committed HEAD.' : 'No edit that could be read.'}
          </p>
        ) : (
          <div className="ex-hairline-list">
            {review.changedFiles.slice(0, 40).map((cf) => (
              <div key={cf.path} className="ex-list-row">
                <div className="ex-list-main">
                  <div className="ex-list-headline mono">
                    <span className="ex-quiet">{cf.status}</span>
                    <FileLangMark path={cf.path} />
                    <span className="ex-row-title">
                      <FileNameLabel name={cf.path} path={cf.path} />
                    </span>
                  </div>
                </div>
                <div className="ex-row-end mono">
                  <span className="ex-quiet">
                    <span className="add">+{cf.addedLines}</span>{' '}
                    <span className="del">-{cf.removedLines}</span>
                  </span>
                  <button
                    type="button"
                    className="ex-loc-link"
                    onClick={() => onOpenPack({ title: cf.path, locs: [cf.loc] })}
                  >
                    View
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
