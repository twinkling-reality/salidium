import { useEffect, useState } from 'react';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { CLI } from '../lib/cli.ts';
import { copyText } from '../lib/copy.ts';
import { basename, shortHome } from '../lib/format.ts';
import { useAppStore } from '../store/appStore.ts';
import { Icon } from './Icon.tsx';

/** A path as one shell word, so the command can be pasted as shown. */
export function shellWord(path: string): string {
  return /^[A-Za-z0-9_./~+-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

/**
 * Scoped permission grant card for allowing Salidium to read a local Git repository's
 * committed tree for Project Map. Anchors the primary action directly in the header beside
 * the repository identity, communicates trust boundaries in three scannable points, and
 * tucks the terminal CLI alternative behind a clean progressive disclosure.
 */
export function RepoAccessCard({
  root,
  onAllowRepository,
  allowing = false,
  allowError,
  buttonLabel = 'Allow this repository',
}: {
  root: string;
  onAllowRepository?: (root: string) => void;
  allowing?: boolean;
  allowError?: string;
  buttonLabel?: string;
}) {
  const readOnly = useAppStore((s) => s.authRealm === 'companion-readonly');
  const [copied, setCopied] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const allowCmd = `${CLI} map allow ${shellWord(root)}`;
  const revokeCmd = `${CLI} map revoke ${shellWord(root)}`;
  const repoName = basename(root) || shortHome(root);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);

  useEffect(() => {
    if (!copiedPrompt) return;
    const t = setTimeout(() => setCopiedPrompt(false), 1800);
    return () => clearTimeout(t);
  }, [copiedPrompt]);

  const identity = (
    <div className="repo-grant-id">
      <span className="repo-grant-icon" aria-hidden="true">
        <Icon name="folder" />
      </span>
      <div className="repo-grant-titles">
        <span className="repo-grant-name">{repoName}</span>
        <span className="repo-grant-path mono" title={root}>
          <bdi>{shortHome(root)}</bdi>
        </span>
      </div>
    </div>
  );
  if (readOnly)
    return (
      <div className="repo-grant">
        <div className="repo-grant-head">{identity}</div>
        <p className="repo-grant-lead">
          Project Map is not allowed for this repository. That is decided on the computer that runs
          Salidium.
        </p>
      </div>
    );

  return (
    <div className="repo-grant">
      <div className="repo-grant-head">
        {identity}
        {onAllowRepository && (
          <button
            type="button"
            className="btn btn-accent repo-grant-cta"
            disabled={allowing}
            onClick={() => onAllowRepository(root)}
          >
            {allowing ? 'Allowing…' : buttonLabel}
          </button>
        )}
      </div>

      <p className="repo-grant-lead">
        Allow local read-only mapping to see which modules and files connect to these changes.
      </p>

      <ul className="repo-grant-scope">
        <li>
          <Icon name="check" />
          <span>Reads committed Git history only, never your working tree</span>
        </li>
        <li>
          <Icon name="check" />
          <span>Runs locally on demand when you open Project Map</span>
        </li>
        <li>
          <Icon name="check" />
          <span>Revocable anytime with one command</span>
        </li>
      </ul>

      {allowError && (
        <p className="repo-grant-error" role="alert">
          {allowError}
        </p>
      )}

      <details className="repo-grant-cli">
        <summary>Or allow from your terminal</summary>
        <div className="repo-grant-cli-body">
          <div className="repo-grant-cmd">
            <span className="repo-grant-prompt mono" aria-hidden="true">
              $
            </span>
            <code className="mono">{allowCmd}</code>
            <button
              type="button"
              className={`repo-grant-copy ${copied ? 'is-copied' : ''}`}
              onClick={() => {
                void copyText(allowCmd).then((res) => {
                  if (res === 'copied') setCopied(true);
                });
              }}
              title={copied ? 'Copied' : 'Copy command'}
              aria-label={copied ? 'Copied command' : 'Copy allow command'}
            >
              <Icon name={copied ? 'check' : 'copy'} />
            </button>
          </div>
          <div className="repo-grant-cli-foot">
            <p className="repo-grant-revoke">
              Revoke anytime: <code className="mono">{revokeCmd}</code>
            </p>
            <button
              type="button"
              className={`agent-prompt-link ${copiedPrompt ? 'is-copied' : ''}`}
              onClick={() => {
                void copyText(
                  buildSetupAgentPrompt('repo-map-allow', { command: allowCmd, repoPath: root }),
                ).then((res) => {
                  if (res === 'copied') setCopiedPrompt(true);
                });
              }}
            >
              <Icon name={copiedPrompt ? 'check' : 'copy'} />
              <span>{copiedPrompt ? 'Copied agent prompt' : 'Copy prompt for agent'}</span>
            </button>
          </div>
        </div>
      </details>
    </div>
  );
}
