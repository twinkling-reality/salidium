/**
 * Cross-Repo ComparisonView Panel (Track 2 Section 3.2), with explicit TrustZone, ndaLock, and
 * readOnly provenance indicators.
 */
import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useState } from 'react';
import {
  type CatalogRepoDto,
  type CompareResponseDto,
  type ExplorerClient,
  type ExplorerRepoSummary,
  formatLocShort,
} from '../../api/explorerClient.ts';
import { zoneText } from './zoneChoice.tsx';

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
  const [lockHere, setNdaLock] = useState<boolean>(false);
  // The lock of the repository cannot be taken off for one comparison.
  const ndaLock = lockHere || activeRepo.ndaLock;
  const [comparison, setComparison] = useState<CompareResponseDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);

  const loadCatalog = useCallback(async () => {
    setError(null);
    try {
      const res = await client.listCatalogRepos({
        repoId: activeRepo.repoId,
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
  }, [client, activeRepo.repoId, allowPersonal, ndaLock, selectedRefId]);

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
            TrustZone: {zoneText(activeRepo)}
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
              disabled={activeRepo.ndaLock}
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
