/**
 * Closed-loop coding-agent session attribution engine.
 *
 * Fuses Salidium's SQLite session ledger (`salidium.db`) with `analyzeChangeReview`,
 * `InvariantRegistry`, and `ArchitectureDriftStore` (`drift.db`) so every session and turn
 * touching a repository records deterministic structural delta badges:
 * - coupling delta (cross-subsystem edges and cycle count delta)
 * - compiler soundness delta & regressions
 * - architectural invariant violations
 * - contract boundary diffs
 * - boundary dataflow findings
 *
 * Strictly read-only on repositories; persists only scrubbed, repo-relative attribution
 * summaries inside the TrustZone-partitioned `ArchitectureDriftStore` (`0600`).
 */
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  createRedactor,
  type SessionStructuralSummary,
  type StructuralAffectedTestItem,
  type StructuralContractItem,
  type StructuralDataflowItem,
  type StructuralInvariantItem,
  type StructuralSoundnessItem,
} from '@salidium/core';
import { askedIn, isNotice, namedBy } from '@salidium/core/facts';
import {
  type AffectedTestsReport,
  type ArchitectureDriftStore,
  analyzeChangeReview,
  type ChangeReviewReport,
  type OpenSnapshot,
  type PreciseIndex,
  type SourceLinks,
  type StoredSessionAttribution,
  type SymbolIndex,
  selectAffectedTests,
  type TrustZone,
  type TurnStructuralBadge,
  type WorkingTreeOverlay,
} from '@salidium/engine';
import type { SessionSummary, StoredEvent } from '@salidium/protocol';
import { safeRelPath, scrubText } from '@salidium/views';
import type { SalidiumStore } from '../storage/salidiumStore.ts';

export interface SessionAttributionRepoContext {
  readonly repoId: string;
  readonly realRoot: string;
  readonly trustZone: TrustZone;
  readonly baseSnapshot: OpenSnapshot;
  readonly activeSnapshot: OpenSnapshot;
  readonly overlay: WorkingTreeOverlay | null;
  readonly symbols: SymbolIndex;
  readonly baseLinks: SourceLinks;
  readonly sourceLinks: SourceLinks;
  readonly basePrecise: PreciseIndex | null;
  readonly afterPrecise: PreciseIndex | null;
  readonly scrubRoots: readonly string[];
}

interface ExtractedTurn {
  readonly turnIndex: number;
  readonly seq: number;
  readonly label: string;
  readonly touchedFiles: Set<string>;
}

