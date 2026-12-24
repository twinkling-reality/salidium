import type { SemanticChange } from '@salidium/protocol';
import { useVirtualizer } from '@tanstack/react-virtual';
import { type RefCallback, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { shortHome, timeOfDay } from '../lib/format.ts';
import { modalIsOpen } from '../lib/shortcuts.ts';
import { useTakeFocus } from '../lib/useReturnFocus.ts';
import { useScrollState } from '../lib/useScrollState.ts';
import { useAppStore } from '../store/appStore.ts';
import { SESSION_VIEW_ID } from './canvas/SessionDock.tsx';
import {
  FACET_LABEL,
  facetsForPreset,
  HistoryFilter,
  type HistoryPreset,
  historyEventLabel,
  KEY_FACETS,
  presetForFacets,
  sourceLabel,
} from './HistoryFilter.tsx';
import { historyAriaRowCount, historyAriaRowIndex } from './historyAria.ts';
import { Icon } from './Icon.tsx';

const KEY_SET = new Set(KEY_FACETS);

/**
 * Full-width searchable activity explorer for deep session auditing and time-travel scrubbing.
 */
export function HistoryTable({
  changes,
  scrubTs,
  onScrub,
  onLive,
  onRef,
  onClose,
}: {
  changes: SemanticChange[];
  scrubTs?: string;
  onScrub: (ts: string, seq: number) => void;
  onLive: () => void;
  onRef: (eventId: string) => void;
  /** Back to the report. */
  onClose: () => void;
}) {
  const kinds = useAppStore((s) => s.historyKinds);
  const setKinds = useAppStore((s) => s.setHistoryKinds);
  const setHistoryMode = useAppStore((s) => s.setHistoryMode);
  const parentRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // The sheet it was expanded from has gone, and its Expand button with it.
  useTakeFocus(true, titleRef);
  const fadeRef = useScrollState<HTMLDivElement>();
  const scrollRef = useCallback<RefCallback<HTMLDivElement>>(
    (el) => {
      parentRef.current = el;
      return fadeRef(el);
    },
    [fadeRef],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // A sheet above this page closes first, and a search is emptied first.
      const { settingsOpen, rawOpen, panel } = useAppStore.getState();
      if (settingsOpen || rawOpen || panel || modalIsOpen()) return;
      if (e.target instanceof HTMLInputElement && e.target.value) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const [query, setQuery] = useState('');
  const on = useMemo(() => new Set(kinds), [kinds]);
  const activePreset = presetForFacets(kinds);

  const keyCount = useMemo(() => changes.filter((c) => KEY_SET.has(c.facet)).length, [changes]);
  const editCount = useMemo(() => changes.filter((c) => c.facet === 'what').length, [changes]);
  const checkCount = useMemo(() => changes.filter((c) => c.facet === 'verified').length, [changes]);
  const warningCount = useMemo(() => changes.filter((c) => c.facet === 'review').length, [changes]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return changes.filter((c) => {
      if (!on.has(c.facet)) return false;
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
  }, [changes, on, query]);

  const selectPreset = (next: Exclude<HistoryPreset, 'custom'>) => {
    setKinds(facetsForPreset(next));
  };

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 46,
    overscan: 16,
    useFlushSync: false,
  });

  return (
    <div className="htab" id={SESSION_VIEW_ID}>
      <header className="htab-head">
        <div className="htab-head-left">
          <h1 className="htab-title" ref={titleRef} tabIndex={-1}>
            Session activity{' '}
            <span className="num">
              {rows.length === changes.length
                ? rows.length.toLocaleString()
                : `${rows.length.toLocaleString()} of ${changes.length.toLocaleString()}`}
            </span>
          </h1>
        </div>
        <div className="htab-tools">
          <div className="sheet-search-wrap htab-search">
            <Icon name="search" />
            <input
              type="search"
              className="sheet-search-input"
              placeholder="Search activity..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search session activity"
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
          <HistoryFilter />
          {scrubTs !== undefined && (
            <button type="button" className="btn btn-accent" onClick={onLive}>
              <Icon name="latest" />
              <span>Back to live</span>
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => setHistoryMode('rail')}
            title="Return to floating side sheet"
          >
            <Icon name="panel" />
            <span>Side sheet</span>
          </button>
        </div>
      </header>

      <div className="htab-bar">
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
        {scrubTs !== undefined && (
          <span className="htab-scrub-pill mono">Viewing {timeOfDay(scrubTs)}</span>
        )}
      </div>

      {/* biome-ignore-start lint/a11y/useSemanticElements: virtualized table uses explicit ARIA table roles */}
      {/* biome-ignore-start lint/a11y/useFocusableInteractive: cells are static; controls inside take focus */}
      <div
        className="htab-grid"
        role="table"
        aria-label="Session activity"
        aria-rowcount={historyAriaRowCount(rows.length)}
      >
        <div className="htab-row is-head" role="row" aria-rowindex={1}>
          <span role="columnheader">Time</span>
          <span role="columnheader">Event</span>
          <span role="columnheader">Summary</span>
          <span role="columnheader">Source</span>
          <span role="columnheader">
            <span className="sr-only">Actions</span>
          </span>
        </div>
        <div className="htab-scroll scroll-fade" ref={scrollRef}>
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vi) => {
              const c = rows[vi.index];
              if (!c) return null;
              const isScrub = scrubTs !== undefined && c.ts === scrubTs;
              const isFuture = scrubTs !== undefined && c.ts > scrubTs;
              const ep = sourceLabel(c);
              return (
                <div
                  key={`${c.seq}:${c.ordinal}`}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  role="row"
                  aria-rowindex={historyAriaRowIndex(vi.index)}
                  className={`htab-row facet-${c.facet} ${isScrub ? 'is-scrub' : ''} ${isFuture ? 'is-future' : ''}`}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <span role="cell">
                    <button
                      type="button"
                      className="htab-when mono"
                      onClick={() => onScrub(c.ts, c.seq)}
                      title="View session at this moment"
                    >
                      {timeOfDay(c.ts)}
                    </button>
                  </span>
                  <span role="cell" className="htab-kind">
                    <span className="hist-dot" aria-hidden="true" />
                    <span>{historyEventLabel(c)}</span>
                  </span>
                  <span role="cell" className="htab-text">
                    {shortHome(c.summary)}
                  </span>
                  <span role="cell" className="htab-prov" title={ep?.title}>
                    {ep?.label ?? ''}
                  </span>
                  <span role="cell" className="htab-acts">
                    {c.refs[0] && (
                      <button
                        type="button"
                        className="htab-record-btn"
                        onClick={() => onRef(c.refs[0] ?? '')}
                        aria-label={`Record ${timeOfDay(c.ts)}, ${shortHome(c.summary)}`}
                        title="Open source record"
                      >
                        <Icon name="record" />
                        <span>Record</span>
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {/* biome-ignore-end lint/a11y/useFocusableInteractive: see above */}
      {/* biome-ignore-end lint/a11y/useSemanticElements: see above */}
      {rows.length === 0 && (
        <p className="sheet-empty">
          {query ? `No activity matches "${query}".` : 'No activity recorded yet.'}
        </p>
      )}
    </div>
  );
}
