import {
  byLines,
  countedFiles,
  type FileRow,
  lineDelta,
  openFailures,
  type SessionView,
  type VerificationRow,
} from '@salidium/core';
import { useMemo, useState } from 'react';
import { basename, dirname, shortPath, timeOfDay } from '../lib/format.ts';
import { fileVerificationBadge } from '../lib/outcome.ts';
import { partitionFiles } from '../lib/sessionHygiene.ts';
import { onTabListKey } from '../lib/tabKeys.ts';
import { useClamped } from '../lib/useClamped.ts';
import { CheckNote } from './CheckNote.tsx';
import { FileLines, FileSource } from './FileFacts.tsx';
import { FileLangMark, FileNameLabel } from './FileLangMark.tsx';
import { Icon } from './Icon.tsx';
import { SessionFlow } from './SessionFlow.tsx';

type EvidenceTab = 'files' | 'checks' | 'trail';

const OUTCOME_LABEL: Record<VerificationRow['outcome'], string> = {
  pass: 'Passing',
  fail: 'Failing',
  partial: 'Partial',
  unknown: 'Unclear',
};

function FileTrustGlyph({ row }: { row: FileRow }) {
  const badge = fileVerificationBadge(row);
  if (!badge.glyph) return <span className="ev-sheet-glyph" aria-hidden="true" />;
  if (badge.kind === 'test') {
    return (
      <span className="ev-sheet-glyph is-ok" title={badge.title} aria-hidden="true">
        <Icon name="check" />
      </span>
    );
  }
  if (badge.kind === 'static-check') {
    return (
      <span className="ev-sheet-glyph is-static" title={badge.title} aria-hidden="true">
        <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
          <rect
            x="6"
            y="1.8"
            width="5.8"
            height="5.8"
            rx="1"
            transform="rotate(45 6 1.8)"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
        </svg>
      </span>
    );
  }
  return (
    <span className="ev-sheet-glyph is-warn" title={badge.title} aria-hidden="true">
      <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
        <circle cx="6" cy="6" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </span>
  );
}

/** The checks that still fail, by name. */
export function stillFailingMethods(view: Pick<SessionView, 'verified'>): string[] {
  return [...new Set(openFailures(view.verified.runs).map((run) => run.method))];
}

/**
 * Proof, coverage, file churn, check runs, and execution trail for the current session.
 * Uses `partitionFiles` so every file count matches the Brief and Masthead by default.
 */
