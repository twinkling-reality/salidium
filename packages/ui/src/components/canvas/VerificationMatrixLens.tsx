import {
  openFailures,
  type SessionDeltaSummary,
  type SessionView,
  type SteeringActionKind,
} from '@salidium/core';
import type { ExecutionLinks } from '@salidium/project-map';
import type { ClaimGroundingStatus } from '@salidium/protocol';
import { useEffect, useMemo, useState } from 'react';
import { buildFixIssuesPrompt, hasSessionOpenIssues } from '../../lib/agentPrompts.ts';
import { copyText } from '../../lib/copy.ts';
import { basename } from '../../lib/format.ts';
import { fileVerificationBadge, STATIC_CHECK_TITLE } from '../../lib/outcome.ts';
import { partitionFiles, splitDisplayPath, uncoveredReason } from '../../lib/sessionHygiene.ts';
import { CheckNote } from '../CheckNote.tsx';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { Icon } from '../Icon.tsx';
import {
  DRIFT_BADGE_META,
  InlineEvidencePopover,
  type InlineInspectionTarget,
} from './InlineEvidencePopover.tsx';

const VERIFIED_INITIAL_LIMIT = 12;
const UNVERIFIED_INITIAL_LIMIT = 10;
const LEFT_INITIAL_LIMIT = 6;
const CLAIMS_INITIAL_LIMIT = 8;

const GROUNDING_BADGE_META: Record<
  ClaimGroundingStatus,
  {
    label: string;
    tone: 'good' | 'static' | 'warn' | 'bad' | 'muted';
    title?: string;
  }
> = {
  corroborated: {
    label: '✓ Proven by test',
    tone: 'good',
    title: 'Observed file edit followed by passing test suite execution',
  },
  'static-checked': {
    label: '◇ Static check only',
    tone: 'static',
    title: STATIC_CHECK_TITLE,
  },
  'implemented-unverified': {
    label: '? Edited · Unchecked',
    tone: 'warn',
    title: 'Target file was edited in this session, with no passing check observed afterwards',
  },
  'announced-only': {
    label: '! Announced · No edit observed',
    tone: 'warn',
    title: 'Stated in plan or claim, with no corresponding file edit observed in telemetry',
  },
  contradicted: {
    label: '✗ Contradicted by check',
    tone: 'bad',
    title: 'Contradicted by an observed failing verification check',
  },
  superseded: {
    label: '↺ Superseded in later turn',
    tone: 'muted',
    title: 'Superseded by a newer turn update or claim',
  },
  unverifiable: {
    label: '· Unverifiable',
    tone: 'muted',
    title: 'No concrete file or check referent to verify deterministically',
  },
};

/**
 * The record says `contradicted` for a check that failed and also for a claim no check covers. Only
 * the first is a contradiction, so the second gets its own words, with the reason in the open.
 */
export function groundingBadge(
  item: { grounding: ClaimGroundingStatus; refs: readonly string[]; reason?: string },
  runs: ReadonlyArray<{ callId: string; outcome: string }>,
): { label: string; tone: string; title?: string; reason?: string } {
  const badge = GROUNDING_BADGE_META[item.grounding];
  if (item.grounding !== 'contradicted') return { ...badge, title: item.reason ?? badge.title };
  const failed = runs.some((r) => r.outcome !== 'pass' && item.refs.includes(`call:${r.callId}`));
  if (failed) return { ...badge, title: item.reason ?? badge.title };
  return { label: '? Not supported by a check', tone: 'warn', reason: item.reason };
}

function matchesBrushedPath(filePath: string, activeBrushFile?: string | null): boolean {
  if (!activeBrushFile) return false;
  const clean = activeBrushFile.replace(/^(?:mod:|imp:|up:|file:)/, '');
  return (
    filePath === clean ||
    filePath.endsWith(`/${clean}`) ||
    clean.endsWith(`/${filePath}`) ||
    basename(filePath) === basename(clean)
  );
}

