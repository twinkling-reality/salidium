import {
  byLines,
  isUnchecked,
  nothingToCheck,
  type SessionDeltaSummary,
  type SessionView,
  totalLines,
} from '@salidium/core';
import type { ExecutionLinks } from '@salidium/project-map';
import type {
  CanvasBriefMove,
  CanvasBriefSegment,
  CanvasBriefSpec,
  CanvasBriefTokenSegment,
} from '@salidium/protocol';
import { useMemo, useState } from 'react';
import { basename, cleanSessionTitle, timeOfDay } from '../../lib/format.ts';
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
import { sessionRequests } from '../../lib/sessionRequests.ts';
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

export function matchesTokenHover(
  seg: CanvasBriefTokenSegment,
  hoveredPath: string | null | undefined,
  hoveredPaths?: ReadonlySet<string> | null,
): boolean {
  const tokenPaths =
    seg.focusPaths && seg.focusPaths.length > 0
      ? seg.focusPaths
      : seg.focusPath
        ? [seg.focusPath]
        : [];
  if (tokenPaths.length === 0) return false;

  if (hoveredPaths && hoveredPaths.size > 0) {
    for (const tp of tokenPaths) {
      for (const hp of hoveredPaths) {
        if (matchesSinglePath(tp, hp)) return true;
      }
    }
  }
  if (hoveredPath) {
    for (const tp of tokenPaths) {
      if (matchesSinglePath(tp, hoveredPath)) return true;
    }
  }
  return false;
}

function extractReceiptTokens(
  view: SessionView,
  existingSegments: ReadonlyArray<CanvasBriefSegment>,
): CanvasBriefTokenSegment[] {
  const extraTokens: CanvasBriefTokenSegment[] = [];
  const existingText = existingSegments
    .map((s) => (s.kind === 'text' ? s.text : `${s.label} ${s.detail ?? ''}`))
    .join(' ');

  for (const run of view.verified.runs) {
    const rawCmd = run.command ?? '';
    const rawLabel = run.label ?? '';
    const rawSummary = (run as { summary?: string }).summary ?? '';
    const combined = `${rawCmd} ${rawLabel} ${rawSummary}`.trim();

    const isNoru =
      rawCmd.startsWith('noru:') ||
      run.runner === 'noru' ||
      /\bcapture_[A-Za-z0-9_-]+/.test(combined);
    const isPalate =
      rawCmd.startsWith('palate:') ||
      run.runner === 'palate' ||
      (run.method as string) === 'design';

    if (!isNoru && !isPalate) continue;

    const captureMatch = /\b(capture_[A-Za-z0-9_-]+)\b/.exec(combined);
    const targetMatch = /\b(main_display|frontmost_window)\b/.exec(combined);
    const dimMatch = /\b(\d{2,5}\s*[x×]\s*\d{2,5})\b/.exec(combined);

    if (isNoru) {
      const capId = captureMatch?.[1] ?? (rawCmd.startsWith('noru:') ? rawCmd : 'noru-capture');
      if (existingText.includes(capId) && existingText.includes('Noru')) continue;
      const detailParts = [
        captureMatch?.[1],
        targetMatch?.[1],
        dimMatch?.[1]?.replace(/\s+/g, ''),
      ].filter((p): p is string => Boolean(p));
      const detail =
        detailParts.length > 0
          ? detailParts.join(' · ')
          : rawSummary || (rawLabel !== rawCmd ? rawLabel : undefined);
      extraTokens.push({
        kind: 'token',
        tokenKind: 'check',
        label: rawCmd.startsWith('noru:') ? rawCmd : 'noru:get_latest_capture',
        detail,
        epistemic: run.epistemic ?? 'observed',
        tone: run.outcome === 'fail' ? 'bad' : run.outcome === 'partial' ? 'warn' : 'good',
        refs: [run.callId],
        actionRef: run.callId,
      });
    } else if (isPalate) {
      if (existingText.toLowerCase().includes('palate')) continue;
      extraTokens.push({
        kind: 'token',
        tokenKind: 'check',
        label: rawCmd.startsWith('palate:') ? rawCmd : 'palate:design-gate',
        detail: rawSummary || rawLabel || undefined,
        epistemic: run.epistemic ?? 'observed',
        tone: run.outcome === 'fail' ? 'bad' : run.outcome === 'partial' ? 'warn' : 'good',
        refs: [run.callId],
        actionRef: run.callId,
      });
    }
  }
  return extraTokens;
}

