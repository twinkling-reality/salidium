import type { SessionStructuralSummary, SessionView } from '@salidium/core';
import { useCallback, useEffect, useState } from 'react';
import {
  buildFixIssuesPrompt,
  buildSessionHandoffPrompt,
  buildSessionMarkdownSummary,
  hasSessionOpenIssues,
} from '../lib/agentPrompts.ts';
import { copyText } from '../lib/copy.ts';
import { useDismiss } from './Controls.tsx';
import { Icon } from './Icon.tsx';

export interface AgentCopyButtonProps {
  sessionId: string;
  title?: string;
  cwd?: string;
  gitBranch?: string;
  provider?: string;
  view: SessionView;
  structural?: SessionStructuralSummary | null;
}

/**
 * Single canonical session handoff control modeled on documentation "Copy page" split buttons.
 * Default click copies a grounded, paste-ready prompt for Claude Code, Codex, or Cursor; the
 * chevron exposes targeted fix prompts and clean Markdown summaries without cluttering the bar.
 */
export function AgentCopyButton({
  sessionId,
  title,
  cwd,
  gitBranch,
  provider,
  view,
  structural,
}: AgentCopyButtonProps) {
  const [open, setOpen] = useState(false);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const wrapRef = useDismiss(open, close);

  useEffect(() => {
    if (!copiedLabel && !refused) return;
    const t = setTimeout(() => {
      setCopiedLabel(null);
      setRefused(false);
    }, 1900);
    return () => clearTimeout(t);
  }, [copiedLabel, refused]);

  const promptInput = { sessionId, title, cwd, gitBranch, provider, view, structural };
  const openIssues = hasSessionOpenIssues(view, structural, cwd);

  const runCopy = (text: string, feedback: string) => {
    setOpen(false);
    void copyText(text).then((res) => {
      setCopiedLabel(res === 'copied' ? feedback : null);
      setRefused(res === 'refused');
    });
  };

  return (
    <div className={`pop agent-copy-split ${copiedLabel ? 'is-copied' : ''}`} ref={wrapRef}>
      <button
        type="button"
        className="agent-copy-main"
        data-testid="copy-for-agent-btn"
        title="Copy a grounded handoff prompt to paste into Claude Code, Codex, or Cursor"
        onClick={() => runCopy(buildSessionHandoffPrompt(promptInput), 'Copied')}
      >
        <Icon name={copiedLabel ? 'check' : 'copy'} />
        <span>{copiedLabel ?? (refused ? 'Copy failed' : 'Copy for agent')}</span>
      </button>
      <button
        type="button"
        className={`agent-copy-more ${open ? 'is-on' : ''}`}
        data-testid="copy-for-agent-menu-btn"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="More copy for agent options"
        title="More copy options"
        onClick={() => setOpen((was) => !was)}
      >
        <Icon name="chevron-down" />
      </button>

      <div
        className={`pop-panel agent-copy-menu arrives ${open ? 'is-open' : ''}`}
        role="menu"
        aria-label="Copy for agent options"
        aria-hidden={!open || undefined}
        inert={!open}
      >
        <button
          type="button"
          className="agent-copy-item"
          role="menuitem"
          onClick={() => runCopy(buildSessionHandoffPrompt(promptInput), 'Copied prompt')}
        >
          <span className="agent-copy-item-title">Copy handoff prompt</span>
          <span className="agent-copy-item-sub">Changed files, checks, and next step</span>
        </button>

        {openIssues && (
          <button
            type="button"
            className="agent-copy-item"
            role="menuitem"
            onClick={() => runCopy(buildFixIssuesPrompt(promptInput), 'Copied fix prompt')}
          >
            <span className="agent-copy-item-title">Copy fix prompt</span>
            <span className="agent-copy-item-sub">
              Only unverified edits, failures, and warnings
            </span>
          </button>
        )}

        <button
          type="button"
          className="agent-copy-item"
          role="menuitem"
          onClick={() => runCopy(buildSessionMarkdownSummary(promptInput), 'Copied summary')}
        >
          <span className="agent-copy-item-title">Copy Markdown summary</span>
          <span className="agent-copy-item-sub">Clean brief for PRs, issues, or notes</span>
        </button>

        <div className="agent-copy-foot">Paste into Claude Code, Codex, or Cursor</div>
      </div>

      <span className="sr-only" aria-live="polite">
        {copiedLabel ? `${copiedLabel} to clipboard` : ''}
        {refused ? 'Copy failed. The browser refused the clipboard.' : ''}
      </span>
    </div>
  );
}
