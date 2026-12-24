import { lineDelta } from '@salidium/core';
import type { SessionStatus, SessionSummary } from '@salidium/protocol';
import { useEffect, useMemo, useState } from 'react';
import { providerIcon, providerKey, providerLabel } from '../lib/providerLabel.ts';
import {
  formatCompactAge,
  formatCompactCount,
  groupSidebarSessions,
  isSessionLive,
  needsCheck,
  resolveSessionProject,
  resolveSessionTrust,
  resolveSidebarTitle,
  type SidebarFilterKind,
  type SidebarGroupMode,
} from '../lib/sessionHygiene.ts';
import { useScrollState } from '../lib/useScrollState.ts';
import { NOTHING_RECORDED, useAppStore } from '../store/appStore.ts';
import { Icon } from './Icon.tsx';
import { Loading } from './Loading.tsx';

const GROUP_MODE_KEY = 'salidium:sidebar-group-mode';
const DEFAULT_PROJECT_PREVIEW = 5;

function readInitialGroupMode(): SidebarGroupMode {
  if (typeof localStorage === 'undefined') return 'project';
  return localStorage.getItem(GROUP_MODE_KEY) === 'recent' ? 'recent' : 'project';
}

export function statusGlyph(status: SessionStatus): { glyph: string; label: string; cls: string } {
  switch (status) {
    case 'working':
      return { glyph: '●', label: 'Working', cls: 'st-working' };
    case 'waiting':
      return { glyph: '◐', label: 'Waiting for you', cls: 'st-waiting' };
    case 'idle':
      return { glyph: '○', label: 'Idle', cls: 'st-idle' };
    case 'ended':
      return { glyph: '◌', label: 'Ended', cls: 'st-ended' };
    default:
      return { glyph: '·', label: 'Unknown', cls: 'st-unknown' };
  }
}

function isEmpty(s: SessionSummary): boolean {
  return (
    !s.title && s.counts.turns === 0 && s.counts.toolCalls === 0 && s.counts.filesChanged === 0
  );
}

function haystack(s: SessionSummary): string {
  const worktree = `${s.worktree?.name ?? ''} ${s.worktree?.branch ?? ''}`;
  return `${s.title ?? ''} ${s.repoRoot ?? ''} ${s.cwd ?? ''} ${worktree} ${s.providerSessionId}`.toLowerCase();
}

function matcher(query: string): (s: SessionSummary) => boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return () => true;
  return (s) => {
    const hay = haystack(s);
    return terms.every((t) => hay.includes(t));
  };
}

const SEARCH_QUIET_MS = 150;

