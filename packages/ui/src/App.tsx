import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  type AuthRealm,
  getAuthRealm,
  readToken,
  rememberToken,
  resolveToken,
} from './api/client.ts';
import { BrandLockup, BrandMark } from './components/Brand.tsx';
import {
  ConnectionBadge,
  DOCS,
  ThemeToggle,
  ToolButton,
  useDismiss,
} from './components/Controls.tsx';
import { Icon } from './components/Icon.tsx';
import { Loading } from './components/Loading.tsx';
import { RawDrawer } from './components/RawDrawer.tsx';

const loadExplorerPage = () => import('./components/explorer/ExplorerPage.tsx');
const loadExplorerSidebar = () => import('./components/explorer/ExplorerSidebar.tsx');
const LazyExplorerPage = lazy(() => loadExplorerPage().then((m) => ({ default: m.ExplorerPage })));
const LazyExplorerSidebar = lazy(() =>
  loadExplorerSidebar().then((m) => ({ default: m.ExplorerSidebar })),
);
const prefetchExplorer = () => {
  void loadExplorerPage();
  void loadExplorerSidebar();
};

import { SessionList } from './components/SessionList.tsx';
import { SessionView } from './components/SessionView.tsx';
import { SettingsSheet } from './components/SettingsSheet.tsx';
import { useSessionList } from './hooks/useLiveSession.ts';
import { buildSetupAgentPrompt } from './lib/agentPrompts.ts';
import { CLI } from './lib/cli.ts';
import { connectedTools } from './lib/connectedTools.ts';
import { copyText } from './lib/copy.ts';
import { activeExplanationMode } from './lib/explanationMode.ts';
import { gateText } from './lib/gateText.ts';
import { modalIsOpen, singleKeyMayAct, useKeyHint } from './lib/shortcuts.ts';
import { useModalFocus } from './lib/useModalFocus.ts';
import { usePublishedHeight } from './lib/usePublishedHeight.ts';
import { APPEARANCE_KEY, useAppStore } from './store/appStore.ts';
import { THEME_KEY } from './store/storagePreferences.ts';