function WordSizedToken({
  seg,
  isBrushed,
  isPinned = false,
  onHoverPath,
  onHoverPaths,
  onPinFile,
  onInspectToken,
  onRef,
}: {
  seg: CanvasBriefTokenSegment;
  isBrushed: boolean;
  isPinned?: boolean;
  onHoverPath?: (path: string | null) => void;
  onHoverPaths?: (paths: ReadonlyArray<string> | null) => void;
  onPinFile?: (path: string | null) => void;
  onInspectToken?: (seg: CanvasBriefTokenSegment) => void;
  onRef: (ref: string) => void;
}) {
  const hasDelta = seg.additions !== undefined && seg.deletions !== undefined;
  const totalDelta = hasDelta ? Math.max(1, (seg.additions ?? 0) + (seg.deletions ?? 0)) : 1;
  const addPct = hasDelta ? Math.round(((seg.additions ?? 0) / totalDelta) * 100) : 0;
  const delPct = hasDelta ? Math.max(0, 100 - addPct) : 0;
  const driftMeta =
    seg.deltaStatus && seg.deltaStatus !== 'unchanged'
      ? DRIFT_BADGE_META[seg.deltaStatus]
      : undefined;

  const combinedText = `${seg.label} ${seg.detail ?? ''}`;
  const isNoruReceipt =
    seg.label.startsWith('noru:') ||
    /\bcapture_[A-Za-z0-9_-]+/.test(combinedText) ||
    /\bnoru\b/i.test(combinedText);
  const isPalateReceipt = seg.label.startsWith('palate:') || /\bpalate\b/i.test(combinedText);

  const primaryFocusPath = seg.focusPath ?? seg.focusPaths?.[0] ?? null;

  const handleEnter = () => {
    const paths =
      seg.focusPaths && seg.focusPaths.length > 0
        ? seg.focusPaths
        : seg.focusPath
          ? [seg.focusPath]
          : [];
    if (paths.length > 0 && onHoverPaths) {
      onHoverPaths(paths);
    }
    if (primaryFocusPath && onHoverPath) {
      onHoverPath(primaryFocusPath);
    }
  };
  const handleLeave = () => {
    if (onHoverPaths) {
      onHoverPaths(null);
    }
    if (primaryFocusPath && onHoverPath) {
      onHoverPath(null);
    }
  };
  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (primaryFocusPath && onPinFile) {
      onPinFile(primaryFocusPath);
    }
    if ((e.metaKey || e.ctrlKey) && seg.actionRef) {
      onRef(seg.actionRef);
      return;
    }
    if (onInspectToken) {
      onInspectToken(seg);
      return;
    }
    if (seg.actionRef) {
      onRef(seg.actionRef);
    }
  };

  return (
    <button
      type="button"
      className={`ev-word canvas-claim-cite ${primaryFocusPath ? 'canvas-footprint-row' : ''} ${isBrushed || isPinned ? 'is-brushed' : ''} ${isPinned ? 'is-pinned' : ''}`}
      data-tone={seg.tone}
      data-epistemic={seg.epistemic}
      data-token-kind={seg.tokenKind}
      data-delta-status={seg.deltaStatus}
      data-pinned={isPinned ? 'true' : undefined}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      onFocus={handleEnter}
      onBlur={handleLeave}
      onClick={handleClick}
      title={
        seg.actionRef
          ? `${seg.label}${seg.detail ? ` (${seg.detail})` : ''} · ${seg.epistemic} · Click to inspect evidence`
          : `${seg.label}${seg.detail ? ` (${seg.detail})` : ''} · ${seg.epistemic}`
      }
    >
      {isNoruReceipt && !seg.label.includes('visual · Noru') && (
        <span className="ev-word-visual-badge mono" data-testid="noru-visual-receipt-badge">
          visual · Noru
        </span>
      )}
      {isPalateReceipt && !seg.label.includes('design · Palate') && (
        <span className="ev-word-design-badge mono" data-testid="palate-design-receipt-badge">
          design · Palate
        </span>
      )}
      <span className="ev-word-label">{seg.label}</span>
      {driftMeta && (
        <span className="ev-word-drift" data-tone={driftMeta.tone} title={driftMeta.label}>
          {driftMeta.short}
        </span>
      )}
      {hasDelta ? (
        <span className="ev-word-delta">
          <span className="ev-word-add">+{seg.additions}</span>
          <span className="ev-word-del">-{seg.deletions}</span>
          <span className="ev-spark-bar" aria-hidden="true">
            <span className="is-add" style={{ width: `${addPct}%` }} />
            <span className="is-del" style={{ width: `${delPct}%` }} />
          </span>
        </span>
      ) : seg.detail ? (
        <span className="ev-word-detail">{seg.detail}</span>
      ) : null}
      {seg.checkOutcomes && seg.checkOutcomes.length > 0 && (
        <span className="ev-spark-ticks" aria-hidden="true">
          {seg.checkOutcomes.map((outcome, idx) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered chronological check sequence
              key={`${idx}:${outcome}`}
              className={`ev-spark-tick is-${outcome}`}
            />
          ))}
        </span>
      )}
    </button>
  );
}

