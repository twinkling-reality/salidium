/**
 * Longitudinal Architecture Drift Studio (`Drift` tab in `#/explore`).
 *
 * Backed by `ArchitectureDriftStore` (`drift.db`, partitioned by `TrustZone` and workspace):
 * - Displays commit-to-commit and session-to-session coupling, cycle count, soundness open sites,
 *   contract churn, invariant failure history, and clickable hotspot shifts.
 * - Includes responsive SVG trend sparklines paired with an accessible tabular snapshot log
 *   and a one-click "Record Snapshot" control.
 */
import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useState } from 'react';
import type { DriftResponseDto, ExplorerClient } from '../../api/explorerClient.ts';
import { providerIcon, providerKey, providerLabel } from '../../lib/providerLabel.ts';
import { Icon } from '../Icon.tsx';
import type { HighlightedSessionOverlay } from './LayeredArchitectureSvg.tsx';

export interface DriftStudioPanelProps {
  client: ExplorerClient;
  repoId: string;
  refreshNonce?: number;
  subsystemFilter?: string | null;
  onClearSubsystemFilter?: () => void;
  onHighlightSessionOnMap?: (overlay: HighlightedSessionOverlay) => void;
  onOpenPack: (opts: { title: string; locs?: Loc[] }) => void;
  onAnnounce: (msg: string) => void;
}

function formatDelta(val: number, decimals = 0): string {
  const rounded = decimals > 0 ? val.toFixed(decimals) : String(Math.round(val));
  if (val > 0) return `+${rounded}`;
  return rounded;
}

function SparklineSvg({
  label,
  values,
  strokeVar = 'var(--accent)',
}: {
  label: string;
  values: number[];
  strokeVar?: string;
}) {
  const width = 220;
  const height = 52;
  const pad = 6;
  const latest = values[values.length - 1] ?? 0;
  const minVal = Math.min(...values, 0);
  const maxVal = Math.max(...values, minVal + 1);
  const span = Math.max(0.0001, maxVal - minVal);

  const points = values.map((v, i) => {
    const x = values.length <= 1 ? width / 2 : pad + (i / (values.length - 1)) * (width - pad * 2);
    const y = height - pad - ((v - minVal) / span) * (height - pad * 2);
    return { x, y };
  });

  const polyline = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  return (
    <div className="explorer-spark-card">
      <div className="explorer-spark-head">
        <span className="explorer-metric-label">{label}</span>
        <span className="mono">{Number.isInteger(latest) ? latest : latest.toFixed(2)}</span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="explorer-spark-svg"
        role="img"
        aria-label={`${label} trend (${values.length} points, latest ${latest})`}
      >
        <line
          x1={pad}
          y1={height - pad}
          x2={width - pad}
          y2={height - pad}
          stroke="var(--border)"
          strokeWidth="1"
        />
        {points.length >= 2 && (
          <polyline
            fill="none"
            stroke={strokeVar}
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
            points={polyline}
          />
        )}
        {points.map((pt, idx) => (
          <circle
            key={`${label}-${pt.x.toFixed(2)}-${pt.y.toFixed(2)}-${values[idx] ?? 0}`}
            cx={pt.x}
            cy={pt.y}
            r={idx === points.length - 1 ? 3.5 : 2.2}
            fill={strokeVar}
          />
        ))}
      </svg>
    </div>
  );
}

