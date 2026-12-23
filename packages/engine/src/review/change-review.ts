/**
 * Deterministic structural ChangeReview analyzer and verified constraint exporter.
 *
 * Combines live `WorkingTreeOverlay` (or before/after `OpenSnapshot` pairs), optional
 * coding-agent session telemetry (`sessions/client.ts`), `PreciseIndex` soundness deltas,
 * `LinkIndexes`/`SourceLinks` boundary diffs, and `computeArchMap` coupling deltas into a
 * zero-LLM, Loc-grounded structural review report.
 */

import { inPrefixes, isTestPath, type Loc, scrubText } from '@salidium/views';
import {
  computeArchMap,
  computeArchMapIncremental,
  hasCachedArchMap,
} from '../analytics/analytics.ts';
import {
  extractLinks,
  extractLinksWithOverlay,
  extractLinksWithSnapshotDiff,
} from '../links/extract.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { Endpoint, LinkKind, Role, SourceLinks } from '../links/types.ts';
import type { PreciseDecl } from '../precise/extract.ts';
import type { PreciseIndex, TierReason } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import {
  isOverlaidSnapshot,
  type WorkingTreeHunk,
  type WorkingTreeOverlay,
  type WorkingTreeStatus,
} from '../repo/working-tree.ts';
import { scanFile } from '../symbols/scan.ts';
import { type Decl, SymbolIndex } from '../symbols/symbols.ts';
export interface NormalizedTouchedFile {
  relPath: string;
  sourceLabel?: string;
  sourceId?: string;
  changeCount?: number;
  linesAdded?: number;
  linesRemoved?: number;
}
export interface NormalizedSession {
  id: string;
  provider: string;
  status: string;
  title?: string;
  summary?: string;
  verdict?: string;
  verification?: string;
  updatedAt?: string;
  touchedFiles: readonly NormalizedTouchedFile[];
  counts: {
    turns: number;
    toolCalls: number;
    filesChanged?: number;
    linesAdded: number;
    linesRemoved: number;
  };
  unresolvedFlags?: readonly string[];
}
export interface SessionActivityResult {
  available?: boolean;
  sessions: readonly NormalizedSession[];
}

import { analyzeBoundaryDataflow, type DataflowFinding } from '../diagnostics/dataflow.ts';
import { type ContextPackResult, packContext } from '../graph/context-pack.ts';
import {
  type AffectedEntrypoint,
  analyzeTransitiveImpact,
  type ImpactPath,
} from '../graph/impact.ts';
import {
  type InvariantCheckReport,
  type InvariantRule,
  loadRepoInvariants,
  verifyInvariants,
} from '../invariants/registry.ts';

export interface ChangeReviewInput {
  sourceId: string;
  /** Committed baseline snapshot (or an OverlaidSnapshot, from which base + workingTree are unwrapped). */
  baseSnapshot: OpenSnapshot;
  /** Live working-tree overlay; optional when `afterSnapshot` is supplied or `baseSnapshot` is overlaid. */
  workingTree?: WorkingTreeOverlay | null;
  /** Optional explicit "after" snapshot (e.g., comparing commit A to commit B). */
  afterSnapshot?: OpenSnapshot | null;
  baseSymbols?: SymbolIndex | null;
  afterSymbols?: SymbolIndex | null;
  basePrecise?: PreciseIndex | null;
  afterPrecise?: PreciseIndex | null;
  baseLinks?: SourceLinks | null;
  afterLinks?: SourceLinks | null;
  workspaceLinksBefore?: WorkspaceLinks | null;
  workspaceLinksAfter?: WorkspaceLinks | null;
  /** Optional coding-agent session activity to correlate dirty edits with agent sessions. */
  sessions?: readonly NormalizedSession[] | SessionActivityResult | null;
  /** Optional path prefix allowlist (narrowed scope). */
  prefixes?: readonly string[];
  /** Subsystem aggregation depth for `computeArchMap` (default 2). */
  archDepth?: number;
  /** Minimum fan-in threshold to flag as a high-fan-in impact (default 2). */
  highFanInThreshold?: number;
  /** Optional architectural invariant rules to re-verify automatically (merged with `.salidium/invariants.json`). */
  invariants?: readonly InvariantRule[];
  /** Maximum multi-hop BFS depth for transitive blast-radius analysis (default 5). */
  maxImpactHops?: number;
  /** Optional human-readable base git ref label when reviewing a commit/branch range (`--base`). */
  baseRef?: string;
  /** Optional human-readable head git ref label when reviewing a commit/branch range (`--head`). */
  headRef?: string;
}

export interface ChangedSymbolRef {
  name: string;
  qualified: string;
  kind: string;
  exported: boolean;
  loc: Loc;
}

export interface ChangedFileRecord {
  path: string;
  status: WorkingTreeStatus;
  subsystem: string;
  addedLines: number;
  removedLines: number;
  isTest: boolean;
  loc: Loc;
  hunks: Array<{
    beforeStart: number;
    beforeCount: number;
    afterStart: number;
    afterCount: number;
  }>;
  modifiedSymbols: ChangedSymbolRef[];
  correlatedSessionIds: string[];
}

export interface SoundnessDelta {
  kind: 'regression' | 'open-increase' | 'new-unsound' | 'improved';
  name: string;
  declKind: string;
  path: string;
  loc: Loc;
  beforeComplete: boolean | null;
  afterComplete: boolean | null;
  beforeOpen: number;
  afterOpen: number;
  beforeFound: number;
  afterFound: number;
  addedReasons: TierReason[];
  removedReasons: TierReason[];
  beforeBuildComplete: boolean;
  afterBuildComplete: boolean;
}

export interface ContractDiff {
  change: 'added' | 'removed' | 'moved';
  kind: LinkKind;
  role: Role;
  key: string;
  text: string;
  beforeLoc?: Loc;
  afterLoc?: Loc;
  impactedCrossRepoTargets: Array<{
    sourceId: string;
    path: string;
    line: number;
    evidence: string;
  }>;
}

export interface HighFanInImpact {
  name: string;
  qualified: string;
  kind: string;
  path: string;
  loc: Loc;
  fanIn: number;
  distinctCallerFiles: number;
  distinctCallerSubsystems: number;
  backend: 'compiler' | 'syntax';
  complete: boolean;
  openSites: number;
  reasons: TierReason[];
  sampleCallers: Loc[];
}

export interface BoundaryTestGap {
  path: string;
  subsystem: string;
  reason: string;
  loc: Loc;
  exposedContracts: string[];
  exposedSymbols: string[];
  suggestedTestScope: string;
}

export interface SessionCorrelation {
  sessionId: string;
  provider: string;
  status: string;
  title?: string;
  verdict?: string;
  verification?: string;
  overlappingFiles: string[];
  turns: number;
  toolCalls: number;
  linesAdded: number;
  linesRemoved: number;
}

export interface BehavioralDiffStep {
  step: number;
  stage:
    | 'boundary'
    | 'implementation'
    | 'caller-impact'
    | 'soundness'
    | 'invariant'
    | 'security'
    | 'testing';
  label: string;
  detail: string;
  loc: Loc;
}

export interface BlastRadiusSummary {
  touchedSubsystems: string[];
  impactedSubsystems: string[];
  impactedFiles: string[];
  crossSubsystemEdgesAdded: Array<{ from: string; to: string; weight: number }>;
  crossSubsystemEdgesRemoved: Array<{ from: string; to: string; weight: number }>;
  newCycles: string[][];
  maxImpactDepth: number;
  affectedEntrypoints: AffectedEntrypoint[];
  transitiveImpactPaths: ImpactPath[];
  transitiveSoundness: {
    backend: 'compiler' | 'syntax';
    complete: boolean;
    buildComplete: boolean;
    openSites: number;
  };
}

export interface ChangeReviewSummary {
  changedFiles: number;
  addedFiles: number;
  modifiedFiles: number;
  deletedFiles: number;
  totalAddedLines: number;
  totalRemovedLines: number;
  affectedSubsystems: number;
  impactedFilesCount: number;
  affectedEntrypointsCount: number;
  blastRadiusScore: number;
  riskLevel: 'low' | 'medium' | 'high';
  soundnessRegressionsCount: number;
  contractDiffsCount: number;
  highFanInCount: number;
  testGapsCount: number;
  newCyclesCount: number;
  invariantViolationsCount: number;
  dataflowFindingsCount?: number;
}

