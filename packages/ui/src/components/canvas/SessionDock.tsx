import { type CSSProperties, type ReactNode, useEffect, useRef } from 'react';
import { keyboardIsIn, useKeyHint } from '../../lib/shortcuts.ts';
import { onTabListKey } from '../../lib/tabKeys.ts';
import { useReturnFocus, useTakeFocus } from '../../lib/useReturnFocus.ts';
import { Icon } from '../Icon.tsx';

export type PrimarySessionTab = 'brief' | 'system' | 'sequence' | 'verification';
/** The report below the toolbar, which the view tabs switch. */
export const SESSION_VIEW_ID = 'session-view';
export type DockSheetId = 'filter' | 'steer' | 'terms' | 'rewind' | null;

const VIEW_TABS: ReadonlyArray<{
  key: PrimarySessionTab;
  label: string;
  shortcut: string;
}> = [
  { key: 'brief', label: 'Brief', shortcut: '1' },
  { key: 'system', label: 'Overview', shortcut: '2' },
  { key: 'sequence', label: 'Steps', shortcut: '3' },
  { key: 'verification', label: 'Checks', shortcut: '4' },
];

/** What a view is called on the page. The Brief also stands for its older name in links. */
export const viewName = (key: string): string =>
  VIEW_TABS.find((tab) => tab.key === key)?.label ?? 'Brief';

/**
 * Quiet single-row view switcher placed in the left half of the 44px session topbar
 * (Superhuman Split Inbox / Linear style: plain text, active contrast shift, zero pill clutter).
 */