export function SessionList({ now }: { now: number }) {
  const order = useAppStore((s) => s.sessionOrder);
  const sessions = useAppStore((s) => s.sessions);
  const selectedId = useAppStore((s) => s.selectedId);
  const loaded = useAppStore((s) => s.sessionsLoaded);
  const select = useAppStore((s) => s.select);
  const query = useAppStore((s) => s.sessionQuery);
  const setQuery = useAppStore((s) => s.setSessionQuery);
  const api = useAppStore((s) => s.api);
  const search = useAppStore((s) => s.sessionSearch);
  const setSearch = useAppStore((s) => s.setSessionSearch);
  const scrollRef = useScrollState<HTMLDivElement>();
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>(readInitialGroupMode);
  const [filterKind, setFilterKind] = useState<SidebarFilterKind>('all');
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(() => new Set());
  const q = query.trim();

  const toggleGroupMode = () => {
    setGroupMode((prev) => {
      const next: SidebarGroupMode = prev === 'project' ? 'recent' : 'project';
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(GROUP_MODE_KEY, next);
      }
      return next;
    });
  };

  const toggleExpandProject = (key: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  useEffect(() => {
    if (!api) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      api
        .searchSessions(q, { limit: q ? undefined : 0, signal: ctl.signal })
        .then(setSearch, () => {});
    }, SEARCH_QUIET_MS);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [api, q, setSearch]);

  const answer = search?.query === q ? search : undefined;
  const rows = useMemo(() => {
    if (answer?.ids) {
      return answer.ids.map((id) => sessions[id]).filter((s): s is SessionSummary => Boolean(s));
    }
    return order
      .map((id) => sessions[id])
      .filter((s): s is SessionSummary => Boolean(s))
      .filter(matcher(q));
  }, [answer, sessions, order, q]);

  const empty = useMemo(() => rows.filter(isEmpty), [rows]);
  const real = useMemo(() => rows.filter((s) => !isEmpty(s)), [rows]);

  const activeCount = useMemo(() => real.filter((s) => isSessionLive(s, now)).length, [real, now]);
  const uncheckedCount = useMemo(() => real.filter((s) => needsCheck(s, now)).length, [real, now]);
  const verifiedCount = useMemo(
    () => real.filter((s) => resolveSessionTrust(s, now).kind === 'verified').length,
    [real, now],
  );

  const effectiveFilter: SidebarFilterKind =
    filterKind === 'active' && activeCount === 0
      ? 'all'
      : filterKind === 'verified' && verifiedCount === 0
        ? 'all'
        : filterKind;

  const groups = useMemo(
    () => groupSidebarSessions(real, { mode: groupMode, filter: effectiveFilter, now }),
    [real, groupMode, effectiveFilter, now],
  );

  if (!loaded) {
    return (
      <div className="side-empty">
        <Loading label="Loading sessions" />
      </div>
    );
  }
  if (order.length === 0) {
    return (
      <div className="side-empty">
        <p>No agent sessions yet.</p>
        <p className="muted">
          Start a Claude Code or Codex session and it will appear here within a second.
        </p>
      </div>
    );
  }

  const filtering = q.length > 0 || effectiveFilter !== 'all';
  const searched = search?.total;
  const matched = answer?.matched;
  const hidden =
    matched !== undefined && matched > 0 && searched !== undefined ? searched - matched : 0;
  const windowed = matched !== undefined && matched > rows.length;

  return (
    <>
      <Find query={query} setQuery={setQuery} />
      <div className="side-bar-controls">
        <fieldset className="side-filter-pills" aria-label="Filter sessions">
          <legend className="sr-only">Filter sessions</legend>
          <button
            type="button"
            className={`side-pill ${effectiveFilter === 'all' ? 'is-on' : ''}`}
            data-filter="all"
            aria-pressed={effectiveFilter === 'all'}
            onClick={() => setFilterKind('all')}
          >
            All
          </button>
          {activeCount > 0 && (
            <button
              type="button"
              className={`side-pill ${effectiveFilter === 'active' ? 'is-on' : ''}`}
              data-filter="active"
              aria-pressed={effectiveFilter === 'active'}
              onClick={() => setFilterKind((cur) => (cur === 'active' ? 'all' : 'active'))}
            >
              <span className="side-pill-dot is-live" aria-hidden="true" />
              <span>Active</span>
              <span className="side-pill-num num">{activeCount}</span>
            </button>
          )}
          {uncheckedCount > 0 && (
            <button
              type="button"
              className={`side-pill ${effectiveFilter === 'unchecked' ? 'is-on' : ''}`}
              data-filter="unchecked"
              aria-pressed={effectiveFilter === 'unchecked'}
              onClick={() => setFilterKind((cur) => (cur === 'unchecked' ? 'all' : 'unchecked'))}
            >
              <span className="side-pill-dot is-warn" aria-hidden="true" />
              <span>Unchecked</span>
            </button>
          )}
          {verifiedCount > 0 && (
            <button
              type="button"
              className={`side-pill ${effectiveFilter === 'verified' ? 'is-on' : ''}`}
              data-filter="verified"
              aria-pressed={effectiveFilter === 'verified'}
              onClick={() => setFilterKind((cur) => (cur === 'verified' ? 'all' : 'verified'))}
            >
              <span className="side-pill-dot is-ok" aria-hidden="true" />
              <span>Verified</span>
            </button>
          )}
        </fieldset>
        <button
          type="button"
          className="side-group-toggle"
          onClick={toggleGroupMode}
          title={
            groupMode === 'project'
              ? 'Grouped by project. Switch to recent timeline'
              : 'Grouped by recency. Switch to project folders'
          }
          data-testid="sidebar-group-toggle"
        >
          <Icon name={groupMode === 'project' ? 'folder' : 'history'} />
          <span>{groupMode === 'project' ? 'Projects' : 'Recent'}</span>
        </button>
      </div>

      <div className="side-scroll scroll-fade" ref={scrollRef}>
        {groups.map((group) => {
          const isProjectGroup = group.kind === 'project';
          const isExpanded =
            !isProjectGroup ||
            q.length > 0 ||
            expandedProjects.has(group.key) ||
            group.items.length <= DEFAULT_PROJECT_PREVIEW;

          let visibleItems = group.items;
          let hiddenInGroup = 0;
          if (!isExpanded) {
            const top = group.items.slice(0, DEFAULT_PROJECT_PREVIEW);
            const selectedOutside = group.items.find(
              (item) => item.id === selectedId && !top.some((t) => t.id === item.id),
            );
            visibleItems = selectedOutside ? [...top, selectedOutside] : top;
            hiddenInGroup = Math.max(0, group.items.length - visibleItems.length);
          }

          return (
            <Group
              key={group.key}
              foldKey={group.key}
              title={group.title}
              kind={group.kind}
              count={group.items.length}
              filtering={filtering}
            >
              <ul className="session-list" aria-label={group.title}>
                {visibleItems.map((s) => (
                  <SessionRow
                    key={s.id}
                    s={s}
                    selected={s.id === selectedId}
                    now={now}
                    insideProjectGroup={isProjectGroup}
                    onSelect={() => select(s.id)}
                  />
                ))}
                {isProjectGroup &&
                  group.items.length > DEFAULT_PROJECT_PREVIEW &&
                  q.length === 0 && (
                    <li className="session-more-row">
                      <button
                        type="button"
                        className="session-more-btn"
                        onClick={() => toggleExpandProject(group.key)}
                      >
                        {hiddenInGroup > 0 ? `Show ${hiddenInGroup} older` : 'Show fewer'}
                      </button>
                    </li>
                  )}
              </ul>
            </Group>
          );
        })}

        {groups.length === 0 && effectiveFilter !== 'all' && (
          <p className="side-none">No sessions match this filter.</p>
        )}

        {empty.length > 0 && effectiveFilter === 'all' && (
          <Group
            foldKey={NOTHING_RECORDED}
            title={NOTHING_RECORDED}
            kind="time"
            count={empty.length}
            filtering={q.length > 0}
            title2="Sessions that started and ended without running a turn"
          >
            <ul className="session-list is-quiet" aria-label="Sessions with nothing recorded">
              {[...empty]
                .sort((a, b) =>
                  (b.lastEventAt ?? b.startedAt ?? '').localeCompare(
                    a.lastEventAt ?? a.startedAt ?? '',
                  ),
                )
                .map((s) => (
                  <SessionRow
                    key={s.id}
                    s={s}
                    selected={s.id === selectedId}
                    now={now}
                    insideProjectGroup={false}
                    onSelect={() => select(s.id)}
                  />
                ))}
            </ul>
          </Group>
        )}

        {!filtering && searched !== undefined && searched > rows.length && (
          <p className="side-hidden">
            {rows.length} of {searched} sessions
          </p>
        )}
        {q.length > 0 && matched === 0 && searched !== undefined && (
          <p className="side-none">
            Nothing matches <strong>{query}</strong>.
            <span className="muted"> {searched} searched by name, repo and id.</span>
          </p>
        )}
        {q.length > 0 && windowed && (
          <p className="side-hidden">
            Showing the newest {rows.length} of {matched} matches
          </p>
        )}
        {q.length > 0 && hidden > 0 && (
          <p className="side-hidden">
            {hidden} {hidden === 1 ? 'session' : 'sessions'} hidden by the filter
          </p>
        )}
      </div>
    </>
  );
}

