/**
 * Instant keyboard-first Jump Palette (`Cmd+K` / `/`) backed by `/api/explorer/search`.
 *
 * Implements WAI-ARIA dialog + combobox + listbox navigation with zero raw host paths,
 * sub-15 ms server search latency reporting, and category filters across subsystems,
 * symbols, files, contracts, and diagnostics.
 */
import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  ExplorerClient,
  ExplorerSearchHitDto,
  ExplorerSearchKind,
} from '../../api/explorerClient.ts';

export interface JumpPaletteModalProps {
  open: boolean;
  client: ExplorerClient;
  repoId: string;
  onClose: () => void;
  onSelectHit: (hit: ExplorerSearchHitDto) => void;
}

const KIND_FILTERS: readonly { id: 'all' | ExplorerSearchKind; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'subsystem', label: 'Subsystems' },
  { id: 'symbol', label: 'Symbols' },
  { id: 'file', label: 'Files' },
  { id: 'contract', label: 'Contracts' },
  { id: 'diagnostic', label: 'Diagnostics' },
];

export function JumpPaletteModal({
  open,
  client,
  repoId,
  onClose,
  onSelectHit,
}: JumpPaletteModalProps) {
  const listboxId = useId();
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState<string>('');
  const [kindFilter, setKindFilter] = useState<'all' | ExplorerSearchKind>('all');
  const [hits, setHits] = useState<ExplorerSearchHitDto[]>([]);
  const [totalIndexed, setTotalIndexed] = useState<number>(0);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const runSearch = useCallback(
    async (q: string, kind: 'all' | ExplorerSearchKind) => {
      if (!repoId) return;
      setLoading(true);
      setError(null);
      try {
        const res = await client.search({
          repoId,
          query: q,
          ...(kind !== 'all' ? { kinds: [kind] } : {}),
          limit: 24,
        });
        setHits(res.hits);
        setTotalIndexed(res.totalIndexed);
        setElapsedMs(res.elapsedMs);
        setActiveIdx(0);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Search failed.');
      } finally {
        setLoading(false);
      }
    },
    [client, repoId],
  );

  useEffect(() => {
    if (!open) {
      setQuery('');
      setKindFilter('all');
      setActiveIdx(0);
      setError(null);
      return;
    }
    queueMicrotask(() => inputRef.current?.focus());
    void runSearch('', 'all');
  }, [open, runSearch]);

  useEffect(() => {
    if (!open) return;
    const handle = setTimeout(() => {
      void runSearch(query, kindFilter);
    }, 35);
    return () => clearTimeout(handle);
  }, [open, query, kindFilter, runSearch]);

  if (!open) return null;

  const activeHit = hits[activeIdx] ?? null;

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (hits.length > 0) setActiveIdx((i) => (i + 1) % hits.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (hits.length > 0) setActiveIdx((i) => (i - 1 + hits.length) % hits.length);
      return;
    }
    if (e.key === 'Enter' && activeHit) {
      e.preventDefault();
      onSelectHit(activeHit);
      onClose();
    }
  };

  return (
    <div className="explorer-palette-backdrop">
      <button
        type="button"
        className="explorer-palette-backdrop-dismiss"
        aria-label="Close Jump Palette backdrop"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        className="explorer-palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
        data-testid="jump-palette-modal"
      >
        <div className="explorer-palette-head">
          <h2 id={titleId} className="explorer-subhead" style={{ margin: 0 }}>
            Jump Palette
          </h2>
          <div className="explorer-controls">
            {elapsedMs !== null && (
              <span className="explorer-badge mono" data-testid="jump-palette-latency">
                {elapsedMs.toFixed(1)} ms | {totalIndexed.toLocaleString()} indexed
              </span>
            )}
            <button
              type="button"
              className="explorer-btn"
              onClick={onClose}
              aria-label="Close Jump Palette"
              data-testid="jump-palette-close"
            >
              Esc
            </button>
          </div>
        </div>

        <div className="explorer-palette-input-row">
          <label className="sr-only" htmlFor={`${listboxId}-input`}>
            Search subsystems, symbols, files, contracts, and diagnostics
          </label>
          <input
            ref={inputRef}
            id={`${listboxId}-input`}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeHit ? `${listboxId}-opt-${activeIdx}` : undefined}
            aria-autocomplete="list"
            className="explorer-input explorer-palette-input"
            placeholder="Jump to subsystem, symbol, file, contract, or diagnostic..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            data-testid="jump-palette-input"
          />
        </div>

        <fieldset className="explorer-palette-filters" aria-label="Filter jump results">
          {KIND_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`explorer-pill ${kindFilter === f.id ? 'is-active' : ''}`}
              aria-pressed={kindFilter === f.id}
              onClick={() => setKindFilter(f.id)}
              data-testid={`jump-filter-${f.id}`}
            >
              {f.label}
            </button>
          ))}
        </fieldset>

        {error && (
          <div className="explorer-alert" role="alert" style={{ margin: '8px 12px' }}>
            {error}
          </div>
        )}

        <div
          id={listboxId}
          role="listbox"
          aria-label="Jump search results"
          className="explorer-palette-list"
          data-testid="jump-palette-results"
        >
          {hits.map((hit, idx) => {
            const selected = idx === activeIdx;
            return (
              <div
                key={hit.id}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                className={`explorer-palette-item ${selected ? 'is-selected' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  onSelectHit(hit);
                  onClose();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectHit(hit);
                    onClose();
                  }
                }}
                data-testid="jump-palette-item"
                data-hit-kind={hit.kind}
              >
                <div className="explorer-palette-item-main">
                  <span className="explorer-badge mono">{hit.kind}</span>
                  <strong className="mono">{hit.label}</strong>
                </div>
                <span className="explorer-muted mono" style={{ fontSize: 12 }}>
                  {hit.subtitle}
                </span>
              </div>
            );
          })}
        </div>
        {loading && hits.length === 0 && (
          <div className="explorer-palette-empty" role="status">
            Searching index...
          </div>
        )}
        {!loading && hits.length === 0 && (
          <div className="explorer-palette-empty" role="status">
            No matching subsystems, symbols, files, contracts, or diagnostics.
          </div>
        )}
      </div>
    </div>
  );
}
