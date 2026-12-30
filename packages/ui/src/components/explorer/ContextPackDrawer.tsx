/**
 * Flush-Docked Right Code Slice Sheet (`context.pack`).
 *
 * Opens ONLY when inspecting verified code slices (Figma UI3 re-docking rule).
 * Recessed high-contrast code well with token budget telemetry and zero repeated lines.
 */
import type { Loc } from '@salidium/views';
import { type ContextPackDto, formatLocShort } from '../../api/explorerClient.ts';
import { Icon } from '../Icon.tsx';

export interface ContextPackDrawerProps {
  pack: ContextPackDto | null;
  loading: boolean;
  title: string;
  backLabel?: string | null;
  onPackMore: () => void;
  onClose: () => void;
  onCopy: () => void;
  copied: boolean;
  /** What an edit did to the code on show. */
  changed?: string | null;
  onSelectLoc?: (loc: Loc) => void;
}

export function ContextPackDrawer({
  pack,
  loading,
  title,
  backLabel = null,
  onPackMore,
  onClose,
  onCopy,
  copied,
  changed = null,
  onSelectLoc,
}: ContextPackDrawerProps) {
  return (
    <aside className="ex-pack-sheet" aria-label="Code slice" data-testid="explorer-pack-drawer">
      <div className="ex-pack-head">
        <div className="ex-pack-title-wrap">
          {backLabel && (
            <button type="button" className="ex-drawer-back" onClick={onClose}>
              <span aria-hidden="true">←</span>
              <span>Back to {backLabel}</span>
            </button>
          )}
          <h2 className="ex-pack-title mono">{title}</h2>
          {pack && (
            <div className="ex-quiet mono ex-pack-stats" data-testid="explorer-pack-stats">
              {pack.tokens}/{pack.budgetTokens} tokens · {pack.ranges.length} slices ·{' '}
              {pack.dedupedLines} deduped
            </div>
          )}
        </div>
        <div className="ex-row-end">
          <button
            type="button"
            className="btn ex-btn-secondary"
            onClick={onPackMore}
            disabled={loading || !pack}
            data-testid="explorer-pack-more"
          >
            More
          </button>
          <button
            type="button"
            className="btn ex-btn-secondary"
            onClick={onCopy}
            disabled={!pack || pack.text.length === 0}
            data-testid="explorer-pack-copy"
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            className="btn btn-icon"
            onClick={onClose}
            aria-label="Close code slice"
          >
            <Icon name="close" />
          </button>
        </div>
      </div>

      {changed && (
        <p className="ex-pack-changed ex-quiet" role="status">
          {changed}
        </p>
      )}

      {pack && pack.locs.length > 0 && (
        <div className="ex-pack-locs">
          {pack.locs.slice(0, 6).map((loc) => {
            const key = formatLocShort(loc);
            return (
              <button
                key={key}
                type="button"
                className="ex-loc-link mono"
                onClick={() => onSelectLoc?.(loc)}
              >
                {key}
              </button>
            );
          })}
        </div>
      )}

      {loading ? (
        <div className="ex-pack-empty ex-quiet">Loading verified code slices...</div>
      ) : pack && pack.text.length > 0 ? (
        <pre
          className="ex-pack-pre"
          data-testid="explorer-pack-code"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code block requires keyboard focus
          tabIndex={0}
        >
          {pack.text}
        </pre>
      ) : changed ? null : (
        <div className="ex-pack-empty ex-quiet">
          No unread lines remain within the current token budget.
        </div>
      )}
    </aside>
  );
}
