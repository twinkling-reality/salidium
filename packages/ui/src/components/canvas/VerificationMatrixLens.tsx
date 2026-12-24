import {
  checkableFiles,
  nothingToCheck,
  openFailures,
  type SessionDeltaSummary,
  type SessionView,
  type SteeringActionKind,
} from '@salidium/core';
import type { ExecutionLinks } from '@salidium/project-map';
import { useEffect, useMemo, useState } from 'react';
import { buildFixIssuesPrompt, hasSessionOpenIssues } from '../../lib/agentPrompts.ts';
import { copyText } from '../../lib/copy.ts';
import { basename } from '../../lib/format.ts';
import { fileVerificationBadge } from '../../lib/outcome.ts';
import {
  coveragePercent,
  partitionFiles,
  splitDisplayPath,
  uncoveredReason,
} from '../../lib/sessionHygiene.ts';
import { CheckNote, OfAnotherSession, StillFailing } from '../CheckNote.tsx';
import { FileSource } from '../FileFacts.tsx';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { Icon } from '../Icon.tsx';
import {
  DRIFT_BADGE_META,
  InlineEvidencePopover,
  type InlineInspectionTarget,
} from './InlineEvidencePopover.tsx';
import { SaidAndRecorded } from './SaidAndRecorded.tsx';

const VERIFIED_INITIAL_LIMIT = 12;
const UNVERIFIED_INITIAL_LIMIT = 10;
const LEFT_INITIAL_LIMIT = 6;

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

  const counted = checkableFiles(effectiveFiles);
  const verifiedFiles = counted.filter((f) => f.verifiedAfter);
  const unverifiedFiles = counted.filter((f) => !f.verifiedAfter);
  const totalFiles = counted.length;
  const known = view.changes.atLeast ? ' known' : '';
  const hasAside = totalFiles < effectiveFiles.length;
  const unneeded = nothingToCheck(effectiveFiles, view.changes)?.because;
  const everyEdit = effectiveFiles.some((file) => file.aside && (!file.inferred || file.shared))
    ? `${known ? 'known ' : ''}change that a check has to cover`
    : hasAside
      ? 'recorded edit'
      : `${known ? 'known ' : ''}edited file`;
  const pct = coveragePercent(view, verifiedFiles.length, totalFiles);
  const openReviews = view.review.groups.filter((g) => g.severity !== 'info');
  const failures = openFailures(view.verified.runs);
  // Why files count as unchecked, or how the check that covers them was read.
  const coverageNote =
    unverifiedFiles.length > 0
      ? uncoveredReason(view, unverifiedFiles.length)
      : (view.verified.mayHaveChanged ??
        (hasAside && view.verdict.tone === 'pass'
          ? view.verdict.because
          : view.verified.runs.find(
              (run) =>
                run.outcome === 'pass' &&
                verifiedFiles.some((file) => file.verifiedBy === run.label),
            )?.note));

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
              {`${verifiedFiles.length} of ${totalFiles}${known} edited ${totalFiles === 1 ? 'file' : 'files'} verified after last edit`}
            </strong>
            {pct !== undefined && <span className="mono num">{pct}% covered</span>}
          </div>
          {pct !== undefined && (
            <div className="ver-meter-bar" aria-hidden="true">
              <span className="ver-meter-fill" style={{ width: `${pct}%` }} />
            </div>
          )}
          <StillFailing view={view} />
          <OfAnotherSession files={effectiveFiles} />
          <CheckNote note={coverageNote} />
        </div>
      )}

      <div className="ver-columns">
        <div className="ver-col is-covered">
          <h3 className="sys-tier-title">Verified files ({verifiedFiles.length})</h3>
          {verifiedFiles.length === 0 ? (
            <p className="muted">
              {unneeded ?? 'No edited files have been followed by a passing check yet.'}
            </p>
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
                          <FileSource file={file} />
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
                ? `Every ${everyEdit} was followed by a passing check and no review items are open.`
                : unneeded
                  ? 'No review items are open.'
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
                          <FileSource file={file} />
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

      <SaidAndRecorded
        view={view}
        onHoverFile={onHoverFile}
        onRef={onRef}
        onOpenFile={(path, ref) =>
          openInspection({
            kind: 'node',
            nodeKind: 'modified',
            path,
            ...(ref ? { callId: ref } : {}),
          })
        }
      />

      <footer className="ex-foot">
        <div className="ex-attribution">
          <p className="ex-mark">Observed from session records · deterministic</p>
        </div>
      </footer>
    </section>
  );
}
