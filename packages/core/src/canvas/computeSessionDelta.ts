import type { CanvasDeltaVerificationTransition, EpistemicDriftKind } from '@salidium/protocol';
import {
  type FileRow,
  isUnchecked,
  type SessionView,
  type VerificationRow,
} from '../projections/projectSession.ts';
import type { Explanation } from '../state/runState.ts';
import {
  coversCodeVerification,
  isCodeCoveringMethod,
} from '../verification/deriveVerification.ts';
import { compareRuns, openFailures, passedEarlier } from '../verification/judgeRuns.ts';
import type { CanvasLinksInput } from './composeCanvasSpec.ts';
import { VERIFICATION_METHODS } from './composeCanvasSpec.ts';

export type SessionDeltaScope =
  | { kind: 'since-seq'; sinceSeq: number; label?: string }
  | { kind: 'since-last-pass'; label?: string }
  | { kind: 'turn'; turnIndex: number; label?: string }
  | { kind: 'subagent'; subagentId: string; label?: string };

export interface FileDeltaEntry {
  path: string;
  drift: EpistemicDriftKind;
  linesAdded: number;
  linesRemoved: number;
  linesUnknown?: true;
  verifiedAfter: boolean;
  verificationLevel: 'test' | 'static-check' | 'none';
  untouchedCallerCount: number;
  turnIndexes: number[];
  subagentId?: string;
}

export interface SessionDeltaSummary {
  scope: SessionDeltaScope;
  label: string;
  activeFiles: FileDeltaEntry[];
  driftByPath: Record<string, EpistemicDriftKind>;
  counts: {
    invalidated: number;
    regressed: number;
    blastExpanded: number;
    newlyTouched: number;
    newlyProven: number;
    unchanged: number;
  };
  regressedChecks: VerificationRow[];
  newlyPassingChecks: VerificationRow[];
  newlyExposedCallers: string[];
  verificationTransitions: CanvasDeltaVerificationTransition[];
  filesAdded: string[];
  filesModified: string[];
  blastRadiusDelta: {
    unverifiedDependentsBefore: number;
    unverifiedDependentsAfter: number;
    delta: number;
    newlyExposedDependents: string[];
  };
}

/**
 * Resolves the default canvas lens when `canvasLens === 'auto'` using session archetype signals:
 * 1. Active failing checks always route to `'system'` so `FailureCausalChainSection` is never hidden.
 * 2. Sessions with a model-generated `Explanation` and no failing checks route to `'narrative'`.
 * 3. Completed read-only exploration sessions (`files.length === 0`) without an explanation route
 *    to `'brief'` so the user sees the editorial brief instead of an empty `Edited Files (0)` container.
 * 4. All other mutating or active sessions route to `'system'`.
 */
export function resolveAutoCanvasLens(
  view: SessionView,
  displayedExplanation?: Explanation,
): 'brief' | 'system' | 'sequence' | 'narrative' | 'verification' {
  if (openFailures(view.verified.runs).length > 0) {
    return 'system';
  }
  if (displayedExplanation) {
    return 'narrative';
  }
  if (
    view.changes.files.length === 0 &&
    view.strip.status !== 'working' &&
    view.strip.status !== 'waiting'
  ) {
    return 'brief';
  }
  return 'system';
}

/**
 * Computes a deterministic epistemic delta summary across turns, subagents, or sequence watermarks.
 * Categorizes each file by its epistemic drift (`invalidated`, `regressed`, `blast-expanded`,
 * `newly-proven`, `newly-touched`, or `unchanged`) rather than raw line counts alone.
 */