function Find({ query, setQuery }: { query: string; setQuery: (q: string) => void }) {
  return (
    <div className="side-find">
      <span className="side-find-mark" aria-hidden="true">
        <Icon name="search" />
      </span>
      <input
        className="field side-find-field"
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Find a session"
        aria-label="Find a session by name, repo or id"
        spellCheck={false}
        autoComplete="off"
      />
      {query !== '' && (
        <button
          type="button"
          className="btn btn-icon side-find-clear"
          onClick={() => setQuery('')}
          title="Clear the filter"
        >
          <Icon name="close" />
          <span className="sr-only">Clear the filter</span>
        </button>
      )}
    </div>
  );
}

function Group({
  foldKey,
  title,
  kind,
  count,
  filtering,
  title2,
  children,
}: {
  foldKey: string;
  title: string;
  kind: 'active' | 'project' | 'time';
  count: number;
  filtering: boolean;
  title2?: string;
  children: React.ReactNode;
}) {
  const folded = useAppStore((s) => s.folded.includes(foldKey));
  const toggleFold = useAppStore((s) => s.toggleFold);
  const open = filtering || !folded;
  return (
    <section className={`side-section is-group-${kind}`}>
      <h2 className="side-section-h">
        <button
          type="button"
          className="side-section-head is-toggle"
          onClick={() => toggleFold(foldKey)}
          aria-expanded={open}
          title={title2 ?? (open ? `Collapse ${title}` : `Expand ${title}`)}
        >
          <span className={`side-chev ${open ? 'is-open' : ''}`} aria-hidden="true">
            ›
          </span>
          {kind === 'active' && <span className="side-group-dot is-live" aria-hidden="true" />}
          {kind === 'project' && <Icon name="folder" />}
          <span className="side-section-title">{title}</span>
          <span className="side-section-count num">{count}</span>
        </button>
      </h2>
      {open && children}
    </section>
  );
}