export interface ChangeReviewReport {
  sourceId: string;
  baseCommit: string;
  afterCommit: string;
  diffKind: 'working-tree' | 'commit-range';
  baseRef?: string;
  headRef?: string;
  dirty: boolean;
  generatedAt: number;
  elapsedMs: number;
  summary: ChangeReviewSummary;
  changedFiles: ChangedFileRecord[];
  blastRadius: BlastRadiusSummary;
  soundnessDeltas: SoundnessDelta[];
  contractDiffs: ContractDiff[];
  highFanInImpacts: HighFanInImpact[];
  boundaryTestGaps: BoundaryTestGap[];
  dataflowFindings?: readonly DataflowFinding[];
  invariantReport?: InvariantCheckReport;
  sessionCorrelations: SessionCorrelation[];
  behavioralSteps: BehavioralDiffStep[];
}

export interface VerifiedConstraint {
  id: string;
  severity: 'must' | 'should' | 'info';
  category:
    | 'contract'
    | 'soundness'
    | 'fan-in'
    | 'architecture'
    | 'invariant'
    | 'security'
    | 'testing';
  rule: string;
  evidence: Loc[];
}

export interface ExportedConstraints {
  sourceId: string;
  baseCommit: string;
  afterCommit: string;
  constraints: VerifiedConstraint[];
  markdown: string;
}

export interface ExportConstraintsOptions {
  maxConstraints?: number;
  scrubRoots?: readonly string[];
}

const MAX_CHANGED_FILES = 500;
const MAX_HIGH_FAN_IN = 30;
const MAX_CONTRACT_DIFFS = 100;
const MAX_SOUNDNESS_DELTAS = 80;
const MAX_TEST_GAPS = 40;
const MAX_BEHAVIORAL_STEPS = 24;

function cleanText(raw: string, roots: readonly string[] = []): string {
  return (
    scrubText(raw, roots, 2_000)
      .replace(/[\u2014\u2013]/g, '-')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ')
      .trim()
  );
}

function subsystemOfPath(path: string, depth: number): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  const dirParts = parts.slice(0, -1);
  return dirParts.slice(0, Math.min(depth, dirParts.length)).join('/');
}

function makeLoc(
  sourceId: string,
  commit: string,
  path: string,
  startLine: number,
  endLine: number,
  maxLines: number,
): Loc {
  const safeMax = Math.max(1, maxLines);
  const s = Math.max(1, Math.min(safeMax, Math.floor(startLine)));
  const e = Math.max(s, Math.min(safeMax, Math.floor(endLine)));
  return { sourceId, commit, path, startLine: s, endLine: e };
}

function fileLinesMap(snapshot: OpenSnapshot): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of snapshot.manifest.files) out.set(f.path, Math.max(1, f.lines));
  return out;
}

function allowedPath(path: string, prefixes?: readonly string[]): boolean {
  if (!prefixes || prefixes.length === 0) return true;
  return inPrefixes(path, prefixes);
}

function normalizeSessions(
  input?: readonly NormalizedSession[] | SessionActivityResult | null,
): NormalizedSession[] {
  if (!input) return [];
  if (Array.isArray(input)) return [...input];
  if (typeof input === 'object' && 'sessions' in input && Array.isArray(input.sessions)) {
    return [...input.sessions];
  }
  return [];
}

function detectArchCycles(edges: ReadonlyArray<{ from: string; to: string }>): string[][] {
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    nodes.add(e.from);
    nodes.add(e.to);
    const list = adj.get(e.from);
    if (list) list.push(e.to);
    else adj.set(e.from, [e.to]);
  }
  const sortedNodes = [...nodes].sort();
  for (const list of adj.values()) list.sort();

  const seenCycles = new Set<string>();
  const cycles: string[][] = [];
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (u: string): void => {
    if (cycles.length >= 24) return;
    state.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) ?? []) {
      const st = state.get(v) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(v);
        if (idx >= 0) {
          const cycle = stack.slice(idx);
          const minNode = [...cycle].sort()[0] ?? '';
          const rot = cycle.indexOf(minNode);
          const canonical = rot > 0 ? [...cycle.slice(rot), ...cycle.slice(0, rot)] : cycle;
          const key = canonical.join('->');
          if (!seenCycles.has(key)) {
            seenCycles.add(key);
            cycles.push(canonical);
          }
        }
      } else if (st === 0) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, 2);
  };

  for (const n of sortedNodes) {
    if ((state.get(n) ?? 0) === 0) dfs(n);
  }
  return cycles;
}

interface RawFileDiff {
  path: string;
  status: WorkingTreeStatus;
  addedLines: number;
  removedLines: number;
  hunks: WorkingTreeHunk[];
}

function computeSnapshotPairDiff(
  baseSnapshot: OpenSnapshot,
  afterSnapshot: OpenSnapshot,
  prefixes?: readonly string[],
): RawFileDiff[] {
  const baseByPath = new Map(baseSnapshot.manifest.files.map((f) => [f.path, f]));
  const afterByPath = new Map(afterSnapshot.manifest.files.map((f) => [f.path, f]));
  const changedPaths: string[] = [];
  for (const af of afterSnapshot.manifest.files) {
    const bf = baseByPath.get(af.path);
    if (!bf || bf.sha256 !== af.sha256) changedPaths.push(af.path);
  }
  for (const bf of baseSnapshot.manifest.files) {
    if (!afterByPath.has(bf.path)) changedPaths.push(bf.path);
  }
  changedPaths.sort();
  const out: RawFileDiff[] = [];

  for (const path of changedPaths) {
    if (!allowedPath(path, prefixes)) continue;
    const bf = baseByPath.get(path);
    const af = afterByPath.get(path);
    if (!bf && af) {
      out.push({
        path,
        status: 'added',
        addedLines: af.lines,
        removedLines: 0,
        hunks: [
          {
            path,
            status: 'added',
            beforeStart: 1,
            beforeCount: 0,
            afterStart: 1,
            afterCount: af.lines,
            removed: [],
            added: [],
          },
        ],
      });
    } else if (bf && !af) {
      out.push({
        path,
        status: 'deleted',
        addedLines: 0,
        removedLines: bf.lines,
        hunks: [
          {
            path,
            status: 'deleted',
            beforeStart: 1,
            beforeCount: bf.lines,
            afterStart: 1,
            afterCount: 0,
            removed: [],
            added: [],
          },
        ],
      });
    } else if (bf && af) {
      const bText = baseSnapshot.read(path)?.text ?? '';
      const aText = afterSnapshot.read(path)?.text ?? '';
      // Find first and last differing chars in 4 KB native-SIMD slices before byte-level refinement.
      const minCh = Math.min(bText.length, aText.length);
      let firstDiff = 0;
      const CHUNK = 4_096;
      while (
        firstDiff + CHUNK <= minCh &&
        bText.slice(firstDiff, firstDiff + CHUNK) === aText.slice(firstDiff, firstDiff + CHUNK)
      ) {
        firstDiff += CHUNK;
      }
      while (firstDiff < minCh && bText.charCodeAt(firstDiff) === aText.charCodeAt(firstDiff)) {
        firstDiff++;
      }
      const lineStart = firstDiff === 0 ? 0 : bText.lastIndexOf('\n', firstDiff - 1) + 1;
      let prefix = 0;
      let nlPos = bText.indexOf('\n', 0);
      while (nlPos !== -1 && nlPos < lineStart) {
        prefix++;
        nlPos = bText.indexOf('\n', nlPos + 1);
      }

      let bEnd = bText.length;
      let aEnd = aText.length;
      while (
        bEnd - CHUNK >= lineStart &&
        aEnd - CHUNK >= lineStart &&
        bText.slice(bEnd - CHUNK, bEnd) === aText.slice(aEnd - CHUNK, aEnd)
      ) {
        bEnd -= CHUNK;
        aEnd -= CHUNK;
      }
      while (
        bEnd > lineStart &&
        aEnd > lineStart &&
        bText.charCodeAt(bEnd - 1) === aText.charCodeAt(aEnd - 1)
      ) {
        bEnd--;
        aEnd--;
      }
      const bDiffEnd = bEnd < bText.length ? bText.indexOf('\n', bEnd) : -1;
      const aDiffEnd = aEnd < aText.length ? aText.indexOf('\n', aEnd) : -1;
      const bSliceEnd = bDiffEnd === -1 ? bText.length : bDiffEnd;
      const aSliceEnd = aDiffEnd === -1 ? aText.length : aDiffEnd;
      const countSliceLines = (s: string, from: number, to: number, totalLines: number): number => {
        if (to <= from) return 0;
        if (from === 0 && to === s.length) return Math.max(1, totalLines);
        let n = 1;
        let pos = s.indexOf('\n', from);
        while (pos !== -1 && pos < to) {
          n++;
          pos = s.indexOf('\n', pos + 1);
        }
        return n;
      };
      const beforeCount = countSliceLines(bText, lineStart, bSliceEnd, bf.lines);
      const afterCount = countSliceLines(aText, lineStart, aSliceEnd, af.lines);
      out.push({
        path,
        status: 'modified',
        addedLines: afterCount,
        removedLines: beforeCount,
        hunks: [
          {
            path,
            status: 'modified',
            beforeStart: prefix + 1,
            beforeCount,
            afterStart: prefix + 1,
            afterCount,
            removed: [],
            added: [],
          },
        ],
      });
    }
    if (out.length >= MAX_CHANGED_FILES) break;
  }

  return out;
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  const ae = Math.max(aStart, aEnd);
  const be = Math.max(bStart, bEnd);
  return aStart <= be && bStart <= ae;
}

