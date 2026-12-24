import type { SemanticChange } from '@salidium/protocol';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { RefCallback } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { shortHome, timeOfDay } from '../lib/format.ts';
import { useScrollState } from '../lib/useScrollState.ts';
import { useAppStore } from '../store/appStore.ts';
import {
  FACET_LABEL,
  facetsForPreset,
  type HistoryPreset,
  historyEventLabel,
  KEY_FACETS,
  presetForFacets,
  sourceLabel,
} from './HistoryFilter.tsx';
import { Icon } from './Icon.tsx';

const KEY_SET = new Set(KEY_FACETS);

/**
 * Searchable, signal-first session activity timeline inside the Floating Studio Sheet.
 * Supports one-click time-travel scrubbing alongside the Brief and direct record inspection.
 */
export function HistoryRail({
  changes,
  scrubTs,
  focusSeq,
  onScrub,
  onLive,
  onRef,
}: {
  changes: SemanticChange[];
  scrubTs?: string;
  focusSeq?: number;
  onScrub: (ts: string, seq: number) => void;
  onLive: () => void;
  onRef: (eventId: string) => void;
}) {
  const kinds = useAppStore((s) => s.historyKinds);
  const setKinds = useAppStore((s) => s.setHistoryKinds);
  const parentRef = useRef<HTMLDivElement>(null);
  const fadeRef = useScrollState<HTMLDivElement>();
  const listRef = useCallback<RefCallback<HTMLDivElement>>(
    (el) => {
      parentRef.current = el;
      return fadeRef(el);
    },
    [fadeRef],
  );

  const [query, setQuery] = useState('');
  const [onlyNew, setOnlyNew] = useState(focusSeq !== undefined);
  const [presetMode, setPresetMode] = useState<'auto-key' | 'explicit'>('auto-key');

  useEffect(() => setOnlyNew(focusSeq !== undefined), [focusSeq]);
  const showingOnlyNew = onlyNew && focusSeq !== undefined;

  const keyCount = useMemo(() => changes.filter((c) => KEY_SET.has(c.facet)).length, [changes]);
  const editCount = useMemo(() => changes.filter((c) => c.facet === 'what').length, [changes]);
  const checkCount = useMemo(() => changes.filter((c) => c.facet === 'verified').length, [changes]);
  const warningCount = useMemo(() => changes.filter((c) => c.facet === 'review').length, [changes]);

  // Default to high-signal milestones when available so 800+ entry logs open calm and scannable.
  const activeFacets = useMemo(() => {
    if (presetMode === 'auto-key' && !showingOnlyNew && keyCount > 0) {
      return new Set(KEY_FACETS);
    }
    return new Set(kinds);
  }, [presetMode, showingOnlyNew, keyCount, kinds]);

  const activePreset: HistoryPreset =
    presetMode === 'auto-key' && !showingOnlyNew && keyCount > 0 ? 'key' : presetForFacets(kinds);

  const selectPreset = (next: Exclude<HistoryPreset, 'custom'>) => {
    setPresetMode('explicit');
    setKinds(facetsForPreset(next));
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return changes.filter((c) => {
      if (!activeFacets.has(c.facet)) return false;
      if (showingOnlyNew && c.seq <= (focusSeq as number)) return false;
      if (
        q &&
        !c.summary.toLowerCase().includes(q) &&
        !historyEventLabel(c).toLowerCase().includes(q) &&
        !FACET_LABEL[c.facet].toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [changes, activeFacets, showingOnlyNew, focusSeq, query]);

  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 56,
    overscan: 12,
    useFlushSync: false,
    anchorTo: 'end',
    followOnAppend: true,
  });

  const [followTail, setFollowTail] = useState(true);
  const totalSize = virtualizer.getTotalSize();
  useEffect(() => {
    if (followTail && scrubTs === undefined && !query && filtered.length > 0 && totalSize > 0) {
      virtualizer.scrollToIndex(filtered.length - 1, { align: 'end' });
    }
  }, [filtered.length, followTail, scrubTs, query, virtualizer, totalSize]);

  return (
    <div className="hist-sheet">
      <div className="hist-sheet-controls">
        <div className="sheet-search-wrap">
          <Icon name="search" />
          <input
            type="search"
            className="sheet-search-input"
            placeholder="Filter activity..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Filter session activity"
          />
          {query && (
            <button
              type="button"
              className="sheet-search-clear"
              onClick={() => setQuery('')}
              aria-label="Clear search"
            >
              <Icon name="close" />
            </button>
          )}
        </div>

        <div className="hist-pills">
          {keyCount > 0 && (
            <button
              type="button"
              className={`hist-pill ${activePreset === 'key' ? 'is-on' : ''}`}
              aria-pressed={activePreset === 'key'}
              onClick={() => selectPreset('key')}
            >
              <span>Key</span>
              <span className="num">{keyCount}</span>
            </button>
          )}
          <button
            type="button"
            className={`hist-pill ${activePreset === 'all' ? 'is-on' : ''}`}
            aria-pressed={activePreset === 'all'}
            onClick={() => selectPreset('all')}
          >
            <span>All</span>
            <span className="num">{changes.length}</span>
          </button>
          {editCount > 0 && (
            <button
              type="button"
              className={`hist-pill ${activePreset === 'edits' ? 'is-on' : ''}`}
              aria-pressed={activePreset === 'edits'}
              onClick={() => selectPreset('edits')}
            >
              <span>Actions</span>
              <span className="num">{editCount}</span>
            </button>
          )}
          {checkCount > 0 && (
            <button
              type="button"
              className={`hist-pill ${activePreset === 'checks' ? 'is-on' : ''}`}
              aria-pressed={activePreset === 'checks'}
              onClick={() => selectPreset('checks')}
            >
              <span>Checks</span>
              <span className="num">{checkCount}</span>
            </button>
          )}
          {warningCount > 0 && (
            <button
              type="button"
              className={`hist-pill ${activePreset === 'warnings' ? 'is-on' : ''}`}
              aria-pressed={activePreset === 'warnings'}
              onClick={() => selectPreset('warnings')}
            >
              <span>Warnings</span>
              <span className="num">{warningCount}</span>
            </button>
          )}
        </div>

        {(scrubTs !== undefined || showingOnlyNew) && (
          <div className="hist-banner" role="status">
            {scrubTs !== undefined ? (
              <>
                <span className="hist-banner-copy">
                  Viewing session at <strong className="mono">{timeOfDay(scrubTs)}</strong>
                </span>
                <button type="button" className="hist-banner-btn" onClick={onLive}>
                  Back to live
                </button>
              </>
            ) : (
              <>
                <span className="hist-banner-copy">Showing changes since you last looked</span>
                <button type="button" className="hist-banner-btn" onClick={() => setOnlyNew(false)}>
                  Show all
                </button>
              </>
            )}
          </div>
        )}
      </div>

      <div
        className="hist-timeline scroll-fade"
        ref={listRef}
        onScroll={() => {
          const el = parentRef.current;
          if (!el) return;
          setFollowTail(el.scrollTop + el.clientHeight >= el.scrollHeight - 40);
        }}
      >
        {filtered.length === 0 ? (
          <div className="sheet-empty-block">
            <p className="sheet-empty">
              {query ? `No activity matches "${query}".` : 'No activity recorded for this filter.'}
            </p>
            {(query || activePreset !== 'all') && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setQuery('');
                  selectPreset('all');
                }}
              >
                Show all activity
              </button>
            )}
          </div>
        ) : (
          // biome-ignore lint/a11y/useSemanticElements: only the rows on the screen exist, each placed by script, and a list style would have to be taken off every one.
          <div
            role="list"
            aria-label="Session activity"
            style={{ height: totalSize, position: 'relative' }}
          >
            {virtualizer.getVirtualItems().map((vi) => {
              const c = filtered[vi.index];
              if (!c) return null;
              const isScrub = scrubTs !== undefined && c.ts === scrubTs;
              const isFuture = scrubTs !== undefined && c.ts > scrubTs;
              const ep = sourceLabel(c);
              const event = `${timeOfDay(c.ts)}, ${shortHome(c.summary)}`;
              return (
                // biome-ignore lint/a11y/useSemanticElements: see above
                <div
                  role="listitem"
                  aria-setsize={filtered.length}
                  aria-posinset={vi.index + 1}
                  key={`${c.seq}:${c.ordinal}`}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  className={`hist-node facet-${c.facet} ${isScrub ? 'is-scrub' : ''} ${isFuture ? 'is-future' : ''}`}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <span className="hist-spine" aria-hidden="true">
                    <span className="hist-node-dot" />
                  </span>
                  <div className="hist-card">
                    <div className="hist-card-top">
                      <span className="hist-kind-pill">{historyEventLabel(c)}</span>
                      {ep && (
                        <span className="hist-epistemic" title={ep.title}>
                          {ep.label}
                        </span>
                      )}
                      <span className="hist-top-right">
                        <span className="hist-time mono">{timeOfDay(c.ts)}</span>
                        <span className="hist-card-acts">
                          <button
                            type="button"
                            className="hist-act-btn"
                            onClick={() => onScrub(c.ts, c.seq)}
                            aria-label={`${isScrub ? 'Viewing' : 'Moment'} ${event}`}
                            title="Show the session as it stood at this moment"
                          >
                            <Icon name="history" />
                            <span>{isScrub ? 'Viewing' : 'Moment'}</span>
                          </button>
                          {c.refs[0] && (
                            <button
                              type="button"
                              className="hist-act-btn"
                              onClick={() => onRef(c.refs[0] ?? '')}
                              aria-label={`Record ${event}`}
                              title="Open the source record behind this event"
                            >
                              <Icon name="record" />
                              <span>Record</span>
                            </button>
                          )}
                        </span>
                      </span>
                    </div>
                    <p className="hist-summary">{shortHome(c.summary)}</p>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
