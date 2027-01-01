import { type FormEvent, useEffect, useRef, useState } from 'react';
import { type AuthRealm, readToken, rememberToken } from '../api/client.ts';
import { copyText } from '../lib/copy.ts';
import { gateText } from '../lib/gateText.ts';
import { IS_MAC } from '../lib/shortcuts.ts';
import { BrandMark } from './Brand.tsx';
import { NAMES } from './names.ts';

/** Named for the platform, because "press the copy key" is not something anyone has ever pressed. */
const COPY_KEY = IS_MAC ? '⌘C' : 'Ctrl+C';

/**
 * All that is seen of the program until it has a key: the command that opens it, and a field for the
 * link that the command prints.
 */
export function Gate({
  authRejected,
  onToken,
}: {
  authRejected: false | AuthRealm;
  onToken: (token: string, realm?: AuthRealm) => void;
}) {
  const { title, copy: explanation, command } = gateText(authRejected);
  const [copied, setCopied] = useState(false);
  /** The browser did not copy it, so the command is marked where it stands. */
  const [refused, setRefused] = useState(false);
  const [pasted, setPasted] = useState('');
  const [isWrong, setIsWrong] = useState(false);
  const line = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const isReady = pasted.trim() !== '';

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    const isDone = (await copyText(command)) === 'copied';
    setCopied(isDone);
    setRefused(!isDone);
    if (!isDone && line.current) window.getSelection()?.selectAllChildren(line.current);
  };

  const connect = (event: FormEvent) => {
    event.preventDefault();
    // Empty is not a mistake: the field was not used yet.
    if (!isReady) return field.current?.focus();
    const token = readToken(pasted);
    setIsWrong(!token);
    if (!token) return;
    const realm: AuthRealm =
      /[#?&]companion=/.test(pasted) || token.startsWith('salv_') ? 'companion-readonly' : 'owner';
    rememberToken(token, realm);
    onToken(token, realm);
  };

  return (
    <div className="sp sp-shell">
      <main className="sp-pane gate">
        <div className="sp-begin">
          <BrandMark size={34} decorative />
          <h1 className="gate-title" role={authRejected ? 'alert' : undefined}>
            {title}
          </h1>
          <p>{explanation}</p>
          <div className="gate-line gate-cmd">
            <code ref={line}>{command}</code>
            <button
              type="button"
              className={isReady ? 'sp-btn' : 'sp-act'}
              onClick={() => void copy()}
            >
              <span className={copied ? 'sr-only' : undefined}>{NAMES.copyCommand}</span>
              {copied && <span aria-hidden="true">Copied</span>}
            </button>
          </div>
          {refused && (
            <p className="sp-note" role="status">
              Command selected. Press {COPY_KEY} to copy.
            </p>
          )}
          <form className="gate-line gate-paste" onSubmit={connect}>
            <input
              id="gate-token-input"
              ref={field}
              value={pasted}
              onChange={(event) => {
                setPasted(event.target.value);
                setIsWrong(false);
              }}
              placeholder="Link Or Key"
              aria-label="Daemon token, or a URL containing it"
              aria-invalid={isWrong || undefined}
              spellCheck={false}
              autoComplete="off"
            />
            <button type="submit" className={isReady ? 'sp-act' : 'sp-btn'}>
              Connect
            </button>
          </form>
          {isWrong && (
            <p className="gate-wrong" role="alert">
              That does not look like a Salidium link or key. Paste the URL printed by{' '}
              <code>{command}</code> and try again.
            </p>
          )}
          <span className="sr-only" aria-live="polite">
            {copied ? 'Copied' : ''}
          </span>
        </div>
      </main>
    </div>
  );
}
