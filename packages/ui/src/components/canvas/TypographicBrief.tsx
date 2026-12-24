import {
  byLines,
  isUnchecked,
  nothingToCheck,
  type SessionDeltaSummary,
  type SessionView,
  totalLines,
} from '@salidium/core';
import type { ExecutionLinks } from '@salidium/project-map';
import type { CanvasBriefSpec } from '@salidium/protocol';
import { useMemo, useState } from 'react';
import { basename, timeOfDay } from '../../lib/format.ts';
import { isAutomaticModel } from '../../lib/modelName.ts';
import { checkResult, fileVerificationBadge, outcomeGlyph } from '../../lib/outcome.ts';
import {
  cleanModelLabel,
  coveragePercent,
  isNoisePath,
  NO_EDITS_RECORDED,
  NOTHING_TO_CHECK,
  partitionFiles,
  splitDisplayPath,
  summarizeVerificationTruth,
} from '../../lib/sessionHygiene.ts';
import { LastExchange } from '../AgentText.tsx';
import { CheckNote, OfAnotherSession } from '../CheckNote.tsx';
import { FileLines, FileSource } from '../FileFacts.tsx';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { Icon } from '../Icon.tsx';
import { Loading } from '../Loading.tsx';
import { DRIFT_BADGE_META } from './InlineEvidencePopover.tsx';
import { BeforeAfter, Chain, Converge, Legend, type Marks, Tree } from './NarrativeLens.tsx';

const ARCHETYPE_LABELS: Record<CanvasBriefSpec['archetype'], string> = {
  'verified-edit': 'Verified change',
  'failing-or-unverified-edit': 'Needs verification',
  'blast-radius-edit': 'Downstream impact',
  'read-only-exploration': 'Read-only session',
  'active-mid-flight': 'Active session',
};

/** Core sorts a session by its files alone, so what no check covered would stand as verified here. */
function briefLabel(archetype: CanvasBriefSpec['archetype'], { changes }: SessionView): string {
  const unneeded = nothingToCheck(changes.files, changes);
  if (archetype === 'verified-edit' && unneeded) return NOTHING_TO_CHECK[unneeded.known];
  if (archetype === 'read-only-exploration' && changes.unrecorded) return NO_EDITS_RECORDED;
  return ARCHETYPE_LABELS[archetype];
}

function matchesSinglePath(
  focusPath: string | undefined,
  candidate: string | null | undefined,
): boolean {
  if (!focusPath || !candidate) return false;
  if (focusPath === candidate) return true;
  const cleanHover = candidate.replace(/^(?:mod:|imp:|up:)/, '');
  if (focusPath === cleanHover) return true;
  return focusPath.endsWith(`/${cleanHover}`) || cleanHover.endsWith(`/${focusPath}`);
}

