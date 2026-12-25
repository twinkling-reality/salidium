import { LABELS } from '@salidium/core/facts';
import { useEffect, useRef, useState } from 'react';
import { CLI } from '../../lib/cli.ts';
import { SETTINGS_KEY, singleKeyMayAct, useKeyHint } from '../../lib/shortcuts.ts';
import { useModalFocus } from '../../lib/useModalFocus.ts';
import { useAppStore } from '../../store/appStore.ts';
import { BrandMark } from '../Brand.tsx';
import { ConnectionBadge, ToolButton } from '../Controls.tsx';
import { Icon } from '../Icon.tsx';
import { NoticeLine } from '../session/NoticeLine.tsx';
import { useAround } from '../session/parts.tsx';
import { ExplorerPage } from './ExplorerPage.tsx';
import { ExplorerSidebar } from './ExplorerSidebar.tsx';
import { NARROW } from './place.ts';

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const update = () => setNarrow(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return narrow;
}

/** The Explorer with its list beside it, or over it on a narrow window. */
export function ExplorerFrame({ now }: { now: number }) {
  const { to } = useAround();
  const token = useAppStore((s) => s.api?.authToken);
  const daemonError = useAppStore((s) => s.daemonError);
  const connection = useAppStore((s) => s.listConnection);
  const isOpen = useAppStore((s) => s.sidebarOpen);
  const toggle = useAppStore((s) => s.toggleSidebar);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const singleKeys = useAppStore((s) => s.singleKeyShortcuts);
  const keyHint = useKeyHint();
  const covers = useNarrow() && isOpen;
  const side = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);

  useEffect(() => main.current?.focus({ preventScroll: true }), []);
  useModalFocus({
    active: covers,
    containerRef: side,
    onClose: toggle,
    initialFocus: (root) => root.querySelector<HTMLElement>('[data-modal-initial] button'),
    restoreFocus: () => trigger.current?.querySelector('button') ?? null,
    shouldRestoreFocus: () => !useAppStore.getState().sidebarOpen,
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { key, metaKey, ctrlKey, altKey, shiftKey } = event;
      if (covers && key === ',' && (metaKey || ctrlKey) && !altKey && !shiftKey) {
        // Settings come up beneath a list that covers the window, so the list makes way.
        event.preventDefault();
        event.stopImmediatePropagation();
        toggle();
        toggleSettings('appearance');
      }
      if (key !== '[') return;
      // The key that opened the list also closes it.
      const closes = singleKeys && !(metaKey || ctrlKey || altKey);
      const isTyping = event.target instanceof HTMLInputElement;
      if (covers ? closes && !isTyping : singleKeyMayAct(event)) toggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [covers, singleKeys, toggle, toggleSettings]);

  if (!token) return null;
  return (
    <div className={`app ${isOpen ? '' : 'no-side'}`}>
      <div
        className={`side-backdrop arrives ${isOpen ? 'is-open' : ''}`}
        aria-hidden="true"
        onClick={toggle}
      />
      {!isOpen && (
        <div className="mobile-side-trigger" ref={trigger}>
          <ToolButton icon="panel" title={keyHint('Show the session list', '[')} onClick={toggle} />
        </div>
      )}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal stands only with the role of a dialog. */}
      <aside
        ref={side}
        className={`side arrives ${isOpen ? 'is-open' : ''}`}
        role={covers ? 'dialog' : undefined}
        aria-modal={covers ? 'true' : undefined}
        aria-labelledby={covers ? 'session-list-title' : undefined}
        aria-label={covers ? undefined : 'Workspace'}
        tabIndex={covers ? -1 : undefined}
        inert={!isOpen}
      >
        <div className="side-head">
          <BrandMark size={22} className="side-mark" decorative />
          <span className="side-head-title" id="session-list-title">
            Salidium
          </span>
          <ConnectionBadge status={connection} />
          <span data-modal-initial="true">
            <ToolButton
              icon="panel"
              title={keyHint('Hide the session list', '[')}
              onClick={toggle}
            />
          </span>
        </div>
        <nav className="side-mode-switch" aria-label="Primary workspace mode">
          <button
            type="button"
            className="side-mode-btn"
            data-testid="nav-sessions-btn"
            onClick={() => {
              window.location.hash = to();
            }}
          >
            {LABELS.sessions}
          </button>
          <button
            type="button"
            className="side-mode-btn is-active"
            aria-current="page"
            data-testid="nav-explorer-btn"
            onClick={() => covers && toggle()}
          >
            {LABELS.explorer}
          </button>
        </nav>
        <ExplorerSidebar
          now={now}
          onOpenSession={(id) => {
            window.location.hash = to(id);
          }}
        />
        {daemonError && (
          <div className="side-error" role="alert">
            <p className="side-error-title">The session list is not updating</p>
            <p>
              {daemonError.message}.{' '}
              {daemonError.unreachable ? (
                <>
                  Start the daemon again with <code>{CLI}</code> in a terminal.
                </>
              ) : (
                'It is reachable, so this is worth reporting rather than restarting.'
              )}
            </p>
          </div>
        )}
        <div className="side-foot">
          <button
            type="button"
            className={`side-foot-btn ${settingsOpen ? 'is-on' : ''}`}
            aria-expanded={settingsOpen}
            data-testid="sidebar-settings-btn"
            onClick={() => {
              if (covers && !settingsOpen) toggle();
              toggleSettings('appearance');
            }}
          >
            <Icon name="settings" />
            <span>{LABELS.settings}</span>
            <span className="side-foot-kbd mono">{SETTINGS_KEY}</span>
          </button>
        </div>
      </aside>
      <NoticeLine />
      <main
        className="main"
        tabIndex={-1}
        ref={main}
        inert={covers}
        aria-hidden={covers || undefined}
      >
        <ExplorerPage token={token} sidebarOpen={isOpen} onToggleSidebar={toggle} />
      </main>
    </div>
  );
}