export function DriftStudioPanel({
  client,
  repoId,
  refreshNonce = 0,
  subsystemFilter = null,
  onClearSubsystemFilter,
  onHighlightSessionOnMap,
  onOpenPack,
  onAnnounce,
}: DriftStudioPanelProps) {
  const [data, setData] = useState<DriftResponseDto | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [recording, setRecording] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const loadDrift = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.getDrift({ repoId, limit: 30 });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load architecture drift history.');
    } finally {
      setLoading(false);
    }
  }, [client, repoId]);

  useEffect(() => {
    if (refreshNonce >= 0) void loadDrift();
  }, [loadDrift, refreshNonce]);

  const handleRecordSnapshot = async () => {
    setRecording(true);
    setError(null);
    try {
      const res = await client.recordDrift({ repoId, record: true });
      setData(res);
      onAnnounce(
        `Recorded architecture drift snapshot (${res.drift.snapshotsCount} total snapshots)`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record architecture snapshot.');
    } finally {
      setRecording(false);
    }
  };

  if (loading && !data) {
    return <p className="explorer-muted">Loading longitudinal architecture drift history...</p>;
  }

  const drift = data?.drift ?? null;
  const snapshotsChrono = (data?.snapshots ?? []).slice().reverse();
  const latest = drift?.latest ?? null;
  const delta = drift?.latestDelta ?? null;
  const severityClass =
    drift?.driftSeverity === 'regressing'
      ? 'explorer-badge-danger'
      : drift?.driftSeverity === 'watch'
        ? 'explorer-badge-warn'
        : 'explorer-badge-ok';

  return (
    <div data-testid="explorer-drift-panel">
      <div className="explorer-section-head">
        <div className="explorer-title-group">
          <h2 className="explorer-section-title">Architecture Drift Studio</h2>
          {drift && (
            <>
              <span
                className={`explorer-badge ${severityClass}`}
                data-testid="drift-severity-badge"
              >
                Drift: {drift.driftSeverity}
              </span>
              <span className="explorer-badge mono">Partition: {drift.trustZone}</span>
            </>
          )}
        </div>
        <div className="explorer-controls">
          <button
            type="button"
            className="explorer-btn"
            disabled={loading}
            onClick={() => void loadDrift()}
          >
            Refresh
          </button>
          <button
            type="button"
            className="explorer-btn explorer-btn-primary"
            disabled={recording}
            onClick={() => void handleRecordSnapshot()}
            data-testid="drift-record-btn"
          >
            {recording ? 'Recording...' : 'Record Snapshot'}
          </button>
        </div>
      </div>

      {error && (
        <div className="explorer-alert" role="alert">
          {error}
        </div>
      )}

      {!drift || drift.snapshotsCount === 0 ? (
        <div className="explorer-card" data-testid="drift-empty-state">
          <h3 className="explorer-subhead">No Longitudinal Snapshots Recorded Yet</h3>
          <p className="explorer-muted" style={{ marginBottom: 12 }}>
            Record a baseline structural snapshot to track coupling growth, dependency cycles,
            compiler soundness open sites, contract churn, invariant failures, and hotspot shifts
            across commits and coding sessions inside this TrustZone partition.
          </p>
          <button
            type="button"
            className="explorer-btn explorer-btn-primary"
            disabled={recording}
            onClick={() => void handleRecordSnapshot()}
          >
            Record Baseline Snapshot
          </button>
        </div>
      ) : (
        <>
          {/* Headline Drift Metrics Strip */}
          <div className="explorer-metrics-strip" data-testid="drift-metrics-strip">
            <div className="explorer-metric-box">
              <div className="explorer-metric-val" data-testid="drift-snapshot-count">
                {drift.snapshotsCount}
              </div>
              <div className="explorer-metric-label">Snapshots</div>
            </div>
            <div className="explorer-metric-box">
              <div className="explorer-metric-val">
                {latest ? latest.avgCoupling.toFixed(2) : '0.00'}
              </div>
              <div className="explorer-metric-label">
                Avg Coupling{delta ? ` (${formatDelta(delta.avgCouplingDelta, 2)})` : ''}
              </div>
            </div>
            <div className="explorer-metric-box">
              <div className="explorer-metric-val">{latest?.cyclesCount ?? 0}</div>
              <div className="explorer-metric-label">
                Cycles{delta ? ` (${formatDelta(delta.cyclesDelta)})` : ''}
              </div>
            </div>
            <div className="explorer-metric-box">
              <div className="explorer-metric-val">
                {latest?.openSoundnessSites === null || latest?.openSoundnessSites === undefined
                  ? 'N/A'
                  : latest.openSoundnessSites}
              </div>
              <div className="explorer-metric-label">
                Open Soundness ({delta?.soundnessTrend ?? 'unknown'})
              </div>
            </div>
            <div className="explorer-metric-box">
              <div className="explorer-metric-val">{latest?.contractCount ?? 0}</div>
              <div className="explorer-metric-label">
                Contracts
                {delta
                  ? ` (+${delta.contractsAdded.length}/-${delta.contractsRemoved.length})`
                  : ''}
              </div>
            </div>
            <div className="explorer-metric-box">
              <div className="explorer-metric-val">{latest?.invariantFailures ?? 0}</div>
              <div className="explorer-metric-label">
                Invariant Failures{delta ? ` (${formatDelta(delta.invariantFailuresDelta)})` : ''}
              </div>
            </div>
          </div>

          {/* Highlights */}
          {drift.highlights.length > 0 && (
            <section className="explorer-card explorer-section" aria-label="Drift Highlights">
              <h3 className="explorer-subhead">Drift Highlights</h3>
              <ul className="explorer-bullet-list">
                {drift.highlights.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
            </section>
          )}

          {/* Trend Sparklines */}
          {snapshotsChrono.length > 0 && (
            <section
              className="explorer-section"
              aria-label="Architecture Trend Charts"
              data-testid="drift-trends-grid"
            >
              <h3 className="explorer-subhead">Longitudinal Metric Trends</h3>
              <div className="explorer-spark-grid">
                <SparklineSvg
                  label="Avg Coupling"
                  values={snapshotsChrono.map((s) => s.avgCoupling)}
                  strokeVar="var(--accent)"
                />
                <SparklineSvg
                  label="Dependency Cycles"
                  values={snapshotsChrono.map((s) => s.cyclesCount)}
                  strokeVar="var(--warn)"
                />
                <SparklineSvg
                  label="Invariant Failures"
                  values={snapshotsChrono.map((s) => s.invariantFailures)}
                  strokeVar="var(--danger)"
                />
                <SparklineSvg
                  label="Boundary Contracts"
                  values={snapshotsChrono.map((s) => s.contractCount)}
                  strokeVar="var(--ok)"
                />
              </div>
            </section>
          )}

          {/* Hotspot Shifts & Contract Churn */}
          {delta &&
            (delta.hotspotShifts.length > 0 ||
              delta.contractsAdded.length > 0 ||
              delta.contractsRemoved.length > 0) && (
              <div className="explorer-split explorer-section">
                <section className="explorer-card" aria-label="Hotspot Shifts">
                  <h3 className="explorer-subhead">Hotspot Shifts</h3>
                  {delta.hotspotShifts.length === 0 ? (
                    <p className="explorer-muted">
                      No hotspot rank shifts since previous snapshot.
                    </p>
                  ) : (
                    <div className="explorer-list">
                      {delta.hotspotShifts.slice(0, 8).map((hs) => (
                        <div key={hs.path} className="explorer-row">
                          <span className="mono">{hs.path}</span>
                          <div className="explorer-controls">
                            <span
                              className={`explorer-badge mono ${hs.delta > 0 ? 'explorer-badge-warn' : 'explorer-badge-ok'}`}
                            >
                              {hs.beforeScore} -&gt; {hs.afterScore} ({formatDelta(hs.delta)})
                            </span>
                            <button
                              type="button"
                              className="explorer-loc-btn"
                              onClick={() =>
                                onOpenPack({
                                  title: hs.path,
                                  locs: [{ path: hs.path, startLine: 1, endLine: 80 }],
                                })
                              }
                            >
                              Inspect
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="explorer-card" aria-label="Contract Churn">
                  <h3 className="explorer-subhead">Contract Churn</h3>
                  {delta.contractsAdded.length === 0 && delta.contractsRemoved.length === 0 ? (
                    <p className="explorer-muted">No boundary contracts added or removed.</p>
                  ) : (
                    <div className="explorer-list">
                      {delta.contractsAdded.map((c) => (
                        <div key={`add-${c}`} className="explorer-row">
                          <span className="explorer-badge explorer-badge-ok">added</span>
                          <span className="mono">{c}</span>
                        </div>
                      ))}
                      {delta.contractsRemoved.map((c) => (
                        <div key={`rem-${c}`} className="explorer-row">
                          <span className="explorer-badge explorer-badge-danger">removed</span>
                          <span className="mono">{c}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

          {/* Snapshot History Table */}
          <section className="explorer-section" aria-label="Snapshot History">
            <h3 className="explorer-subhead">Recorded Snapshots ({data?.snapshots.length ?? 0})</h3>
            <div className="explorer-table-wrap">
              <table className="explorer-table" data-testid="drift-history-table">
                <thead>
                  <tr>
                    <th>Commit</th>
                    <th>Recorded</th>
                    <th>Files</th>
                    <th>Coupling</th>
                    <th>Cycles</th>
                    <th>Open Sites</th>
                    <th>Contracts</th>
                    <th>Inv. Fails</th>
                  </tr>
                </thead>
                <tbody>
                  {(data?.snapshots ?? []).map((snap) => (
                    <tr key={snap.id}>
                      <td className="mono">
                        <button
                          type="button"
                          className="explorer-loc-btn"
                          onClick={() => {
                            const topHotspot = snap.topHotspots[0];
                            if (topHotspot) {
                              onOpenPack({
                                title: `${topHotspot.path} (${snap.commit.slice(0, 8)})`,
                                locs: [{ path: topHotspot.path, startLine: 1, endLine: 80 }],
                              });
                            } else {
                              onAnnounce(
                                `Snapshot ${snap.commit.slice(0, 8)}: ${snap.filesCount} files, coupling ${snap.avgCoupling.toFixed(2)}, ${snap.cyclesCount} cycles`,
                              );
                            }
                          }}
                        >
                          {snap.commit.slice(0, 8)}
                        </button>
                      </td>
                      <td className="mono">{new Date(snap.recordedAt).toLocaleTimeString()}</td>
                      <td className="mono">{snap.filesCount}</td>
                      <td className="mono">{snap.avgCoupling.toFixed(2)}</td>
                      <td className="mono">{snap.cyclesCount}</td>
                      <td className="mono">
                        {snap.openSoundnessSites === null ? 'syntax' : snap.openSoundnessSites}
                      </td>
                      <td className="mono">{snap.contractCount}</td>
                      <td className="mono">{snap.invariantFailures}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {/* Closed-Loop Agent Session Structural Attribution */}
      <section
        className="explorer-section explorer-card"
        aria-label="Agent Session Structural Attribution"
        data-testid="drift-session-attributions"
      >
        {(() => {
          const allSessions = data?.sessionAttributions ?? [];
          const normalizedFilter = subsystemFilter ? subsystemFilter.replace(/\/+$/, '') : null;
          const filteredSessions = normalizedFilter
            ? allSessions.filter((sa) =>
                sa.changedFiles.some(
                  (fp) =>
                    fp === normalizedFilter ||
                    fp.startsWith(`${normalizedFilter}/`) ||
                    (normalizedFilter === '(root)' && !fp.includes('/')),
                ),
              )
            : allSessions;
          return (
            <>
              <div className="explorer-section-head" style={{ marginBottom: 8 }}>
                <div className="explorer-title-group">
                  <h3 className="explorer-subhead" style={{ margin: 0 }}>
                    Agent Session Attribution ({filteredSessions.length}
                    {normalizedFilter ? ` of ${allSessions.length}` : ''})
                  </h3>
                  {normalizedFilter && (
                    <span
                      className="explorer-badge explorer-badge-accent mono"
                      data-testid="drift-subsystem-filter-badge"
                    >
                      Subsystem: {normalizedFilter}
                    </span>
                  )}
                  {normalizedFilter && onClearSubsystemFilter && (
                    <button
                      type="button"
                      className="explorer-btn"
                      onClick={onClearSubsystemFilter}
                      data-testid="drift-clear-subsystem-filter-btn"
                    >
                      Clear Filter
                    </button>
                  )}
                </div>
                <span className="explorer-muted" style={{ fontSize: 12 }}>
                  Fused from local coding sessions, ChangeReview, and InvariantRegistry
                </span>
              </div>
              {filteredSessions.length === 0 ? (
                <p className="explorer-muted">
                  {normalizedFilter
                    ? `No recorded coding-agent sessions touched subsystem ${normalizedFilter}.`
                    : 'No recorded coding-agent sessions matched this repository yet.'}
                </p>
              ) : (
                <div className="explorer-list">
                  {filteredSessions.map((sa) => (
                    <div
                      key={sa.sessionId}
                      className="explorer-card"
                      style={{ padding: 10 }}
                      data-testid={`drift-session-card-${sa.sessionId}`}
                    >
                      <div className="explorer-row" style={{ marginBottom: 6 }}>
                        <div className="explorer-controls">
                          <a
                            href={`#/s/${encodeURIComponent(sa.sessionId)}`}
                            className="explorer-loc-btn"
                            style={{ textDecoration: 'none' }}
                          >
                            {sa.title || sa.sessionId}
                          </a>
                          <span className="provider-chip" data-provider={providerKey(sa.provider)}>
                            <Icon name={providerIcon(sa.provider)} />
                            <span>{providerLabel(sa.provider)}</span>
                          </span>
                          <span
                            className={`explorer-badge ${
                              sa.riskLevel === 'high'
                                ? 'explorer-badge-danger'
                                : sa.riskLevel === 'medium'
                                  ? 'explorer-badge-warn'
                                  : 'explorer-badge-ok'
                            }`}
                          >
                            Risk: {sa.riskLevel}
                          </span>
                          {sa.verificationStatus && (
                            <span
                              className={`explorer-badge mono ${
                                sa.verificationStatus === 'passed'
                                  ? 'explorer-badge-ok'
                                  : sa.verificationStatus === 'failed'
                                    ? 'explorer-badge-danger'
                                    : ''
                              }`}
                            >
                              Verify: {sa.verificationStatus}
                              {typeof sa.testsPassed === 'number' &&
                              typeof sa.testsFailed === 'number' &&
                              sa.testsPassed + sa.testsFailed > 0
                                ? ` (${sa.testsPassed} pass / ${sa.testsFailed} fail)`
                                : ''}
                            </span>
                          )}
                        </div>
                        <div className="explorer-controls">
                          {onHighlightSessionOnMap && sa.changedFiles.length > 0 && (
                            <button
                              type="button"
                              className="explorer-btn"
                              onClick={() =>
                                onHighlightSessionOnMap({
                                  sessionId: sa.sessionId,
                                  title: sa.title || sa.sessionId,
                                  changedFiles: sa.changedFiles,
                                })
                              }
                              data-testid="highlight-session-map-btn"
                            >
                              Highlight on Map
                            </button>
                          )}
                          <span className="explorer-muted mono" style={{ fontSize: 12 }}>
                            {sa.commit.slice(0, 8)} | {sa.changedFiles.length} file(s)
                          </span>
                        </div>
                      </div>
                      <div className="explorer-controls" style={{ flexWrap: 'wrap', gap: 6 }}>
                        <span
                          className={`explorer-badge mono ${sa.edgesDelta > 0 || sa.cyclesDelta > 0 ? 'explorer-badge-warn' : 'explorer-badge-ok'}`}
                        >
                          Coupling: {formatDelta(sa.couplingDelta, 2)} ({formatDelta(sa.edgesDelta)}{' '}
                          edges)
                        </span>
                        <span
                          className={`explorer-badge mono ${sa.soundnessRegressions > 0 ? 'explorer-badge-danger' : 'explorer-badge-ok'}`}
                        >
                          Soundness:{' '}
                          {sa.soundnessDelta === null
                            ? 'syntax'
                            : `${formatDelta(sa.soundnessDelta)} open (${sa.soundnessRegressions} reg)`}
                        </span>
                        <span
                          className={`explorer-badge mono ${sa.invariantViolations > 0 ? 'explorer-badge-danger' : 'explorer-badge-ok'}`}
                        >
                          Invariants: {sa.invariantViolations} fail
                        </span>
                        <span
                          className={`explorer-badge mono ${sa.contractDiffs > 0 ? 'explorer-badge-warn' : ''}`}
                        >
                          Contracts: {sa.contractDiffs} diff
                        </span>
                        {sa.dataflowFindings > 0 && (
                          <span className="explorer-badge mono explorer-badge-danger">
                            Dataflow: {sa.dataflowFindings}
                          </span>
                        )}
                      </div>
                      {sa.turnBadges.length > 0 && (
                        <div
                          className="explorer-list"
                          style={{
                            marginTop: 8,
                            paddingTop: 6,
                            borderTop: '1px solid var(--border)',
                          }}
                        >
                          {sa.turnBadges.slice(0, 5).map((tb) => (
                            <div key={`${sa.sessionId}-t${tb.turnIndex}`} className="explorer-row">
                              <span style={{ fontSize: 12 }}>
                                <strong className="mono">T{tb.turnIndex}</strong>: {tb.label}
                              </span>
                              <div className="explorer-controls" style={{ gap: 4 }}>
                                <span className="explorer-badge mono">
                                  {tb.touchedFiles.length} file(s)
                                </span>
                                <span className="explorer-badge mono">
                                  coupling {formatDelta(tb.couplingDelta)}
                                </span>
                                <span className="explorer-badge mono">
                                  inv {tb.invariantViolations}
                                </span>
                                <span className="explorer-badge mono">
                                  contracts {tb.contractDiffs}
                                </span>
                                {onHighlightSessionOnMap && tb.touchedFiles.length > 0 && (
                                  <button
                                    type="button"
                                    className="explorer-loc-btn"
                                    onClick={() =>
                                      onHighlightSessionOnMap({
                                        sessionId: sa.sessionId,
                                        title: sa.title || sa.sessionId,
                                        turnIndex: tb.turnIndex,
                                        changedFiles: tb.touchedFiles,
                                      })
                                    }
                                    data-testid="highlight-turn-map-btn"
                                  >
                                    Map Turn
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          );
        })()}
      </section>
    </div>
  );
}