function declKey(d: PreciseDecl): string {
  return `${d.path}\u0000${d.kind}\u0000${d.name}`;
}

function endpointSignature(ep: Endpoint): string {
  return `${ep.kind}\u0000${ep.role}\u0000${ep.key}`;
}

/**
 * Runs a deterministic structural ChangeReview across dirty working-tree edits or a snapshot pair.
 */
export function analyzeChangeReview(input: ChangeReviewInput): ChangeReviewReport {
  const t0 = performance.now();
  const depth = Math.max(1, Math.min(4, input.archDepth ?? 2));
  const highFanInThreshold = Math.max(1, input.highFanInThreshold ?? 2);

  let baseSnapshot = input.baseSnapshot;
  let workingTree = input.workingTree ?? null;
  let afterSnapshot = input.afterSnapshot ?? null;

  if (!workingTree && !afterSnapshot && isOverlaidSnapshot(baseSnapshot)) {
    workingTree = baseSnapshot.workingTree;
    afterSnapshot = baseSnapshot;
    baseSnapshot = baseSnapshot.baseSnapshot;
  } else if (workingTree && !afterSnapshot) {
    afterSnapshot = workingTree.wrapSnapshot(baseSnapshot);
  }
  const effectiveAfter = afterSnapshot ?? baseSnapshot;

  // 1. Collect raw changed files and hunks.
  let rawDiffs: RawFileDiff[] = [];
  if (workingTree) {
    const wtDiff = workingTree.diff({
      maxHunks: MAX_CHANGED_FILES * 4,
      maxLinesPerHunk: 16,
      ...(input.prefixes && input.prefixes.length > 0 ? { prefixes: input.prefixes } : {}),
    });
    const hunksByPath = new Map<string, WorkingTreeHunk[]>();
    for (const h of wtDiff.hunks) {
      const list = hunksByPath.get(h.path);
      if (list) list.push(h);
      else hunksByPath.set(h.path, [h]);
    }
    rawDiffs = wtDiff.files.slice(0, MAX_CHANGED_FILES).map((f) => ({
      path: f.path,
      status: f.status,
      addedLines: f.addedLines,
      removedLines: f.removedLines,
      hunks: hunksByPath.get(f.path) ?? [],
    }));
  } else if (afterSnapshot && afterSnapshot !== baseSnapshot) {
    rawDiffs = computeSnapshotPairDiff(baseSnapshot, afterSnapshot, input.prefixes);
  }

  const changedPathSet = new Set(rawDiffs.map((d) => d.path));
  const dirty = rawDiffs.length > 0;

  // 2. Symbols for baseline and after states (lazy & delta-indexed; `baseSymbols` is only needed when
  //    deleted files exist or when `afterSymbols` was not supplied).
  const hasDeletedFiles = rawDiffs.some((d) => d.status === 'deleted');
  let baseSymbols = input.baseSymbols ?? null;
  let afterSymbols = input.afterSymbols ?? null;
  const scannedDeletedDecls = new Map<string, Decl[]>();
  if (!afterSymbols) {
    if (!baseSymbols) {
      baseSymbols = SymbolIndex.build(baseSnapshot);
    }
    afterSymbols = !dirty
      ? baseSymbols
      : workingTree
        ? baseSymbols.withWorkingTreeOverlay(workingTree)
        : baseSymbols.withSnapshotDiff(baseSnapshot, effectiveAfter);
  } else if (!baseSymbols && hasDeletedFiles) {
    if (!dirty) {
      baseSymbols = afterSymbols;
    } else if (rawDiffs.length <= 40) {
      baseSymbols = afterSymbols.withSnapshotDiff(effectiveAfter, baseSnapshot);
    } else {
      // Large commit range with deleted files: scan only deleted files directly (~0.5 ms) and
      // check surviving open call sites against `afterSymbols` instead of re-indexing baseline.
      let scanned = 0;
      for (const d of rawDiffs) {
        if (d.status !== 'deleted') continue;
        if (scanned >= 40) break;
        const f = baseSnapshot.read(d.path);
        if (!f) continue;
        const scan = scanFile(d.path, f.text);
        scanned++;
        if (!scan) continue;
        const decls: Decl[] = [];
        for (const sd of scan.decls) {
          if (sd.local) continue;
          decls.push({
            id: -1 - sd.id,
            file: -1,
            name: sd.name,
            qualified: sd.qualified,
            kind: sd.kind,
            line: sd.line,
            endLine: sd.endLine,
            container: sd.container,
            local: false,
            callable: sd.callable,
            member: sd.member,
            exported: sd.exported,
            base: sd.base ?? null,
            impls: sd.impls ?? [],
          });
        }
        scannedDeletedDecls.set(d.path, decls);
      }
    }
  }

  // 3. Links for baseline and after states (delta-extracted when one side is already built).
  let baseLinks = input.baseLinks ?? null;
  let afterLinks = input.afterLinks ?? null;
  if (!baseLinks && afterLinks) {
    baseLinks = !dirty
      ? afterLinks
      : extractLinksWithSnapshotDiff(input.sourceId, effectiveAfter, afterLinks, baseSnapshot);
  }
  if (!baseLinks) {
    baseLinks = extractLinks(input.sourceId, baseSnapshot);
  }
  if (!afterLinks) {
    if (!dirty) {
      afterLinks = baseLinks;
    } else if (workingTree) {
      afterLinks = extractLinksWithOverlay(input.sourceId, baseSnapshot, workingTree);
    } else {
      afterLinks = extractLinksWithSnapshotDiff(
        input.sourceId,
        baseSnapshot,
        baseLinks,
        effectiveAfter,
      );
    }
  }

  const baseLineCounts = fileLinesMap(baseSnapshot);
  const afterLineCounts = fileLinesMap(effectiveAfter);
  const sessions = normalizeSessions(input.sessions);

  // Build declaration lookup strictly for changed paths (O(K) instead of O(all repo decls)).
  const afterDeclsByPath = new Map<string, Decl[]>();
  const baseDeclsByPath = new Map<string, Decl[]>();
  for (const diff of rawDiffs) {
    if (diff.status === 'deleted') {
      baseDeclsByPath.set(
        diff.path,
        baseSymbols
          ? baseSymbols.declsInFile(diff.path).filter((d) => !d.local)
          : (scannedDeletedDecls.get(diff.path) ?? []),
      );
    } else {
      afterDeclsByPath.set(
        diff.path,
        afterSymbols.declsInFile(diff.path).filter((d) => !d.local),
      );
    }
  }

  // 4. Build ChangedFileRecord[] + correlate sessions.
  const sessionOverlapMap = new Map<string, { session: NormalizedSession; files: Set<string> }>();
  const changedFiles: ChangedFileRecord[] = [];
  const modifiedDecls: Array<{
    decl: Decl;
    path: string;
    status: WorkingTreeStatus;
    useBase: boolean;
  }> = [];

  for (const diff of rawDiffs) {
    const isTest = isTestPath(diff.path);
    const sub = subsystemOfPath(diff.path, depth);
    const maxLines =
      diff.status === 'deleted'
        ? (baseLineCounts.get(diff.path) ?? 1)
        : (afterLineCounts.get(diff.path) ?? baseLineCounts.get(diff.path) ?? 1);
    const firstHunk = diff.hunks[0];
    const startLine =
      diff.status === 'deleted' ? (firstHunk?.beforeStart ?? 1) : (firstHunk?.afterStart ?? 1);
    const spanLen =
      diff.status === 'deleted'
        ? Math.max(1, firstHunk?.beforeCount ?? 1)
        : Math.max(1, firstHunk?.afterCount ?? 1);
    const fileLoc = makeLoc(
      input.sourceId,
      diff.status === 'deleted' ? baseSnapshot.commit : effectiveAfter.commit,
      diff.path,
      startLine,
      Math.min(maxLines, startLine + spanLen - 1),
      maxLines,
    );

    const fileDecls =
      diff.status === 'deleted'
        ? (baseDeclsByPath.get(diff.path) ?? [])
        : (afterDeclsByPath.get(diff.path) ?? []);
    const matchedDecls: Decl[] = [];
    for (const d of fileDecls) {
      if (diff.status === 'added' || diff.status === 'deleted' || diff.hunks.length === 0) {
        matchedDecls.push(d);
      } else {
        const hit = diff.hunks.some((h) => {
          const hs = Math.max(1, h.afterStart);
          const he = Math.max(hs, h.afterStart + Math.max(1, h.afterCount) - 1);
          return rangesOverlap(d.line, d.endLine, hs, he);
        });
        if (hit) matchedDecls.push(d);
      }
    }

    const commitForDecl = diff.status === 'deleted' ? baseSnapshot.commit : effectiveAfter.commit;
    const modifiedSymbols: ChangedSymbolRef[] = matchedDecls.slice(0, 24).map((d) => {
      modifiedDecls.push({
        decl: d,
        path: diff.path,
        status: diff.status,
        useBase: diff.status === 'deleted',
      });
      return {
        name: d.name,
        qualified: d.qualified,
        kind: d.kind,
        exported: d.exported,
        loc: makeLoc(input.sourceId, commitForDecl, diff.path, d.line, d.endLine, maxLines),
      };
    });

    const correlatedSessionIds: string[] = [];
    for (const s of sessions) {
      const touches = s.touchedFiles.some((tf) => tf.relPath === diff.path);
      if (touches) {
        correlatedSessionIds.push(s.id);
        let entry = sessionOverlapMap.get(s.id);
        if (!entry) {
          entry = { session: s, files: new Set<string>() };
          sessionOverlapMap.set(s.id, entry);
        }
        entry.files.add(diff.path);
      }
    }

    changedFiles.push({
      path: diff.path,
      status: diff.status,
      subsystem: sub,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      isTest,
      loc: fileLoc,
      hunks: diff.hunks.slice(0, 12).map((h) => ({
        beforeStart: h.beforeStart,
        beforeCount: h.beforeCount,
        afterStart: h.afterStart,
        afterCount: h.afterCount,
      })),
      modifiedSymbols,
      correlatedSessionIds,
    });
  }

  // 5. Cross-subsystem coupling deltas and new cycles via incremental computeArchMap.
  let baseArch: ReturnType<typeof computeArchMap>;
  let afterArch: ReturnType<typeof computeArchMap>;
  if (!dirty) {
    baseArch = computeArchMap(baseSnapshot, '', depth, input.prefixes);
    afterArch = baseArch;
  } else if (hasCachedArchMap(effectiveAfter, '', depth, input.prefixes)) {
    afterArch = computeArchMap(effectiveAfter, '', depth, input.prefixes);
    baseArch = computeArchMapIncremental(
      baseSnapshot,
      '',
      depth,
      { snapshot: effectiveAfter, arch: afterArch },
      input.prefixes,
    );
  } else {
    baseArch = computeArchMap(baseSnapshot, '', depth, input.prefixes);
    afterArch = computeArchMapIncremental(
      effectiveAfter,
      '',
      depth,
      { snapshot: baseSnapshot, arch: baseArch },
      input.prefixes,
    );
  }
  const baseEdgeMap = new Map(baseArch.edges.map((e) => [`${e.from}\u0000${e.to}`, e.count]));
  const afterEdgeMap = new Map(afterArch.edges.map((e) => [`${e.from}\u0000${e.to}`, e.count]));

  const crossSubsystemEdgesAdded: Array<{ from: string; to: string; weight: number }> = [];
  const crossSubsystemEdgesRemoved: Array<{ from: string; to: string; weight: number }> = [];
  for (const e of afterArch.edges) {
    const key = `${e.from}\u0000${e.to}`;
    if (!baseEdgeMap.has(key))
      crossSubsystemEdgesAdded.push({ from: e.from, to: e.to, weight: e.count });
  }
  for (const e of baseArch.edges) {
    const key = `${e.from}\u0000${e.to}`;
    if (!afterEdgeMap.has(key))
      crossSubsystemEdgesRemoved.push({ from: e.from, to: e.to, weight: e.count });
  }

  const baseCycleKeys = new Set(detectArchCycles(baseArch.edges).map((c) => c.join('->')));
  const newCycles = detectArchCycles(afterArch.edges).filter(
    (c) => !baseCycleKeys.has(c.join('->')),
  );

  // 6. Soundness deltas between basePrecise and afterPrecise.
  const soundnessDeltas: SoundnessDelta[] = [];
  const basePrecise = input.basePrecise ?? null;
  const afterPrecise = input.afterPrecise ?? null;
  if (basePrecise && afterPrecise) {
    const baseByKey = new Map<string, PreciseDecl>();
    const scanPaths = new Set<string>(changedPathSet);
    // Also inspect any file touched by callers of changed files when small enough.
    if (scanPaths.size === 0) {
      for (const f of effectiveAfter.manifest.files) scanPaths.add(f.path);
    }

    for (const p of scanPaths) {
      for (const d of basePrecise.declsInFile(p)) {
        if (!d.overload) baseByKey.set(declKey(d), d);
      }
    }

    const seenAfterKeys = new Set<string>();
    for (const p of scanPaths) {
      for (const ad of afterPrecise.declsInFile(p)) {
        if (ad.overload) continue;
        const k = declKey(ad);
        seenAfterKeys.add(k);
        const bd = baseByKey.get(k);
        const afterTier = afterPrecise.callers(ad.id).tier;
        const beforeTier = bd ? basePrecise.callers(bd.id).tier : null;
        const maxLines = afterLineCounts.get(ad.path) ?? 1;

        if (!beforeTier) {
          if (!afterTier.complete && afterTier.open > 0) {
            soundnessDeltas.push({
              kind: 'new-unsound',
              name: ad.name,
              declKind: ad.kind,
              path: ad.path,
              loc: makeLoc(
                input.sourceId,
                effectiveAfter.commit,
                ad.path,
                ad.line,
                ad.endLine,
                maxLines,
              ),
              beforeComplete: null,
              afterComplete: afterTier.complete,
              beforeOpen: 0,
              afterOpen: afterTier.open,
              beforeFound: 0,
              afterFound: afterTier.found,
              addedReasons: [...afterTier.reasons],
              removedReasons: [],
              beforeBuildComplete: basePrecise.buildComplete,
              afterBuildComplete: afterPrecise.buildComplete,
            });
          }
          continue;
        }

        const beforeReasonSet = new Set(beforeTier.reasons);
        const afterReasonSet = new Set(afterTier.reasons);
        const addedReasons = afterTier.reasons.filter((r) => !beforeReasonSet.has(r));
        const removedReasons = beforeTier.reasons.filter((r) => !afterReasonSet.has(r));

        let deltaKind: SoundnessDelta['kind'] | null = null;
        if (beforeTier.complete && !afterTier.complete) deltaKind = 'regression';
        else if (afterTier.open > beforeTier.open || addedReasons.length > 0)
          deltaKind = 'open-increase';
        else if ((!beforeTier.complete && afterTier.complete) || afterTier.open < beforeTier.open)
          deltaKind = 'improved';

        if (deltaKind) {
          soundnessDeltas.push({
            kind: deltaKind,
            name: ad.name,
            declKind: ad.kind,
            path: ad.path,
            loc: makeLoc(
              input.sourceId,
              effectiveAfter.commit,
              ad.path,
              ad.line,
              ad.endLine,
              maxLines,
            ),
            beforeComplete: beforeTier.complete,
            afterComplete: afterTier.complete,
            beforeOpen: beforeTier.open,
            afterOpen: afterTier.open,
            beforeFound: beforeTier.found,
            afterFound: afterTier.found,
            addedReasons,
            removedReasons,
            beforeBuildComplete: basePrecise.buildComplete,
            afterBuildComplete: afterPrecise.buildComplete,
          });
        }
      }
    }

    soundnessDeltas.sort((a, b) => {
      const rank = (k: SoundnessDelta['kind']): number =>
        k === 'regression' ? 0 : k === 'open-increase' ? 1 : k === 'new-unsound' ? 2 : 3;
      return (
        rank(a.kind) - rank(b.kind) ||
        b.afterOpen - b.beforeOpen - (a.afterOpen - a.beforeOpen) ||
        a.path.localeCompare(b.path)
      );
    });
    if (soundnessDeltas.length > MAX_SOUNDNESS_DELTAS)
      soundnessDeltas.length = MAX_SOUNDNESS_DELTAS;
  }

  // 7. Contract boundary diffs (before vs after LinkIndexes endpoints).
  // Only signatures touched by at least one changed file can be added, removed, or moved.
  const contractDiffs: ContractDiff[] = [];
  const allowedPathMemo = new Map<string, boolean>();
  const isPathAllowed = (p: string): boolean => {
    let ok = allowedPathMemo.get(p);
    if (ok === undefined) {
      ok = allowedPath(p, input.prefixes);
      allowedPathMemo.set(p, ok);
    }
    return ok;
  };
  const touchedEpSigs = new Set<string>();
  for (const ep of baseLinks.endpoints) {
    if (changedPathSet.has(ep.path) && isPathAllowed(ep.path)) {
      touchedEpSigs.add(endpointSignature(ep));
    }
  }
  for (const ep of afterLinks.endpoints) {
    if (changedPathSet.has(ep.path) && isPathAllowed(ep.path)) {
      touchedEpSigs.add(endpointSignature(ep));
    }
  }
  const baseEpMap = new Map<string, Endpoint[]>();
  const afterEpMap = new Map<string, Endpoint[]>();
  if (touchedEpSigs.size > 0) {
    for (const ep of baseLinks.endpoints) {
      const sig = endpointSignature(ep);
      if (!touchedEpSigs.has(sig) || !isPathAllowed(ep.path)) continue;
      const list = baseEpMap.get(sig);
      if (list) list.push(ep);
      else baseEpMap.set(sig, [ep]);
    }
    for (const ep of afterLinks.endpoints) {
      const sig = endpointSignature(ep);
      if (!touchedEpSigs.has(sig) || !isPathAllowed(ep.path)) continue;
      const list = afterEpMap.get(sig);
      if (list) list.push(ep);
      else afterEpMap.set(sig, [ep]);
    }
  }

  const findCrossRepoTargets = (ep: Endpoint, ws?: WorkspaceLinks | null) => {
    if (!ws) return [];
    const targets: Array<{ sourceId: string; path: string; line: number; evidence: string }> = [];
    const seen = new Set<string>();
    const httpPath = ep.kind === 'http' && ep.key.startsWith('http:') ? ep.key.slice(5) : null;
    const pkgBase =
      ep.kind === 'package' && ep.key.includes(':')
        ? ep.key.slice(ep.key.indexOf(':') + 1) + (ep.subpath ?? '')
        : null;
    const matchesKey = (linkKey: string): boolean => {
      if (linkKey === ep.key) return true;
      if (pkgBase !== null && linkKey === pkgBase) return true;
      if (httpPath !== null) {
        if (linkKey === `${ep.method ?? '*'} ${httpPath}` || linkKey === `* ${httpPath}`) {
          return true;
        }
        const sp = linkKey.indexOf(' ');
        if (sp > 0 && linkKey.slice(sp + 1) === httpPath) return true;
      }
      return false;
    };
    const pushTarget = (t: { sourceId: string; path: string; line: number; evidence: string }) => {
      const k = `${t.sourceId}:${t.path}:${t.line}`;
      if (seen.has(k) || targets.length >= 8) return;
      seen.add(k);
      targets.push(t);
    };
    for (const l of ws.links) {
      if (l.kind !== ep.kind) continue;
      const directFrom =
        l.from.sourceId === input.sourceId && l.from.path === ep.path && l.from.line === ep.line;
      const directTo = l.to.some(
        (t) => t.sourceId === input.sourceId && t.path === ep.path && t.line === ep.line,
      );
      if (!directFrom && !directTo && !matchesKey(l.key)) continue;
      if (l.from.sourceId === input.sourceId) {
        for (const t of l.to) {
          if (t.sourceId === input.sourceId) continue;
          pushTarget({ sourceId: t.sourceId, path: t.path, line: t.line, evidence: l.evidence });
        }
      } else if (l.to.some((t) => t.sourceId === input.sourceId)) {
        pushTarget({
          sourceId: l.from.sourceId,
          path: l.from.path,
          line: l.from.line,
          evidence: l.evidence,
        });
      }
      if (targets.length >= 8) break;
    }
    return targets;
  };

  const allEpSigs = new Set<string>([...baseEpMap.keys(), ...afterEpMap.keys()]);
  for (const sig of [...allEpSigs].sort()) {
    const beforeList = baseEpMap.get(sig) ?? [];
    const afterList = afterEpMap.get(sig) ?? [];
    if (beforeList.length === 0 && afterList.length > 0) {
      const ep = afterList[0] as Endpoint;
      contractDiffs.push({
        change: 'added',
        kind: ep.kind,
        role: ep.role,
        key: ep.key,
        text: cleanText(ep.text),
        afterLoc: makeLoc(
          input.sourceId,
          effectiveAfter.commit,
          ep.path,
          ep.line,
          ep.line,
          afterLineCounts.get(ep.path) ?? 1,
        ),
        impactedCrossRepoTargets: findCrossRepoTargets(ep, input.workspaceLinksAfter),
      });
    } else if (beforeList.length > 0 && afterList.length === 0) {
      const ep = beforeList[0] as Endpoint;
      contractDiffs.push({
        change: 'removed',
        kind: ep.kind,
        role: ep.role,
        key: ep.key,
        text: cleanText(ep.text),
        beforeLoc: makeLoc(
          input.sourceId,
          baseSnapshot.commit,
          ep.path,
          ep.line,
          ep.line,
          baseLineCounts.get(ep.path) ?? 1,
        ),
        impactedCrossRepoTargets: findCrossRepoTargets(ep, input.workspaceLinksBefore),
      });
    } else if (beforeList.length > 0 && afterList.length > 0) {
      const bPaths = new Set(beforeList.map((e) => e.path));
      const aPaths = new Set(afterList.map((e) => e.path));
      const moved =
        [...aPaths].some((p) => !bPaths.has(p)) || [...bPaths].some((p) => !aPaths.has(p));
      if (moved) {
        const bep = beforeList[0] as Endpoint;
        const aep = afterList[0] as Endpoint;
        contractDiffs.push({
          change: 'moved',
          kind: aep.kind,
          role: aep.role,
          key: aep.key,
          text: cleanText(aep.text),
          beforeLoc: makeLoc(
            input.sourceId,
            baseSnapshot.commit,
            bep.path,
            bep.line,
            bep.line,
            baseLineCounts.get(bep.path) ?? 1,
          ),
          afterLoc: makeLoc(
            input.sourceId,
            effectiveAfter.commit,
            aep.path,
            aep.line,
            aep.line,
            afterLineCounts.get(aep.path) ?? 1,
          ),
          impactedCrossRepoTargets: [
            ...findCrossRepoTargets(bep, input.workspaceLinksBefore),
            ...findCrossRepoTargets(aep, input.workspaceLinksAfter),
          ].slice(0, 8),
        });
      }
    }
    if (contractDiffs.length >= MAX_CONTRACT_DIFFS) break;
  }

  // 8. High-fan-in caller impact & impacted files/subsystems.
  const highFanInImpacts: HighFanInImpact[] = [];
  const impactedFiles = new Set<string>();
  const touchedSubsystems = new Set<string>(changedFiles.map((f) => f.subsystem));
  const impactedSubsystems = new Set<string>();
  const seenDeclImpact = new Set<string>();
  const afterCallersMemo = new Map<number, ReturnType<SymbolIndex['callers']>>();
  const getAfterCallers = (declId: number): ReturnType<SymbolIndex['callers']> => {
    let cached = afterCallersMemo.get(declId);
    if (!cached) {
      cached = afterSymbols.callers(declId);
      afterCallersMemo.set(declId, cached);
    }
    return cached;
  };

  const fanInCandidates =
    modifiedDecls.length <= 512
      ? modifiedDecls
      : [...modifiedDecls]
          .sort(
            (a, b) =>
              Number(b.decl.exported) - Number(a.decl.exported) ||
              Number(b.decl.callable) - Number(a.decl.callable) ||
              a.path.localeCompare(b.path),
          )
          .slice(0, 512);

  for (const item of fanInCandidates) {
    if (isTestPath(item.path)) continue;
    const key = `${item.path}\u0000${item.decl.qualified}\u0000${item.decl.line}`;
    if (seenDeclImpact.has(key)) continue;
    seenDeclImpact.add(key);

    const activePrecise = item.useBase ? basePrecise : (afterPrecise ?? basePrecise);
    const activeSymbols = item.useBase && baseSymbols ? baseSymbols : afterSymbols;
    const activeCommit = item.useBase ? baseSnapshot.commit : effectiveAfter.commit;
    const activeLineCounts = item.useBase ? baseLineCounts : afterLineCounts;

    let backend: 'compiler' | 'syntax' = 'syntax';
    let complete = false;
    let openSites = 0;
    let reasons: TierReason[] = ['build-partial'];
    let callerSites: Array<{ path: string; line: number }> = [];

    if (activePrecise) {
      const pMatch = activePrecise
        .declsInFile(item.path)
        .find((pd) => pd.name === item.decl.name && Math.abs(pd.line - item.decl.line) <= 3);
      if (pMatch) {
        const { sites, tier } = activePrecise.callers(pMatch.id);
        backend = 'compiler';
        complete = tier.complete;
        openSites = tier.open;
        reasons = [...tier.reasons];
        callerSites = sites.map((s) => ({ path: s.path, line: s.line }));
      }
    }

    if (backend === 'syntax') {
      if (item.useBase && !baseSymbols) {
        callerSites = afterSymbols
          .openSitesNamed(item.decl.name)
          .map((s) => ({ path: s.path, line: s.line }))
          .filter((s) => s.path.length > 0);
      } else {
        const symCallers =
          activeSymbols === afterSymbols
            ? getAfterCallers(item.decl.id)
            : activeSymbols.callers(item.decl.id);
        callerSites = [...symCallers.resolved, ...symCallers.possible]
          .map((s) => ({
            path: s.path,
            line: s.line,
          }))
          .filter((s) => s.path.length > 0);
      }
    }

    // Track caller files/subsystems for blast radius even below high-fan-in threshold.
    const externalCallerFiles = new Set<string>();
    const externalCallerSubsystems = new Set<string>();
    for (const cs of callerSites) {
      if (cs.path !== item.path) {
        externalCallerFiles.add(cs.path);
        impactedFiles.add(cs.path);
        const sub = subsystemOfPath(cs.path, depth);
        externalCallerSubsystems.add(sub);
        if (!touchedSubsystems.has(sub)) impactedSubsystems.add(sub);
      }
    }

    const fanIn = callerSites.length;
    if (fanIn >= highFanInThreshold) {
      const maxLines = activeLineCounts.get(item.path) ?? 1;
      const sampleCallers: Loc[] = [];
      const seenCallerLoc = new Set<string>();
      for (const cs of callerSites) {
        const ck = `${cs.path}:${cs.line}`;
        if (seenCallerLoc.has(ck)) continue;
        seenCallerLoc.add(ck);
        sampleCallers.push(
          makeLoc(
            input.sourceId,
            activeCommit,
            cs.path,
            cs.line,
            cs.line,
            activeLineCounts.get(cs.path) ?? 1,
          ),
        );
        if (sampleCallers.length >= 6) break;
      }
      highFanInImpacts.push({
        name: item.decl.name,
        qualified: item.decl.qualified,
        kind: item.decl.kind,
        path: item.path,
        loc: makeLoc(
          input.sourceId,
          activeCommit,
          item.path,
          item.decl.line,
          item.decl.endLine,
          maxLines,
        ),
        fanIn,
        distinctCallerFiles: externalCallerFiles.size,
        distinctCallerSubsystems: externalCallerSubsystems.size,
        backend,
        complete,
        openSites,
        reasons,
        sampleCallers,
      });
    }
  }

  highFanInImpacts.sort(
    (a, b) =>
      b.fanIn - a.fanIn ||
      b.distinctCallerFiles - a.distinctCallerFiles ||
      a.path.localeCompare(b.path),
  );
  if (highFanInImpacts.length > MAX_HIGH_FAN_IN) highFanInImpacts.length = MAX_HIGH_FAN_IN;

  // 8b. Transitive multi-hop reverse blast-radius & shortest impact paths to affected entrypoints/subsystems.
  const prodChangedPaths = changedFiles
    .filter((f) => !f.isTest && f.status !== 'deleted')
    .map((f) => f.path);
  const modifiedSymbolNames = [
    ...new Set(
      modifiedDecls
        .filter((m) => !isTestPath(m.path) && m.decl.name.length > 0)
        .map((m) => m.decl.name),
    ),
  ].slice(0, 20);
  const transitiveImpact =
    prodChangedPaths.length > 0 || modifiedSymbolNames.length > 0
      ? analyzeTransitiveImpact({
          sourceId: input.sourceId,
          snapshot: effectiveAfter,
          symbols: afterSymbols,
          precise: afterPrecise ?? basePrecise,
          sourceLinks: afterLinks,
          workspaceLinks: input.workspaceLinksAfter ?? input.workspaceLinksBefore ?? null,
          symbolsList: modifiedSymbolNames,
          paths: modifiedSymbolNames.length === 0 ? prodChangedPaths.slice(0, 12) : [],
          direction: 'reverse',
          maxHops: input.maxImpactHops ?? 5,
          maxPaths: 16,
          archDepth: depth,
          prefixes: input.prefixes,
        })
      : null;

  if (transitiveImpact) {
    for (const f of transitiveImpact.affectedFiles) {
      if (!changedPathSet.has(f)) impactedFiles.add(f);
    }
    for (const s of transitiveImpact.affectedSubsystems) {
      if (!touchedSubsystems.has(s)) impactedSubsystems.add(s);
    }
  }

  // 8c. Re-verify architectural invariants (declared via `.salidium/invariants.json` and/or input.invariants).
  const repoInvariants = loadRepoInvariants(effectiveAfter);
  const mergedInvariantsMap = new Map<string, InvariantRule>();
  for (const r of repoInvariants) mergedInvariantsMap.set(r.id, r);
  for (const r of input.invariants ?? []) mergedInvariantsMap.set(r.id, r);
  const activeInvariants = [...mergedInvariantsMap.values()];
  const invariantReport: InvariantCheckReport | undefined =
    activeInvariants.length > 0
      ? verifyInvariants({
          sourceId: input.sourceId,
          snapshot: effectiveAfter,
          rules: activeInvariants,
          symbols: afterSymbols,
          precise: afterPrecise ?? basePrecise,
          sourceLinks: afterLinks,
          workspaceLinks: input.workspaceLinksAfter ?? input.workspaceLinksBefore ?? null,
          prefixes: input.prefixes,
        })
      : undefined;

  // 9. Boundary test gaps: changed production files exposing contracts or exported symbols without test coverage.
  const modifiedTestPathsLower = changedFiles
    .filter((f) => f.isTest)
    .map((f) => f.path.toLowerCase());
  const allTestPathsLower = effectiveAfter.manifest.files
    .filter((f) => isTestPath(f.path))
    .map((f) => f.path.toLowerCase());
  const endpointsByAfterPath = new Map<string, Endpoint[]>();
  for (const ep of afterLinks.endpoints) {
    const list = endpointsByAfterPath.get(ep.path);
    if (list) list.push(ep);
    else endpointsByAfterPath.set(ep.path, [ep]);
  }

  const boundaryTestGaps: BoundaryTestGap[] = [];
  for (const cf of changedFiles) {
    if (cf.isTest || cf.status === 'deleted') continue;
    const fileEps = (endpointsByAfterPath.get(cf.path) ?? []).filter(
      (ep) =>
        ep.role === 'provide' ||
        ep.kind === 'http' ||
        ep.kind === 'bridge' ||
        ep.kind === 'interface',
    );
    const exportedSyms = cf.modifiedSymbols.filter((s) => s.exported);
    if (fileEps.length === 0 && exportedSyms.length === 0) continue;

    // Check whether any test file calls a modified declaration in this file.
    let hasExistingTestCaller = false;
    let hasModifiedTestCaller = false;
    for (const d of afterDeclsByPath.get(cf.path) ?? []) {
      if (!d.exported) continue;
      const callers = getAfterCallers(d.id);
      for (const s of callers.resolved) {
        const callerPath = s.path;
        if (isTestPath(callerPath)) {
          hasExistingTestCaller = true;
          if (changedPathSet.has(callerPath)) {
            hasModifiedTestCaller = true;
            break;
          }
        }
      }
      if (!hasModifiedTestCaller) {
        for (const s of callers.possible) {
          const callerPath = s.path;
          if (isTestPath(callerPath)) {
            hasExistingTestCaller = true;
            if (changedPathSet.has(callerPath)) {
              hasModifiedTestCaller = true;
              break;
            }
          }
        }
      }
      if (hasExistingTestCaller && (fileEps.length === 0 || hasModifiedTestCaller)) break;
    }

    // Also check stem-matching test files (e.g., `foo.ts` -> `foo.test.ts`).
    const stemLower = (
      cf.path
        .split('/')
        .pop()
        ?.replace(/\.[^.]+$/, '') ?? ''
    ).toLowerCase();
    const hasStemTest =
      stemLower.length >= 3 && allTestPathsLower.some((tp) => tp.includes(stemLower));
    const hasModifiedStemTest =
      stemLower.length >= 3 && modifiedTestPathsLower.some((tp) => tp.includes(stemLower));

    if (!hasExistingTestCaller && !hasStemTest) {
      boundaryTestGaps.push({
        path: cf.path,
        subsystem: cf.subsystem,
        reason:
          fileEps.length > 0
            ? 'Modified boundary handler/contract file has no detected test coverage'
            : 'Modified file exports public symbols with no detected test coverage',
        loc: cf.loc,
        exposedContracts: [...new Set(fileEps.map((e) => `${e.kind}:${e.key}`))].slice(0, 8),
        exposedSymbols: exportedSyms.map((s) => s.name).slice(0, 8),
        suggestedTestScope: `Add tests covering ${cf.path}`,
      });
    } else if (fileEps.length > 0 && !hasModifiedTestCaller && !hasModifiedStemTest) {
      boundaryTestGaps.push({
        path: cf.path,
        subsystem: cf.subsystem,
        reason:
          'Protocol boundary contract changed without corresponding test updates in this change set',
        loc: cf.loc,
        exposedContracts: [...new Set(fileEps.map((e) => `${e.kind}:${e.key}`))].slice(0, 8),
        exposedSymbols: exportedSyms.map((s) => s.name).slice(0, 8),
        suggestedTestScope: `Update boundary tests for ${cf.path}`,
      });
    }
    if (boundaryTestGaps.length >= MAX_TEST_GAPS) break;
  }

  // 10. Session correlations.
  const sessionCorrelations: SessionCorrelation[] = [...sessionOverlapMap.values()]
    .map(({ session, files }) => ({
      sessionId: session.id,
      provider: session.provider,
      status: session.status,
      ...(session.title ? { title: cleanText(session.title) } : {}),
      ...(session.verdict ? { verdict: cleanText(session.verdict) } : {}),
      ...(session.verification ? { verification: cleanText(session.verification) } : {}),
      overlappingFiles: [...files].sort(),
      turns: session.counts.turns,
      toolCalls: session.counts.toolCalls,
      linesAdded: session.counts.linesAdded,
      linesRemoved: session.counts.linesRemoved,
    }))
    .sort(
      (a, b) =>
        b.overlappingFiles.length - a.overlappingFiles.length ||
        a.sessionId.localeCompare(b.sessionId),
    );

  // 11. Step-through behavioral diff paths.
  const behavioralSteps: BehavioralDiffStep[] = [];
  for (const cd of contractDiffs.slice(0, 6)) {
    const loc = cd.afterLoc ?? cd.beforeLoc;
    if (!loc) continue;
    behavioralSteps.push({
      step: behavioralSteps.length + 1,
      stage: 'boundary',
      label: `Contract ${cd.change}: ${cd.kind} ${cd.key}`,
      detail: `${cd.role} contract ${cd.key} (${cd.change})`,
      loc,
    });
  }
  for (const cf of changedFiles.slice(0, 6)) {
    behavioralSteps.push({
      step: behavioralSteps.length + 1,
      stage: 'implementation',
      label: `${cf.status} ${cf.path}`,
      detail: `+${cf.addedLines}/-${cf.removedLines} lines in ${cf.subsystem}`,
      loc: cf.loc,
    });
  }
  for (const impact of highFanInImpacts.slice(0, 5)) {
    behavioralSteps.push({
      step: behavioralSteps.length + 1,
      stage: 'caller-impact',
      label: `High fan-in: ${impact.qualified} (${impact.fanIn} callers)`,
      detail: `${impact.distinctCallerFiles} caller files, backend=${impact.backend}, complete=${impact.complete}`,
      loc: impact.loc,
    });
  }
  for (const sd of soundnessDeltas.filter((d) => d.kind !== 'improved').slice(0, 4)) {
    behavioralSteps.push({
      step: behavioralSteps.length + 1,
      stage: 'soundness',
      label: `Soundness ${sd.kind}: ${sd.name}`,
      detail: `complete ${String(sd.beforeComplete)} -> ${String(sd.afterComplete)}, open ${sd.beforeOpen} -> ${sd.afterOpen}`,
      loc: sd.loc,
    });
  }
  for (const v of (invariantReport?.violations ?? []).slice(0, 4)) {
    const loc = v.evidence[0] ?? changedFiles[0]?.loc;
    if (!loc) continue;
    behavioralSteps.push({
      step: behavioralSteps.length + 1,
      stage: 'invariant',
      label: `Invariant failed: ${v.ruleId}`,
      detail: v.message,
      loc,
    });
  }
  // 11b. Scoped deterministic boundary dataflow analysis over changed non-test files.
  const changedProdPathsForFlow = changedFiles
    .filter((f) => !f.isTest && f.status !== 'deleted')
    .map((f) => f.path);
  const dataflowFindings: readonly DataflowFinding[] =
    changedProdPathsForFlow.length > 0
      ? analyzeBoundaryDataflow({
          sourceId: input.sourceId,
          snapshot: effectiveAfter,
          symbols: afterSymbols,
          precise: afterPrecise,
          targetPaths: changedProdPathsForFlow,
          prefixes: input.prefixes,
          archDepth: depth,
          maxFindings: 25,
        }).findings
      : [];

  for (const df of dataflowFindings.slice(0, 4)) {
    behavioralSteps.push({
      step: behavioralSteps.length + 1,
      stage: 'security',
      label: `Dataflow (${df.sourceKind} -> ${df.sinkKind}): ${df.path}`,
      detail: df.detail,
      loc: df.sinkLoc,
    });
  }
  for (const gap of boundaryTestGaps.slice(0, 3)) {
    behavioralSteps.push({
      step: behavioralSteps.length + 1,
      stage: 'testing',
      label: `Test gap: ${gap.path}`,
      detail: gap.reason,
      loc: gap.loc,
    });
  }
  if (behavioralSteps.length > MAX_BEHAVIORAL_STEPS) behavioralSteps.length = MAX_BEHAVIORAL_STEPS;

  // 12. Summary & risk score.
  const addedFiles = changedFiles.filter((f) => f.status === 'added').length;
  const modifiedFiles = changedFiles.filter((f) => f.status === 'modified').length;
  const deletedFiles = changedFiles.filter((f) => f.status === 'deleted').length;
  const totalAddedLines = changedFiles.reduce((acc, f) => acc + f.addedLines, 0);
  const totalRemovedLines = changedFiles.reduce((acc, f) => acc + f.removedLines, 0);
  const soundnessRegressionsCount = soundnessDeltas.filter(
    (d) => d.kind === 'regression' || d.kind === 'open-increase' || d.kind === 'new-unsound',
  ).length;
  const removedContractsCount = contractDiffs.filter((c) => c.change === 'removed').length;
  const invariantViolationsCount = invariantReport?.violations.length ?? 0;
  const mustInvariantViolationsCount = invariantReport?.mustFailed ?? 0;
  const dataflowFindingsCount = dataflowFindings.length;
  const highDataflowCount = dataflowFindings.filter((f) => f.severity === 'high').length;
  const affectedEntrypoints = transitiveImpact?.affectedEntrypoints ?? [];
  const transitiveImpactPaths = transitiveImpact?.shortestPaths ?? [];

  const blastRadiusScore = Math.min(
    100,
    touchedSubsystems.size * 6 +
      impactedSubsystems.size * 10 +
      impactedFiles.size * 2 +
      affectedEntrypoints.length * 5 +
      soundnessRegressionsCount * 15 +
      removedContractsCount * 18 +
      newCycles.length * 20 +
      invariantViolationsCount * 14 +
      dataflowFindingsCount * 15 +
      highFanInImpacts.length * 6,
  );
  const riskLevel: 'low' | 'medium' | 'high' =
    soundnessRegressionsCount > 0 ||
    removedContractsCount > 0 ||
    newCycles.length > 0 ||
    mustInvariantViolationsCount > 0 ||
    highDataflowCount > 0 ||
    blastRadiusScore >= 45
      ? 'high'
      : highFanInImpacts.length > 0 ||
          contractDiffs.length > 0 ||
          boundaryTestGaps.length > 0 ||
          invariantViolationsCount > 0 ||
          dataflowFindingsCount > 0 ||
          blastRadiusScore >= 18
        ? 'medium'
        : 'low';

  const diffKind: 'working-tree' | 'commit-range' =
    !workingTree && afterSnapshot && afterSnapshot !== baseSnapshot
      ? 'commit-range'
      : 'working-tree';
  const baseRef =
    typeof input.baseRef === 'string' && input.baseRef.trim().length > 0
      ? cleanText(input.baseRef.trim()).slice(0, 128)
      : undefined;
  const headRef =
    typeof input.headRef === 'string' && input.headRef.trim().length > 0
      ? cleanText(input.headRef.trim()).slice(0, 128)
      : undefined;

  return {
    sourceId: input.sourceId,
    baseCommit: baseSnapshot.commit,
    afterCommit: effectiveAfter.commit,
    diffKind,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
    dirty,
    generatedAt: Date.now(),
    elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    summary: {
      changedFiles: changedFiles.length,
      addedFiles,
      modifiedFiles,
      deletedFiles,
      totalAddedLines,
      totalRemovedLines,
      affectedSubsystems: touchedSubsystems.size,
      impactedFilesCount: impactedFiles.size,
      affectedEntrypointsCount: affectedEntrypoints.length,
      blastRadiusScore,
      riskLevel,
      soundnessRegressionsCount,
      contractDiffsCount: contractDiffs.length,
      highFanInCount: highFanInImpacts.length,
      testGapsCount: boundaryTestGaps.length,
      newCyclesCount: newCycles.length,
      invariantViolationsCount,
      dataflowFindingsCount,
    },
    changedFiles,
    blastRadius: {
      touchedSubsystems: [...touchedSubsystems].sort(),
      impactedSubsystems: [...impactedSubsystems].sort(),
      impactedFiles: [...impactedFiles].sort(),
      crossSubsystemEdgesAdded,
      crossSubsystemEdgesRemoved,
      newCycles,
      maxImpactDepth: transitiveImpact?.maxDepthReached ?? 0,
      affectedEntrypoints,
      transitiveImpactPaths,
      transitiveSoundness: {
        backend:
          transitiveImpact?.soundness.backend ??
          ((afterPrecise ?? basePrecise) ? 'compiler' : 'syntax'),
        complete: transitiveImpact?.soundness.complete ?? false,
        buildComplete:
          transitiveImpact?.soundness.buildComplete ??
          (afterPrecise ?? basePrecise)?.buildComplete ??
          false,
        openSites: transitiveImpact?.soundness.openSites ?? 0,
      },
    },
    soundnessDeltas,
    contractDiffs,
    highFanInImpacts,
    boundaryTestGaps,
    dataflowFindings,
    ...(invariantReport ? { invariantReport } : {}),
    sessionCorrelations,
    behavioralSteps,
  };
}

