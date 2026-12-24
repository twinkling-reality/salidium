import { useEffect } from 'react';
import { keyboardIsIn } from '../lib/shortcuts.ts';
import { Icon } from './Icon.tsx';
import { SheetSurface, useSheetLeaving } from './SheetSurface.tsx';

export interface StudioSheetTab {
  key: string;
  label: string;
  badge?: number | string;
  active: boolean;
  onSelect: () => void;
}

/**
 * Floating right-side inspector sheet shared by Evidence, History, Settings (Appearance, Models,
 * Storage), and Record Inspection. Floats over the right edge of the workspace so opening any tool
 * never compresses the Brief, and stands between the toolbar and the dock so both stay in reach.
 */
export function StudioSheet({
  id,
  ariaLabel,
  title,
  subtitle,
  tabs,
  actions,
  onClose,
  closeTitle = 'Close (Esc)',
  closeAriaLabel,
  closeButtonRef,
  wide = false,
  className = '',
  testId,
  escapeEnabled = true,
  children,
}: {
  id?: string;
  ariaLabel: string;
  title?: string;
  subtitle?: string;
  tabs?: StudioSheetTab[];
  actions?: React.ReactNode;
  onClose: () => void;
  closeTitle?: string;
  closeAriaLabel?: string;
  closeButtonRef?: React.Ref<HTMLButtonElement>;
  wide?: boolean;
  className?: string;
  testId?: string;
  escapeEnabled?: boolean;
  children: React.ReactNode;
}) {
  const leaving = useSheetLeaving();
  useEffect(() => {
    if (!escapeEnabled || leaving) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Do not steal Escape when an inner dropdown/popover or input handles it first.
      if (e.defaultPrevented || keyboardIsIn('.session-docked-panel')) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [escapeEnabled, leaving, onClose]);

  return (
    <SheetSurface
      id={id}
      view={ariaLabel}
      className={`${wide ? 'is-wide' : ''} ${className}`.trim()}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      <header className="studio-sheet-head">
        {tabs && tabs.length > 0 ? (
          <nav className="studio-sheet-tabs" aria-label="Inspector sections">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`studio-sheet-tab ${tab.active ? 'is-on' : ''}`}
                aria-current={tab.active ? 'page' : undefined}
                onClick={tab.onSelect}
              >
                <span>{tab.label}</span>
                {tab.badge !== undefined && (
                  <span className="studio-sheet-tab-badge num">{tab.badge}</span>
                )}
              </button>
            ))}
          </nav>
        ) : (
          <div className="studio-sheet-title-wrap">
            {title && <h2 className="studio-sheet-title">{title}</h2>}
            {subtitle && <span className="studio-sheet-sub mono">{subtitle}</span>}
          </div>
        )}
        <div className="studio-sheet-acts">
          {actions}
          <button
            ref={closeButtonRef}
            type="button"
            className="studio-sheet-icon-btn"
            onClick={onClose}
            title={closeTitle}
            aria-label={closeAriaLabel ?? `Close ${ariaLabel}`}
          >
            <Icon name="close" />
          </button>
        </div>
      </header>
      <div className="studio-sheet-body">{children}</div>
    </SheetSurface>
  );
}