export function TypographicBrief({
  view,
  archetype,
  mode,
  cwd = '',
  links,
  delta,
  displayedExplanation,
  personalized = false,
  analogies,
  hasAlternate = false,
  onToggleVersion,
  personalizationNote,
  canPersonalize = false,
  explanationStatus,
  explanationCadence,
  onOpenModels,
  onOpenPersonalizer,
  onSelectLens,
  hoveredPath,
  pinnedFile,
  onHoverPath,
  onHoverFile,
  onPinFile,
  onInspectPath,
  onRef,
  onOpenStandaloneBrief,
}: {
  view: SessionView;
  /** Names the kind of session on the card of the Overview. */
  archetype?: CanvasBriefSpec['archetype'];
  mode: 'standalone' | 'lead';
  cwd?: string;
  links?: ExecutionLinks | null;
  delta?: SessionDeltaSummary | null;
  displayedExplanation?: SessionView['explained'];
  personalized?: boolean;
  analogies?: { why: string | null; how: string | null };
  hasAlternate?: boolean;
  onToggleVersion?: () => void;
  personalizationNote?: string;
  canPersonalize?: boolean;
  explanationStatus?: 'generating' | 'generated' | 'disabled' | 'unavailable' | 'failed';
  explanationCadence?: 'off' | 'session' | 'turn';
  onOpenModels?: () => void;
  onOpenPersonalizer?: () => void;
  onSelectLens?: (lens: 'system' | 'sequence' | 'verification' | 'brief') => void;
  hoveredPath?: string | null;
  pinnedFile?: string | null;
  onHoverPath?: (path: string | null) => void;
  onHoverFile?: (path: string | null) => void;
  onPinFile?: (path: string | null) => void;
  onInspectPath?: (path: string, callId?: string) => void;
  onRef: (ref: string) => void;
  onOpenStandaloneBrief?: () => void;
}) {
  const summariesOn = explanationCadence !== undefined && explanationCadence !== 'off';
  const [localPinnedFile, setLocalPinnedFile] = useState<string | null>(null);
  const [showNoiseFiles, setShowNoiseFiles] = useState(false);

  const effectivePinnedFile = pinnedFile !== undefined ? pinnedFile : localPinnedFile;
  const effectiveHoveredPath = effectivePinnedFile ?? hoveredPath;

  const handleHoverPath = (path: string | null) => {
    onHoverPath?.(path);
    onHoverFile?.(path);
  };

  const handlePinFile = (path: string | null) => {
    if (onPinFile) {
      onPinFile(path);
    } else {
      setLocalPinnedFile((prev) => (prev === path ? null : path));
    }
  };

  const { repoFiles, noiseFiles } = useMemo(
    () => partitionFiles(view.changes.files, cwd),
    [view.changes.files, cwd],
  );
  const verificationTruth = useMemo(
    () => summarizeVerificationTruth(view, repoFiles),
    [view, repoFiles],
  );

  const untouchedCallers = useMemo(() => {
    if (!links) return [] as Array<{ path: string; targetPath: string }>;
    const seen = new Set<string>();
    const list: Array<{ path: string; targetPath: string }> = [];
    for (const lf of links.files) {
      if (lf.status !== 'linked') continue;
      for (const n of lf.neighbours) {
        if (n.direction === 'imported-by' && n.nodeKind === 'file' && n.path && !n.changed) {
          if (isNoisePath(n.path, cwd) || seen.has(n.path)) continue;
          seen.add(n.path);
          list.push({ path: n.path, targetPath: lf.path });
        }
      }
    }
    return list;
  }, [links, cwd]);

  if (mode === 'lead') {
    return (
      <section className="ev-brief ev-brief-lead-card" aria-label="Session summary">
        <div className="ev-brief-lead-top">
          {archetype && <span className="ev-brief-archetype">{briefLabel(archetype, view)}</span>}
          {onOpenStandaloneBrief && (
            <button
              type="button"
              className="ev-brief-expand-btn"
              onClick={onOpenStandaloneBrief}
              title="Open full session brief"
            >
              Open brief
            </button>
          )}
        </div>
        <LastExchange view={view} />
      </section>
    );
  }

  const rankedRepoFiles = [...repoFiles].sort((a, b) => {
    const aUnver = isUnchecked(a) ? 1 : 0;
    const bUnver = isUnchecked(b) ? 1 : 0;
    if (bUnver !== aUnver) return bUnver - aUnver;
    return byLines(a, b);
  });

  const unverifiedRepoFiles = repoFiles.filter(isUnchecked);
  const coveragePct = coveragePercent(
    view,
    verificationTruth.repoVerified,
    verificationTruth.repoTotal,
  );

  const ex = displayedExplanation;
  const converging = Boolean(ex && ex.why.lanes.length > 1);
  const hasGeneratedWhy = Boolean(ex && (ex.why.chain.length > 0 || ex.why.lanes.length > 0));
  const hasGeneratedHow = Boolean(ex && ex.how.steps.length > 0);
  const hasApproachChange = Boolean(ex?.approachChange);
  const marks: Marks = {
    junction: converging,
    outcome: hasApproachChange,
  };

  const cleanedModelAttr = ex ? cleanModelLabel(ex.model) : undefined;

  const [latestFail] = verificationTruth.failingRuns;

  const visibleLedgerFiles = rankedRepoFiles.slice(0, 6);
  const extraFilesCount = Math.max(0, rankedRepoFiles.length - visibleLedgerFiles.length);

  return (
    <section
      className="ex canvas-diagram ev-brief-standalone"
      aria-label={ex ? 'Generated explanation' : 'Session brief'}
    >
      <div className="ev-brief-grid">
        <div className="ev-brief-prose-col">
          {ex ? (
            <>
              <div className="ev-brief-thesis">
                <p className="ev-brief-lead">{ex.what.summary}</p>
                {ex.what.currently && (
                  <p className="ev-brief-now">
                    <span className="ev-brief-now-label">Current state</span>
                    <span>{ex.what.currently}</span>
                  </p>
                )}
              </div>

              {hasAlternate && onToggleVersion && (
                <div className="ev-brief-version-bar">
                  {personalizationNote && (
                    <span className="ev-brief-saved-terms" title={personalizationNote}>
                      <Icon name="sliders" />
                      <span>{personalizationNote}</span>
                    </span>
                  )}
                  <div className="ev-brief-version-actions">
                    <fieldset className="ex-version-switch">
                      <legend className="sr-only">Explanation version</legend>
                      <button
                        type="button"
                        className={`btn ex-version-button ${personalized ? '' : 'is-on'}`}
                        aria-pressed={!personalized}
                        onClick={personalized ? onToggleVersion : undefined}
                      >
                        Original
                      </button>
                      <button
                        type="button"
                        className={`btn ex-version-button ${personalized ? 'is-on' : ''}`}
                        aria-pressed={personalized}
                        onClick={personalized ? undefined : onToggleVersion}
                      >
                        Personalized
                      </button>
                    </fieldset>
                  </div>
                </div>
              )}

              <div className="ev-brief-grounded">
                <LastExchange view={view} />
              </div>
            </>
          ) : (
            <div className="ev-brief-thesis">
              <LastExchange view={view} />
              <p className="ev-brief-paragraph is-verification">{verificationTruth.sentence}</p>
            </div>
          )}

          {latestFail && (
            <section className="ev-brief-failure" aria-label="Failing check">
              <div className="ev-brief-failure-head">
                <span className="ev-brief-failure-title">
                  Failing check:{' '}
                  <span className="mono">{latestFail.command || latestFail.label}</span>
                </span>
                <div className="ev-brief-failure-actions">
                  <button
                    type="button"
                    className="ev-brief-inline-link"
                    onClick={() => onRef(latestFail.callId)}
                  >
                    Open output
                  </button>
                  {onSelectLens && (
                    <button
                      type="button"
                      className="ev-brief-inline-link"
                      onClick={() => onSelectLens('verification')}
                    >
                      View checks
                    </button>
                  )}
                </div>
              </div>
              <CheckNote note={latestFail.note} />
              {(latestFail.failureExcerpt || !latestFail.note) && (
                <p className="ev-brief-failure-excerpt mono">
                  {latestFail.failureExcerpt
                    ? latestFail.failureExcerpt.slice(0, 260)
                    : `${latestFail.label} exited with a failure status.`}
                </p>
              )}
            </section>
          )}

          {ex && hasGeneratedWhy && (
            <section className="ex-block" id="sec-why" data-diagram-tone="why">
              <header className="ex-head">
                <h2 className="ex-title">Why</h2>
                {ex.why.summary && <p className="ex-summary">{ex.why.summary}</p>}
              </header>
              {analogies?.why && (
                <p className="ex-analogy">
                  <span>In your terms</span>
                  {analogies.why}
                </p>
              )}
              {converging ? (
                <Converge lanes={ex.why.lanes} trunk={ex.why.chain} />
              ) : (
                <Chain steps={ex.why.chain} />
              )}
            </section>
          )}

          {ex && hasGeneratedHow && (
            <section className="ex-block" id="sec-how" data-diagram-tone="how">
              <header className="ex-head">
                <h2 className="ex-title">How</h2>
                {ex.how.summary && <p className="ex-summary">{ex.how.summary}</p>}
              </header>
              {analogies?.how && (
                <p className="ex-analogy">
                  <span>In your terms</span>
                  {analogies.how}
                </p>
              )}
              <Tree root={ex.how.root} steps={ex.how.steps} />
            </section>
          )}

          {ex?.approachChange && (
            <section className="ex-block" id="sec-approach" data-diagram-tone="approach">
              <header className="ex-head">
                <h2 className="ex-title">Approach changed</h2>
              </header>
              <BeforeAfter
                from={ex.approachChange.from}
                fromSteps={ex.approachChange.fromSteps}
                to={ex.approachChange.to}
                toSteps={ex.approachChange.toSteps}
                why={ex.approachChange.why}
              />
            </section>
          )}
        </div>

        <aside className="ev-brief-ledger" aria-label="Session evidence ledger">
          {(verificationTruth.repoTotal > 0 || view.verified.runs.length > 0) && (
            <section className="ev-ledger-section">
              <div className="ev-ledger-head">
                <h2 className="ev-ledger-title">Verification</h2>
                {onSelectLens && (
                  <button
                    type="button"
                    className="ev-brief-inline-link"
                    onClick={() => onSelectLens('verification')}
                  >
                    All checks
                  </button>
                )}
              </div>

              {verificationTruth.repoTotal > 0 && (
                <div className="ev-ledger-coverage">
                  <div className="ev-ledger-cov-row">
                    <span className="ev-ledger-cov-label">{verificationTruth.headline}</span>
                    <span className="mono num ev-ledger-cov-pct">
                      {`${verificationTruth.repoVerified}/${verificationTruth.repoTotal}${view.changes.atLeast ? ' known' : ''} ${coveragePct === undefined ? 'covered' : `· ${coveragePct}%`}`}
                    </span>
                  </div>
                  {coveragePct !== undefined && (
                    <div className="ver-meter-bar ev-ledger-bar" aria-hidden="true">
                      <span className="ver-meter-fill" style={{ width: `${coveragePct}%` }} />
                    </div>
                  )}
                  <OfAnotherSession files={repoFiles} />
                </div>
              )}

              {view.verified.summary.length > 0 && (
                <ul className="ev-ledger-list">
                  {view.verified.summary.slice(0, 4).map((run) => (
                    <li key={run.id}>
                      <button
                        type="button"
                        className={`ev-ledger-row is-check is-outcome-${run.outcome}`}
                        onClick={() => onRef(run.callId)}
                        title={run.command || run.label}
                      >
                        <span className="ev-ledger-glyph mono" aria-hidden="true">
                          {outcomeGlyph(run.outcome)}
                        </span>
                        <span className="ev-ledger-primary">
                          <span className="ev-ledger-name">{run.method}</span>
                          {checkResult(run) && (
                            <span className="ev-ledger-sub mono num">{checkResult(run)}</span>
                          )}
                        </span>
                        <span className="ev-ledger-meta mono">{timeOfDay(run.at)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {unverifiedRepoFiles.length > 0 && (
                <div className="ev-ledger-subblock">
                  <span className="ev-ledger-sublabel">
                    No passing check recorded ({unverifiedRepoFiles.length})
                  </span>
                  <ul className="ev-ledger-list">
                    {unverifiedRepoFiles.slice(0, 3).map((file) => {
                      const split = splitDisplayPath(file.path, cwd);
                      return (
                        <li key={file.path}>
                          <button
                            type="button"
                            className="ev-ledger-row is-warn"
                            title={split.full}
                            onMouseEnter={() => handleHoverPath(file.path)}
                            onMouseLeave={() => handleHoverPath(null)}
                            onClick={() =>
                              onInspectPath
                                ? onInspectPath(file.path, file.lastCallId)
                                : onRef(file.lastCallId)
                            }
                          >
                            <span className="ev-ledger-glyph mono" aria-hidden="true">
                              ?
                            </span>
                            <span className="ev-ledger-file-stack">
                              <span className="ev-ledger-name mono">
                                <FileLangMark path={file.path} />{' '}
                                <FileNameLabel name={split.name} path={file.path} />
                              </span>
                              {split.dir && <span className="ev-ledger-dir mono">{split.dir}</span>}
                              <FileSource file={file} />
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </section>
          )}

          {repoFiles.length > 0 ? (
            <section className="ev-ledger-section">
              <div className="ev-ledger-head">
                <h2 className="ev-ledger-title">
                  Changed files{' '}
                  <span className="mono num ev-ledger-count">
                    {`${view.changes.atLeast ? 'at least ' : ''}${repoFiles.length}`}
                  </span>
                </h2>
                <span className="ev-ledger-delta mono num">
                  <FileLines counts={totalLines(repoFiles)} />
                </span>
              </div>
              <ul className="ev-ledger-list">
                {visibleLedgerFiles.map((file) => {
                  const split = splitDisplayPath(file.path, cwd);
                  const badge = fileVerificationBadge(file);
                  const drift = delta?.driftByPath[file.path];
                  const driftMeta =
                    drift && drift !== 'unchanged' ? DRIFT_BADGE_META[drift] : undefined;
                  const isBrushed = Boolean(
                    effectiveHoveredPath && matchesSinglePath(file.path, effectiveHoveredPath),
                  );
                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        className={`ev-ledger-row ${isBrushed ? 'is-brushed' : ''}`}
                        title={split.full}
                        onMouseEnter={() => handleHoverPath(file.path)}
                        onMouseLeave={() => handleHoverPath(null)}
                        onClick={() => {
                          handlePinFile(file.path);
                          if (onInspectPath) onInspectPath(file.path, file.lastCallId);
                          else onRef(file.lastCallId);
                        }}
                      >
                        <span
                          className={`ev-ledger-glyph mono ${badge.statusClass}`}
                          aria-hidden="true"
                        >
                          {badge.glyph}
                        </span>
                        <span className="ev-ledger-file-stack">
                          <span className="ev-ledger-name mono">
                            <FileLangMark path={file.path} />{' '}
                            <FileNameLabel name={split.name} path={file.path} />
                          </span>
                          {split.dir && <span className="ev-ledger-dir mono">{split.dir}</span>}
                          <FileSource file={file} />
                        </span>
                        {driftMeta && (
                          <span className="ev-word-drift" data-tone={driftMeta.tone}>
                            {driftMeta.short}
                          </span>
                        )}
                        <span className="ev-ledger-meta mono num">
                          <FileLines counts={file} />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {extraFilesCount > 0 && onSelectLens && (
                <button
                  type="button"
                  className="ev-ledger-more"
                  onClick={() => onSelectLens('system')}
                >
                  +{extraFilesCount} more in Overview
                </button>
              )}
              <CheckNote note={view.changes.unread?.text} />
              <CheckNote note={view.changes.scratch?.text} />
              {noiseFiles.length > 0 && (
                <div className="ev-noise-disclosure">
                  <button
                    type="button"
                    className="ev-noise-toggle"
                    aria-expanded={showNoiseFiles}
                    onClick={() => setShowNoiseFiles((cur) => !cur)}
                  >
                    <span>
                      {noiseFiles.length}{' '}
                      {noiseFiles.length === 1
                        ? 'scratch or memory file hidden'
                        : 'scratch or memory files hidden'}
                    </span>
                    <span className="ev-noise-action">{showNoiseFiles ? 'Hide' : 'Show'}</span>
                  </button>
                  {showNoiseFiles && (
                    <ul className="ev-noise-list mono">
                      {noiseFiles.map((nf) => (
                        <li key={nf.path} title={nf.path}>
                          <button type="button" onClick={() => onRef(nf.lastCallId)}>
                            {basename(nf.path)}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </section>
          ) : (
            <section className="ev-ledger-section">
              <div className="ev-ledger-head">
                <h2 className="ev-ledger-title">Session activity</h2>
                {onSelectLens && view.turns.length > 0 && (
                  <button
                    type="button"
                    className="ev-brief-inline-link"
                    onClick={() => onSelectLens('sequence')}
                  >
                    Timeline
                  </button>
                )}
              </div>
              <dl className="ev-ledger-stats mono">
                <div>
                  <dt>Turns</dt>
                  <dd className="num">{view.turns.length}</dd>
                </div>
                <div>
                  <dt>Commands</dt>
                  <dd className="num">{view.changes.commands.length}</dd>
                </div>
                {view.subagents.length > 0 && (
                  <div>
                    <dt>Subagents</dt>
                    <dd className="num">{view.subagents.length}</dd>
                  </div>
                )}
              </dl>
              <CheckNote note={view.changes.scratch?.text} />
              {noiseFiles.length > 0 && (
                <p className="ev-ledger-note">
                  {noiseFiles.length}{' '}
                  {noiseFiles.length === 1
                    ? 'temporary or memory file touched outside the repository.'
                    : 'temporary or memory files touched outside the repository.'}
                </p>
              )}
            </section>
          )}

          {untouchedCallers.length > 0 && (
            <section className="ev-ledger-section">
              <div className="ev-ledger-head">
                <h2 className="ev-ledger-title">
                  Untouched callers{' '}
                  <span className="mono num ev-ledger-count">{untouchedCallers.length}</span>
                </h2>
              </div>
              <ul className="ev-ledger-list">
                {untouchedCallers.slice(0, 4).map((caller) => {
                  const split = splitDisplayPath(caller.path, cwd);
                  return (
                    <li key={caller.path}>
                      <button
                        type="button"
                        className="ev-ledger-row"
                        title={split.full}
                        onMouseEnter={() => handleHoverPath(caller.path)}
                        onMouseLeave={() => handleHoverPath(null)}
                        onClick={() => onInspectPath?.(caller.path)}
                      >
                        <span className="ev-ledger-glyph mono" aria-hidden="true">
                          ↗
                        </span>
                        <span className="ev-ledger-file-stack">
                          <span className="ev-ledger-name mono">{split.name}</span>
                          {split.dir && <span className="ev-ledger-dir mono">{split.dir}</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </aside>
      </div>

      <footer className="ex-foot ev-brief-foot">
        <div className="ev-brief-foot-left">
          <Legend marks={marks} />
          <p className="ex-mark">
            {ex ? (
              <>
                {personalized ? 'Personalized' : 'Generated'}
                {cleanedModelAttr && !isAutomaticModel(cleanedModelAttr)
                  ? ` by ${cleanedModelAttr}`
                  : isAutomaticModel(ex.model)
                    ? ' by Codex'
                    : ''}
                {' · Grounded in session records'}
              </>
            ) : explanationStatus === 'generating' ? (
              <Loading label="Writing session summary" size="sm" />
            ) : (
              'Observed directly from this session'
            )}
          </p>
        </div>
        <div className="ev-brief-foot-right">
          {!ex && explanationStatus === 'disabled' && onOpenModels && (
            <button type="button" className="ev-brief-inline-link" onClick={onOpenModels}>
              Turn on written summaries
            </button>
          )}
          {!ex &&
            explanationStatus !== 'disabled' &&
            explanationStatus !== 'generating' &&
            explanationCadence &&
            explanationCadence !== 'off' && (
              <span className="ev-brief-foot-hint">
                {explanationCadence === 'session'
                  ? 'Written summary added when session finishes'
                  : 'Written summary added after next reply'}
              </span>
            )}
          {/* Terms change only text a model wrote, so without one this link would lead nowhere. */}
          {canPersonalize && onOpenPersonalizer && (personalized || summariesOn) && (
            <button type="button" className="ev-brief-inline-link" onClick={onOpenPersonalizer}>
              {personalized ? 'Edit terms' : 'Personalize terms'}
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}