export function SessionRow({
  s,
  selected,
  now,
  insideProjectGroup = false,
  onSelect,
}: {
  s: SessionSummary;
  selected: boolean;
  now: number;
  insideProjectGroup?: boolean;
  onSelect: () => void;
}) {
  const empty = isEmpty(s);
  const project = resolveSessionProject(s);
  const { title, subtitle, rawTitle } = resolveSidebarTitle(s, empty, { insideProjectGroup });
  const trust = resolveSessionTrust(s, now);

  const contextParts: string[] = [];
  if (!empty) {
    if (!insideProjectGroup && project !== 'Other' && project !== title) {
      contextParts.push(project);
    }
    if (subtitle && subtitle !== title && subtitle !== project) {
      contextParts.push(subtitle);
    }
    if (contextParts.length === 0 && s.counts.filesChanged > 0 && !title.includes('file')) {
      contextParts.push(
        `${s.counts.filesChanged} ${s.counts.filesChanged === 1 ? 'file' : 'files'}`,
      );
    }
    if (contextParts.length === 0 && s.counts.turns > 0) {
      contextParts.push(`${s.counts.turns} ${s.counts.turns === 1 ? 'turn' : 'turns'}`);
    }
  }
  const contextLine = contextParts.join(' · ');

  const hasDiff =
    !empty && s.counts.filesChanged > 0 && (s.counts.linesAdded > 0 || s.counts.linesRemoved > 0);
  const showSubRow = Boolean(!empty || contextLine || hasDiff);

  const age = formatCompactAge(s.lastEventAt ?? s.startedAt, now);
  const ariaLabel = [
    title,
    project !== 'Other' && project !== title && `in ${project}`,
    trust.label,
    trust.warningSummary,
  ]
    .filter(Boolean)
    .join(', ');

  const tooltip = [
    rawTitle,
    trust.label,
    trust.warningSummary
      ? trust.warningGroups > 1
        ? `${trust.warningGroups} warnings: ${trust.warningSummary}`
        : `Warning: ${trust.warningSummary}`
      : undefined,
    hasDiff ? lineDelta(s.counts) : undefined,
    providerLabel(s.provider),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <li>
      <button
        type="button"
        className={`session-row ${selected ? 'is-selected' : ''} ${showSubRow ? 'has-sub' : ''}`}
        onClick={onSelect}
        aria-current={selected ? 'true' : undefined}
        aria-label={ariaLabel}
        title={tooltip}
      >
        <div className="session-row-top">
          <span
            className={`session-trust-glyph is-${trust.kind} ${trust.kind === 'verified' ? 'session-verified-mark' : ''}`}
            title={trust.label}
            aria-hidden="true"
          >
            {trust.kind === 'verified' ? (
              <Icon name="check" />
            ) : trust.kind === 'failed' ? (
              <Icon name="close" />
            ) : trust.kind === 'working' ? (
              <span className="trust-dot is-live" />
            ) : trust.kind === 'waiting' ? (
              <span className="trust-dot is-waiting" />
            ) : trust.kind === 'unchecked' ? (
              <svg
                className="trust-ring-svg"
                width="11"
                height="11"
                viewBox="0 0 12 12"
                aria-hidden="true"
              >
                <circle cx="6" cy="6" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            ) : (
              <svg
                className="trust-dot-svg"
                width="11"
                height="11"
                viewBox="0 0 12 12"
                aria-hidden="true"
              >
                <circle cx="6" cy="6" r="2.1" fill="currentColor" />
              </svg>
            )}
          </span>
          <span className="session-title">{title}</span>
          {trust.failing && trust.kind !== 'failed' && (
            <span className="session-trust-glyph is-failed" title="Check failed" aria-hidden="true">
              <Icon name="close" />
            </span>
          )}
          {age && (
            <span className="session-when mono" title="Last activity">
              {age}
            </span>
          )}
        </div>

        {showSubRow && (
          <div className="session-row-sub" aria-hidden="true">
            <span
              className="session-provider-mark"
              data-provider={providerKey(s.provider)}
              title={providerLabel(s.provider)}
            >
              <Icon name={providerIcon(s.provider)} />
            </span>
            <span className="session-sub-context">{contextLine || providerLabel(s.provider)}</span>
            {hasDiff && (
              <span className="session-sub-diff mono num">
                {s.counts.linesUnknown && 'at least '}
                <span className="add">+{formatCompactCount(s.counts.linesAdded)}</span>
                {s.counts.linesRemoved > 0 && (
                  <>
                    {' '}
                    <span className="del">-{formatCompactCount(s.counts.linesRemoved)}</span>
                  </>
                )}
              </span>
            )}
          </div>
        )}
      </button>
    </li>
  );
}
