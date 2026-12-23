/**
 * Adaptive Left Workspace Sidebar for Explorer mode.
 *
 * Lives inside the exact same `.side` rail (`--bg-subtle`) as `SessionList`, adapting
 * cleanly when switching `[Sessions | Explorer]` so Repositories, Workspace views
 * (`Structure map`, `Local edits`, `Repo health`, `History`, `Compare`), and sessions
 * touching the active repository all feel like one unified app.
 */
import { type FormEvent, useMemo, useState } from 'react';
import '../../styles/explorer.css';
import { cleanSessionTitle, relativeTime } from '../../lib/format.ts';
import { providerIcon, providerKey } from '../../lib/providerLabel.ts';
import { useAppStore } from '../../store/appStore.ts';
import { type ExplorerDrawerTab, useExplorerNavStore } from '../../store/explorerNavStore.ts';
import { Icon, type IconName } from '../Icon.tsx';

export interface ExplorerSidebarProps {
  now: number;
  onOpenSession: (sessionId: string) => void;
}

const TRUST_ZONE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'personal', label: 'Personal' },
  { value: 'oss-reference', label: 'OSS reference' },
  { value: 'internal', label: 'Internal' },
  { value: 'client:default', label: 'Client (isolated)' },
];

const WORKSPACE_VIEWS: Array<{
  id: ExplorerDrawerTab | null;
  label: string;
  icon: IconName;
  shortcut?: string;
}> = [
  { id: null, label: 'Structure map', icon: 'map', shortcut: '1' },
  { id: 'edits', label: 'Local edits', icon: 'diff', shortcut: '2' },
  { id: 'health', label: 'Repo health', icon: 'pulse', shortcut: '3' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'compare', label: 'Compare', icon: 'table' },
];