export function SessionViewTabs({
  activeTab,
  onSelectTab,
  attentionCount,
  attentionTone,
}: {
  activeTab: PrimarySessionTab;
  onSelectTab: (tab: PrimarySessionTab) => void;
  attentionCount: number;
  attentionTone?: 'bad' | 'warn';
}) {
  return (
    <div
      className="session-view-tabs"
      role="tablist"
      aria-label="Session views"
      data-testid="session-topbar-tabs"
      onKeyDown={onTabListKey}
    >
      {VIEW_TABS.map((tab) => {
        const active = activeTab === tab.key;
        const showAttention = tab.key === 'verification' && attentionCount > 0;
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            id={`session-view-tab-${tab.key}`}
            aria-selected={active}
            aria-controls={SESSION_VIEW_ID}
            tabIndex={active ? 0 : -1}
            className={`session-view-tab canvas-mode-btn ${active ? 'is-on' : ''}`}
            data-dock-view={tab.key}
            title={
              showAttention
                ? `${tab.label}, ${attentionCount} to review (${tab.shortcut})`
                : `${tab.label} (${tab.shortcut})`
            }
            onClick={() => onSelectTab(tab.key)}
          >
            <span>{tab.label}</span>
            {showAttention && (
              <span
                className={`session-view-tab-count mono num ${attentionTone ? `is-${attentionTone}` : ''}`}
              >
                {attentionCount}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Quiet topbar right triggers for the Command Palette (Cmd+K / /) and 1-tap Filter & Scope.
 */
export function SessionTopbarActions({
  onOpenCommandPalette,
  filterOpen,
  filterActive,
  onToggleFilter,
}: {
  onOpenCommandPalette: () => void;
  filterOpen: boolean;
  filterActive: boolean;
  onToggleFilter: () => void;
}) {
  const keyHint = useKeyHint();
  return (
    <>
      <button
        type="button"
        className="btn topbar-btn session-cmdk-btn"
        data-testid="session-cmdk-btn"
        title={keyHint('Commands and search, Cmd+K', '/')}
        onClick={onOpenCommandPalette}
      >
        <Icon name="search" />
        <kbd className="session-cmdk-trigger-kbd mono">⌘K</kbd>
        <span className="sr-only">Open command menu</span>
      </button>
      <button
        type="button"
        className={`btn topbar-btn btn-icon session-filter-trigger ${filterOpen || filterActive ? 'is-on' : ''}`}
        data-testid="view-algebra-toggle"
        aria-pressed={filterOpen || filterActive}
        title={keyHint('Filter and scope', 'F')}
        onClick={onToggleFilter}
      >
        <Icon name="filter" />
        {filterActive && !filterOpen && <span className="session-filter-dot" aria-hidden="true" />}
        <span className="sr-only">Filter and scope</span>
      </button>
    </>
  );
}

/**
 * Conditional flat docked bottom strip (Things 3 restraint).
 * Renders nothing at rest so the canvas stays 100% open. Appears flush at the bottom only when
 * a tool drawer (Filter, Steer, Personalize, Rewind) is open or a stateful mode is active.
 */
export function SessionDockedFooter({
  activeSheet,
  sheetTitle,
  sheetContent,
  onOpenSheet,
  onCloseSheet,
  activeFilterLabel,
  onClearFilter,
  hasActiveScope,
  onClearScope,
  steerCount,
  onClearSteer,
  scrubLabel,
  onLive,
  panelStyle,
}: {
  activeSheet: DockSheetId;
  sheetTitle?: string;
  sheetContent?: ReactNode;
  onOpenSheet: (sheet: DockSheetId) => void;
  onCloseSheet: () => void;
  activeFilterLabel?: string;
  onClearFilter: () => void;
  hasActiveScope: boolean;
  onClearScope: () => void;
  steerCount: number;
  onClearSteer: () => void;
  scrubLabel?: string;
  onLive?: () => void;
  /** The reader's own canvas colours, which the panel stands outside of. */
  panelStyle?: CSSProperties;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const panelOpen = Boolean(activeSheet && sheetContent);
  useReturnFocus(panelOpen, panelRef, activeSheet ?? undefined);
  useTakeFocus(panelOpen, panelRef, activeSheet ?? undefined);

  useEffect(() => {
    if (!activeSheet) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !keyboardIsIn('.studio-sheet')) {
        // Answered here, so what is open beside it stays open.
        e.preventDefault();
        onCloseSheet();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSheet, onCloseSheet]);

  if (activeSheet && sheetContent) {
    return (
      <section
        ref={panelRef}
        tabIndex={-1}
        className={`session-docked-panel is-sheet-${activeSheet}`}
        style={panelStyle}
        aria-label={sheetTitle ?? 'Session tools'}
        data-testid={`dock-tray-${activeSheet}`}
      >
        <div className="session-docked-panel-head">
          <span className="session-docked-panel-title">{sheetTitle ?? 'Session tools'}</span>
          <button
            type="button"
            className="session-docked-panel-close"
            onClick={onCloseSheet}
            aria-label={`Close ${sheetTitle ?? 'panel'}`}
            title="Close (Esc)"
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="session-docked-panel-body scroll-fade">{sheetContent}</div>
      </section>
    );
  }

  const hasStatus = Boolean(activeFilterLabel || hasActiveScope || steerCount > 0 || scrubLabel);
  if (!hasStatus) return null;

  return (
    <div
      className="session-docked-status"
      role="status"
      aria-label="Active session modes"
      data-testid="session-docked-status"
    >
      <div className="session-docked-status-items">
        {(activeFilterLabel || hasActiveScope) && (
          <span className="session-docked-status-chip">
            <Icon name="filter" />
            <span className="mono">
              {activeFilterLabel ? `Filter: ${activeFilterLabel}` : 'Scoped view'}
            </span>
            <button
              type="button"
              className="session-docked-link"
              onClick={() => onOpenSheet('filter')}
            >
              Edit
            </button>
            <button
              type="button"
              className="session-docked-link"
              onClick={() => {
                onClearFilter();
                onClearScope();
              }}
            >
              Clear
            </button>
          </span>
        )}
        {steerCount > 0 && (
          <span className="session-docked-status-chip">
            <Icon name="edit" />
            <span>
              {steerCount} planned {steerCount === 1 ? 'instruction' : 'instructions'}
            </span>
            <button
              type="button"
              className="session-docked-link"
              data-testid="steering-toggle"
              onClick={() => onOpenSheet('steer')}
            >
              Review
            </button>
            <button type="button" className="session-docked-link" onClick={onClearSteer}>
              Clear
            </button>
          </span>
        )}
        {scrubLabel && (
          <span className="session-docked-status-chip">
            <Icon name="history" />
            <span className="mono">{scrubLabel}</span>
            <button
              type="button"
              className="session-docked-link"
              onClick={() => onOpenSheet('rewind')}
            >
              Scrub
            </button>
            {onLive && (
              <button type="button" className="session-docked-live-btn" onClick={onLive}>
                Back to live
              </button>
            )}
          </span>
        )}
      </div>
    </div>
  );
}