function toRepoRelative(rawPath: string | undefined, realRoot: string): string | null {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  let rel = trimmed;
  if (isAbsolute(trimmed)) {
    let candidate = trimmed;
    try {
      candidate = realpathSync.native(trimmed);
    } catch {
      candidate = resolve(trimmed);
    }
    const r = relative(realRoot, candidate).replace(/\\/g, '/');
    if (r.startsWith('..') || isAbsolute(r)) return null;
    rel = r;
  } else {
    rel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  return safeRelPath(rel);
}

const labelRedactor = createRedactor();

function sanitizeLabel(raw: string, scrubRoots: readonly string[], maxLen = 100): string {
  const redacted = labelRedactor.redact(raw).text;
  return scrubText(redacted, scrubRoots, maxLen)
    .replace(/[\u2014\u2013]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The requests of the person, each with the files that changed after it. */
export function extractTurnsFromEvents(
  events: readonly StoredEvent[],
  realRoot: string,
  scrubRoots: readonly string[],
): { turns: ExtractedTurn[]; allTouched: Set<string> } {
  const turns: ExtractedTurn[] = [];
  const allTouched = new Set<string>();
  let current: ExtractedTurn | null = null;
  const begun = new Set<string>();

  const ensureTurn = (seq: number): ExtractedTurn => {
    if (!current) {
      current = {
        turnIndex: turns.length + 1,
        seq,
        label: `Turn ${turns.length + 1}`,
        touchedFiles: new Set<string>(),
      };
      turns.push(current);
    }
    return current;
  };

  for (const ev of events) {
    if (ev.kind === 'turn.started') {
      // Up to 0.9.0 the task that a Codex agent gave a helper was stored as a request.
      if (ev.agentId && ev.source.provider === 'codex') continue;
      // A hook and the record both tell a request, and the person can add to it.
      if (ev.turnId && begun.has(ev.turnId)) continue;
      if (ev.turnId) begun.add(ev.turnId);
      // What the program told the agent is no request. What followed belongs to the one before.
      if (current && isNotice(ev.prompt)) continue;
      const promptSnippet = sanitizeLabel(namedBy(askedIn(ev.prompt)), scrubRoots, 80);
      current = {
        turnIndex: turns.length + 1,
        seq: ev.seq,
        label: promptSnippet || `Turn ${turns.length + 1}`,
        touchedFiles: new Set<string>(),
      };
      turns.push(current);
      continue;
    }

    if (ev.kind === 'tool.completed' && ev.result.kind === 'fileChanges') {
      const t = ensureTurn(ev.seq);
      for (const ch of ev.result.changes) {
        if (!ch.applied) continue;
        const rel = toRepoRelative(ch.path, realRoot);
        if (rel) {
          t.touchedFiles.add(rel);
          allTouched.add(rel);
        }
      }
      continue;
    }

    if (ev.kind === 'file.located') {
      const rawFile = (ev as unknown as { path?: string }).path;
      const rel = toRepoRelative(rawFile, realRoot);
      if (rel) {
        const t = ensureTurn(ev.seq);
        t.touchedFiles.add(rel);
        allTouched.add(rel);
      }
      continue;
    }

    if (ev.kind === 'git.snapshot') {
      const snapFiles = (ev as unknown as { files?: Array<{ path?: string }> }).files;
      if (Array.isArray(snapFiles) && snapFiles.length > 0) {
        const t = ensureTurn(ev.seq);
        for (const sf of snapFiles.slice(0, 64)) {
          const rel = toRepoRelative(sf.path, realRoot);
          if (rel) {
            t.touchedFiles.add(rel);
            allTouched.add(rel);
          }
        }
      }
    }
  }

  return { turns, allTouched };
}

export function sessionMatchesRepo(summary: SessionSummary, realRoot: string): boolean {
  const projDir = summary.repoRoot ?? summary.cwd;
  if (!projDir) return false;
  try {
    const realProj = realpathSync.native(projDir);
    return (
      realProj === realRoot ||
      realProj.startsWith(`${realRoot}/`) ||
      realRoot.startsWith(`${realProj}/`)
    );
  } catch {
    const absProj = resolve(projDir);
    return absProj === realRoot || absProj.startsWith(`${realRoot}/`);
  }
}

/**
 * Projects a bounded, scrubbed `SessionStructuralSummary` from a `ChangeReviewReport` and
 * optional `AffectedTestsReport` so Session Q&A, Counterfactual Steering, Copy-for-Agent,
 * and Layer 2 model synthesis can cite exact invariants, contracts, soundness regressions,
 * boundary dataflow findings, and affected tests without raw host paths.
 */
export function buildSessionStructuralSummary(input: {
  repoId: string;
  displayName?: string;
  review: ChangeReviewReport;
  affectedTests?: AffectedTestsReport | null;
  attributedFiles?: ReadonlySet<string>;
  scrubRoots: readonly string[];
}): SessionStructuralSummary {
  const { repoId, displayName, review, affectedTests, attributedFiles, scrubRoots } = input;
  const clean = (raw: string, max = 180) => sanitizeLabel(raw, scrubRoots, max);
  const cleanPath = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const safe = safeRelPath(raw);
    return safe ?? undefined;
  };
  const prioritize = <T>(
    items: readonly T[],
    touchesSession: (item: T) => boolean,
    limit: number,
  ): T[] => {
    if (!attributedFiles || attributedFiles.size === 0) return items.slice(0, limit);
    const matched = items.filter(touchesSession);
    const rest = items.filter((item) => !touchesSession(item));
    return [...matched, ...rest].slice(0, limit);
  };

  const rawInvariants = review.invariantReport?.violations ?? [];
  const invariants: StructuralInvariantItem[] = prioritize(
    rawInvariants,
    (v) => v.evidence.some((e) => attributedFiles?.has(e.path)),
    6,
  ).map((v) => {
    const ev = v.evidence[0];
    const path = cleanPath(ev?.path);
    return {
      ruleId: clean(v.ruleId, 80),
      severity: v.severity,
      message: clean(v.message, 180),
      ...(path ? { path } : {}),
      ...(path && ev?.startLine ? { line: ev.startLine } : {}),
    };
  });

  const contracts: StructuralContractItem[] = prioritize(
    review.contractDiffs,
    (cd) =>
      Boolean(
        (cd.afterLoc && attributedFiles?.has(cd.afterLoc.path)) ||
          (cd.beforeLoc && attributedFiles?.has(cd.beforeLoc.path)),
      ),
    6,
  ).map((cd) => {
    const loc = cd.afterLoc ?? cd.beforeLoc;
    const path = cleanPath(loc?.path);
    return {
      change: cd.change,
      kind: clean(cd.kind, 40),
      role: clean(cd.role, 40),
      key: clean(cd.key, 120),
      ...(path ? { path } : {}),
      ...(path && loc?.startLine ? { line: loc.startLine } : {}),
      ...(cd.impactedCrossRepoTargets.length > 0
        ? { crossRepoCount: cd.impactedCrossRepoTargets.length }
        : {}),
    };
  });

  const regressions = review.soundnessDeltas.filter(
    (sd): sd is typeof sd & { kind: 'regression' | 'open-increase' | 'new-unsound' } =>
      sd.kind !== 'improved',
  );
  const soundness: StructuralSoundnessItem[] = prioritize(
    regressions,
    (sd) => Boolean(attributedFiles?.has(sd.path)),
    6,
  )
    .map((sd) => {
      const path = cleanPath(sd.path);
      if (!path) return null;
      return {
        kind: sd.kind,
        name: clean(sd.name, 100),
        path,
        ...(sd.loc?.startLine ? { line: sd.loc.startLine } : {}),
        beforeOpen: sd.beforeOpen,
        afterOpen: sd.afterOpen,
      };
    })
    .filter((item): item is StructuralSoundnessItem => item !== null);

  const dataflow: StructuralDataflowItem[] = prioritize(
    review.dataflowFindings ?? [],
    (df) => Boolean(attributedFiles?.has(df.path) || attributedFiles?.has(df.sourceLoc.path)),
    6,
  )
    .map((df): StructuralDataflowItem | null => {
      const path = cleanPath(df.path);
      if (!path) return null;
      const sourcePath = cleanPath(df.sourceLoc?.path);
      return {
        id: clean(df.id, 80),
        severity: df.severity,
        sourceKind: clean(df.sourceKind, 40),
        sinkKind: clean(df.sinkKind, 40),
        detail: clean(df.detail, 180),
        path,
        ...(df.sinkLoc?.startLine ? { line: df.sinkLoc.startLine } : {}),
        ...(sourcePath ? { sourcePath } : {}),
        ...(sourcePath && df.sourceLoc?.startLine ? { sourceLine: df.sourceLoc.startLine } : {}),
      };
    })
    .filter((item): item is StructuralDataflowItem => item !== null);

  const newCycles = review.blastRadius.newCycles
    .slice(0, 4)
    .map((cycle) => cycle.map((sub) => clean(sub, 80)));

  const testsOut: StructuralAffectedTestItem[] = [];
  if (affectedTests) {
    for (const t of affectedTests.provedTests.slice(0, 4)) {
      const path = cleanPath(t.path);
      if (!path) continue;
      testsOut.push({
        path,
        confidence: 'proved',
        ...(t.reasons[0] ? { reason: clean(t.reasons[0], 120) } : {}),
      });
    }
    for (const t of affectedTests.heuristicTests.slice(0, Math.max(0, 6 - testsOut.length))) {
      const path = cleanPath(t.path);
      if (!path || testsOut.some((existing) => existing.path === path)) continue;
      testsOut.push({
        path,
        confidence: 'inferred',
        ...(t.reasons[0] ? { reason: clean(t.reasons[0], 120) } : {}),
      });
    }
  }

  const edgesDelta =
    review.blastRadius.crossSubsystemEdgesAdded.length -
    review.blastRadius.crossSubsystemEdgesRemoved.length;
  const touchedSubsystemsCount = Math.max(1, review.blastRadius.touchedSubsystems.length);
  const couplingDelta = Math.round((edgesDelta / touchedSubsystemsCount) * 100) / 100;
  const soundnessDelta: number | null =
    review.soundnessDeltas.length > 0
      ? review.soundnessDeltas.reduce((acc, sd) => acc + (sd.afterOpen - sd.beforeOpen), 0)
      : null;

  return {
    repoId,
    ...(displayName ? { displayName: clean(displayName, 80) } : {}),
    riskLevel: review.summary.riskLevel,
    couplingDelta,
    edgesDelta,
    cyclesDelta: review.blastRadius.newCycles.length,
    soundnessDelta,
    soundnessRegressions: review.summary.soundnessRegressionsCount,
    invariantViolationsCount: review.summary.invariantViolationsCount,
    contractDiffsCount: review.summary.contractDiffsCount,
    dataflowFindingsCount: review.summary.dataflowFindingsCount ?? 0,
    invariants,
    contracts,
    soundness,
    dataflow,
    newCycles,
    ...(testsOut.length > 0 ? { affectedTests: testsOut } : {}),
  };
}

/**
 * Computes and persists deterministic structural delta badges for a single coding-agent session
 * against its warm repository state, returning the stored `StoredSessionAttribution`.
 */
export function computeAndRecordSessionAttribution(input: {
  session: SessionSummary;
  store: SalidiumStore;
  repo: SessionAttributionRepoContext;
  driftStore: ArchitectureDriftStore;
  workspaceId?: string;
  precomputedReview?: ChangeReviewReport;
}): StoredSessionAttribution {
  const { session, store, repo, driftStore } = input;
  const workspaceId = input.workspaceId ?? repo.repoId;
  const events = store.eventsAfter(session.id, 0, undefined, 2_000);
  const { turns, allTouched } = extractTurnsFromEvents(events, repo.realRoot, repo.scrubRoots);

  const review =
    input.precomputedReview ??
    analyzeChangeReview({
      sourceId: repo.repoId,
      baseSnapshot: repo.baseSnapshot,
      workingTree: repo.overlay,
      afterSymbols: repo.symbols,
      baseLinks: repo.baseLinks,
      afterLinks: repo.sourceLinks,
      basePrecise: repo.basePrecise,
      afterPrecise: repo.afterPrecise,
    });

  // Determine the effective changed files attributed to this session:
  // intersection with current review when non-empty, else union of session-touched and dirty files.
  const reviewFileSet = new Set(review.changedFiles.map((f) => f.path));
  const overlappingReviewFiles = [...allTouched].filter((p) => reviewFileSet.has(p));
  const attributedFiles =
    overlappingReviewFiles.length > 0
      ? overlappingReviewFiles
      : allTouched.size > 0
        ? [...allTouched]
        : review.changedFiles.map((f) => f.path);
  const attributedSet = new Set(attributedFiles);

  // Map files -> subsystem using review.changedFiles (or path prefix depth 2).
  const subsystemOf = (p: string): string => {
    const hit = review.changedFiles.find((f) => f.path === p);
    if (hit) return hit.subsystem;
    const parts = p.split('/').filter(Boolean);
    if (parts.length <= 1) return '(root)';
    return parts.slice(0, Math.min(2, parts.length - 1)).join('/');
  };

  const edgesDelta =
    review.blastRadius.crossSubsystemEdgesAdded.length -
    review.blastRadius.crossSubsystemEdgesRemoved.length;
  const touchedSubsystemsCount = Math.max(1, review.blastRadius.touchedSubsystems.length);
  const couplingDelta = Math.round((edgesDelta / touchedSubsystemsCount) * 100) / 100;
  const cyclesDelta = review.blastRadius.newCycles.length;

  const hasCompiler = Boolean(repo.afterPrecise ?? repo.basePrecise);
  const soundnessDelta: number | null =
    hasCompiler || review.soundnessDeltas.length > 0
      ? review.soundnessDeltas.reduce((acc, sd) => acc + (sd.afterOpen - sd.beforeOpen), 0)
      : null;
  const soundnessRegressions = review.summary.soundnessRegressionsCount;
  const invariantViolations = review.summary.invariantViolationsCount;
  const contractDiffs = review.summary.contractDiffsCount;
  const dataflowFindings = review.summary.dataflowFindingsCount ?? 0;

  // Build deterministic per-turn structural delta badges.
  const turnBadges: TurnStructuralBadge[] = [];
  const addedEdgeSubsystems = new Set<string>();
  for (const e of review.blastRadius.crossSubsystemEdgesAdded) {
    addedEdgeSubsystems.add(e.from);
    addedEdgeSubsystems.add(e.to);
  }
  const removedEdgeSubsystems = new Set<string>();
  for (const e of review.blastRadius.crossSubsystemEdgesRemoved) {
    removedEdgeSubsystems.add(e.from);
    removedEdgeSubsystems.add(e.to);
  }

  for (const turn of turns.slice(-24)) {
    const turnFiles = [...turn.touchedFiles].sort();
    const turnFileSet = new Set(turnFiles);
    const turnSubsystems = new Set(turnFiles.map(subsystemOf));

    let turnCoupling = 0;
    for (const sub of turnSubsystems) {
      if (addedEdgeSubsystems.has(sub)) turnCoupling++;
      if (removedEdgeSubsystems.has(sub)) turnCoupling--;
    }

    const turnSoundness = review.soundnessDeltas
      .filter((sd) => turnFileSet.has(sd.path))
      .reduce((acc, sd) => acc + (sd.afterOpen - sd.beforeOpen), 0);

    const turnInvariants = (review.invariantReport?.violations ?? []).filter((v) =>
      v.evidence.some((ev) => turnFileSet.has(ev.path)),
    ).length;

    const turnContracts = review.contractDiffs.filter(
      (cd) =>
        (cd.afterLoc && turnFileSet.has(cd.afterLoc.path)) ||
        (cd.beforeLoc && turnFileSet.has(cd.beforeLoc.path)),
    ).length;

    const turnDataflow = (review.dataflowFindings ?? []).filter(
      (df) => turnFileSet.has(df.path) || turnFileSet.has(df.sourceLoc.path),
    ).length;

    if (
      turnFiles.length > 0 ||
      turnCoupling !== 0 ||
      turnSoundness !== 0 ||
      turnInvariants > 0 ||
      turnContracts > 0 ||
      turnDataflow > 0
    ) {
      turnBadges.push({
        turnIndex: turn.turnIndex,
        seq: turn.seq,
        label: turn.label,
        touchedFiles: turnFiles.slice(0, 20),
        couplingDelta: turnCoupling,
        soundnessDelta: turnSoundness,
        invariantViolations: turnInvariants,
        contractDiffs: turnContracts,
        dataflowFindings: turnDataflow,
      });
    }
  }

  // Fallback synthetic single turn badge when session has changes but no explicit `turn.started` events yet.
  if (turnBadges.length === 0 && attributedSet.size > 0) {
    turnBadges.push({
      turnIndex: 1,
      label: sanitizeLabel(session.title || 'Session working changes', repo.scrubRoots, 80),
      touchedFiles: [...attributedSet].sort().slice(0, 20),
      couplingDelta: edgesDelta,
      soundnessDelta: soundnessDelta ?? 0,
      invariantViolations,
      contractDiffs,
      dataflowFindings,
    });
  }

  const parsedAt = session.lastEventAt ? Date.parse(session.lastEventAt) : Number.NaN;
  const recordedAt = Number.isFinite(parsedAt) ? parsedAt : Date.now();

  return driftStore.recordSessionAttribution(
    { trustZone: repo.trustZone, workspaceId, sourceId: repo.repoId },
    {
      sessionId: session.id,
      provider: session.provider,
      title: sanitizeLabel(session.title || session.id, repo.scrubRoots, 160),
      commit: repo.activeSnapshot.commit,
      recordedAt,
      couplingDelta,
      edgesDelta,
      cyclesDelta,
      soundnessDelta,
      soundnessRegressions,
      invariantViolations,
      contractDiffs,
      dataflowFindings,
      riskLevel: review.summary.riskLevel,
      changedFiles: [...attributedSet].sort().slice(0, 80),
      turnBadges,
    },
  );
}

export function computeSessionStructuralSummary(input: {
  session: SessionSummary;
  store: SalidiumStore;
  repo: SessionAttributionRepoContext;
  displayName?: string;
  review: ChangeReviewReport;
  affectedTests?: AffectedTestsReport | null;
}): SessionStructuralSummary {
  const events = input.store.eventsAfter(input.session.id, 0, undefined, 2_000);
  const { allTouched } = extractTurnsFromEvents(events, input.repo.realRoot, input.repo.scrubRoots);
  const reviewFileSet = new Set(input.review.changedFiles.map((f) => f.path));
  const overlapping = [...allTouched].filter((p) => reviewFileSet.has(p));
  const attributedSet = new Set(
    overlapping.length > 0
      ? overlapping
      : allTouched.size > 0
        ? [...allTouched]
        : input.review.changedFiles.map((f) => f.path),
  );
  const affectedTests =
    input.affectedTests !== undefined
      ? input.affectedTests
      : attributedSet.size > 0 && input.review.changedFiles.length > 0
        ? selectAffectedTests({
            sourceId: input.repo.repoId,
            baseSnapshot: input.repo.baseSnapshot,
            workingTree: input.repo.overlay,
            afterSnapshot: input.repo.activeSnapshot,
            afterSymbols: input.repo.symbols,
            ...(input.repo.afterPrecise ? { afterPrecise: input.repo.afterPrecise } : {}),
            afterLinks: input.repo.sourceLinks,
          })
        : null;
  return buildSessionStructuralSummary({
    repoId: input.repo.repoId,
    displayName: input.displayName,
    review: input.review,
    affectedTests,
    attributedFiles: attributedSet,
    scrubRoots: input.repo.scrubRoots,
  });
}

/**
 * Syncs recent coding-agent sessions targeting `repo.realRoot` from `salidium.db` into
 * `ArchitectureDriftStore` and returns all persisted session attributions for the partition.
 */
export function syncRepoSessionAttributions(input: {
  store: SalidiumStore | undefined;
  repo: SessionAttributionRepoContext;
  driftStore: ArchitectureDriftStore;
  workspaceId?: string;
  limit?: number;
  precomputedReview?: ChangeReviewReport;
}): StoredSessionAttribution[] {
  const { store, repo, driftStore } = input;
  const workspaceId = input.workspaceId ?? repo.repoId;
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 12)));

  if (store) {
    try {
      const sessions = store.listSessions(40);
      const matching = sessions.filter((s) => sessionMatchesRepo(s, repo.realRoot)).slice(0, 8);
      if (matching.length > 0) {
        const sharedReview =
          input.precomputedReview ??
          analyzeChangeReview({
            sourceId: repo.repoId,
            baseSnapshot: repo.baseSnapshot,
            workingTree: repo.overlay,
            afterSymbols: repo.symbols,
            baseLinks: repo.baseLinks,
            afterLinks: repo.sourceLinks,
            basePrecise: repo.basePrecise,
            afterPrecise: repo.afterPrecise,
          });
        for (const s of matching) {
          computeAndRecordSessionAttribution({
            session: s,
            store,
            repo,
            driftStore,
            workspaceId,
            precomputedReview: sharedReview,
          });
        }
      }
    } catch {
      // Fail-open when session store is unavailable.
    }
  }

  return driftStore.listSessionAttributions(
    { trustZone: repo.trustZone, workspaceId, sourceId: repo.repoId },
    limit,
  );
}