export function TopbarStatusPills() {
  const authRealm = useAppStore((s) => s.authRealm);
  const operations = useAppStore((s) => s.operations);
  const [open, setOpen] = useState(false);
  const popRef = useDismiss(open, () => setOpen(false));
  const tools = connectedTools(operations?.triad);
  const working = tools.some((tool) => tool.tone === 'ok');

  return (
    <>
      {tools.length > 0 && (
        <div className="pop" ref={popRef}>
          <button
            type="button"
            className={`btn topbar-btn triad-trigger ${open ? 'is-on' : ''}`}
            data-testid="triad-vitals-pill"
            aria-expanded={open}
            title="What other tools on this machine recorded"
            onClick={() => setOpen((cur) => !cur)}
          >
            <span className={`triad-dot ${working ? 'is-ok' : ''}`} aria-hidden="true" />
            <span>Tools</span>
            <span className="mono num">{tools.length}</span>
          </button>
          <div className={`pop-panel is-narrow triad-pop arrives ${open ? 'is-open' : ''}`}>
            <div className="pop-head">
              <span>Tools on this machine</span>
            </div>
            <ul className="triad-list">
              {tools.map((entry) => (
                <li key={entry.name} className="triad-row">
                  <span className="triad-row-name">
                    <span className={`triad-dot is-${entry.tone}`} aria-hidden="true" />
                    {entry.name}
                  </span>
                  <span className="triad-row-detail mono">{entry.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {authRealm === 'companion-readonly' && (
        <span className="companion-realm-badge" data-testid="companion-realm-badge">
          Companion · Read-only
        </span>
      )}
    </>
  );
}

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform ?? '');
/** Named for the platform, because "press the copy key" is not something anyone has ever pressed. */
const COPY_KEY = IS_MAC ? '\u2318C' : 'Ctrl+C';
const SETTINGS_KEY = IS_MAC ? '\u2318,' : 'Ctrl+,';

const NARROW = '(max-width: 900px)';

/**
 * The narrow session list is a modal over everything else, so a sheet opened from it, or by the
 * shortcut while it is open, would arrive underneath. The list makes way first.
 */
function toggleAppearanceSettings(): void {
  const { settingsOpen, sidebarOpen, toggleSidebar, toggleSettings } = useAppStore.getState();
  if (!settingsOpen && sidebarOpen && window.matchMedia(NARROW).matches) toggleSidebar();
  toggleSettings('appearance');
}

/** Ticks once a minute so relative times stay honest without re-rendering on every event. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function useNarrowLayout(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return narrow;
}

export function App() {
  const keyHint = useKeyHint();
  const api = useAppStore((s) => s.api);
  const setToken = useAppStore((s) => s.setToken);
  const authRejected = useAppStore((s) => s.authRejected);
  const selectedId = useAppStore((s) => s.selectedId);
  const select = useAppStore((s) => s.select);
  const order = useAppStore((s) => s.sessionOrder);
  const daemonError = useAppStore((s) => s.daemonError);
  const sessionCount = order.length;
  const listConnection = useAppStore((s) => s.listConnection);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const syncStoredAppearance = useAppStore((s) => s.syncStoredAppearance);
  const authRealm = useAppStore((s) => s.authRealm);
  const openIngest = useAppStore((s) => s.openIngest);
  const loadExplainer = useAppStore((s) => s.loadExplainer);
  const loadPersonalization = useAppStore((s) => s.loadPersonalization);
  const loadCollection = useAppStore((s) => s.loadCollection);
  const sideRef = useRef<HTMLElement>(null);
  const mobileSideTriggerRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrowLayout();
  const mobileSidebarOpen = narrow && sidebarOpen;
  const now = useNow();
  const [exploreMode, setExploreMode] = useState<boolean>(() =>
    /^#\/explore(?:[?&]|$)/.test(window.location.hash),
  );

  useEffect(() => {
    const apply = () => {
      const token = resolveToken();
      if (token) setToken(token, getAuthRealm());
    };
    apply();
    // The CLI may deliver the token via a hash-only navigation on an already-open tab.
    window.addEventListener('hashchange', apply);
    return () => window.removeEventListener('hashchange', apply);
  }, [setToken]);

  useEffect(() => {
    if (api) {
      loadExplainer();
      loadPersonalization();
      loadCollection();
    }
  }, [api, loadExplainer, loadPersonalization, loadCollection]);

  /* A profile belongs to the daemon, not this tab. Revalidate when this tab becomes active so a
     save or delete in another tab invalidates any presentation still held only in memory here. */
  useEffect(() => {
    if (!api) return;
    const revalidate = () => loadPersonalization();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') revalidate();
    };
    window.addEventListener('focus', revalidate);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', revalidate);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [api, loadPersonalization]);

  // Hash routing: #/s/<sessionId>, #/explore, #/storage, #/operations
  useEffect(() => {
    const apply = () => {
      const hash = window.location.hash;
      if (/^#\/explore(?:[?&]|$)/.test(hash)) {
        setExploreMode(true);
        return;
      }
      setExploreMode(false);
      if (/^#\/storage(?:[&?]|$)/.test(hash)) {
        openIngest('storage');
        return;
      }
      if (/^#\/operations(?:[&?]|$)/.test(hash)) {
        openIngest('operations');
        return;
      }
      const m = /^#\/s\/([^?&]+)(?:[?&](.+))?$/.exec(hash);
      if (m?.[1]) {
        select(decodeURIComponent(m[1]));
        if (m[2]) {
          const params = new URLSearchParams(m[2]);
          const lensParam = params.get('lens');
          if (
            lensParam === 'brief' ||
            lensParam === 'system' ||
            lensParam === 'sequence' ||
            lensParam === 'narrative' ||
            lensParam === 'verification' ||
            lensParam === 'auto'
          ) {
            useAppStore.getState().setCanvasLens(lensParam);
          }
        }
      }
    };
    apply();
    window.addEventListener('hashchange', apply);
    return () => window.removeEventListener('hashchange', apply);
  }, [select, openIngest]);
  useEffect(() => {
    const hash = window.location.hash;
    if (exploreMode || /^#\/explore(?:[?&]|$)/.test(hash)) {
      if (!/^#\/explore(?:[?&]|$)/.test(hash) && !/(?:token|companion)=/.test(hash)) {
        history.replaceState(null, '', `${window.location.pathname}#/explore`);
      }
      return;
    }
    if (
      !selectedId &&
      (/^#\/storage(?:[&?]|$)/.test(hash) || /^#\/operations(?:[&?]|$)/.test(hash))
    ) {
      return;
    }
    const target = selectedId ? `#/s/${encodeURIComponent(selectedId)}` : '';
    if (hash !== target && !/(?:token|companion)=/.test(hash))
      history.replaceState(null, '', `${window.location.pathname}${target}`);
  }, [selectedId, exploreMode]);
  // Auto-select the most recent session when nothing is selected.
  useEffect(() => {
    if (!exploreMode && !selectedId && order.length > 0) select(order[0]);
  }, [exploreMode, selectedId, order, select]);

  // Cross-tab synchronization for theme and appearance preferences.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_KEY || event.key === APPEARANCE_KEY) {
        syncStoredAppearance();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [syncStoredAppearance]);

  // Global keyboard shortcuts: `[` toggles sidebar, Cmd+, / Ctrl+, toggles Settings.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { sidebarOpen, toggleSidebar, singleKeyShortcuts } = useAppStore.getState();
      const listIsModal = sidebarOpen && window.matchMedia(NARROW).matches;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ',') {
        e.preventDefault();
        if (listIsModal || !modalIsOpen()) toggleAppearanceSettings();
        return;
      }
      if (e.key === 'Escape' && listIsModal) {
        toggleSidebar();
        return;
      }
      if (e.key !== '[') return;
      // The key that opened the narrow list also closes it.
      const bare = !(e.metaKey || e.ctrlKey || e.altKey);
      const typing = e.target instanceof HTMLInputElement;
      if (listIsModal ? singleKeyShortcuts && bare && !typing : singleKeyMayAct(e)) toggleSidebar();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useModalFocus({
    // The gate renders before the authenticated app. Including readiness makes the focus effect
    // activate when the actual dialog mounts instead of spending its activation on a null ref.
    active: mobileSidebarOpen && Boolean(api),
    containerRef: sideRef,
    onClose: toggleSidebar,
    initialFocus: (root) =>
      root.querySelector<HTMLElement>('[data-modal-initial] button') ??
      root.querySelector<HTMLElement>('button:not([disabled])'),
    restoreFocus: () => mobileSideTriggerRef.current?.querySelector('button') ?? null,
    shouldRestoreFocus: () => !useAppStore.getState().sidebarOpen,
  });

  useSessionList();

  if (!api) return <Gate authRejected={authRejected} onToken={setToken} />;

  return (
    <div className={`app ${sidebarOpen ? '' : 'no-side'}`}>
      {/* Always present so it can fade with the drawer it dims; `.arrives` makes it deaf to the
          pointer the moment it starts leaving, so the fade cannot catch the tap that dismissed it. */}
      <div
        className={`side-backdrop arrives ${sidebarOpen ? 'is-open' : ''}`}
        aria-hidden="true"
        onClick={toggleSidebar}
      />
      {!sidebarOpen && (
        <div className="mobile-side-trigger" ref={mobileSideTriggerRef}>
          <ToolButton
            icon="panel"
            title={keyHint('Show the session list', '[')}
            onClick={toggleSidebar}
          />
        </div>
      )}
      {/* Biome resolves the native aside role statically; on mobile this element is explicitly a dialog. */}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal is paired with the conditional dialog role below. */}
      <aside
        ref={sideRef}
        className={`side arrives ${sidebarOpen ? 'is-open' : ''}`}
        role={mobileSidebarOpen ? 'dialog' : undefined}
        aria-modal={mobileSidebarOpen ? 'true' : undefined}
        aria-labelledby={mobileSidebarOpen ? 'session-list-title' : undefined}
        aria-label={mobileSidebarOpen ? undefined : exploreMode ? 'Workspace' : 'Sessions'}
        tabIndex={mobileSidebarOpen ? -1 : undefined}
        /*
         * `visibility: hidden` takes a closed panel out of the tab order, but only once it has
         * finished leaving. For the 180ms in between it is still painted and still holds thirty
         * focusable rows, and the keyboard could walk back into a list the reader has just
         * dismissed. This is the same boolean the class is keyed to, so there is no second state
         * to keep in step, and no timer.
         */
        inert={!sidebarOpen}
        /*
         * Closed by `.arrives` rather than by `hidden`. The attribute cannot be used here any
         * more: it is `display: none` from the frame it is set, which is the frame the drawer is
         * supposed to spend sliding out. `.arrives` takes the panel out of the tab order and the
         * accessibility tree exactly as `hidden` did, but at the end of the gesture rather than
         * instead of it.
         */
        onClickCapture={(event) => {
          if (
            window.matchMedia(NARROW).matches &&
            (event.target as HTMLElement).closest('.session-row')
          )
            toggleSidebar();
        }}
      >
        <div className="side-head">
          <BrandMark size={22} className="side-mark" decorative />
          {/* The panel is the session list; the heading beside the mark is the product's name. */}
          <span className="side-head-title" id="session-list-title">
            Salidium
          </span>
          <ConnectionBadge status={listConnection} />
          {/* The control that folds the list belongs to the list. Same primitive as the toolbar's,
              so it is the same box and the same glyph in both states rather than a stray chevron. */}
          <span data-modal-initial="true">
            <ToolButton
              icon="panel"
              title={keyHint('Hide the session list', '[')}
              onClick={toggleSidebar}
            />
          </span>
        </div>
        {authRealm !== 'companion-readonly' && (
          <nav className="side-mode-switch" aria-label="Primary workspace mode">
            <button
              type="button"
              className={`side-mode-btn ${!exploreMode ? 'is-active' : ''}`}
              aria-current={!exploreMode ? 'page' : undefined}
              onClick={() => {
                setExploreMode(false);
                window.location.hash = selectedId ? `#/s/${encodeURIComponent(selectedId)}` : '#/';
              }}
              data-testid="nav-sessions-btn"
            >
              Sessions
            </button>
            <button
              type="button"
              className={`side-mode-btn ${exploreMode ? 'is-active' : ''}`}
              aria-current={exploreMode ? 'page' : undefined}
              onMouseEnter={prefetchExplorer}
              onFocus={prefetchExplorer}
              onClick={() => {
                setExploreMode(true);
                if (window.matchMedia(NARROW).matches && sidebarOpen) {
                  toggleSidebar();
                }
                window.location.hash = '#/explore';
              }}
              data-testid="nav-explorer-btn"
            >
              Explorer
            </button>
          </nav>
        )}
        {exploreMode && authRealm !== 'companion-readonly' ? (
          <Suspense
            fallback={
              <div className="side-empty">
                <Loading label="Loading explorer" size="sm" />
              </div>
            }
          >
            <LazyExplorerSidebar
              now={now}
              onOpenSession={(id) => {
                select(id);
                setExploreMode(false);
                window.location.hash = `#/s/${encodeURIComponent(id)}`;
              }}
            />
          </Suspense>
        ) : (
          <SessionList now={now} />
        )}
        {/*
         * The banner used to be the thrown message alone: `daemon unreachable (Failed to fetch)`,
         * in red, with nothing to do about it. The message stays, because it says which failure
         * this was, but it is no longer the whole of what the reader is given.
         */}
        {daemonError && (
          <div className="side-error" role="alert">
            <p className="side-error-title">The session list is not updating</p>
            <p>
              {daemonError.message}.{' '}
              {daemonError.unreachable && authRealm === 'companion-readonly' ? (
                'Salidium may be stopped on the computer it runs on, or access from other devices is switched off there.'
              ) : daemonError.unreachable ? (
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
            onClick={toggleAppearanceSettings}
          >
            <Icon name="settings" />
            <span>{authRealm === 'companion-readonly' ? 'Appearance' : 'Settings'}</span>
            <span className="side-foot-kbd mono">{SETTINGS_KEY}</span>
          </button>
        </div>
      </aside>
      <main
        className="main"
        tabIndex={-1}
        inert={mobileSidebarOpen}
        aria-hidden={mobileSidebarOpen || undefined}
      >
        {exploreMode && authRealm !== 'companion-readonly' ? (
          <Suspense
            fallback={
              <div className="main-empty">
                <div className="muted" role="status">
                  <Loading label="Loading explorer" size="md" />
                </div>
              </div>
            }
          >
            <LazyExplorerPage
              token={api.authToken}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={toggleSidebar}
              onExitExplore={() => {
                setExploreMode(false);
                if (!sidebarOpen) toggleSidebar();
                window.location.hash = selectedId ? `#/s/${encodeURIComponent(selectedId)}` : '#/';
              }}
            />
          </Suspense>
        ) : selectedId ? (
          <SessionView key={selectedId} sessionId={selectedId} now={now} />
        ) : sessionCount === 0 ? (
          <FirstRun />
        ) : null}
      </main>
      <SettingsSheet now={now} canInspectCanvas={!exploreMode && Boolean(selectedId)} />
      <div
        className="raw-layer"
        inert={mobileSidebarOpen}
        aria-hidden={mobileSidebarOpen || undefined}
      >
        <RawDrawer />
      </div>
    </div>
  );
}

/** The same visible model control exists before the first session, when defaults matter most. */
function FirstRun() {
  const statsOpen = useAppStore((state) => state.statsOpen);
  const toggleStats = useAppStore((state) => state.toggleStats);
  const ingestOpen = useAppStore((state) => state.ingestOpen);
  const toggleIngest = useAppStore((state) => state.toggleIngest);
  const settingsOpen = useAppStore((state) => state.settingsOpen);
  const toggleSettings = useAppStore((state) => state.toggleSettings);
  const explainer = useAppStore((state) => state.explainer);
  const authRealm = useAppStore((state) => state.authRealm);
  const explanationMode = activeExplanationMode(explainer);
  const publishToolbar = usePublishedHeight('--topbar-space');
  const ingestTriggerRef = useRef<HTMLButtonElement>(null);
  return (
    <div className={`first-run ${settingsOpen || statsOpen || ingestOpen ? 'has-inspector' : ''}`}>
      <div className="main-empty first-run-main">
        <div className="toolbar topbar first-run-actions topbar-right" ref={publishToolbar}>
          <TopbarStatusPills />
          {authRealm !== 'companion-readonly' && (
            <>
              <ToolButton
                icon="stats"
                label="Models & Usage"
                on={statsOpen}
                title={`Show explanation timing, models and usage${explanationMode ? `. ${explanationMode.label}: ${explanationMode.detail}.` : ''}`}
                onClick={toggleStats}
              />
              <ToolButton
                icon="storage"
                label="Ingest & Storage"
                on={ingestOpen}
                controls="ingest-storage-inspector"
                expanded={ingestOpen}
                buttonRef={ingestTriggerRef}
                title="Show collection state, queued observations, storage, and loss history"
                onClick={toggleIngest}
              />
            </>
          )}
          <ToolButton
            icon="settings"
            on={settingsOpen}
            title={
              authRealm === 'companion-readonly'
                ? `Appearance (${SETTINGS_KEY})`
                : `Settings (${SETTINGS_KEY})`
            }
            testId="topbar-settings-btn"
            onClick={() => toggleSettings('appearance')}
          />
          <ThemeToggle />
        </div>
        <FirstRunEmpty />
      </div>
    </div>
  );
}

function FirstRunEmpty() {
  const readOnly = useAppStore((s) => s.authRealm === 'companion-readonly');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <div className="main-empty-first">
      <h1 className="main-empty-title">A report appears here when your agent runs.</h1>
      <p className="muted">
        Start a session in Claude Code or Codex. Salidium reads what happened and shows what
        changed, what passed checks, and what still needs attention.
      </p>
      <div className="main-empty-actions">
        {!readOnly && (
          <button
            type="button"
            className={`ops-btn ${copied ? 'is-copied' : ''}`}
            onClick={() => {
              void copyText(buildSetupAgentPrompt('setup-first-run')).then((res) => {
                if (res === 'copied') setCopied(true);
              });
            }}
          >
            <Icon name={copied ? 'check' : 'copy'} />
            <span>{copied ? 'Copied setup prompt' : 'Copy setup prompt for agent'}</span>
          </button>
        )}
        <a className="link" href={DOCS} target="_blank" rel="noreferrer">
          Read the documentation
        </a>
      </div>
    </div>
  );
}

/**
 * The gate: the whole application until a token arrives.
 *
 * It is a page rather than a dialog. It was a card — charcoal, rounded, drop-shadowed — sitting
 * 12vh down an otherwise empty window: measured at 1280x800, 200 px of card with 504 px of nothing
 * beneath it. A card is how a thing says it is laid over something else, and there is nothing
 * behind this one. It now follows the rule the stylesheet opens with, which the session page
 * already follows: separated by space and hairlines, not boxed.
 *
 * And it does the thing it is asking for. Before, it named a command and left you to read it,
 * switch app, retype it and come back — a dead end reached every single time the daemon restarts,
 * which is every time the token rotates. Now the command is one click to take, and if you already
 * have the token, the second path keeps you in the tab you are in.
 */
function Gate({
  authRejected,
  onToken,
}: {
  authRejected: false | AuthRealm;
  onToken: (token: string, realm?: AuthRealm) => void;
}) {
  /** `idle` → `copied` when the clipboard took it, → `selected` when it would not. */
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'selected'>('idle');
  const [promptCopied, setPromptCopied] = useState(false);
  const [pasted, setPasted] = useState('');
  const [bad, setBad] = useState(false);
  const { title, copy: explanation, command } = gateText(authRejected);
  const cmdRef = useRef<HTMLElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (copyState === 'idle') return;
    const t = setTimeout(() => setCopyState('idle'), 2400);
    return () => clearTimeout(t);
  }, [copyState]);
  useEffect(() => {
    if (!promptCopied) return;
    const t = setTimeout(() => setPromptCopied(false), 2000);
    return () => clearTimeout(t);
  }, [promptCopied]);

  /**
   * Loopback is a secure context and the permission is granted, so this normally just works — but
   * `writeText` rejects with `NotAllowedError` whenever the document does not hold focus, which is
   * a state a real window gets into too. A button that silently does nothing is worse than the
   * screen this replaced, so the refusal selects the command instead and says so: the text is real
   * text for exactly this reason, and the keyboard can finish the job.
   */
  const copy = () => {
    const select = () => {
      const el = cmdRef.current;
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      setCopyState('selected');
    };
    if (!navigator.clipboard) return select();
    navigator.clipboard.writeText(command).then(() => setCopyState('copied'), select);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    // Empty is not a mistake, it is an unstarted field: say nothing and put the caret in it.
    if (pasted.trim() === '') {
      fieldRef.current?.focus();
      return;
    }
    const token = readToken(pasted);
    if (!token) {
      setBad(true);
      return;
    }
    const realm: AuthRealm =
      /[#?&]companion=/.test(pasted) || token.startsWith('salv_') ? 'companion-readonly' : 'owner';
    setBad(false);
    rememberToken(token, realm);
    onToken(token, realm);
  };

  return (
    <main className="gate">
      <div className="gate-inner">
        <div className="gate-brand">
          <BrandLockup markSize={22} />
        </div>
        <h1 className="gate-title" role={authRejected ? 'alert' : undefined}>
          {title}
        </h1>
        <p className="gate-copy">{explanation}</p>

        <div className="gate-controls">
          <div className="gate-control gate-cmd">
            <span className="gate-cmd-prompt mono" aria-hidden="true">
              $
            </span>
            <code ref={cmdRef}>{command}</code>
            <button
              type="button"
              className={`gate-icon-btn ${copyState === 'copied' ? 'is-copied' : ''}`}
              onClick={copy}
              title={copyState === 'copied' ? 'Copied' : 'Copy command'}
            >
              <Icon name={copyState === 'copied' ? 'check' : 'copy'} />
              <span className="sr-only">{copyState === 'copied' ? 'Copied' : 'Copy command'}</span>
            </button>
          </div>
          {copyState === 'selected' && (
            <p className="gate-hint" role="status">
              Command selected. Press {COPY_KEY} to copy.
            </p>
          )}
          {/* The command of a paired device runs on another computer, where its agent is not. */}
          {authRejected !== 'companion-readonly' && (
            <div className="gate-agent-row">
              <button
                type="button"
                className={`agent-prompt-link ${promptCopied ? 'is-copied' : ''}`}
                onClick={() => {
                  void copyText(buildSetupAgentPrompt('connect-gate', { command })).then((res) => {
                    if (res === 'copied') setPromptCopied(true);
                  });
                }}
              >
                <Icon name={promptCopied ? 'check' : 'copy'} />
                <span>
                  {promptCopied
                    ? 'Copied prompt for your agent'
                    : 'Or copy a prompt to paste into your agent'}
                </span>
              </button>
            </div>
          )}

          <form className="gate-paste" onSubmit={submit}>
            <div className={`gate-control gate-input-shell ${bad ? 'is-invalid' : ''}`}>
              <input
                id="gate-token-input"
                ref={fieldRef}
                className="gate-field"
                value={pasted}
                onChange={(e) => {
                  setPasted(e.target.value);
                  setBad(false);
                }}
                placeholder="Or paste a link or key"
                aria-label="Daemon token, or a URL containing it"
                aria-invalid={bad || undefined}
                spellCheck={false}
                autoComplete="off"
              />
              <button type="submit" className={`gate-submit ${pasted.trim() ? 'is-ready' : ''}`}>
                Connect
              </button>
            </div>
            {bad && (
              <p className="gate-bad" role="alert">
                That does not look like a Salidium link or key. Paste the URL printed by{' '}
                <code>{command}</code> and try again.
              </p>
            )}
          </form>
        </div>
      </div>
    </main>
  );
}
