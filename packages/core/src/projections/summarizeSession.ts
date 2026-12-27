import type { SessionSummary, SessionTrustState, SessionTrustSummary } from '@salidium/protocol';
import type { ReviewSeverity, RunState } from '../state/runState.ts';
import { COVERS_CODE_METHODS } from '../verification/deriveVerification.ts';
import { newestRun, ofTheFiles } from '../verification/judgeRuns.ts';
import { judgeSession } from '../verification/judgeSession.ts';
import { countChanges, filesAreAFloor } from './countChanges.ts';

/** A session silent for this long is not credibly "working" (transcript-only sessions never signal their end). */
export const WORKING_STALE_MS = 15 * 60_000;

export function effectiveStatus(
  state: Pick<SessionSummary, 'status' | 'lastEventAt'>,
  now: number,
): SessionSummary['status'] {
  if (state.status === 'working' && state.lastEventAt) {
    const age = now - Date.parse(state.lastEventAt);
    if (Number.isFinite(age) && age > WORKING_STALE_MS) return 'idle';
  }
  return state.status;
}

const SEVERITY_RANK: Record<Exclude<ReviewSeverity, 'info'>, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

function gitShowsChanges(state: RunState): boolean {
  return (state.git.newlyDirty ?? 0) > 0 || state.git.commits.length > 0;
}

function deriveTrustSummary(state: RunState): SessionTrustSummary {
  const openReviews = state.review.filter(
    (r) => r.resolvedSeq === undefined && r.severity !== 'info',
  );
  const groups = new Map<
    string,
    { rule: string; label: string; severity: Exclude<ReviewSeverity, 'info'>; count: number }
  >();
  for (const item of openReviews) {
    const sev = item.severity as Exclude<ReviewSeverity, 'info'>;
    const existing = groups.get(item.rule);
    if (existing) {
      existing.count += 1;
      if (SEVERITY_RANK[sev] > SEVERITY_RANK[existing.severity]) existing.severity = sev;
    } else {
      groups.set(item.rule, { rule: item.rule, label: item.label, severity: sev, count: 1 });
    }
  }

  const rankedGroups = [...groups.values()].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const aGeneric = a.rule === 'changes-unverified' ? 1 : 0;
    const bGeneric = b.rule === 'changes-unverified' ? 1 : 0;
    if (aGeneric !== bGeneric) return aGeneric - bGeneric;
    return b.count - a.count;
  });

  // The same judgment as the report's verdict, so the list never says something else.
  const judged = judgeSession(state);
  const kinds = new Set([...judged.covered.values()].map((run) => run.method));
  // The weakest of them, because it is all that holds for every file.
  const checkedBy = COVERS_CODE_METHODS.findLast((method) => kinds.has(method));
  const trustState: SessionTrustState =
    judged.failures.length > 0
      ? 'failed'
      : judged.covered.size + judged.uncovered.length === 0
        ? // No edit was recorded, but Git shows one. A pass after it is all the report has to say, and
          // where documents are what changed, a commit of them is no other change.
          !judged.lastPass && judged.documents.length === 0 && gitShowsChanges(state)
          ? 'unchecked'
          : 'read-only'
        : judged.uncovered.length === 0 && !judged.unsettled
          ? 'verified'
          : 'unchecked';

  const top = rankedGroups[0];
  return {
    state: trustState,
    ...(trustState === 'verified' && checkedBy ? { checkedBy } : {}),
    warningGroups: rankedGroups.length,
    ...(top
      ? {
          highestSeverity: top.severity,
          topWarning: top.label,
          topWarningCount: top.count,
        }
      : {}),
  };
}

/** Compact list-row summary derived from state. `now` only affects the staleness rule above. */
export function summarizeSession(state: RunState, now: number = Date.now()): SessionSummary {
  const lastVerification = newestRun(ofTheFiles(state.verifications));
  const promptTitle = state.title ? undefined : firstPromptTitle(state);
  const trust = deriveTrustSummary(state);
  const changes = countChanges(state);
  return {
    id: state.sessionId,
    provider: state.provider,
    providerSessionId: state.providerSessionId,
    cwd: state.cwd,
    repoRoot: state.repoRoot,
    ...(state.worktree ? { worktree: state.worktree } : {}),
    title: state.title ?? promptTitle,
    ...(state.title
      ? { titleSource: 'provider' as const }
      : promptTitle
        ? { titleSource: 'prompt' as const }
        : {}),
    model: state.model,
    entrypoint: state.entrypoint,
    internal: state.internal,
    status: effectiveStatus(state, now),
    startedAt: state.startedAt,
    lastEventAt: state.lastEventAt,
    endedAt: state.endedAt,
    latestSeq: state.latestSeq,
    counts: {
      turns: state.turns.length,
      toolCalls: state.counters.toolCalls,
      filesChanged: changes.files,
      ...(filesAreAFloor(state) ? { filesAtLeast: true as const } : {}),
      linesAdded: changes.linesAdded,
      linesRemoved: changes.linesRemoved,
      linesRemovedExact: !state.counters.linesRemovedUnknown,
      ...(state.counters.linesUnknown ? { linesUnknown: true as const } : {}),
      reviewOpen: state.review.filter((r) => r.resolvedSeq === undefined && r.severity !== 'info')
        .length,
      remaining: state.plan.items.filter(
        (i) => i.status === 'pending' || i.status === 'in_progress',
      ).length,
    },
    ...(lastVerification
      ? {
          lastVerification: {
            outcome: lastVerification.outcome,
            method: lastVerification.method,
            scope: lastVerification.scope,
            at: lastVerification.at,
            epistemic: lastVerification.outcomeEpistemic,
          },
        }
      : {}),
    trust,
  };
}

/** Stands for a request without a word, only a picture or a recording. It names no session. */
const NO_WORDS = /^\s*(?:\[(?:image|audio)(?: ?#?\d+)?\]\s*)+$/i;

function firstPromptTitle(state: RunState): string | undefined {
  const prompts = state.turns.map((t) => t.prompt).filter(Boolean);
  const p = prompts.find((prompt) => !NO_WORDS.test(prompt)) ?? prompts[0];
  if (!p) return undefined;
  const line =
    p
      .split('\n')
      .find((l) => l.trim().length > 0)
      ?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
