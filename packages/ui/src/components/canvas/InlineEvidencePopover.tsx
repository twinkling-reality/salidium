import {
  type FileRow,
  isUnchecked,
  type SessionDeltaSummary,
  type SessionView,
  type SteeringActionKind,
  sourceOf,
} from '@salidium/core';
import type { ExecutionLinks, FileLink, Neighbour } from '@salidium/project-map';
import type { CanvasBriefTokenSegment, EpistemicDriftKind } from '@salidium/protocol';
import { type ReactElement, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { basename, dirname, shortPath } from '../../lib/format.ts';
import { fileVerificationBadge, STATIC_CHECK_TITLE } from '../../lib/outcome.ts';
import { keyboardIsIn } from '../../lib/shortcuts.ts';
import { CheckNote } from '../CheckNote.tsx';
import { FileLines, FileSource } from '../FileFacts.tsx';
import { Icon } from '../Icon.tsx';
import { SheetSurface, useSheetLeaving } from '../SheetSurface.tsx';
import { EDGE_KIND_WORDS } from '../WhereItSits.tsx';

export type InlineInspectionTarget =
  | {
      kind: 'token';
      token: CanvasBriefTokenSegment;
    }
  | {
      kind: 'node';
      nodeKind: 'modified' | 'upstream' | 'blast';
      path: string;
      callId?: string;
    };

export const DRIFT_BADGE_META: Record<
  Exclude<EpistemicDriftKind, 'unchanged'>,
  { short: string; label: string; tone: 'bad' | 'warn' | 'good' | 'accent' }
> = {
  regressed: {
    short: 'FAIL',
    label: 'Regressed check after edit',
    tone: 'bad',
  },
  invalidated: {
    short: '✓→?',
    label: 'Prior verification invalidated by later edit',
    tone: 'warn',
  },
  'blast-expanded': {
    short: '+caller',
    label: 'Exposes unedited downstream callers',
    tone: 'warn',
  },
  'newly-proven': {
    short: '?→✓',
    label: 'Verified in this scope',
    tone: 'good',
  },
  'newly-touched': {
    short: 'NEW',
    label: 'Touched in this scope',
    tone: 'accent',
  },
};

function findMatchingFileRow(view: SessionView, path: string, cwd?: string): FileRow | undefined {
  const clean = path.replace(/^(?:mod:|imp:|up:|file:)/, '');
  return view.changes.files.find((f) => {
    if (f.path === clean) return true;
    if (cwd && shortPath(f.path, cwd).replace(/^\.\//, '') === clean) return true;
    return f.path.endsWith(`/${clean}`) || clean.endsWith(`/${f.path}`);
  });
}

function findMatchingFileLink(
  links: ExecutionLinks | null | undefined,
  path: string,
): FileLink | undefined {
  if (!links) return undefined;
  const clean = path.replace(/^(?:mod:|imp:|up:|file:)/, '');
  return links.files.find((lf) => {
    const rel = lf.relativePath ?? lf.path;
    return (
      lf.path === clean ||
      rel === clean ||
      lf.path.endsWith(`/${clean}`) ||
      clean.endsWith(`/${rel}`)
    );
  });
}

function extractImporterDetails(links: ExecutionLinks | null | undefined, targetPath: string) {
  if (!links) return { importedBy: [], imports: [] };
  const clean = targetPath.replace(/^(?:mod:|imp:|up:|file:)/, '');
  const importedBy: Array<{
    path: string;
    changed: boolean;
    line?: number | null;
    isTest: boolean;
    impactKind?: Neighbour['impactKind'];
  }> = [];
  const imports: Array<{
    path: string;
    line?: number | null;
  }> = [];

  for (const lf of links.files) {
    if (lf.status !== 'linked') continue;
    const rel = lf.relativePath ?? lf.path;
    const isTarget =
      lf.path === clean ||
      rel === clean ||
      lf.path.endsWith(`/${clean}`) ||
      clean.endsWith(`/${rel}`);

    if (isTarget) {
      for (const n of lf.neighbours) {
        const nPath = n.path ?? n.name ?? n.node;
        if (n.direction === 'imported-by' && n.nodeKind === 'file') {
          if (!importedBy.some((i) => i.path === nPath)) {
            importedBy.push({
              path: nPath,
              changed: n.changed,
              line: n.evidence[0]?.line,
              isTest: Boolean(n.role),
              impactKind: n.impactKind,
            });
          }
        } else if (n.direction === 'imports') {
          if (!imports.some((i) => i.path === nPath)) {
            imports.push({
              path: nPath,
              line: n.evidence[0]?.line,
            });
          }
        }
      }
    }
  }
  return { importedBy, imports };
}

function extractCallerTargetDetails(links: ExecutionLinks | null | undefined, callerPath: string) {
  if (!links) return [];
  const clean = callerPath.replace(/^(?:mod:|imp:|up:|file:)/, '');
  const targets: Array<{
    targetPath: string;
    rule: string;
    kind: string;
    line?: number | null;
    direction: 'imports-edited' | 'imported-by-edited';
    impactKind?: Neighbour['impactKind'];
    overlay?: Neighbour['overlay'];
  }> = [];

  for (const lf of links.files) {
    if (lf.status !== 'linked') continue;
    const editedRel = lf.relativePath ?? lf.path;
    for (const n of lf.neighbours) {
      const nPath = n.path ?? n.name ?? n.node;
      const matchesCaller =
        nPath === clean || nPath.endsWith(`/${clean}`) || clean.endsWith(`/${nPath}`);
      if (!matchesCaller) continue;
      targets.push({
        targetPath: editedRel,
        rule: n.rule,
        kind: n.kind,
        line: n.evidence[0]?.line,
        direction: n.direction === 'imported-by' ? 'imports-edited' : 'imported-by-edited',
        impactKind: n.impactKind,
        overlay: n.overlay ?? lf.overlay,
      });
    }
  }
  return targets;
}

export function InlineEvidencePopover({
  target,
  view,
  links,
  delta,
  cwd,
  onClose,
  onRef,
  onSelectPath,
  onAddSteeringIntent,
}: {
  target: InlineInspectionTarget;
  view: SessionView;
  links?: ExecutionLinks | null;
  delta?: SessionDeltaSummary | null;
  cwd?: string;
  onClose: () => void;
  onRef: (ref: string) => void;
  onSelectPath?: (path: string) => void;
  onAddSteeringIntent?: (intent: {
    action: SteeringActionKind;
    targetPath: string;
    viaPath?: string;
  }) => void;
}) {
  const leaving = useSheetLeaving();
  useEffect(() => {
    if (leaving) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !keyboardIsIn('.session-docked-panel')) {
        // Answered here, so what is open beside it stays open.
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [leaving, onClose]);

  // Portal into document.body in the browser so file/token inspection opens immediately as a
  // Floating Studio Sheet at the right edge; stay inline under SSR/unit tests.
  const renderSheet = (node: ReactElement) =>
    typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node;

  // Resolve primary path if this target represents a file, caller, or node
  const primaryPath =
    target.kind === 'node'
      ? target.path
      : target.token.tokenKind === 'file' || target.token.tokenKind === 'caller'
        ? target.token.focusPath
        : undefined;

  const matchedFile = primaryPath ? findMatchingFileRow(view, primaryPath, cwd) : undefined;

  // Case 1: Rollup token (file-rollup or caller-rollup)
  if (
    target.kind === 'token' &&
    (target.token.tokenKind === 'file-rollup' || target.token.tokenKind === 'caller-rollup')
  ) {
    const token = target.token;
    const paths =
      token.focusPaths && token.focusPaths.length > 0
        ? token.focusPaths
        : token.refs.filter((r) => r.startsWith('file:')).map((r) => r.slice('file:'.length));

    return renderSheet(
      <SheetSurface
        className="ev-inline-popover is-file-inspector"
        aria-label={`Inspection for ${token.label}`}
      >
        <div className="ev-popover-head">
          <div className="ev-popover-title-group">
            <h4 className="ev-popover-title mono">{token.label}</h4>
            <span className="ev-popover-sub">
              {token.tokenKind === 'file-rollup' ? 'Modified files' : 'Unedited callers'} · observed
            </span>
          </div>
          <div className="ev-popover-head-right">
            <button
              type="button"
              className="studio-sheet-icon-btn"
              onClick={onClose}
              aria-label="Close inspection sheet"
              title="Close (Esc)"
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
        <div className="ev-popover-scroll">
          <ul className="ev-popover-rollup-list">
            {paths.map((p) => {
              const row = findMatchingFileRow(view, p, cwd);
              const callerLinks = !row ? extractCallerTargetDetails(links, p) : [];
              const firstEdge = callerLinks[0];
              return (
                <li key={p} className="ev-popover-rollup-item">
                  <button
                    type="button"
                    className="ev-popover-rollup-btn mono"
                    onClick={() => {
                      if (onSelectPath) {
                        onSelectPath(p);
                      } else if (row?.lastCallId) {
                        onRef(row.lastCallId);
                      }
                    }}
                  >
                    <span className="ev-popover-rollup-name">{basename(p)}</span>
                    <span className="ev-popover-rollup-dir">{dirname(p)}</span>
                  </button>
                  {row ? (
                    (() => {
                      const rowBadge = fileVerificationBadge(row);
                      return (
                        <span className="ev-popover-rollup-meta mono num">
                          <FileLines counts={row} />{' '}
                          <span className={rowBadge.statusClass} title={rowBadge.title}>
                            {rowBadge.glyph}
                          </span>
                        </span>
                      );
                    })()
                  ) : firstEdge ? (
                    <span className="ev-popover-rollup-meta mono">
                      {firstEdge.impactKind === 'symbol-impacted'
                        ? 'Symbol impact · '
                        : firstEdge.impactKind === 'file-coupled'
                          ? 'Other symbol · '
                          : ''}
                      {firstEdge.rule}
                      {firstEdge.line ? ` · L${firstEdge.line}` : ''}
                      {firstEdge.overlay === 'working-tree' ? ' · Uncommitted' : ''}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      </SheetSurface>,
    );
  }

  // Case 2: Edited file (either via token or topology node)
  if (matchedFile) {
    const drift = delta?.driftByPath[matchedFile.path];
    const driftMeta = drift && drift !== 'unchanged' ? DRIFT_BADGE_META[drift] : undefined;
    const linkedFile = findMatchingFileLink(links, matchedFile.path);
    const { importedBy, imports } = extractImporterDetails(links, matchedFile.path);
    const uneditedCallers = importedBy.filter((i) => !i.changed && !i.isTest);
    const verBadge = fileVerificationBadge(matchedFile);
    const relPath = cwd ? shortPath(matchedFile.path, cwd) : matchedFile.path;
    const dirLabel = dirname(relPath);

    return renderSheet(
      <SheetSurface
        className="ev-inline-popover is-file-inspector"
        aria-label={`Evidence for ${matchedFile.path}`}
      >
        <div className="ev-popover-head">
          <div className="ev-popover-title-group">
            <h4 className="ev-popover-title mono">
              <span>{basename(matchedFile.path)}</span>
              <span className="ev-popover-delta mono num">
                <FileLines counts={matchedFile} />
              </span>
            </h4>
            <span className="ev-popover-sub">
              {dirLabel && <span className="mono">{dirLabel} · </span>}
              {matchedFile.changeCount} {matchedFile.changeCount === 1 ? 'edit' : 'edits'}
              {matchedFile.turnIndexes.length > 0 &&
                ` · Turn ${matchedFile.turnIndexes.map((i) => i + 1).join(', ')}`}
              {sourceOf(matchedFile) && ' · '}
              <FileSource file={matchedFile} />
            </span>
          </div>
          <div className="ev-popover-head-right">
            <button
              type="button"
              className="studio-sheet-icon-btn"
              onClick={onClose}
              aria-label="Close inspection sheet"
              title="Close (Esc)"
            >
              <Icon name="close" />
            </button>
          </div>
        </div>

        <div className="ev-popover-scroll">
          {(linkedFile?.overlay === 'working-tree' ||
            linkedFile?.surfaceChanged === 'internal-only' ||
            linkedFile?.surfaceChanged === 'exports-touched' ||
            driftMeta) && (
            <div className="ev-popover-tags">
              {linkedFile?.overlay === 'working-tree' && (
                <span
                  className="ev-word-drift"
                  data-tone="accent"
                  title="Observed via live uncommitted working-tree overlay"
                >
                  Uncommitted
                </span>
              )}
              {linkedFile?.surfaceChanged === 'internal-only' && (
                <span
                  className="ev-popover-epistemic mono"
                  data-epistemic="observed"
                  title="Diff hunks stayed internal without changing exported symbol surface"
                >
                  Internal edit
                </span>
              )}
              {linkedFile?.surfaceChanged === 'exports-touched' && (
                <span
                  className="ev-word-drift"
                  data-tone="warn"
                  title="Diff hunks modified exported symbols"
                >
                  Exports changed
                </span>
              )}
              {driftMeta && (
                <span className="ev-word-drift" data-tone={driftMeta.tone} title={driftMeta.label}>
                  {driftMeta.short}
                </span>
              )}
            </div>
          )}

          <div className="ev-popover-grid">
            <div className="ev-popover-cell">
              <span className="ev-popover-cell-label">Verification status</span>
              <div className="ev-popover-cell-value">
                {verBadge.kind === 'test' ? (
                  <span className="ev-popover-ver is-ok">
                    Test suite passed after edit ({matchedFile.verifiedBy ?? 'test'})
                  </span>
                ) : verBadge.kind === 'static-check' ? (
                  <span className="ev-popover-ver is-static" title={STATIC_CHECK_TITLE}>
                    Static check only ({matchedFile.verifiedBy ?? 'typecheck/build'}), no test run
                    after edit
                  </span>
                ) : matchedFile.aside ? (
                  <span className="ev-popover-ver">
                    {matchedFile.shared
                      ? 'It may be the work of the other session. No check covers that.'
                      : matchedFile.inferred
                        ? 'A command may have changed it. No check covers that.'
                        : 'No check has to cover it.'}
                  </span>
                ) : (
                  <span className="ev-popover-ver is-warn">Unverified since latest edit</span>
                )}
                <CheckNote note={matchedFile.mayHaveChanged} />
              </div>
            </div>

            {matchedFile.reason && (
              <div className="ev-popover-cell">
                <span className="ev-popover-cell-label">
                  Agent note
                  <span
                    className="ev-popover-epistemic"
                    data-epistemic={matchedFile.reason.epistemic}
                  >
                    {matchedFile.reason.epistemic === 'reported'
                      ? 'stated by agent'
                      : matchedFile.reason.epistemic}
                  </span>
                </span>
                <p className="ev-popover-reason">{matchedFile.reason.text}</p>
              </div>
            )}

            {(uneditedCallers.length > 0 || imports.length > 0) && (
              <div className="ev-popover-cell">
                <span className="ev-popover-cell-label">Connected files</span>
                <div className="ev-popover-edges">
                  {uneditedCallers.slice(0, 6).map((caller) => (
                    <span
                      key={`caller:${caller.path}`}
                      className={`ev-popover-edge ${caller.impactKind === 'file-coupled' ? '' : 'is-warn'} mono`}
                    >
                      ← {basename(caller.path)}
                      {caller.line ? ` :${caller.line}` : ''}
                    </span>
                  ))}
                  {imports.slice(0, 6).map((imp) => (
                    <span key={`imp:${imp.path}`} className="ev-popover-edge mono">
                      → {basename(imp.path)}
                      {imp.line ? ` :${imp.line}` : ''}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {(matchedFile.lastCallId || onAddSteeringIntent) && (
          <div className="ev-popover-foot">
            {onAddSteeringIntent && (
              <div className="ev-popover-steer-group">
                <button
                  type="button"
                  className="ev-popover-action-btn is-planned"
                  onClick={() =>
                    onAddSteeringIntent({
                      action: 'revert-edit',
                      targetPath: matchedFile.path,
                    })
                  }
                >
                  + Steer: Revert Edit
                </button>
                <button
                  type="button"
                  className="ev-popover-action-btn is-planned"
                  onClick={() =>
                    onAddSteeringIntent({
                      action: 'reroute-via',
                      targetPath: matchedFile.path,
                    })
                  }
                >
                  + Steer: Reroute Boundary
                </button>
                {isUnchecked(matchedFile) && (
                  <button
                    type="button"
                    className="ev-popover-action-btn is-planned"
                    onClick={() =>
                      onAddSteeringIntent({
                        action: 'verify-first',
                        targetPath: matchedFile.path,
                      })
                    }
                  >
                    + Steer: Require Check
                  </button>
                )}
              </div>
            )}
            {matchedFile.lastCallId && (
              <button
                type="button"
                className="ev-popover-primary-btn"
                onClick={() => onRef(matchedFile.lastCallId)}
              >
                <Icon name="record" />
                <span>Open Raw Diff Record</span>
              </button>
            )}
          </div>
        )}
      </SheetSurface>,
    );
  }

  // Case 3: Unedited caller or upstream dependency file/package
  if (primaryPath) {
    const callerTargets = extractCallerTargetDetails(links, primaryPath);
    const hasLiveOverlay = callerTargets.some((t) => t.overlay === 'working-tree');
    const actionRef = target.kind === 'node' ? target.callId : target.token.actionRef;
    const relPath = cwd ? shortPath(primaryPath, cwd) : primaryPath;

    return renderSheet(
      <SheetSurface
        className="ev-inline-popover is-file-inspector"
        aria-label={`Evidence for ${primaryPath}`}
      >
        <div className="ev-popover-head">
          <div className="ev-popover-title-group">
            <h4 className="ev-popover-title mono">{basename(primaryPath)}</h4>
            <span className="ev-popover-sub">
              {dirname(relPath) && <span className="mono">{dirname(relPath)} · </span>}
              {target.kind === 'node' && target.nodeKind === 'upstream'
                ? 'Imported dependency'
                : 'Unedited downstream caller'}
              {hasLiveOverlay ? ' · Uncommitted' : ''}
            </span>
          </div>
          <div className="ev-popover-head-right">
            <button
              type="button"
              className="studio-sheet-icon-btn"
              onClick={onClose}
              aria-label="Close inspection sheet"
              title="Close (Esc)"
            >
              <Icon name="close" />
            </button>
          </div>
        </div>

        <div className="ev-popover-scroll">
          <div className="ev-popover-grid">
            <div className="ev-popover-cell">
              <span className="ev-popover-cell-label">Dependency links</span>
              {callerTargets.length > 0 ? (
                <ul className="ev-popover-rollup-list">
                  {callerTargets.map((t, idx) => {
                    const targetFile = findMatchingFileRow(view, t.targetPath, cwd);
                    const targetBadge = targetFile ? fileVerificationBadge(targetFile) : undefined;
                    const kindWord =
                      EDGE_KIND_WORDS[t.kind as keyof typeof EDGE_KIND_WORDS] ?? t.kind;
                    return (
                      // biome-ignore lint/suspicious/noArrayIndexKey: static edge list
                      <li key={`${t.targetPath}:${idx}`} className="ev-popover-rollup-item">
                        <span className="mono">
                          {t.direction === 'imports-edited' ? 'Imports ' : 'Imported by '}
                          <strong>{basename(t.targetPath)}</strong>
                          {t.impactKind === 'symbol-impacted' && (
                            <span className="ev-word-drift" data-tone="warn">
                              Symbol impact
                            </span>
                          )}
                        </span>
                        <span className="ev-popover-rollup-meta mono">
                          {kindWord}
                          {t.line ? ` · L${t.line}` : ''}
                          {targetBadge?.glyph && (
                            <span
                              className={` ${targetBadge.statusClass}`}
                              title={targetBadge.title}
                            >
                              {' '}
                              ({targetBadge.glyph})
                            </span>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="ev-popover-reason">
                  Linked in the project dependency graph with no direct edits in this session.
                </p>
              )}
            </div>
          </div>
        </div>

        {(actionRef || onAddSteeringIntent) && (
          <div className="ev-popover-foot">
            {onAddSteeringIntent && (
              <div className="ev-popover-steer-group">
                <button
                  type="button"
                  className="ev-popover-action-btn is-planned"
                  onClick={() =>
                    onAddSteeringIntent({
                      action: 'decouple-caller',
                      targetPath: primaryPath,
                    })
                  }
                >
                  + Steer: Decouple Caller
                </button>
              </div>
            )}
            {actionRef && (
              <button
                type="button"
                className="ev-popover-primary-btn"
                onClick={() => onRef(actionRef)}
              >
                <Icon name="record" />
                <span>Inspect Linked Edit Record</span>
              </button>
            )}
          </div>
        )}
      </SheetSurface>,
    );
  }

  // Case 4: Check / Turn / Subagent / Command / Review token
  if (target.kind === 'token') {
    const token = target.token;
    const matchedRun =
      token.tokenKind === 'check' && token.actionRef
        ? view.verified.runs.find((r) => r.callId === token.actionRef)
        : undefined;

    return renderSheet(
      <SheetSurface
        className="ev-inline-popover is-file-inspector"
        aria-label={`Evidence for ${token.label}`}
      >
        <div className="ev-popover-head">
          <div className="ev-popover-title-group">
            <h4 className="ev-popover-title mono">{token.label}</h4>
            <span className="ev-popover-sub">
              {token.tokenKind} · {token.epistemic}
            </span>
          </div>
          <div className="ev-popover-head-right">
            <button
              type="button"
              className="studio-sheet-icon-btn"
              onClick={onClose}
              aria-label="Close inspection sheet"
              title="Close (Esc)"
            >
              <Icon name="close" />
            </button>
          </div>
        </div>

        <div className="ev-popover-scroll">
          {matchedRun && (
            <div className="ev-popover-grid">
              <div className="ev-popover-cell">
                <span className="ev-popover-cell-label">Command and scope</span>
                <div className="ev-popover-cell-value mono">
                  {matchedRun.command} · scope: {matchedRun.scope}
                  {matchedRun.exit?.code !== undefined ? ` · exit ${matchedRun.exit.code}` : ''}
                </div>
                <CheckNote note={matchedRun.note} />
              </div>
              {matchedRun.failureExcerpt && (
                <div className="ev-popover-cell">
                  <span className="ev-popover-cell-label">Failure output</span>
                  <pre className="ev-popover-pre mono">{matchedRun.failureExcerpt}</pre>
                </div>
              )}
            </div>
          )}
        </div>

        {token.actionRef && (
          <div className="ev-popover-foot">
            <button
              type="button"
              className="ev-popover-primary-btn"
              onClick={() => token.actionRef && onRef(token.actionRef)}
            >
              <Icon name="record" />
              <span>Open Raw Event Record</span>
            </button>
          </div>
        )}
      </SheetSurface>,
    );
  }

  return null;
}