export function EvidenceSheet({
  view,
  cwd,
  onRef,
  onOpenChecks,
}: {
  view: SessionView;
  cwd: string;
  onRef: (ref: string) => void;
  onOpenChecks?: () => void;
}) {
  const [tab, setTab] = useState<EvidenceTab>('files');
  const [query, setQuery] = useState('');
  const [showHidden, setShowHidden] = useState(false);

  const { repoFiles, noiseFiles } = useMemo(
    () => partitionFiles(view.changes.files, cwd),
    [view.changes.files, cwd],
  );
  const activeFiles = showHidden
    ? view.changes.files
    : repoFiles.length > 0
      ? repoFiles
      : view.changes.files;
  const counted = useMemo(() => countedFiles(activeFiles), [activeFiles]);
  const coveredCount = counted.filter((f) => f.verifiedAfter).length;
  const coveragePct = counted.length > 0 ? Math.round((coveredCount / counted.length) * 100) : 0;

  const failingMethods = useMemo(() => stillFailingMethods(view), [view]);

  const rankedFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? activeFiles.filter((f) => shortPath(f.path, cwd).toLowerCase().includes(q))
      : activeFiles;
    return [...list].sort(byLines);
  }, [activeFiles, cwd, query]);

  const peakLines = useMemo(
    () => Math.max(1, ...activeFiles.map((f) => f.linesAdded + f.linesRemoved)),
    [activeFiles],
  );

  const checksByMethod = useMemo(() => {
    const methods = [...new Set(view.verified.runs.map((r) => r.method))];
    return methods.map((method) => {
      const runs = view.verified.runs
        .filter((r) => r.method === method)
        .sort((a, b) => a.at.localeCompare(b.at));
      const latest = runs[runs.length - 1];
      const failed = runs.filter((r) => r.outcome === 'fail').length;
      return { method, runs, latest, failed };
    });
  }, [view.verified.runs]);

  const trailCount = view.turns.length + view.changes.commits.length + view.subagents.length;

  return (
    <div className="ev-sheet">
      <div className="ev-sheet-cov">
        <div className="ev-sheet-cov-head">
          <span className="ev-sheet-cov-text">
            <strong className="num">
              {coveredCount} of {counted.length}
            </strong>{' '}
            {counted.length === 1 ? 'file' : 'files'} verified since last edit
          </span>
          <span className="ev-sheet-cov-pct mono num">{coveragePct}%</span>
        </div>
        <div className="ev-sheet-bar" aria-hidden="true">
          <span className="ev-sheet-bar-fill" style={{ width: `${coveragePct}%` }} />
        </div>
        {failingMethods.length > 0 && (
          <p className="ev-sheet-cov-alert">
            {failingMethods.join(', ')} {failingMethods.length === 1 ? 'check is' : 'checks are'}{' '}
            still failing.
          </p>
        )}
      </div>

      <div
        className="ev-sheet-subtabs"
        role="tablist"
        aria-label="Evidence views"
        onKeyDown={onTabListKey}
      >
        <button
          type="button"
          role="tab"
          id="evidence-tab-files"
          aria-selected={tab === 'files'}
          aria-controls="evidence-pane"
          tabIndex={tab === 'files' ? 0 : -1}
          className={`ev-sheet-pill ${tab === 'files' ? 'is-on' : ''}`}
          onClick={() => setTab('files')}
        >
          <span>Files</span>
          <span className="num">{activeFiles.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="evidence-tab-checks"
          aria-selected={tab === 'checks'}
          aria-controls="evidence-pane"
          tabIndex={tab === 'checks' ? 0 : -1}
          className={`ev-sheet-pill ${tab === 'checks' ? 'is-on' : ''}`}
          onClick={() => setTab('checks')}
        >
          <span>Checks</span>
          <span className="num">{view.verified.runs.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="evidence-tab-trail"
          aria-selected={tab === 'trail'}
          aria-controls="evidence-pane"
          tabIndex={tab === 'trail' ? 0 : -1}
          className={`ev-sheet-pill ${tab === 'trail' ? 'is-on' : ''}`}
          onClick={() => setTab('trail')}
        >
          <span>Trail</span>
          <span className="num">{trailCount}</span>
        </button>
      </div>

      {tab === 'files' && (
        <div
          className="ev-sheet-pane"
          id="evidence-pane"
          role="tabpanel"
          aria-labelledby="evidence-tab-files"
        >
          {activeFiles.length > 6 && (
            <div className="sheet-search-wrap">
              <Icon name="search" />
              <input
                type="search"
                className="sheet-search-input"
                placeholder="Filter changed files..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Filter changed files"
              />
              {query && (
                <button
                  type="button"
                  className="sheet-search-clear"
                  onClick={() => setQuery('')}
                  aria-label="Clear file filter"
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
          )}

          {rankedFiles.length === 0 ? (
            <p className="sheet-empty">
              {query
                ? `No changed files match "${query}".`
                : 'No edited files recorded in this session.'}
            </p>
          ) : (
            <ul className="ev-file-list">
              {rankedFiles.map((f) => {
                const rel = shortPath(f.path, cwd);
                const dir = dirname(rel);
                const addPct = (f.linesAdded / peakLines) * 100;
                const delPct = (f.linesRemoved / peakLines) * 100;
                const lines = lineDelta(f);
                return (
                  <li key={f.path} className="ev-file-item">
                    <button
                      type="button"
                      className="ev-file-btn"
                      onClick={() => onRef(f.lastCallId)}
                      title={lines ? `${f.path} (${lines})` : f.path}
                    >
                      <div className="ev-file-top">
                        <FileTrustGlyph row={f} />
                        <FileLangMark path={f.path} />
                        <span className="ev-file-name mono">
                          <FileNameLabel name={basename(f.path)} path={f.path} />
                        </span>
                        <span className="ev-file-nums mono num">
                          <FileLines counts={f} />
                        </span>
                      </div>
                      <div className="ev-file-meta">
                        <span className="ev-file-dir mono">{dir || '.'}</span>
                        <FileSource file={f} />
                        {lines && (
                          <span className="ev-file-bar" aria-hidden="true">
                            <span className="ev-file-bar-add" style={{ width: `${addPct}%` }} />
                            <span className="ev-file-bar-del" style={{ width: `${delPct}%` }} />
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {noiseFiles.length > 0 && repoFiles.length > 0 && (
            <div className="ev-sheet-foot">
              <span className="ev-sheet-foot-note">
                {showHidden
                  ? `Showing ${noiseFiles.length} scratch or memory ${noiseFiles.length === 1 ? 'file' : 'files'}`
                  : `${noiseFiles.length} scratch or memory ${noiseFiles.length === 1 ? 'file' : 'files'} hidden`}
              </span>
              <button
                type="button"
                className="sheet-text-link"
                onClick={() => setShowHidden((v) => !v)}
              >
                {showHidden ? 'Hide' : 'Show'}
              </button>
            </div>
          )}
        </div>
      )}

      {tab === 'checks' && (
        <div
          className="ev-sheet-pane"
          id="evidence-pane"
          role="tabpanel"
          aria-labelledby="evidence-tab-checks"
        >
          {checksByMethod.length === 0 ? (
            <div className="sheet-empty-block">
              <p className="sheet-empty">
                No test, build, or typecheck runs were observed in this session.
              </p>
              {onOpenChecks && (
                <button type="button" className="btn" onClick={onOpenChecks}>
                  Open Checks view
                </button>
              )}
            </div>
          ) : (
            <ul className="ev-check-list">
              {checksByMethod.map(({ method, runs, latest, failed }) => {
                if (!latest) return null;
                return (
                  <li key={method} className="ev-check-card">
                    <div className="ev-check-top">
                      <span className="ev-check-method">{method}</span>
                      <span className={`ev-check-pill is-${latest.outcome}`}>
                        {OUTCOME_LABEL[latest.outcome]}
                        {latest.counts?.total !== undefined && (
                          <span className="mono num">
                            {' '}
                            {latest.counts.passed ?? 0}/{latest.counts.total}
                          </span>
                        )}
                      </span>
                      <span className="ev-check-time mono">{timeOfDay(latest.at)}</span>
                    </div>
                    <div className="ev-check-runs">
                      <div className="ev-check-ticks">
                        {runs.map((r) => (
                          <button
                            key={r.id}
                            type="button"
                            className={`ev-check-tick is-${r.outcome} ${r.epistemic === 'inferred' ? 'is-derived' : ''}`}
                            onClick={() => onRef(r.callId)}
                            title={`${timeOfDay(r.at)}: ${r.label}`}
                            aria-label={`${timeOfDay(r.at)} ${r.outcome}`}
                          />
                        ))}
                      </div>
                      <span className="ev-check-summary">
                        {runs.length === 1
                          ? '1 run'
                          : `${runs.length} runs${failed > 0 ? `, ${failed} failed` : ''}`}
                      </span>
                    </div>
                    <CheckNote note={latest.note} />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {tab === 'trail' && (
        <div
          className="ev-sheet-pane"
          id="evidence-pane"
          role="tabpanel"
          aria-labelledby="evidence-tab-trail"
        >
          {view.changes.commits.length > 0 && (
            <section className="ev-trail-section">
              <h3 className="ev-trail-head">
                Commits <span className="num">{view.changes.commits.length}</span>
              </h3>
              <ul className="ev-commit-list">
                {view.changes.commits.map((c) => (
                  <li key={`${c.sha}:${c.at}`}>
                    <button
                      type="button"
                      className="ev-commit-row"
                      onClick={() => c.callId && onRef(c.callId)}
                      disabled={!c.callId}
                    >
                      <Icon name="commit" />
                      <span className="mono">{c.sha.slice(0, 7)}</span>
                      <span className="ev-commit-time mono">{timeOfDay(c.at)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {view.subagents.length > 0 && (
            <section className="ev-trail-section">
              <h3 className="ev-trail-head">
                Delegated agents <span className="num">{view.subagents.length}</span>
              </h3>
              <ul className="ev-agent-list">
                {view.subagents.map((agent) => (
                  <AgentSummaryRow key={agent.id} agent={agent} onRef={onRef} />
                ))}
              </ul>
            </section>
          )}

          <section className="ev-trail-section">
            <h3 className="ev-trail-head">
              Turns <span className="num">{view.turns.length}</span>
            </h3>
            <SessionFlow
              turns={view.turns}
              commits={view.changes.commits}
              files={view.changes.files}
              onRef={onRef}
            />
          </section>
        </div>
      )}
    </div>
  );
}

function AgentSummaryRow({
  agent,
  onRef,
}: {
  agent: SessionView['subagents'][number];
  onRef: (ref: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const text = agent.lastMessage ?? '';
  const [ref, clamped] = useClamped<HTMLParagraphElement>(open, text);
  const name = agent.description ?? agent.agentType ?? agent.id;

  return (
    <li className="ev-agent-row">
      <div className="ev-agent-top">
        <span className="ev-agent-name">{name}</span>
        {agent.eventId && (
          <button type="button" className="sheet-text-link" onClick={() => onRef(agent.eventId)}>
            Record
          </button>
        )}
      </div>
      {text ? (
        <>
          <p ref={ref} className={`ev-agent-msg ${open ? 'is-open' : ''}`}>
            {text}
          </p>
          {(clamped || open) && (
            <button type="button" className="sheet-text-link" onClick={() => setOpen((o) => !o)}>
              {open ? 'Show less' : 'Show more'}
            </button>
          )}
        </>
      ) : (
        <p className="ev-agent-msg is-muted">
          {agent.endedAt ? 'Finished without reporting back' : 'Still running'}
        </p>
      )}
    </li>
  );
}