function BriefSegments({
  segments,
  hoveredPath,
  hoveredPaths,
  pinnedFile,
  onHoverPath,
  onHoverPaths,
  onPinFile,
  onInspectToken,
  onRef,
}: {
  segments: ReadonlyArray<CanvasBriefSegment>;
  hoveredPath?: string | null;
  hoveredPaths?: ReadonlySet<string> | null;
  pinnedFile?: string | null;
  onHoverPath?: (path: string | null) => void;
  onHoverPaths?: (paths: ReadonlyArray<string> | null) => void;
  onPinFile?: (path: string | null) => void;
  onInspectToken?: (seg: CanvasBriefTokenSegment) => void;
  onRef: (ref: string) => void;
}) {
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          // biome-ignore lint/suspicious/noArrayIndexKey: static interleaved text segment
          return <span key={`t:${idx}`}>{seg.text}</span>;
        }
        return (
          <WordSizedToken
            // biome-ignore lint/suspicious/noArrayIndexKey: static interleaved token segment
            key={`k:${idx}:${seg.label}`}
            seg={seg}
            isBrushed={matchesTokenHover(seg, hoveredPath, hoveredPaths)}
            isPinned={Boolean(pinnedFile && matchesTokenHover(seg, pinnedFile, null))}
            onHoverPath={onHoverPath}
            onHoverPaths={onHoverPaths}
            onPinFile={onPinFile}
            onInspectToken={onInspectToken}
            onRef={onRef}
          />
        );
      })}
    </>
  );
}

function sanitizeBriefMoves(
  moves: ReadonlyArray<CanvasBriefMove>,
  hasRepoFiles: boolean,
  cwd: string,
): CanvasBriefMove[] {
  if (!hasRepoFiles) return [...moves];
  return moves.map((move) => {
    const filteredSegments = move.segments.filter((seg) => {
      if (seg.kind !== 'token') return true;
      if (seg.tokenKind !== 'file') return true;
      return !isNoisePath(seg.focusPath, cwd);
    });
    return filteredSegments.length > 0 ? { ...move, segments: filteredSegments } : move;
  });
}