/**
 * Exports verified, Loc-anchored architectural constraints from a `ChangeReviewReport`
 * suitable for handoff to a coding agent, PR review, or CI gate.
 */
export function exportConstraints(
  report: ChangeReviewReport,
  options: ExportConstraintsOptions = {},
): ExportedConstraints {
  const maxConstraints = Math.max(1, Math.min(100, options.maxConstraints ?? 32));
  const roots = options.scrubRoots ?? [];
  const constraints: VerifiedConstraint[] = [];
  let seq = 1;

  const push = (
    severity: VerifiedConstraint['severity'],
    category: VerifiedConstraint['category'],
    rule: string,
    evidence: Loc[],
  ): void => {
    if (constraints.length >= maxConstraints || evidence.length === 0) return;
    constraints.push({
      id: `C${String(seq++).padStart(2, '0')}`,
      severity,
      category,
      rule: cleanText(rule, roots),
      evidence,
    });
  };

  for (const v of report.invariantReport?.violations ?? []) {
    const ev =
      v.evidence.length > 0
        ? v.evidence
        : report.changedFiles[0]
          ? [report.changedFiles[0].loc]
          : [];
    push(v.severity, 'invariant', `[${v.ruleId}] ${v.message}`, ev);
  }

  for (const cd of report.contractDiffs) {
    const ev = [cd.afterLoc, cd.beforeLoc].filter((l): l is Loc => Boolean(l));
    if (cd.change === 'removed') {
      const targetNote =
        cd.impactedCrossRepoTargets.length > 0
          ? ` (${cd.impactedCrossRepoTargets.length} cross-repo target(s) depend on it)`
          : '';
      push(
        'must',
        'contract',
        `Verify removal of ${cd.kind} ${cd.role} contract "${cd.key}"${targetNote} does not break callers.`,
        ev,
      );
    } else if (cd.change === 'added') {
      push(
        'should',
        'contract',
        `Verify newly added ${cd.kind} ${cd.role} contract "${cd.key}" has matching consumer/provider validation and tests.`,
        ev,
      );
    } else {
      push(
        'should',
        'contract',
        `Verify relocated ${cd.kind} ${cd.role} contract "${cd.key}" preserves wire compatibility.`,
        ev,
      );
    }
  }

  for (const sd of report.soundnessDeltas) {
    if (sd.kind === 'improved') continue;
    const reasonText =
      sd.addedReasons.length > 0 ? ` (reasons: ${sd.addedReasons.join(', ')})` : '';
    push(
      sd.kind === 'regression' ? 'must' : 'should',
      'soundness',
      `Eliminate compiler soundness regression on "${sd.name}" in ${sd.path}: open sites ${sd.beforeOpen} -> ${sd.afterOpen}${reasonText}.`,
      [sd.loc],
    );
  }

  for (const cycle of report.blastRadius.newCycles) {
    const anchorFile =
      report.changedFiles.find((f) => cycle.includes(f.subsystem)) ?? report.changedFiles[0];
    if (anchorFile) {
      push(
        'must',
        'architecture',
        `Break newly introduced subsystem dependency cycle: ${cycle.join(' -> ')} -> ${cycle[0]}.`,
        [anchorFile.loc],
      );
    }
  }

  for (const impact of report.highFanInImpacts) {
    const completeness = impact.complete ? 'compiler-complete' : `partial/open=${impact.openSites}`;
    push(
      impact.distinctCallerSubsystems >= 2 ? 'must' : 'should',
      'fan-in',
      `Preserve signature and behavioral invariants of "${impact.qualified}" (${impact.fanIn} callers across ${impact.distinctCallerFiles} files; ${completeness}).`,
      [impact.loc, ...impact.sampleCallers.slice(0, 3)],
    );
  }

  for (const df of report.dataflowFindings ?? []) {
    push(
      df.severity === 'high' ? 'must' : 'should',
      'security',
      `Sanitize or validate ${df.sourceKind} boundary input before ${df.sinkKind} sink: ${df.detail}`,
      [df.sourceLoc, df.sinkLoc],
    );
  }

  for (const gap of report.boundaryTestGaps) {
    push('should', 'testing', `${gap.reason} at ${gap.path}. ${gap.suggestedTestScope}.`, [
      gap.loc,
    ]);
  }

  const lines: string[] = [
    `# Verified Change Constraints (${report.sourceId})`,
    `Baseline: \`${report.baseCommit.slice(0, 12)}\` -> After: \`${report.afterCommit.slice(0, 12)}\` (risk: ${report.summary.riskLevel}, score: ${report.summary.blastRadiusScore}/100)`,
    '',
  ];
  if (constraints.length === 0) {
    lines.push('- No blocking structural constraints flagged for this change set.');
  } else {
    for (const c of constraints) {
      const anchors = c.evidence.map((l) => `\`${l.path}:${l.startLine}-${l.endLine}\``).join(', ');
      lines.push(
        `- [${c.id}] (${c.severity.toUpperCase()} / ${c.category}) ${c.rule} Evidence: ${anchors}`,
      );
    }
  }

  return {
    sourceId: report.sourceId,
    baseCommit: report.baseCommit,
    afterCommit: report.afterCommit,
    constraints,
    markdown: lines.join('\n'),
  };
}

