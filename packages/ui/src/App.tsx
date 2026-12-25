import { Activity, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  type AuthRealm,
  getAuthRealm,
  readToken,
  readTokenFromHash,
  rememberToken,
  resolveToken,
} from './api/client.ts';
import { BrandLockup } from './components/Brand.tsx';
import { Icon } from './components/Icon.tsx';
import { Pages } from './components/Pages.tsx';
import { buildSetupAgentPrompt } from './lib/agentPrompts.ts';
import { copyText } from './lib/copy.ts';
import { gateText } from './lib/gateText.ts';
import { IS_MAC, modalIsOpen } from './lib/shortcuts.ts';
import { APPEARANCE_KEY, useAppStore } from './store/appStore.ts';
import { THEME_KEY } from './store/storagePreferences.ts';

/** Named for the platform, because "press the copy key" is not something anyone has ever pressed. */
const COPY_KEY = IS_MAC ? '\u2318C' : 'Ctrl+C';

/** The time of now, renewed twice a minute, so that what depends on it stays true. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** The address, once a key in it was taken out, and a way to put another in its place. */
function useAddress(): [hash: string, replace: (hash: string) => void] {
  const setToken = useAppStore((s) => s.setToken);
  const [hash, setHash] = useState(() => window.location.hash);
  // Before any page looks at the address, because a page writes its own and the key would be lost.
  useLayoutEffect(() => {
    const read = () => {
      // On the way from one page to another the connection stays, unless a key came along.
      const token = useAppStore.getState().api ? readTokenFromHash() : resolveToken();
      if (token) setToken(token, getAuthRealm());
      setHash(window.location.hash);
    };
    read();
    // The terminal may hand over the key to a tab that is open already.
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, [setToken]);
  const replace = useCallback((to: string) => {
    history.replaceState(null, '', `${window.location.pathname}${to}`);
    setHash(to);
  }, []);
  return [hash, replace];
}

export function App() {
  const api = useAppStore((s) => s.api);
  const setToken = useAppStore((s) => s.setToken);
  const authRejected = useAppStore((s) => s.authRejected);
  const takeSavedKey = useAppStore((s) => s.takeSavedKey);
  const syncStoredAppearance = useAppStore((s) => s.syncStoredAppearance);
  const loadExplainer = useAppStore((s) => s.loadExplainer);
  const loadPersonalization = useAppStore((s) => s.loadPersonalization);
  const loadCollection = useAppStore((s) => s.loadCollection);
  const [hash, replace] = useAddress();
  const now = useNow();

  useEffect(() => {
    if (!api) return;
    loadExplainer();
    loadPersonalization();
    loadCollection();
  }, [api, loadExplainer, loadPersonalization, loadCollection]);

  // What another tab chose for the look of the program counts here too.
  useEffect(() => {
    const onStorage = ({ key }: StorageEvent) => {
      if (key === THEME_KEY || key === APPEARANCE_KEY) syncStoredAppearance();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [syncStoredAppearance]);

  // The same with a new key, which one tab gets after a restart. A tab that rested meanwhile may have
  // heard nothing of it, so it looks once more when it is seen again.
  useEffect(() => {
    const onSeen = () => {
      if (document.visibilityState === 'visible') takeSavedKey();
    };
    window.addEventListener('storage', takeSavedKey);
    document.addEventListener('visibilitychange', onSeen);
    return () => {
      window.removeEventListener('storage', takeSavedKey);
      document.removeEventListener('visibilitychange', onSeen);
    };
  }, [takeSavedKey]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { key, metaKey, ctrlKey, altKey, shiftKey } = event;
      if (key !== ',' || !(metaKey || ctrlKey) || altKey || shiftKey) return;
      event.preventDefault();
      // In a narrow window Settings are modal themselves, and these keys close them again.
      if (!modalIsOpen('[data-testid^="settings-"]'))
        useAppStore.getState().toggleSettings('appearance');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const isWaiting = !api || authRejected !== false;
  return (
    <>
      {api && (
        // While the gate asks for a new key, the pages rest behind it with all that is open in them.
        <Activity mode={isWaiting ? 'hidden' : 'visible'}>
          <Pages hash={hash} now={now} replace={replace} />
        </Activity>
      )}
      {isWaiting && <Gate authRejected={authRejected} onToken={setToken} />}
    </>
  );
}

/**
 * The gate: all that is seen of the application until a token arrives.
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