export function ExplorerSidebar({ now, onOpenSession }: ExplorerSidebarProps) {
  const repos = useExplorerNavStore((s) => s.repos);
  const selectedRepoId = useExplorerNavStore((s) => s.selectedRepoId);
  const drawerTab = useExplorerNavStore((s) => s.drawerTab);
  const changedFilesCount = useExplorerNavStore((s) => s.changedFilesCount);
  const violationsCount = useExplorerNavStore((s) => s.violationsCount);
  const healthFindingsCount = useExplorerNavStore((s) => s.healthFindingsCount);
  const addRepoOpen = useExplorerNavStore((s) => s.addRepoOpen);
  const registering = useExplorerNavStore((s) => s.registering);
  const registerError = useExplorerNavStore((s) => s.registerError);
  const onSelectRepo = useExplorerNavStore((s) => s.onSelectRepo);
  const onOpenDrawer = useExplorerNavStore((s) => s.onOpenDrawer);
  const onRegisterRepo = useExplorerNavStore((s) => s.onRegisterRepo);
  const setAddRepoOpen = useExplorerNavStore((s) => s.setAddRepoOpen);

  const sessionOrder = useAppStore((s) => s.sessionOrder);
  const sessionsMap = useAppStore((s) => s.sessions);

  const [pathInput, setPathInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [trustZone, setTrustZone] = useState<string>('personal');
  const [ndaLock, setNdaLock] = useState(false);

  const activeRepo = useMemo(
    () => repos.find((r) => r.repoId === selectedRepoId) ?? null,
    [repos, selectedRepoId],
  );

  const { matchedSessions, showingFallbackRecent } = useMemo(() => {
    const all = sessionOrder
      .map((id) => sessionsMap[id])
      .filter((s): s is NonNullable<typeof s> => Boolean(s));
    if (!activeRepo) {
      return { matchedSessions: all.slice(0, 4), showingFallbackRecent: true };
    }
    const needle = activeRepo.displayName.toLowerCase();
    const repoMatches = all.filter((s) => {
      const rootName = (s.repoRoot || s.cwd || '').split('/').filter(Boolean).pop()?.toLowerCase();
      return rootName === needle;
    });
    if (repoMatches.length > 0) {
      return { matchedSessions: repoMatches.slice(0, 5), showingFallbackRecent: false };
    }
    return { matchedSessions: all.slice(0, 3), showingFallbackRecent: true };
  }, [sessionOrder, sessionsMap, activeRepo]);

  const handleSubmitRepo = async (e: FormEvent) => {
    e.preventDefault();
    if (!pathInput.trim() || !onRegisterRepo) return;
    const ok = await onRegisterRepo({
      path: pathInput.trim(),
      label: labelInput.trim() || undefined,
      trustZone,
      ndaLock,
    });
    if (ok) {
      setPathInput('');
      setLabelInput('');
      setNdaLock(false);
      setAddRepoOpen(false);
    }
  };

  return (
    <div className="ex-rail" data-testid="explorer-sidebar">
      {/* Repositories */}
      <section className="ex-rail-section" aria-label="Repositories">
        <div className="ex-rail-head">
          <span className="ex-rail-kicker">Repositories</span>
          <button
            type="button"
            className="ex-rail-action"
            onClick={() => setAddRepoOpen(!addRepoOpen)}
            aria-expanded={addRepoOpen}
          >
            {addRepoOpen ? 'Cancel' : '+ Add'}
          </button>
        </div>

        {addRepoOpen && (
          <form className="ex-rail-add-form" onSubmit={(e) => void handleSubmitRepo(e)}>
            <input
              type="text"
              className="field ex-rail-input"
              placeholder="/path/to/repo"
              aria-label="Repository path"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
            />
            <input
              type="text"
              className="field ex-rail-input"
              placeholder="Display name (optional)"
              aria-label="Display name"
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
            />
            <select
              className="field ex-rail-input"
              aria-label="Trust zone"
              value={trustZone}
              onChange={(e) => setTrustZone(e.target.value)}
            >
              {TRUST_ZONE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <label className="ex-rail-check">
              <input
                type="checkbox"
                checked={ndaLock}
                onChange={(e) => setNdaLock(e.target.checked)}
              />
              <span>NDA isolation lock</span>
            </label>
            {registerError && (
              <p className="ex-rail-err" role="alert">
                {registerError}
              </p>
            )}
            <button
              type="submit"
              className="btn ex-btn-primary ex-rail-submit"
              disabled={registering || !pathInput.trim()}
            >
              {registering ? 'Indexing...' : 'Add repository'}
            </button>
          </form>
        )}

        <div className="ex-rail-list">
          {repos.length === 0 ? (
            <p className="ex-rail-empty">No repositories added yet.</p>
          ) : (
            repos.map((r) => {
              const isSelected = r.repoId === selectedRepoId;
              return (
                <button
                  key={r.repoId}
                  type="button"
                  className={`ex-rail-row ${isSelected ? 'is-active' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onSelectRepo?.(r.repoId)}
                  data-testid={`sidebar-repo-${r.repoId}`}
                >
                  <span className="ex-rail-row-ico" aria-hidden="true">
                    <Icon name="folder" />
                  </span>
                  <span className="ex-rail-row-label ex-truncate">{r.displayName}</span>
                  {r.ndaLock && <span className="ex-rail-tag mono">NDA</span>}
                  {isSelected && changedFilesCount > 0 ? (
                    <span className="ex-rail-count mono">{changedFilesCount}</span>
                  ) : r.dirty ? (
                    <span className="ex-rail-dirty-mark mono" title="Uncommitted edits">
                      M
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* Active Repo Views */}
      {activeRepo && (
        <section className="ex-rail-section" aria-label="Workspace views">
          <div className="ex-rail-head">
            <span className="ex-rail-kicker">Workspace</span>
          </div>
          <nav className="ex-rail-list" aria-label="Explorer views">
            {WORKSPACE_VIEWS.map((view) => {
              const isActive = drawerTab === view.id;
              const badgeCount =
                view.id === 'edits'
                  ? changedFilesCount
                  : view.id === 'health'
                    ? healthFindingsCount
                    : 0;
              return (
                <button
                  key={view.label}
                  type="button"
                  className={`ex-rail-row ${isActive ? 'is-active' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onOpenDrawer?.(view.id)}
                  data-testid={`sidebar-view-${view.id ?? 'map'}`}
                >
                  <span className="ex-rail-row-ico" aria-hidden="true">
                    <Icon name={view.icon} />
                  </span>
                  <span className="ex-rail-row-label">{view.label}</span>
                  {view.id === 'edits' && violationsCount > 0 && (
                    <span className="ex-rail-alert-count mono" title="Broken architectural rules">
                      {violationsCount}
                    </span>
                  )}
                  {badgeCount > 0 ? (
                    <span className="ex-rail-count mono">{badgeCount}</span>
                  ) : view.shortcut ? (
                    <span className="ex-rail-kbd mono">{view.shortcut}</span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </section>
      )}

      {/* Sessions connected to this repo (or recent sessions fallback) */}
      <section className="ex-rail-section ex-rail-sessions" aria-label="Connected sessions">
        <div className="ex-rail-head">
          <span className="ex-rail-kicker">
            {showingFallbackRecent ? 'Recent sessions' : 'Sessions in this repo'}
          </span>
        </div>
        {matchedSessions.length === 0 ? (
          <p className="ex-rail-empty">No coding sessions recorded yet.</p>
        ) : (
          <div className="ex-rail-list">
            {matchedSessions.map((s) => (
              <button
                key={s.id}
                type="button"
                className="ex-rail-row ex-rail-session-row"
                onClick={() => onOpenSession(s.id)}
              >
                <span
                  className="ex-rail-row-ico"
                  data-provider={providerKey(s.provider)}
                  aria-hidden="true"
                >
                  <Icon name={providerIcon(s.provider)} />
                </span>
                <span className="ex-rail-session-main">
                  <span className="ex-rail-row-label ex-truncate">
                    {cleanSessionTitle(s.title, s.repoRoot || s.cwd, s.id)}
                  </span>
                  <span className="ex-rail-session-meta mono">
                    {relativeTime(s.lastEventAt, now)}
                    {s.counts.filesChanged > 0 ? ` · ${s.counts.filesChanged}f` : ''}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
