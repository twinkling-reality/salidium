import {
  buildSessionStarterQuestions,
  type CanvasLinksInput,
  type CommandRow,
  type FileRow,
  querySession,
  type ReviewGroup,
  type SessionCallerMatch,
  type SessionDeltaSummary,
  type SessionQueryCoverage,
  type SessionQueryEvidenceItem,
  type SessionQueryIntent,
  type SessionQuerySuggestedAction,
  type SessionStarterQuestion,
  type SessionStructuralSummary,
  type SessionView,
  type VerificationRow,
} from '@salidium/core';
import type { Epistemic, GroundedClaimItem } from '@salidium/protocol';
import { cleanSessionTitle } from './format.ts';
import { splitDisplayPath, type VerificationTruth } from './sessionHygiene.ts';

export type {
  SessionCallerMatch,
  SessionQueryCoverage,
  SessionQueryEvidenceItem,
  SessionQueryIntent,
  SessionQuerySuggestedAction,
  SessionStarterQuestion,
};

export interface SessionQueryAnswer {
  query: string;
  intent: SessionQueryIntent;
  coverage: SessionQueryCoverage;
  epistemic: Epistemic;
  summary: string;
  detail?: string;
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  looksLikeQuestion: boolean;
  evidence: SessionQueryEvidenceItem[];
  matchedFiles: Array<{
    path: string;
    name: string;
    dir: string;
    verifiedAfter: boolean;
    verificationLevel?: FileRow['verificationLevel'];
    linesAdded: number;
    linesRemoved: number;
    callId: string;
  }>;
  matchedRuns: VerificationRow[];
  matchedReviews: ReviewGroup[];
  matchedTurns: Array<{
    index: number;
    title: string;
    callId?: string;
  }>;
  matchedCommands: CommandRow[];
  matchedClaims: GroundedClaimItem[];
  matchedCallers: SessionCallerMatch[];
  suggestedActions: SessionQuerySuggestedAction[];
  suggestedAction?: {
    label: string;
    kind: 'checks' | 'steps' | 'overview' | 'steer' | 'filter-unverified' | 'explorer';
    filterQuery?: string;
    explorerHref?: string;
  };
}

export interface AnswerSessionQueryExtra {
  links?: CanvasLinksInput | null;
  delta?: SessionDeltaSummary | null;
  structural?: SessionStructuralSummary | null;
}

/**
 * Deterministic, evidence-grounded local Q&A over the open session.
 * Delegates intent classification and evidence retrieval to `@salidium/core`'s `querySession`
 * while formatting file paths and honoring filtered repository files and `VerificationTruth`.
 */
export function answerSessionQuery(
  rawQuery: string,
  view: SessionView,
  repoFiles: ReadonlyArray<FileRow>,
  truth: VerificationTruth,
  cwd?: string,
  extra?: AnswerSessionQueryExtra,
): SessionQueryAnswer {
  const files = repoFiles.length > 0 ? repoFiles : view.changes.files;
  const result = querySession(rawQuery, view, {
    files,
    links: extra?.links,
    delta: extra?.delta,
    structural: extra?.structural,
    cwd,
  });

  const matchedFiles = result.matchedFiles.map((f) => {
    const { name, dir } = splitDisplayPath(f.path, cwd);
    return {
      path: f.path,
      name,
      dir,
      verifiedAfter: f.verifiedAfter,
      verificationLevel: f.verificationLevel,
      linesAdded: f.linesAdded,
      linesRemoved: f.linesRemoved,
      callId: f.lastCallId,
    };
  });

  const matchedTurns = result.matchedTurns.map((t) => {
    const raw = t.headline || t.prompt || '';
    const cleaned = cleanSessionTitle(raw);
    return {
      index: t.index,
      title: raw.trim() && cleaned !== 'Untitled session' ? cleaned : `Turn #${t.index + 1}`,
      callId: t.activities[0]?.callId ?? t.claims[0]?.refs[0],
    };
  });

  // Keep verification-status headline aligned with `VerificationTruth` when asking why unverified.
  const openReviews = view.review.groups.filter((g) => g.severity !== 'info');
  const summary =
    result.intent === 'verification' && truth.repoUnverified > 0 && truth.failingRuns.length === 0
      ? `${truth.sentence}${openReviews.length > 0 ? ` Review also flagged ${openReviews.length} ${openReviews.length === 1 ? 'item' : 'items'}.` : ''}`
      : result.summary;

  const firstAction = result.suggestedActions[0];
  const suggestedAction = firstAction
    ? {
        label: firstAction.label,
        kind: firstAction.kind === 'filter' ? ('filter-unverified' as const) : firstAction.kind,
        filterQuery: firstAction.filterQuery,
        ...(firstAction.explorerHref ? { explorerHref: firstAction.explorerHref } : {}),
      }
    : undefined;

  return {
    query: result.query,
    intent: result.intent,
    coverage: result.coverage,
    epistemic: result.epistemic,
    summary,
    detail: result.detail,
    tone: result.tone,
    looksLikeQuestion: result.looksLikeQuestion,
    evidence: result.evidence,
    matchedFiles,
    matchedRuns: result.matchedRuns,
    matchedReviews: result.matchedReviews,
    matchedTurns,
    matchedCommands: result.matchedCommands,
    matchedClaims: result.matchedClaims,
    matchedCallers: result.matchedCallers,
    suggestedActions: result.suggestedActions,
    suggestedAction,
  };
}

export function getSessionStarterQuestions(
  view: SessionView,
  repoFiles: ReadonlyArray<FileRow>,
  links?: CanvasLinksInput | null,
  structural?: SessionStructuralSummary | null,
): SessionStarterQuestion[] {
  return buildSessionStarterQuestions(view, {
    files: repoFiles.length > 0 ? repoFiles : view.changes.files,
    links,
    structural,
  });
}