/**
 * Packs deduplicated surgical code context covering the highest-signal findings in a ChangeReviewReport.
 */
export function packChangeReviewContext(
  report: ChangeReviewReport,
  input: {
    snapshot: OpenSnapshot;
    symbols: SymbolIndex;
    precise?: PreciseIndex | null;
    workingTree?: WorkingTreeOverlay | null;
    budgetTokens?: number;
  },
): ContextPackResult {
  const locs: Loc[] = [];
  for (const v of report.invariantReport?.violations ?? []) {
    for (const l of v.evidence) locs.push(l);
  }
  for (const sd of report.soundnessDeltas) {
    if (sd.kind !== 'improved') locs.push(sd.loc);
  }
  for (const ep of report.blastRadius.affectedEntrypoints.slice(0, 4)) {
    locs.push(ep.loc);
  }
  for (const cd of report.contractDiffs) {
    if (cd.afterLoc) locs.push(cd.afterLoc);
  }
  for (const hi of report.highFanInImpacts) {
    locs.push(hi.loc);
  }
  for (const cf of report.changedFiles) {
    if (cf.status !== 'deleted') locs.push(cf.loc);
  }
  return packContext({
    sourceId: report.sourceId,
    snapshot: input.snapshot,
    symbols: input.symbols,
    precise: input.precise,
    workingTree: input.workingTree,
    locs: locs.slice(0, 20),
    budgetTokens: input.budgetTokens ?? 4_000,
  });
}
