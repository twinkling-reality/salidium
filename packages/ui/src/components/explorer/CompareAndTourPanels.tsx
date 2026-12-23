/**
 * Cross-Repo ComparisonView Panel (Track 2 Section 3.2) and Commit-Pinned GuidedTourView
 * Panel (Track 2 Section 3.3), both enforcing explicit TrustZone, ndaLock, and readOnly
 * provenance indicators.
 */
import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useState } from 'react';
import {
  type CatalogRepoDto,
  type CompareResponseDto,
  type CuratedOssDto,
  type ExplorerClient,
  type ExplorerRepoSummary,
  formatLocShort,
  type TourResponseDto,
} from '../../api/explorerClient.ts';

export interface ComparePanelProps {
  client: ExplorerClient;
  activeRepo: ExplorerRepoSummary;
  onOpenPack: (opts: { title: string; locs?: Loc[] }) => void;
  onAnnounce: (msg: string) => void;
}

export function ComparePanel({ client, activeRepo, onOpenPack, onAnnounce }: ComparePanelProps) {
  const [catalogRepos, setCatalogRepos] = useState<CatalogRepoDto[]>([]);
  const [selectedRefId, setSelectedRefId] = useState<string>('');
  const [topic, setTopic] = useState<string>('');
  const [allowPersonal, setAllowPersonal] = useState<boolean>(activeRepo.allowPersonalRecall);
  const [ndaLock, setNdaLock] = useState<boolean>(activeRepo.ndaLock);
  const [comparison, setComparison] = useState<CompareResponseDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);

  const loadCatalog = useCallback(async () => {
    setError(null);
    try {
      const res = await client.listCatalogRepos({
        trustZone: activeRepo.trustZone,
        allowPersonal,
        ndaLock,
      });
      setCatalogRepos(res.repos);
      if (res.repos.length > 0 && !res.repos.some((r) => r.catalogId === selectedRefId)) {
        setSelectedRefId(res.repos[0]?.catalogId ?? '');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to list catalog repositories.');
    }
  }, [client, activeRepo.trustZone, allowPersonal, ndaLock, selectedRefId]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const handleCompare = async () => {
    if (!selectedRefId) return;
    setLoading(true);
    setError(null);
    setComparison(null);
    try {
      const res = await client.compareRepos({
        repoId: activeRepo.repoId,
        referenceCatalogId: selectedRefId,
        ...(topic.trim() ? { topic: topic.trim() } : {}),
        trustZone: activeRepo.trustZone,
        allowPersonal,
        ndaLock,
      });
      setComparison(res);
      onAnnounce(`Compared ${res.active.displayName} against ${res.reference.displayName}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Comparison refused by TrustZone policy.';
      setError(msg);
      onAnnounce(msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div data-testid="explorer-compare-panel">
      <div className="explorer-section-head">
        <div className="explorer-title-group">
          <h2 className="explorer-section-title">Cross-Repository Comparison</h2>
          <span className="explorer-badge mono" data-testid="compare-trust-zone-badge">
            TrustZone: {activeRepo.trustZone}
          </span>
          {ndaLock && (
            <span className="explorer-badge explorer-badge-danger" data-testid="compare-nda-badge">
              NDA Lock Active
            </span>
          )}
        </div>
      </div>

      <div className="explorer-card explorer-section">
        <div className="explorer-controls">
          <label className="explorer-label">
            Reference Repo
            <select
              className="explorer-select"
              value={selectedRefId}
              onChange={(e) => setSelectedRefId(e.target.value)}
              data-testid="compare-ref-select"
            >
              {catalogRepos.length === 0 ? (
                <option value="">No catalog repos visible under policy</option>
              ) : (
                catalogRepos.map((r) => (
                  <option key={r.catalogId} value={r.catalogId}>
                    {r.displayName} [{r.trustZone}]
                  </option>
                ))
              )}
            </select>
          </label>
          <label className="explorer-label">
            Topic
            <input
              type="text"
              className="explorer-input"
              value={topic}
              placeholder="architecture, routing, storage"
              onChange={(e) => setTopic(e.target.value)}
            />
          </label>
          <label className="explorer-label">
            <input
              type="checkbox"
              checked={allowPersonal}
              onChange={(e) => setAllowPersonal(e.target.checked)}
            />
            Allow personal zone
          </label>
          <label className="explorer-label">
            <input
              type="checkbox"
              checked={ndaLock}
              onChange={(e) => setNdaLock(e.target.checked)}
              data-testid="compare-nda-toggle"
            />
            NDA lock
          </label>
          <button
            type="button"
            className="explorer-btn explorer-btn-primary"
            disabled={loading || !selectedRefId}
            onClick={() => void handleCompare()}
            data-testid="compare-run-btn"
          >
            {loading ? 'Comparing...' : 'Compare'}
          </button>
        </div>
      </div>

      {error && (
        <div className="explorer-alert" role="alert" data-testid="compare-error-banner">
          {error}
        </div>
      )}

      {comparison && (
        <section className="explorer-section" aria-label="Verified Comparison Entries">
          <div
            className="explorer-provenance-row"
            style={{
              marginBottom: 12,
              padding: '8px 12px',
              border: '1px solid var(--border)',
              borderRadius: 6,
            }}
          >
            <span className="explorer-badge">Active: {comparison.view.activeLabel}</span>
            <span className="explorer-badge explorer-badge-accent">
              Reference: {comparison.view.referenceLabel}
            </span>
            <span className="explorer-badge mono">
              Ref TrustZone: {comparison.reference.trustZone}
            </span>
            <span className="explorer-badge explorer-badge-ok">Read-Only Ephemeral Mount</span>
          </div>

          <div className="explorer-list" data-testid="comparison-entries">
            {comparison.view.entries.map((entry) => (
              <div
                key={`${entry.topic}-${entry.active.loc.path}-${entry.reference.loc.path}`}
                className="explorer-card"
              >
                <h3 className="explorer-subhead">{entry.topic}</h3>
                <div className="explorer-split">
                  <div>
                    <div className="explorer-muted" style={{ fontWeight: 600 }}>
                      {comparison.view.activeLabel} (Active)
                    </div>
                    <p style={{ margin: '4px 0 8px' }}>{entry.active.summary}</p>
                    <button
                      type="button"
                      className="explorer-loc-btn"
                      onClick={() =>
                        onOpenPack({
                          title: `${comparison.view.activeLabel}: ${entry.topic}`,
                          locs: [entry.active.loc],
                        })
                      }
                    >
                      {formatLocShort(entry.active.loc)}
                    </button>
                  </div>
                  <div>
                    <div className="explorer-muted" style={{ fontWeight: 600 }}>
                      {comparison.view.referenceLabel} (Reference, Read-Only)
                    </div>
                    <p style={{ margin: '4px 0 8px' }}>{entry.reference.summary}</p>
                    <span className="explorer-badge mono">
                      {formatLocShort(entry.reference.loc)}
                    </span>
                  </div>
                </div>
                <p className="explorer-muted" style={{ margin: '10px 0 0' }}>
                  <strong>Tradeoff:</strong> {entry.tradeoff}
                </p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export interface TourPanelProps {
  client: ExplorerClient;
  activeRepo: ExplorerRepoSummary;
  onOpenPack: (opts: { title: string; locs?: Loc[] }) => void;
  onAnnounce: (msg: string) => void;
}

export function TourPanel({ client, activeRepo, onOpenPack, onAnnounce }: TourPanelProps) {
  const [curated, setCurated] = useState<CuratedOssDto[]>([]);
  const [selectedCurated, setSelectedCurated] = useState<string>('');
  const [customUrl, setCustomUrl] = useState<string>('');
  const [tour, setTour] = useState<TourResponseDto | null>(null);
  const [stepIdx, setStepIdx] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void client
      .listCuratedOss()
      .then((res) => {
        setCurated(res.curated);
        if (res.curated[0]) setSelectedCurated(res.curated[0].id);
      })
      .catch(() => {
        // Optional curated list
      });
  }, [client]);

  const loadLocalTour = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.buildTour({ repoId: activeRepo.repoId, maxSteps: 8 });
      setTour(res);
      setStepIdx(0);
      onAnnounce(`Loaded ${res.view.steps.length}-step guided tour for ${res.displayName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to build GuidedTour.');
    } finally {
      setLoading(false);
    }
  }, [client, activeRepo.repoId, onAnnounce]);

  useEffect(() => {
    void loadLocalTour();
  }, [loadLocalTour]);

  const loadRemoteTour = async (opts: { curatedId?: string; url?: string }) => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.buildTour({ ...opts, maxSteps: 8 });
      setTour(res);
      setStepIdx(0);
      onAnnounce(`Loaded sandboxed OSS tour for ${res.displayName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Remote tour failed.');
    } finally {
      setLoading(false);
    }
  };

  const steps = tour?.view.steps ?? [];
  const activeStep = steps[stepIdx];

  return (
    <div data-testid="explorer-tour-panel">
      <div className="explorer-section-head">
        <div className="explorer-title-group">
          <h2 className="explorer-section-title">Commit-Pinned Guided Tour</h2>
          {tour && (
            <>
              <span className="explorer-badge explorer-badge-ok" data-testid="tour-readonly-badge">
                Read-Only Snapshot
              </span>
              <span className="explorer-badge mono" data-testid="tour-trustzone-badge">
                TrustZone: {tour.trustZone}
              </span>
              <span className="explorer-badge mono" data-testid="tour-commit-badge">
                Commit: {tour.commit.slice(0, 8)}
              </span>
            </>
          )}
        </div>
        <div className="explorer-controls">
          <button
            type="button"
            className="explorer-btn"
            onClick={() => void loadLocalTour()}
            disabled={loading}
          >
            Tour Active Repo
          </button>
        </div>
      </div>

      {/* Sandboxed Remote OSS Controls */}
      <div className="explorer-card explorer-section">
        <div className="explorer-controls">
          <label className="explorer-label">
            Curated OSS
            <select
              className="explorer-select"
              value={selectedCurated}
              onChange={(e) => setSelectedCurated(e.target.value)}
            >
              {curated.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.language})
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="explorer-btn"
            disabled={loading || !selectedCurated}
            onClick={() => void loadRemoteTour({ curatedId: selectedCurated })}
          >
            Fetch Curated OSS
          </button>
          <label className="explorer-label">
            HTTPS Repo URL
            <input
              type="url"
              className="explorer-input"
              value={customUrl}
              placeholder="https://github.com/owner/repo"
              onChange={(e) => setCustomUrl(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="explorer-btn"
            disabled={loading || !customUrl.trim()}
            onClick={() => void loadRemoteTour({ url: customUrl.trim() })}
          >
            Fetch HTTPS
          </button>
        </div>
      </div>

      {error && (
        <div className="explorer-alert" role="alert">
          {error}
        </div>
      )}

      {loading && !tour && <p className="explorer-muted">Building commit-pinned GuidedTour...</p>}

      {tour && steps.length > 0 && activeStep && (
        <div className="explorer-tour-layout">
          <nav className="explorer-list" aria-label="Guided Tour Steps">
            {steps.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className={`explorer-card explorer-card-btn ${idx === stepIdx ? 'is-selected' : ''}`}
                onClick={() => setStepIdx(idx)}
                data-testid={`tour-step-btn-${idx}`}
              >
                <span className="mono explorer-muted">
                  Step {String(idx + 1).padStart(2, '0')} | {s.role ?? 'module'}
                </span>
                <span className="explorer-card-title">{s.title}</span>
              </button>
            ))}
          </nav>

          <div className="explorer-card" data-testid="tour-active-step">
            <div className="explorer-section-head">
              <h3 className="explorer-subhead" style={{ marginBottom: 0 }}>
                {String(stepIdx + 1).padStart(2, '0')}. {activeStep.title}
              </h3>
              <div className="explorer-controls">
                <button
                  type="button"
                  className="explorer-btn"
                  disabled={stepIdx === 0}
                  onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
                  data-testid="tour-prev-btn"
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="explorer-btn explorer-btn-primary"
                  disabled={stepIdx >= steps.length - 1}
                  onClick={() => setStepIdx((i) => Math.min(steps.length - 1, i + 1))}
                  data-testid="tour-next-btn"
                >
                  Next
                </button>
              </div>
            </div>
            <p style={{ marginTop: 0 }}>{activeStep.summary}</p>
            <div className="explorer-controls">
              <button
                type="button"
                className="explorer-loc-btn"
                onClick={() =>
                  onOpenPack({
                    title: activeStep.title,
                    locs: [activeStep.loc, ...(activeStep.evidenceRefs ?? [])].slice(0, 4),
                  })
                }
                data-testid="tour-open-slice-btn"
              >
                Open Slice: {formatLocShort(activeStep.loc)}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
