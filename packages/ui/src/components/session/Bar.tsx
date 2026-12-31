import { LABELS } from '@salidium/core/facts';
import type { ReactNode } from 'react';
import { CLI } from '../../lib/cli.ts';
import { usePublishedHeight } from '../../lib/usePublishedHeight.ts';
import { useAppStore } from '../../store/appStore.ts';
import { useResolvedPolarity } from '../AppearanceSettings.tsx';
import { BrandMark } from '../Brand.tsx';
import { openExplorer } from '../explorer/place.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { say, useAround } from './parts.tsx';
import type { Failed } from './useSessionPage.ts';

function useBehind(failed: Failed['kind'] | undefined, paired: boolean): string | undefined {
  const connection = useAppStore((s) => s.listConnection);
  const list = useAppStore((s) => s.daemonError);
  if (failed === 'format') return say.outdated();
  const isLost = connection === 'reconnecting' || connection === 'closed';
  if (!isLost && !failed && !list) return undefined;
  const silent = failed ? failed === 'unreachable' : list?.unreachable;
  const why = isLost ? say.offline() : say.notDone('page', silent ? 'offline' : 'error');
  return silent ? `${why} ${say.restart(CLI, paired)}` : why;
}

/** Says that what is shown may be old, and what helps. Nothing while all is well. */
export function Behind({ failed }: { failed?: Failed['kind'] }) {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const behind = useBehind(failed, paired);
  if (!behind) return null;
  return (
    <div className="sp-lost" role="status">
      {behind}
      {failed === 'format' && (
        <button type="button" className="sp-press" onClick={() => window.location.reload()}>
          {NAMES.reload}
        </button>
      )}
    </div>
  );
}

/**
 * Right-aligned utility bar sitting inside the main content pane (never cutting across the
 * full-height left sidebar). On the full-page Sessions index it shows the brand lockup on the left.
 */
export function Bar({
  title,
  folder,
  failed,
  showBrand = false,
  onToggleSidebar,
  sidebarOpen = true,
  children,
}: {
  title?: string;
  folder?: string;
  failed?: Failed['kind'];
  /** Show Salidium brand lockup on the left (used by index page and when sidebar is collapsed). */
  showBrand?: boolean;
  onToggleSidebar?: () => void;
  sidebarOpen?: boolean;
  children?: ReactNode;
}) {
  const { to } = useAround();
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const isDark = useResolvedPolarity(useAppStore((s) => s.theme)) === 'dark';
  const isDarkSystem = useResolvedPolarity('system') === 'dark';
  const setTheme = useAppStore((s) => s.setTheme);
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const behind = useBehind(failed, paired);
  const toggleTheme = () =>
    setTheme(isDark !== isDarkSystem ? 'system' : isDark ? 'light' : 'dark');

  return (
    <header className="sp-topbar sp-bar" ref={usePublishedHeight('--topbar-space')}>
      <div className="sp-topbar-row">
        <div className="sp-topbar-left">
          {onToggleSidebar && !sidebarOpen && (
            <button
              type="button"
              className="sp-top-btn"
              onClick={onToggleSidebar}
              aria-label="Show sessions"
              title="Show sessions"
            >
              <Icon name="panel" />
            </button>
          )}
          {(showBrand || !sidebarOpen || title) && (
            <a className="sp-logo" href={to()}>
              <BrandMark size={18} decorative />
              <span>{title ? LABELS.sessions : 'Salidium'}</span>
            </a>
          )}
          {!showBrand && sidebarOpen && !title && (
            <a className="sp-logo sp-narrow-only" href={to()}>
              <BrandMark size={18} decorative />
              <span>Salidium</span>
            </a>
          )}
          {title && (
            <span className="sp-bar-title" style={{ marginLeft: 8 }}>
              {title}
            </span>
          )}
          {paired && (
            <span className="companion-realm-badge" data-testid="companion-realm-badge">
              {LABELS.readOnly}
            </span>
          )}
        </div>

        <nav className="sp-topbar-actions" aria-label={LABELS.bar}>
          {!paired && (
            <button type="button" className="sp-top-btn" onClick={() => openExplorer(folder)}>
              <Icon name="map" />
              <span>{LABELS.explorer}</span>
            </button>
          )}
          {children}
          <button type="button" className="sp-top-btn" onClick={() => toggleSettings()}>
            <Icon name="sliders" />
            <span>{LABELS.settings}</span>
          </button>
          <button
            type="button"
            className="sp-top-btn is-icon"
            onClick={toggleTheme}
            aria-label={isDark ? LABELS.light : LABELS.dark}
            title={isDark ? LABELS.light : LABELS.dark}
          >
            <Icon name="auto" />
          </button>
        </nav>
      </div>
      {behind && (
        <div className="sp-lost" role="status">
          {behind}
          {failed === 'format' && (
            <button type="button" className="sp-press" onClick={() => window.location.reload()}>
              {LABELS.reload}
            </button>
          )}
        </div>
      )}
    </header>
  );
}