export function VerificationMatrixLens({
  view,
  sessionId,
  sessionTitle,
  gitBranch,
  cwd,
  links,
  delta,
  activeBrushFile,
  onHoverFile,
  onAddSteeringIntent,
  onRef,
}: {
  view: SessionView;
  sessionId?: string;
  sessionTitle?: string;
  gitBranch?: string;
  cwd: string;
  links?: ExecutionLinks | null;
  delta?: SessionDeltaSummary | null;
  activeBrushFile?: string | null;
  onHoverFile?: (path: string | null) => void;
  onAddSteeringIntent?: (intent: {
    action: SteeringActionKind;
    targetPath: string;
    viaPath?: string;
    note?: string;
  }) => void;
  onRef: (ref: string) => void;
}) {
  const [inspectedTarget, openInspection] = useState<InlineInspectionTarget | null>(null);
  const [showAllVerified, setShowAllVerified] = useState(false);
  const [showAllUnverified, setShowAllUnverified] = useState(false);
  const [showAllLeft, setShowAllLeft] = useState(false);
  const [showAllClaims, setShowAllClaims] = useState(false);
  const [showNoiseFiles, setShowNoiseFiles] = useState(false);
  const [copiedFix, setCopiedFix] = useState(false);

  useEffect(() => {
    if (!copiedFix) return;
    const t = setTimeout(() => setCopiedFix(false), 1800);
    return () => clearTimeout(t);
  }, [copiedFix]);

  const { repoFiles, noiseFiles } = useMemo(
    () => partitionFiles(view.changes.files, cwd),
    [view.changes.files, cwd],
  );
  const effectiveFiles = repoFiles.length > 0 ? repoFiles : view.changes.files;
  const excludedNoiseFiles = repoFiles.length > 0 ? noiseFiles : [];

  const verifiedFiles = effectiveFiles.filter((f) => f.verifiedAfter);
  const unverifiedFiles = effectiveFiles.filter((f) => !f.verifiedAfter);
  const totalFiles = effectiveFiles.length;
  const pct = totalFiles > 0 ? Math.round((verifiedFiles.length / totalFiles) * 100) : 100;
  const openReviews = view.review.groups.filter((g) => g.severity !== 'info');
  const failures = openFailures(view.verified.runs);
  // Why files count as unchecked, or how the check that covers them was read.
  const coverageNote =
    unverifiedFiles.length > 0
      ? uncoveredReason(view, unverifiedFiles.length)
      : view.verified.runs.find(
          (run) =>
            run.outcome === 'pass' && verifiedFiles.some((file) => file.verifiedBy === run.label),
        )?.note;

  const visibleVerified = showAllVerified
    ? verifiedFiles
    : verifiedFiles.slice(0, VERIFIED_INITIAL_LIMIT);
  const hiddenVerifiedCount = Math.max(0, verifiedFiles.length - visibleVerified.length);

  const visibleUnverified = showAllUnverified
    ? unverifiedFiles
    : unverifiedFiles.slice(0, UNVERIFIED_INITIAL_LIMIT);
  const hiddenUnverifiedCount = Math.max(0, unverifiedFiles.length - visibleUnverified.length);

  const visibleLeft = showAllLeft ? view.left.items : view.left.items.slice(0, LEFT_INITIAL_LIMIT);
  const hiddenLeftCount = Math.max(0, view.left.items.length - visibleLeft.length);

  const grounding = view.grounding;
  const hasGrounding = Boolean(
    grounding && (grounding.planItems.length > 0 || grounding.claims.length > 0),
  );
  const visibleClaims = grounding
    ? showAllClaims
      ? grounding.claims
      : grounding.claims.slice(0, CLAIMS_INITIAL_LIMIT)
    : [];
  const hiddenClaimsCount = grounding
    ? Math.max(0, grounding.claims.length - visibleClaims.length)
    : 0;

  const canCopyFixPrompt = hasSessionOpenIssues(view, null, cwd);

  return (
    <section className="ex canvas-diagram" aria-label="Verification and risk matrix">
      <header className="canvas-diagram-head">
        <h2 className="ex-title">Verification coverage</h2>
        {canCopyFixPrompt && (
          <button
            type="button"
            className={`ver-copy-fix-btn ${copiedFix ? 'is-copied' : ''}`}
            data-testid="checks-copy-fix-prompt"
            onClick={() => {
              const prompt = buildFixIssuesPrompt({
                sessionId: sessionId ?? 'session',
                title: sessionTitle,
                cwd,
                gitBranch,
                view,
              });
              void copyText(prompt).then((res) => {
                if (res === 'copied') setCopiedFix(true);
              });
            }}
          >
            <Icon name={copiedFix ? 'check' : 'copy'} />
            <span>{copiedFix ? 'Copied fix prompt' : 'Copy fix prompt'}</span>
          </button>
        )}
      </header>

      {inspectedTarget && (
        <InlineEvidencePopover
          target={inspectedTarget}
          view={view}
          links={links}
          delta={delta}
          cwd={cwd}
          onClose={() => openInspection(null)}
          onRef={onRef}
          onAddSteeringIntent={onAddSteeringIntent}
          onSelectPath={(path) =>
            openInspection({
              kind: 'node',
              nodeKind: 'modified',
              path,
            })
          }
        />
      )}

      {totalFiles > 0 && (
        <div className="ver-meter">
          <div className="ver-meter-head">
            <strong>
              {verifiedFiles.length} of {totalFiles} edited {totalFiles === 1 ? 'file' : 'files'}{' '}
              verified after last edit
            </strong>
            <span className="mono num">{pct}% covered</span>
          </div>
          <div className="ver-meter-bar" aria-hidden="true">
            <span className="ver-meter-fill" style={{ width: `${pct}%` }} />
          </div>
          <CheckNote note={coverageNote} />
        </div>
      )}

      <div className="ver-columns">
        <div className="ver-col is-covered">
          <h3 className="sys-tier-title">Verified files ({verifiedFiles.length})</h3>
          {verifiedFiles.length === 0 ? (
            <p className="muted">No edited files have been followed by a passing check yet.</p>
          ) : (
            <>
              <ul className="ver-list">
                {visibleVerified.map((file) => {
                  const verBadge = fileVerificationBadge(file);
                  const split = splitDisplayPath(file.path, cwd);
                  const drift = delta?.driftByPath[file.path];
                  const driftMeta =
                    drift && drift !== 'unchanged' ? DRIFT_BADGE_META[drift] : undefined;
                  const isBrushed = matchesBrushedPath(file.path, activeBrushFile);
                  const outcomeClass =
                    verBadge.kind === 'static-check' ? 'is-outcome-static' : 'is-outcome-pass';

                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        className={`sys-node-btn ver-file-btn ${outcomeClass} ${isBrushed ? 'is-brushed' : ''}`}
                        title={split.full}
                        onMouseEnter={() => onHoverFile?.(file.path)}
                        onMouseLeave={() => onHoverFile?.(null)}
                        onClick={(e) => {
                          if ((e.metaKey || e.ctrlKey) && file.lastCallId) {
                            onRef(file.lastCallId);
                          } else {
                            openInspection({
                              kind: 'node',
                              nodeKind: 'modified',
                              path: file.path,
                              callId: file.lastCallId,
                            });
                          }
                        }}
                      >
                        {verBadge.title ? (
                          <span
                            className={`sys-node-glyph ${verBadge.statusClass}`}
                            role="img"
                            title={verBadge.title}
                            aria-label={verBadge.title}
                          >
                            {verBadge.glyph}
                          </span>
                        ) : (
                          <span
                            className={`sys-node-glyph ${verBadge.statusClass}`}
                            aria-hidden="true"
                          >
                            {verBadge.glyph}
                          </span>
                        )}
                        <span className="ver-file-main">
                          <span className="ver-file-top">
                            <FileLangMark path={file.path} />
                            <span className="ver-file-name mono">
                              <FileNameLabel name={split.name} path={file.path} />
                            </span>
                            {driftMeta && (
                              <span
                                className="ev-word-drift"
                                data-tone={driftMeta.tone}
                                title={driftMeta.label}
                              >
                                {driftMeta.short}
                              </span>
                            )}
                            <span className="ver-file-meta">
                              {file.verifiedBy ??
                                (verBadge.kind === 'static-check' ? 'static check' : 'verified')}
                            </span>
                          </span>
                          {split.dir && <span className="ver-file-dir mono">{split.dir}</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {hiddenVerifiedCount > 0 && (
                <button
                  type="button"
                  className="ver-expand-btn mono"
                  onClick={() => setShowAllVerified(true)}
                >
                  Show all {verifiedFiles.length} files (+{hiddenVerifiedCount} more)
                </button>
              )}
              {showAllVerified && verifiedFiles.length > VERIFIED_INITIAL_LIMIT && (
                <button
                  type="button"
                  className="ver-expand-btn mono"
                  onClick={() => setShowAllVerified(false)}
                >
                  Show fewer
                </button>
              )}
            </>
          )}
        </div>

        <div className="ver-col is-exposed">
          <h3 className="sys-tier-title">
            Needs attention ({unverifiedFiles.length + openReviews.length + view.left.items.length})
          </h3>
          {unverifiedFiles.length === 0 &&
          openReviews.length === 0 &&
          view.left.items.length === 0 ? (
            <p className="muted">
              {totalFiles > 0
                ? 'Every edited file was followed by a passing check and no review items are open.'
                : (view.changes.unrecorded ?? 'No files changed and no review items are open.')}
            </p>
          ) : (
            <>
              <ul className="ver-list">
                {visibleUnverified.map((file) => {
                  const split = splitDisplayPath(file.path, cwd);
                  const drift = delta?.driftByPath[file.path];
                  const driftMeta =
                    drift && drift !== 'unchanged' ? DRIFT_BADGE_META[drift] : undefined;
                  const isBrushed = matchesBrushedPath(file.path, activeBrushFile);

                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        className={`sys-node-btn ver-file-btn is-outcome-partial ${isBrushed ? 'is-brushed' : ''}`}
                        title={split.full}
                        onMouseEnter={() => onHoverFile?.(file.path)}
                        onMouseLeave={() => onHoverFile?.(null)}
                        onClick={(e) => {
                          if ((e.metaKey || e.ctrlKey) && file.lastCallId) {
                            onRef(file.lastCallId);
                          } else {
                            openInspection({
                              kind: 'node',
                              nodeKind: 'modified',
                              path: file.path,
                              callId: file.lastCallId,
                            });
                          }
                        }}
                      >
                        <span className="sys-node-glyph is-warn" aria-hidden="true">
                          ?
                        </span>
                        <span className="ver-file-main">
                          <span className="ver-file-top">
                            <FileLangMark path={file.path} />
                            <span className="ver-file-name mono">
                              <FileNameLabel name={split.name} path={file.path} />
                            </span>
                            {driftMeta && (
                              <span
                                className="ev-word-drift"
                                data-tone={driftMeta.tone}
                                title={driftMeta.label}
                              >
                                {driftMeta.short}
                              </span>
                            )}
                            <span className="ver-file-meta">unchecked</span>
                          </span>
                          {split.dir && <span className="ver-file-dir mono">{split.dir}</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
                {openReviews.map((group) => (
                  <li key={group.rule}>
                    <button
                      type="button"
                      className="sys-node-btn ver-file-btn is-review"
                      onClick={() => group.items[0]?.refs[0] && onRef(group.items[0].refs[0])}
                    >
                      <span className="sys-node-glyph is-warn" aria-hidden="true">
                        !
                      </span>
                      <span className="ver-file-main">
                        <span className="ver-file-top">
                          <span className="ver-file-name">{group.label}</span>
                          <span className="ver-file-meta num">{group.occurrences}x flagged</span>
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
                {visibleLeft.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="sys-node-btn ver-file-btn is-outcome-fail"
                      onClick={() => item.refs[0] && onRef(item.refs[0])}
                    >
                      <span className="sys-node-glyph" aria-hidden="true">
                        ·
                      </span>
                      <span className="ver-file-main">
                        <span className="ver-file-top">
                          <span className="ver-file-name">{item.text}</span>
                          <span className="ver-file-meta">{item.status}</span>
                        </span>
                        <CheckNote
                          note={failures.find((run) => item.id === `verification:${run.id}`)?.note}
                        />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {hiddenUnverifiedCount > 0 && (
                <button
                  type="button"
                  className="ver-expand-btn mono"
                  onClick={() => setShowAllUnverified(true)}
                >
                  Show all {unverifiedFiles.length} files (+{hiddenUnverifiedCount} more)
                </button>
              )}
              {showAllUnverified && unverifiedFiles.length > UNVERIFIED_INITIAL_LIMIT && (
                <button
                  type="button"
                  className="ver-expand-btn mono"
                  onClick={() => setShowAllUnverified(false)}
                >
                  Show fewer files
                </button>
              )}
              {hiddenLeftCount > 0 && (
                <button
                  type="button"
                  className="ver-expand-btn mono"
                  onClick={() => setShowAllLeft(true)}
                >
                  Show all {view.left.items.length} remaining items (+{hiddenLeftCount} more)
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {excludedNoiseFiles.length > 0 && (
        <div className="ver-noise-bar">
          <button
            type="button"
            className="ver-noise-btn"
            aria-expanded={showNoiseFiles}
            onClick={() => setShowNoiseFiles((cur) => !cur)}
          >
            <span>
              {excludedNoiseFiles.length}{' '}
              {excludedNoiseFiles.length === 1
                ? 'scratch or memory file excluded from repository coverage'
                : 'scratch or memory files excluded from repository coverage'}
            </span>
            <span className="ver-noise-action">{showNoiseFiles ? 'Hide' : 'Show'}</span>
          </button>
          {showNoiseFiles && (
            <ul className="ver-noise-list mono">
              {excludedNoiseFiles.map((file) => {
                const split = splitDisplayPath(file.path, cwd);
                return (
                  <li key={file.path} title={split.full}>
                    <button type="button" onClick={() => onRef(file.lastCallId)}>
                      <span>{split.name}</span>
                      {split.dir && <span className="ver-noise-dir">{split.dir}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {hasGrounding && grounding && (
        <section className="ver-grounding" aria-label="Plan and claim grounding">
          <div className="ver-grounding-head">
            <h3 className="sys-tier-title">Plan and claim grounding</h3>
            <div className="ver-grounding-counts mono">
              {grounding.counts.corroborated > 0 && (
                <span className="ver-grounding-pill" data-tone="good">
                  {grounding.counts.corroborated} proven
                </span>
              )}
              {grounding.counts.staticChecked > 0 && (
                <span className="ver-grounding-pill" data-tone="static" title={STATIC_CHECK_TITLE}>
                  {grounding.counts.staticChecked} static-only
                </span>
              )}
              {grounding.counts.implementedUnverified > 0 && (
                <span className="ver-grounding-pill" data-tone="warn">
                  {grounding.counts.implementedUnverified} unchecked
                </span>
              )}
              {grounding.counts.announcedOnly > 0 && (
                <span className="ver-grounding-pill" data-tone="bad">
                  {grounding.counts.announcedOnly} announced-only
                </span>
              )}
              {grounding.counts.contradicted > 0 && (
                <span className="ver-grounding-pill" data-tone="bad">
                  {grounding.counts.contradicted} contradicted
                </span>
              )}
            </div>
          </div>

          {grounding.stalePlan && (
            <p className="ver-grounding-stale muted">
              Plan list has not been updated since earlier turns
            </p>
          )}

          {grounding.planItems.length > 0 && (
            <div className="ver-grounding-group">
              <span className="sys-stack-label">Plan items ({grounding.planItems.length})</span>
              <ul className="ver-grounding-list">
                {grounding.planItems.map((item) => {
                  const badge = GROUNDING_BADGE_META[item.grounding];
                  const selfMarkedCompletedUntouched =
                    item.status === 'completed' && item.grounding === 'announced-only';
                  const effectiveTone = selfMarkedCompletedUntouched ? 'bad' : badge.tone;
                  const primaryMatched = item.matchedFiles[0];

                  return (
                    <li
                      key={item.id}
                      className={`ver-grounding-row ${selfMarkedCompletedUntouched ? 'is-announced-completed' : ''}`}
                      onMouseEnter={() => primaryMatched && onHoverFile?.(primaryMatched)}
                      onMouseLeave={() => primaryMatched && onHoverFile?.(null)}
                    >
                      <div className="ver-grounding-main">
                        <span className="ver-plan-status mono">{item.status}</span>
                        {item.refs[0] || primaryMatched ? (
                          <button
                            type="button"
                            className="ver-grounding-text-btn"
                            onClick={(e) => {
                              if ((e.metaKey || e.ctrlKey) && item.refs[0]) {
                                onRef(item.refs[0]);
                              } else if (primaryMatched) {
                                openInspection({
                                  kind: 'node',
                                  nodeKind: 'modified',
                                  path: primaryMatched,
                                  callId: item.refs[0],
                                });
                              } else if (item.refs[0]) {
                                onRef(item.refs[0]);
                              }
                            }}
                          >
                            {item.text}
                          </button>
                        ) : (
                          <span className="ver-grounding-text">{item.text}</span>
                        )}
                        {item.citedFiles.length > 0 && (
                          <span className="ver-grounding-files mono">
                            {item.citedFiles
                              .slice(0, 2)
                              .map((cf) => basename(cf))
                              .join(', ')}
                          </span>
                        )}
                      </div>
                      <span
                        className="ver-grounding-badge mono"
                        data-tone={effectiveTone}
                        title={item.reason ?? badge.title}
                      >
                        {badge.label}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {grounding.claims.length > 0 && (
            <div className="ver-grounding-group">
              <span className="sys-stack-label">Asserted claims ({grounding.claims.length})</span>
              <ul className="ver-grounding-list">
                {visibleClaims.map((claim) => {
                  const badge = groundingBadge(claim, view.verified.runs);
                  const primaryMatched = claim.matchedFiles[0];

                  return (
                    <li
                      key={claim.id}
                      className="ver-grounding-row"
                      onMouseEnter={() => primaryMatched && onHoverFile?.(primaryMatched)}
                      onMouseLeave={() => primaryMatched && onHoverFile?.(null)}
                    >
                      <div className="ver-grounding-main">
                        <span className="ver-plan-status mono">{claim.kind}</span>
                        {claim.refs[0] || primaryMatched ? (
                          <button
                            type="button"
                            className="ver-grounding-text-btn"
                            onClick={(e) => {
                              if ((e.metaKey || e.ctrlKey) && claim.refs[0]) {
                                onRef(claim.refs[0]);
                              } else if (primaryMatched) {
                                openInspection({
                                  kind: 'node',
                                  nodeKind: 'modified',
                                  path: primaryMatched,
                                  callId: claim.refs[0],
                                });
                              } else if (claim.refs[0]) {
                                onRef(claim.refs[0]);
                              }
                            }}
                          >
                            {claim.text}
                          </button>
                        ) : (
                          <span className="ver-grounding-text">{claim.text}</span>
                        )}
                        {claim.citedFiles.length > 0 && (
                          <span className="ver-grounding-files mono">
                            {claim.citedFiles
                              .slice(0, 2)
                              .map((cf) => basename(cf))
                              .join(', ')}
                          </span>
                        )}
                        {badge.reason && (
                          <span className="ver-grounding-files">{badge.reason}</span>
                        )}
                      </div>
                      <span
                        className="ver-grounding-badge mono"
                        data-tone={badge.tone}
                        title={badge.title}
                      >
                        {badge.label}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {hiddenClaimsCount > 0 && (
                <button
                  type="button"
                  className="ver-expand-btn mono"
                  onClick={() => setShowAllClaims(true)}
                >
                  Show all {grounding.claims.length} claims (+{hiddenClaimsCount} more)
                </button>
              )}
              {showAllClaims && grounding.claims.length > CLAIMS_INITIAL_LIMIT && (
                <button
                  type="button"
                  className="ver-expand-btn mono"
                  onClick={() => setShowAllClaims(false)}
                >
                  Show fewer claims
                </button>
              )}
            </div>
          )}
        </section>
      )}

      <footer className="ex-foot">
        <div className="ex-attribution">
          <p className="ex-mark">Observed from session records · deterministic</p>
        </div>
      </footer>
    </section>
  );
}