export function TypographicBrief({
  view,
  brief,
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
  hoveredPaths,
  pinnedFile,
  onHoverPath,
  onHoverFile,
  onHoverPaths,
  onPinFile,
  onInspectToken,
  onInspectPath,
  onRef,
  onOpenStandaloneBrief,
}: {
  view: SessionView;
  brief: CanvasBriefSpec;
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
  hoveredPaths?: ReadonlySet<string> | null;
  pinnedFile?: string | null;
  onHoverPath?: (path: string | null) => void;
  onHoverFile?: (path: string | null) => void;
  onHoverPaths?: (paths: ReadonlyArray<string> | null) => void;
  onPinFile?: (path: string | null) => void;
  onInspectToken?: (seg: CanvasBriefTokenSegment) => void;
  onInspectPath?: (path: string, callId?: string) => void;
  onRef: (ref: string) => void;
  onOpenStandaloneBrief?: () => void;
}) {
  const summariesOn = explanationCadence !== undefined && explanationCadence !== 'off';
  const [localHoveredPaths, setLocalHoveredPaths] = useState<ReadonlySet<string> | null>(null);
  const [localPinnedFile, setLocalPinnedFile] = useState<string | null>(null);
  const [showNoiseFiles, setShowNoiseFiles] = useState(false);

  const effectivePinnedFile = pinnedFile !== undefined ? pinnedFile : localPinnedFile;
  const effectiveHoveredPath = effectivePinnedFile ?? hoveredPath;
  const effectiveHoveredPaths = hoveredPaths ?? localHoveredPaths;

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

  const handleHoverPaths = (paths: ReadonlyArray<string> | null) => {
    if (onHoverPaths) {
      onHoverPaths(paths);
    } else {
      setLocalHoveredPaths(paths && paths.length > 0 ? new Set(paths) : null);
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

  const enrichedMoves = useMemo(() => {
    const cleaned = sanitizeBriefMoves(brief.moves, repoFiles.length > 0, cwd);
    return cleaned.map((move) => {
      if (move.kind !== 'epistemic-verification') return move;
      const extraReceiptTokens = extractReceiptTokens(view, move.segments);
      if (extraReceiptTokens.length === 0) return move;
      const extraSegments: CanvasBriefSegment[] = [];
      for (const tok of extraReceiptTokens) {
        extraSegments.push({ kind: 'text', text: ' ' });
        extraSegments.push(tok);
      }
      return {
        ...move,
        segments: [...move.segments, ...extraSegments],
      };
    });
  }, [brief.moves, repoFiles.length, view, cwd]);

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
          <span className="ev-brief-archetype">{briefLabel(brief.archetype, view)}</span>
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
        <p className="ev-brief-paragraph">
          {enrichedMoves.map((move, mIdx) => (
            <span key={move.kind} className="ev-brief-move-inline" data-move-kind={move.kind}>
              {mIdx > 0 && ' '}
              <BriefSegments
                segments={move.segments}
                hoveredPath={effectiveHoveredPath}
                hoveredPaths={effectiveHoveredPaths}
                pinnedFile={effectivePinnedFile}
                onHoverPath={handleHoverPath}
                onHoverPaths={handleHoverPaths}
                onPinFile={handlePinFile}
                onInspectToken={onInspectToken}
                onRef={onRef}
              />
            </span>
          ))}
        </p>
      </section>
    );
  }

  const scopeAndImpactMoves = enrichedMoves.filter(
    (m) => m.kind === 'action-scope' || m.kind === 'mechanism-blast',
  );
  const verifyAndFocusMoves = enrichedMoves.filter(
    (m) => m.kind === 'epistemic-verification' || m.kind === 'next-focus',
  );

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
  const requests = ex ? undefined : sessionRequests(view);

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

              {scopeAndImpactMoves.length > 0 && (
                <div className="ev-brief-grounded">
                  <p className="ev-brief-paragraph">
                    {scopeAndImpactMoves.map((move, idx) => (
                      <span
                        key={move.kind}
                        className="ev-brief-move-inline"
                        data-move-kind={move.kind}
                      >
                        {idx > 0 && ' '}
                        <BriefSegments
                          segments={move.segments}
                          hoveredPath={effectiveHoveredPath}
                          hoveredPaths={effectiveHoveredPaths}
                          pinnedFile={effectivePinnedFile}
                          onHoverPath={handleHoverPath}
                          onHoverPaths={handleHoverPaths}
                          onPinFile={handlePinFile}
                          onInspectToken={onInspectToken}
                          onRef={onRef}
                        />
                      </span>
                    ))}
                  </p>
                </div>
              )}
            </>
          ) : (
            <div className="ev-brief-thesis">
              {scopeAndImpactMoves.length > 0 && (
                <p className="ev-brief-lead">
                  {scopeAndImpactMoves.map((move, idx) => (
                    <span
                      key={move.kind}
                      className="ev-brief-move-inline"
                      data-move-kind={move.kind}
                    >
                      {idx > 0 && ' '}
                      <BriefSegments
                        segments={move.segments}
                        hoveredPath={effectiveHoveredPath}
                        hoveredPaths={effectiveHoveredPaths}
                        pinnedFile={effectivePinnedFile}
                        onHoverPath={handleHoverPath}
                        onHoverPaths={handleHoverPaths}
                        onPinFile={handlePinFile}
                        onInspectToken={onInspectToken}
                        onRef={onRef}
                      />
                    </span>
                  ))}
                </p>
              )}

              {verifyAndFocusMoves.length > 0 ? (
                <p className="ev-brief-paragraph is-verification">
                  {verifyAndFocusMoves.map((move, idx) => (
                    <span
                      key={move.kind}
                      className="ev-brief-move-inline"
                      data-move-kind={move.kind}
                    >
                      {idx > 0 && ' '}
                      <BriefSegments
                        segments={move.segments}
                        hoveredPath={effectiveHoveredPath}
                        hoveredPaths={effectiveHoveredPaths}
                        pinnedFile={effectivePinnedFile}
                        onHoverPath={handleHoverPath}
                        onHoverPaths={handleHoverPaths}
                        onPinFile={handlePinFile}
                        onInspectToken={onInspectToken}
                        onRef={onRef}
                      />
                    </span>
                  ))}
                </p>
              ) : (
                <p className="ev-brief-paragraph is-verification">{verificationTruth.sentence}</p>
              )}

              {(verificationTruth.kind === 'unverified-after-check' ||
                verificationTruth.kind === 'unread-checks') && (
                <p className="ev-brief-truth-note" data-tone="warn">
                  <span className="ev-brief-truth-dot" aria-hidden="true" />
                  <span>{verificationTruth.sentence}</span>
                </p>
              )}

              {requests && (
                <div className="ev-brief-ask">
                  <span className="ev-brief-ask-label">Original request</span>
                  <p className="ev-brief-ask-text">{requests.original}</p>
                </div>
              )}

              {requests?.latest && (
                <div className="ev-brief-ask">
                  <span className="ev-brief-ask-label">Latest request</span>
                  <p className="ev-brief-ask-text">{requests.latest}</p>
                </div>
              )}

              {view.report.whatNow?.text && (
                <p className="ev-brief-now">
                  <span className="ev-brief-now-label">Latest update</span>
                  <span>{cleanSessionTitle(view.report.whatNow.text)}</span>
                </p>
              )}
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
                    Needs check ({unverifiedRepoFiles.length})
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
