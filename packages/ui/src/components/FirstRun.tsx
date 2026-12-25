import { LABELS } from '@salidium/core/facts';
import { useEffect, useRef, useState } from 'react';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { copyText } from '../lib/copy.ts';
import { activeExplanationMode } from '../lib/explanationMode.ts';
import { SETTINGS_KEY } from '../lib/shortcuts.ts';
import { usePublishedHeight } from '../lib/usePublishedHeight.ts';
import { useAppStore } from '../store/appStore.ts';
import { DOCS, ThemeToggle, ToolButton } from './Controls.tsx';
import { openExplorer } from './explorer/place.ts';
import { Icon } from './Icon.tsx';
import { TopbarStatusPills } from './TopbarStatusPills.tsx';

/** The same visible model control exists before the first session, when defaults matter most. */
export function FirstRun() {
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
                icon="map"
                label={LABELS.explorer}
                title={LABELS.explorer}
                onClick={openExplorer}
              />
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
