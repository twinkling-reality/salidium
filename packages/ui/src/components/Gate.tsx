import { type FormEvent, useEffect, useRef, useState } from 'react';
import { type AuthRealm, readToken, rememberToken } from '../api/client.ts';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { copyText } from '../lib/copy.ts';
import { gateText } from '../lib/gateText.ts';
import { IS_MAC } from '../lib/shortcuts.ts';
import { BrandMark } from './Brand.tsx';
import { NAMES } from './names.ts';
import { ByHand } from './session/parts.tsx';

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
  const request = buildSetupAgentPrompt('connect-gate', { command });
  const [copied, setCopied] = useState<'command' | 'request'>();
  /** What the browser did not copy: the command is marked where it stands, the request opens below. */
  const [refused, setRefused] = useState<'command' | 'request'>();
  const [pasted, setPasted] = useState('');
  const [isWrong, setIsWrong] = useState(false);
  const line = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const isReady = pasted.trim() !== '';

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (what: 'command' | 'request') => {
    const isDone = (await copyText(what === 'command' ? command : request)) === 'copied';
    setCopied(isDone ? what : undefined);
    setRefused(isDone ? undefined : what);
    if (!isDone && what === 'command' && line.current)
      window.getSelection()?.selectAllChildren(line.current);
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

  const press = (what: 'command' | 'request', name: string, className: string) => (
    <button type="button" className={className} onClick={() => void copy(what)}>
      <span className={copied === what ? 'sr-only' : undefined}>{name}</span>
      {copied === what && <span aria-hidden="true">Copied</span>}
    </button>
  );

  return (
    <div className="sp sp-shell">
      <main className="sp-pane gate">
        <div className="sp-begin">
          <BrandMark size={30} decorative />
          <h1 className="gate-title" role={authRejected ? 'alert' : undefined}>
            {title}
          </h1>
          <p>{explanation}</p>
          <div className="gate-line gate-cmd">
            <code ref={line}>{command}</code>
            {press('command', NAMES.copyCommand, isReady ? 'sp-btn' : 'sp-act')}
          </div>
          {refused === 'command' && (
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
          {/* The command of a paired device runs on another computer, where its agent is not. */}
          {authRejected !== 'companion-readonly' &&
            press('request', NAMES.copyForAgent, 'sp-btn gate-agent')}
          {refused === 'request' && <ByHand text={request} onClose={() => setRefused(undefined)} />}
          <span className="sr-only" aria-live="polite">
            {copied ? 'Copied' : ''}
          </span>
        </div>
      </main>
    </div>
  );
}