export function computeSessionDelta(
  view: SessionView,
  scope: SessionDeltaScope,
  links?: CanvasLinksInput | null,
): SessionDeltaSummary {
  const chronologicalRuns = [...view.verified.runs].sort(compareRuns);

  const fullPassRuns = chronologicalRuns.filter((r) => coversCodeVerification(r));
  const lastPassRun = fullPassRuns[fullPassRuns.length - 1];

  // Map untouched callers per target edited file from project-map links
  const untouchedCallersByTarget = new Map<string, Set<string>>();
  if (links) {
    for (const lf of links.files) {
      if (lf.status !== 'linked') continue;
      const targetKey = lf.relativePath ?? lf.path;
      for (const n of lf.neighbours) {
        // A test of the file is no caller that the change could break.
        if (n.direction === 'imported-by' && !n.changed && n.path && !n.role) {
          let set = untouchedCallersByTarget.get(targetKey);
          if (!set) {
            set = new Set<string>();
            untouchedCallersByTarget.set(targetKey, set);
          }
          set.add(n.path);
          if (lf.path !== targetKey) {
            let fullSet = untouchedCallersByTarget.get(lf.path);
            if (!fullSet) {
              fullSet = new Set<string>();
              untouchedCallersByTarget.set(lf.path, fullSet);
            }
            fullSet.add(n.path);
          }
        }
      }
    }
  }

  const label =
    scope.kind === 'since-last-pass' && !lastPassRun
      ? 'Since the session began'
      : formatScopeLabel(view, scope);

  const isRunInScope = (run: VerificationRow): boolean => {
    switch (scope.kind) {
      case 'since-seq':
        return run.seq !== undefined ? run.seq > scope.sinceSeq : false;
      case 'since-last-pass':
        return lastPassRun ? run.at > lastPassRun.at : true;
      case 'turn':
        return run.turnIndex === scope.turnIndex;
      case 'subagent':
        return run.agentId === scope.subagentId;
    }
  };

  const isFileEditedInScope = (file: FileRow): boolean => {
    switch (scope.kind) {
      case 'since-seq': {
        if (file.lastChangeSeq !== undefined) {
          return file.lastChangeSeq > scope.sinceSeq;
        }
        return file.turnIndexes.some((idx) => {
          const turn = view.turns.find((t) => t.index === idx);
          return turn?.startSeq !== undefined && turn.startSeq > scope.sinceSeq;
        });
      }
      case 'since-last-pass': {
        if (!lastPassRun) return true;
        return file.lastChangedAt > lastPassRun.at;
      }
      case 'turn':
        return file.turnIndexes.includes(scope.turnIndex);
      case 'subagent': {
        if (file.lastAgentId === scope.subagentId) return true;
        const sub = view.subagents.find((s) => s.id === scope.subagentId);
        return sub?.filesChanged?.includes(file.path) ?? false;
      }
    }
  };

  const regressedChecks = openFailures(view.verified.runs).filter(isRunInScope).reverse();
  const newlyPassingChecks = chronologicalRuns.filter(
    (r) => isRunInScope(r) && r.outcome === 'pass',
  );

  const driftByPath: Record<string, EpistemicDriftKind> = {};
  const activeFiles: FileDeltaEntry[] = [];
  const newlyExposedCallerSet = new Set<string>();

  const counts = {
    invalidated: 0,
    regressed: 0,
    blastExpanded: 0,
    newlyTouched: 0,
    newlyProven: 0,
    unchanged: 0,
  };

  for (const file of view.changes.files) {
    const editedInScope = isFileEditedInScope(file);
    const verifiedInScope =
      file.verifiedAfter &&
      newlyPassingChecks.some((r) => r.at >= file.lastChangedAt && coversCodeVerification(r));
    const callerSet = untouchedCallersByTarget.get(file.path);
    const untouchedCallerCount = callerSet ? callerSet.size : 0;
    const verificationLevel: 'test' | 'static-check' | 'none' =
      file.verificationLevel ?? (file.verifiedAfter ? 'static-check' : 'none');

    const hadPriorPassBeforeLatestEdit = fullPassRuns.some((r) => r.at < file.lastChangedAt);

    let drift: EpistemicDriftKind = 'unchanged';

    if (editedInScope || verifiedInScope) {
      if (isUnchecked(file) && regressedChecks.length > 0) {
        drift = 'regressed';
      } else if (isUnchecked(file) && hadPriorPassBeforeLatestEdit) {
        drift = 'invalidated';
      } else if (file.verifiedAfter && (editedInScope || verifiedInScope)) {
        drift = 'newly-proven';
      } else if (untouchedCallerCount > 0) {
        drift = 'blast-expanded';
      } else {
        drift = 'newly-touched';
      }
    }

    driftByPath[file.path] = drift;

    switch (drift) {
      case 'invalidated':
        counts.invalidated++;
        break;
      case 'regressed':
        counts.regressed++;
        break;
      case 'blast-expanded':
        counts.blastExpanded++;
        break;
      case 'newly-proven':
        counts.newlyProven++;
        break;
      case 'newly-touched':
        counts.newlyTouched++;
        break;
      case 'unchanged':
        counts.unchanged++;
        break;
    }

    if (drift !== 'unchanged') {
      if (callerSet) {
        for (const callerPath of callerSet) {
          newlyExposedCallerSet.add(callerPath);
        }
      }
      activeFiles.push({
        path: file.path,
        drift,
        linesAdded: file.linesAdded,
        linesRemoved: file.linesRemoved,
        ...(file.linesUnknown ? { linesUnknown: true as const } : {}),
        verifiedAfter: file.verifiedAfter,
        verificationLevel,
        untouchedCallerCount,
        turnIndexes: file.turnIndexes,
        ...(file.lastAgentId ? { subagentId: file.lastAgentId } : {}),
      });
    }
  }

  const filesAdded: string[] = [];
  const filesModified: string[] = [];
  const priorUnverifiedCallerSet = new Set<string>();
  const currentUnverifiedCallerSet = new Set<string>();

  for (const file of view.changes.files) {
    const editedInScope = isFileEditedInScope(file);
    if (editedInScope) {
      if (file.kinds.includes('add') && file.kinds.length === 1) {
        filesAdded.push(file.path);
      } else {
        filesModified.push(file.path);
      }
    }
    const callerSet = untouchedCallersByTarget.get(file.path);
    if (isUnchecked(file) && callerSet) {
      for (const c of callerSet) {
        currentUnverifiedCallerSet.add(c);
        if (!editedInScope) {
          priorUnverifiedCallerSet.add(c);
        }
      }
    }
  }

  const verificationTransitions: CanvasDeltaVerificationTransition[] = [];
  for (const method of VERIFICATION_METHODS) {
    const methodRuns = chronologicalRuns.filter((r) => r.method === method);
    if (methodRuns.length === 0) continue;
    const latestMethodRun = methodRuns[methodRuns.length - 1];
    if (!latestMethodRun) continue;
    const latestScoped =
      regressedChecks.findLast((r) => r.method === method) ??
      methodRuns.findLast((r) => isRunInScope(r) && r.outcome !== 'unknown');
    const passedBefore = (run: VerificationRow) => passedEarlier(methodRuns, run);
    const anyPass = methodRuns.some((r) => r.outcome === 'pass');

    if (latestScoped && (latestScoped.outcome === 'fail' || latestScoped.outcome === 'partial')) {
      verificationTransitions.push({
        method,
        before: passedBefore(latestScoped) ? 'passed' : 'unverified',
        after: 'failed',
        transition: passedBefore(latestScoped) ? '✓ -> ✗' : '? -> ✗',
        command: latestScoped.command,
        summary: latestScoped.label,
      });
    } else if (
      anyPass &&
      (latestMethodRun.stale ||
        (isCodeCoveringMethod(method) &&
          (counts.invalidated > 0 || view.verified.unverifiedFiles.length > 0)))
    ) {
      verificationTransitions.push({
        method,
        before: 'passed',
        after: 'unverified',
        transition: '✓ -> ?',
        command: latestMethodRun.command,
        summary: latestMethodRun.label,
      });
    } else if (latestScoped && latestScoped.outcome === 'pass' && !latestScoped.stale) {
      verificationTransitions.push({
        method,
        before: 'unverified',
        after: 'passed',
        transition: '? -> ✓',
        command: latestScoped.command,
        summary: latestScoped.label,
      });
    }
  }

  const newlyExposedCallers = [...newlyExposedCallerSet];
  const unverifiedDependentsBefore = priorUnverifiedCallerSet.size;
  const unverifiedDependentsAfter = Math.max(
    currentUnverifiedCallerSet.size,
    newlyExposedCallers.length,
  );

  return {
    scope,
    label,
    activeFiles,
    driftByPath,
    counts,
    regressedChecks,
    newlyPassingChecks,
    newlyExposedCallers,
    verificationTransitions,
    filesAdded,
    filesModified,
    blastRadiusDelta: {
      unverifiedDependentsBefore,
      unverifiedDependentsAfter,
      delta: unverifiedDependentsAfter - unverifiedDependentsBefore,
      newlyExposedDependents: newlyExposedCallers,
    },
  };
}

function formatScopeLabel(view: SessionView, scope: SessionDeltaScope): string {
  if (scope.label) return scope.label;
  switch (scope.kind) {
    case 'since-seq':
      return `Since last seen (#${scope.sinceSeq})`;
    case 'since-last-pass':
      return 'Since last passing check';
    case 'turn':
      return `Turn ${scope.turnIndex + 1}`;
    case 'subagent': {
      const sub = view.subagents.find((s) => s.id === scope.subagentId);
      if (sub?.description) {
        return `Subagent: ${sub.description.slice(0, 40)}`;
      }
      return `Subagent ${scope.subagentId.slice(0, 8)}`;
    }
  }
}
