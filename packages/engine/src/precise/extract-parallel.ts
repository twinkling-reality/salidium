/**
 * Bounded parallel cold multi-project TypeScript 7 extraction coordinator.
 *
 * Partitions multi-tsconfig repositories across a bounded pool of isolated worker processes
 * (`parallel-worker.ts`), strictly respecting `maxRssBytes` via proportional per-worker memory
 * ceilings (`GOMEMLIMIT` + `--max-old-space-size`) and continuous combined process-group RSS
 * monitoring. Merges Stage 1 headers and Stage 2/3 compiler facts in deterministic `plan.projects`
 * order, verifies exact cross-project prefix soundness (re-running affected projects with seeded
 * prefix state or falling back to serial extraction on cap exhaustion), and guarantees 100% exact
 * parity with serial `extractPrecise`.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { deserialize, serialize } from 'node:v8';
import { openSnapshot } from '../repo/snapshot.ts';
import { endsWithUs } from './ends-with-us.ts';
import { finalizePreciseFacts } from './extract-finalize.ts';
import { closeScriptBarrels } from './extract-header.ts';
import { createExtractState, type ProjectPlan } from './extract-state.ts';
import type { HashedReader, PreciseFacts } from './extract-types.ts';
import { nodeExecArgsForScript, resolveSiblingModulePath } from './module-path.ts';
import type {
  MergedStage1Payload,
  Stage1FilePayload,
  Stage1ProjectOutput,
  Stage3Seed,
  Stage23FilePayload,
  Stage23ProjectOutput,
} from './parallel-worker.ts';
import { planProjects, prioritizeProjects } from './projects.ts';
import {
  DEFAULT_PRECISE_LIMITS,
  type PreciseBuild,
  type PreciseFailure,
  type PreciseHooks,
  type PreciseLimits,
  type SnapshotDirs,
} from './run.ts';
import { snapshotFs, type VfsStats } from './vfs.ts';

const PARALLEL_WORKER = resolveSiblingModulePath(import.meta.url, 'parallel-worker') ?? '';

/** Minimum RSS budget required per concurrent TS7 worker process (Node + native Go compiler). */
export const MIN_PARALLEL_WORKER_RSS_BYTES = 450_000_000;
/** Calibrated base RSS per worker (Node V8 + tsgo binary + bundled lib.d.ts). */
const EST_WORKER_BASE_RSS_BYTES = 240_000_000;
/** Calibrated incremental peak RSS per TypeScript source file in a worker's largest project. */
const EST_RSS_PER_FILE_BYTES = 2_800_000;
/** Hard upper bound on concurrent TS7 cold-extraction workers. */
export const HARD_MAX_PARALLEL_WORKERS = 4;

export interface ProjectIndependenceReport {
  projectCount: number;
  /** Directed cross-project dependency edges `[fromProjectIdx, toProjectIdx]`. */
  edges: [number, number][];
  /** Connected components of project indices (sorted deterministically). */
  independentGroups: number[][];
  /** True when at least two planned projects belong to disjoint independent components. */
  hasIndependentProjects: boolean;
}

export interface PartialPreciseMeta {
  completedProjects: number[];
  totalProjects: number;
  ms: number;
}

export interface ParallelPreciseHooks extends PreciseHooks {
  /** Maximum concurrent TS7 worker processes (still bounded by `maxRssBytes` and CPU count). */
  maxWorkers?: number;
  /** Optional fallback runner used when parallel execution is ineligible or hits output caps. */
  serialFallback?: (
    snapshot: SnapshotDirs,
    limits: Partial<PreciseLimits>,
    hooks: PreciseHooks,
  ) => Promise<PreciseBuild>;
}

export interface ParallelPreciseBuild extends PreciseBuild {
  parallel: boolean;
  workersUsed: number;
  projectCount: number;
  independentGroups: number[][];
  fallbackReason?: string;
  /** Canonical project indices extracted first via demand-driven `hintPaths`, when active. */
  priorityProjects?: number[];
  /** Elapsed milliseconds from build start until `onPartialFacts` emitted partial priority facts. */
  partialEmittedMs?: number;
}

interface ActiveWorker {
  id: number;
  child: ChildProcess;
  workDir: string;
  nextReqId: number;
  assignedProjects: number[];
  lastOpenProject: number | null;
  pending: Map<number, { resolve: () => void; reject: (err: Error) => void }>;
}

const IMPORT_SPEC_RE =
  /(?:\b(?:import|export)\s+(?:[^'"\r\n;]*?\s+from\s+)?|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"\r\n]+)['"]/g;

/**
 * Computes the safe bounded worker count given the number of planned projects, `maxRssBytes`,
 * and optional per-project file counts (to avoid exceeding `maxRssBytes` when one project alone
 * consumes most of the memory ceiling).
 */
export function computeParallelWorkerCount(
  projectCount: number,
  maxRssBytes: number,
  maxWorkers?: number,
  projectFileCounts?: readonly number[],
): number {
  if (!Number.isInteger(projectCount) || projectCount < 2) return 1;
  if (!Number.isFinite(maxRssBytes) || maxRssBytes < MIN_PARALLEL_WORKER_RSS_BYTES * 2) return 1;
  const rssBound = Math.floor(maxRssBytes / MIN_PARALLEL_WORKER_RSS_BYTES);
  const cpuBound = Math.max(1, Math.min(HARD_MAX_PARALLEL_WORKERS, Math.max(2, cpus().length - 1)));
  const userCap =
    typeof maxWorkers === 'number' && Number.isInteger(maxWorkers) && maxWorkers >= 1
      ? Math.min(HARD_MAX_PARALLEL_WORKERS, maxWorkers)
      : HARD_MAX_PARALLEL_WORKERS;
  let candidate = Math.max(
    1,
    Math.min(projectCount, rssBound, cpuBound, userCap, HARD_MAX_PARALLEL_WORKERS),
  );
  if (projectFileCounts && projectFileCounts.length >= 2 && candidate >= 2) {
    const sorted = [...projectFileCounts].filter((n) => n > 0).sort((a, b) => b - a);
    while (candidate >= 2) {
      let estCombined = 0;
      for (let i = 0; i < Math.min(candidate, sorted.length); i++) {
        estCombined += Math.max(
          MIN_PARALLEL_WORKER_RSS_BYTES,
          EST_WORKER_BASE_RSS_BYTES + sorted[i]! * EST_RSS_PER_FILE_BYTES,
        );
      }
      if (estCombined <= maxRssBytes * 0.96) break;
      candidate--;
    }
  }
  return candidate;
}

/**
 * Deduplicates file ownership across planned projects using the exact first-project rule of
 * serial `extractPrecise`.
 */
export function partitionOwnedFilesByProject(plan: ProjectPlan): string[][] {
  const seen = new Set<string>();
  return plan.projects.map((p) => {
    const owned: string[] = [];
    for (const f of p.files) {
      if (seen.has(f)) continue;
      seen.add(f);
      owned.push(f);
    }
    return owned;
  });
}

/**
 * Classifies cross-project import edges and independent project components using the snapshot's
 * planned projects and static import specifiers.
 */
export function analyzeProjectIndependence(
  snapshot: HashedReader,
  plan: ProjectPlan,
): ProjectIndependenceReport {
  const n = plan.projects.length;
  if (n <= 1) {
    return {
      projectCount: n,
      edges: [],
      independentGroups: n === 1 ? [[0]] : [],
      hasIndependentProjects: false,
    };
  }
  const owned = partitionOwnedFilesByProject(plan);
  const ownerOf = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (const f of owned[i]!) ownerOf.set(f, i);
  }
  const extra = new Map(plan.projects.map((p) => [p.config, p.text]));
  const vfs = snapshotFs(snapshot, { extra, libDir: null });
  const helperState = createExtractState(snapshot, plan, vfs, {
    commit: '0'.repeat(40),
    libDir: null,
  });

  const edgeSet = new Set<string>();
  const edges: [number, number][] = [];
  const adj: Set<number>[] = Array.from({ length: n }, () => new Set<number>());

  for (let i = 0; i < n; i++) {
    for (const filePath of owned[i]!) {
      const text = snapshot.read(filePath)?.text;
      if (!text) continue;
      IMPORT_SPEC_RE.lastIndex = 0;
      for (let m = IMPORT_SPEC_RE.exec(text); m !== null; m = IMPORT_SPEC_RE.exec(text)) {
        const spec = m[1];
        if (!spec || spec.length > 256) continue;
        const targets = helperState.resolveScriptSpec(spec, filePath);
        for (const t of targets) {
          const targetProj = ownerOf.get(t);
          if (targetProj !== undefined && targetProj !== i) {
            const key = `${i}->${targetProj}`;
            if (!edgeSet.has(key)) {
              edgeSet.add(key);
              edges.push([i, targetProj]);
              adj[i]!.add(targetProj);
              adj[targetProj]!.add(i);
            }
          }
        }
      }
    }
  }

  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const visited = new Uint8Array(n);
  const groups: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const comp: number[] = [];
    const queue = [i];
    visited[i] = 1;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (const nxt of adj[cur]!) {
        if (!visited[nxt]) {
          visited[nxt] = 1;
          queue.push(nxt);
        }
      }
    }
    comp.sort((a, b) => a - b);
    groups.push(comp);
  }
  groups.sort((a, b) => a[0]! - b[0]!);

  return {
    projectCount: n,
    edges,
    independentGroups: groups,
    hasIndependentProjects: groups.length >= 2,
  };
}

/**
 * Longest-Processing-Time-First deterministic bin packing of projects across up to `workerCount`
 * workers so every wave maximizes parallel overlap across tsconfig projects.
 */
function assignProjectsToWorkers(
  ownedFilesByProject: readonly string[][],
  independentGroups: readonly number[][],
  workerCount: number,
  maxRssBytes: number,
): number[][] {
  // When every independent group already provides enough balanced parallelism (>= workerCount
  // groups and largest group <= 60% of files), keep coupled components together to avoid opening
  // shared cross-imported source files in two workers. Otherwise use LPT bin packing so large
  // projects overlap with smaller projects in Wave 2.
  const totalFiles = ownedFilesByProject.reduce((s, f) => s + Math.max(1, f.length), 0);
  const maxGroupFiles = independentGroups.reduce(
    (mx, grp) =>
      Math.max(
        mx,
        grp.reduce((s, idx) => s + Math.max(1, ownedFilesByProject[idx]?.length ?? 0), 0),
      ),
    0,
  );
  if (
    independentGroups.length >= workerCount &&
    maxGroupFiles <= Math.ceil(totalFiles * 0.6) &&
    maxRssBytes >= MIN_PARALLEL_WORKER_RSS_BYTES * 2
  ) {
    const bins: { projects: number[]; load: number }[] = Array.from(
      { length: Math.min(workerCount, independentGroups.length) },
      () => ({ projects: [], load: 0 }),
    );
    const sortedGroups = [...independentGroups].sort((a, b) => {
      const la = a.reduce((s, idx) => s + Math.max(1, ownedFilesByProject[idx]?.length ?? 0), 0);
      const lb = b.reduce((s, idx) => s + Math.max(1, ownedFilesByProject[idx]?.length ?? 0), 0);
      return lb - la || a[0]! - b[0]!;
    });
    for (const grp of sortedGroups) {
      let best = 0;
      for (let w = 1; w < bins.length; w++) {
        if (bins[w]!.load < bins[best]!.load) best = w;
      }
      for (const idx of grp) {
        bins[best]!.projects.push(idx);
        bins[best]!.load += Math.max(1, ownedFilesByProject[idx]?.length ?? 0);
      }
    }
    return bins.map((b) => b.projects).filter((p) => p.length > 0);
  }
  const bins: { projects: number[]; load: number }[] = Array.from({ length: workerCount }, () => ({
    projects: [],
    load: 0,
  }));
  const indices = ownedFilesByProject.map((_, i) => i);
  indices.sort((a, b) => ownedFilesByProject[b]!.length - ownedFilesByProject[a]!.length || a - b);
  for (const idx of indices) {
    let best = 0;
    for (let w = 1; w < bins.length; w++) {
      if (bins[w]!.load < bins[best]!.load) best = w;
    }
    bins[best]!.projects.push(idx);
    bins[best]!.load += Math.max(1, ownedFilesByProject[idx]!.length);
  }
  return bins.map((b) => b.projects).filter((p) => p.length > 0);
}

function combinedGroupRss(pgids: readonly number[]): Promise<number> {
  if (pgids.length === 0) return Promise.resolve(0);
  const want = new Set(pgids);
  return new Promise((resolve) => {
    execFile(
      '/bin/ps',
      ['-A', '-o', 'pgid=,rss='],
      { timeout: 2_000, env: { PATH: '/usr/bin:/bin', LANG: 'C' } },
      (error, stdout) => {
        if (error) return resolve(0);
        let kb = 0;
        for (const line of stdout.split('\n')) {
          const [g, r] = line.trim().split(/\s+/);
          if (want.has(Number(g))) kb += Number(r) || 0;
        }
        resolve(kb * 1024);
      },
    );
  });
}

async function groupsGone(pgids: readonly number[], ms: number): Promise<boolean> {
  if (pgids.length === 0) return true;
  const want = new Set(pgids);
  const until = Date.now() + ms;
  for (;;) {
    const alive = await new Promise<boolean>((resolve) => {
      execFile(
        '/bin/ps',
        ['-A', '-o', 'pgid='],
        { timeout: 2_000, env: { PATH: '/usr/bin:/bin', LANG: 'C' } },
        (error, stdout) => {
          if (error) return resolve(false);
          resolve(stdout.split('\n').some((l) => want.has(Number(l.trim()))));
        },
      );
    });
    if (!alive) return true;
    if (Date.now() > until) return false;
    for (const pgid of want) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

function parallelWorkerEnv(
  workDir: string,
  limits: PreciseLimits,
  weightShare: number,
): NodeJS.ProcessEnv {
  const clampedShare = Math.max(0.2, Math.min(0.85, weightShare));
  const goMemMb = Math.max(160, Math.floor((limits.maxRssBytes * 0.42 * clampedShare) / 1_048_576));
  const perWorkerThreads = Math.max(1, Math.min(2, limits.threads));
  return {
    PATH: '/usr/bin:/bin',
    HOME: workDir,
    TMPDIR: workDir,
    LANG: 'C',
    LC_ALL: 'C',
    GOMAXPROCS: String(perWorkerThreads),
    GOGC: '30',
    GODEBUG: 'madvdontneed=1',
    GOMEMLIMIT: `${goMemMb}MiB`,
  };
}

function opaqueMask(sites: {
  covariantMutable: { path: string; line: number } | null;
  slotCallableOrBridge: { path: string; line: number } | null;
  droppedWidthCap: { path: string; line: number } | null;
  reexposedWidthCap: { path: string; line: number } | null;
}): number {
  let m = 0;
  if (sites.covariantMutable) m |= 1;
  if (sites.slotCallableOrBridge) m |= 2;
  if (sites.droppedWidthCap) m |= 4;
  if (sites.reexposedWidthCap) m |= 8;
  return m;
}

function emptyVfsStats(): VfsStats {
  return { reads: 0, readBytes: 0, libReads: 0, refused: 0, refusedSample: [], overBudget: false };
}

function addVfsStats(dst: VfsStats, src: VfsStats): void {
  dst.reads += src.reads;
  dst.readBytes += src.readBytes;
  dst.libReads += src.libReads;
  dst.refused += src.refused;
  dst.overBudget ||= src.overBudget;
  for (const s of src.refusedSample) {
    if (dst.refusedSample.length < 20 && !dst.refusedSample.includes(s)) {
      dst.refusedSample.push(s);
    }
  }
}

function writePrivateJson(filePath: string, data: unknown): void {
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeSync(fd, JSON.stringify(data));
  } finally {
    closeSync(fd);
  }
}

const MAX_IPC_BIN_BYTES = 256 * 1024 * 1024;

function writePrivateBinary(filePath: string, data: unknown): void {
  const buf = serialize(data);
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeSync(fd, buf);
  } finally {
    closeSync(fd);
  }
}

function readPrivateBinary<T>(filePath: string, maxBytes = MAX_IPC_BIN_BYTES): T {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new Error('invalid ipc path');
  }
  const lst = lstatSync(filePath);
  if (
    lst.isSymbolicLink() ||
    !lst.isFile() ||
    (lst.mode & 0o077) !== 0 ||
    lst.size <= 0 ||
    lst.size > maxBytes
  ) {
    throw new Error('unsafe ipc file');
  }
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(filePath, flags);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || (fst.mode & 0o077) !== 0 || fst.size <= 0 || fst.size > maxBytes) {
      throw new Error('unsafe ipc fd');
    }
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== fst.size) throw new Error('truncated ipc file');
    return deserialize(buf) as T;
  } finally {
    closeSync(fd);
  }
}

function selectPriorityProjects(
  plan: ProjectPlan,
  independence: ProjectIndependenceReport,
  ownedFilesByProject: readonly string[][],
  hintPaths: readonly string[] | undefined,
): number[] {
  if (!hintPaths || hintPaths.length === 0 || plan.projects.length < 2) return [];
  const { hintedIndices } = prioritizeProjects(plan, hintPaths);
  if (hintedIndices.length === 0) return [];

  const primary = hintedIndices[0]!;
  const component = independence.independentGroups.find((g) => g.includes(primary));
  let chosen: number[];
  if (component && component.length > 0 && component.length < plan.projects.length) {
    chosen = [...component].sort((a, b) => a - b);
  } else {
    chosen = [primary];
  }
  const hasOwned = chosen.some((idx) => (ownedFilesByProject[idx]?.length ?? 0) > 0);
  if (!hasOwned || chosen.length >= plan.projects.length) return [];
  return chosen;
}

function assignRemainingProjectsToWorkers(
  remainingProjects: readonly number[],
  ownedFilesByProject: readonly string[][],
  workerSlots: number,
): number[][] {
  const slots = Math.max(1, Math.min(workerSlots, remainingProjects.length));
  const bins: { projects: number[]; load: number }[] = Array.from({ length: slots }, () => ({
    projects: [],
    load: 0,
  }));
  const sorted = [...remainingProjects].sort(
    (a, b) =>
      (ownedFilesByProject[b]?.length ?? 0) - (ownedFilesByProject[a]?.length ?? 0) || a - b,
  );
  for (const idx of sorted) {
    let best = 0;
    for (let w = 1; w < bins.length; w++) {
      if (bins[w]!.load < bins[best]!.load) best = w;
    }
    bins[best]!.projects.push(idx);
    bins[best]!.load += Math.max(1, ownedFilesByProject[idx]?.length ?? 0);
  }
  return bins.map((b) => b.projects).filter((p) => p.length > 0);
}

function mergeStage1Projects(
  coordState: ReturnType<typeof createExtractState>,
  projectIndices: readonly number[],
  stage1ByProject: ReadonlyMap<number, Stage1ProjectOutput>,
): boolean {
  let stage1HitCap = false;
  for (const pIdx of projectIndices) {
    const p = stage1ByProject.get(pIdx);
    if (!p) continue;
    if (p.partial) stage1HitCap = true;
    const idOffset = coordState.decls.length;
    coordState.parseFailures += p.parseFailures;
    for (const a of p.analysed) coordState.analysed.push(a);
    for (const [canon, filePath] of p.fileByCanon) coordState.fileByCanon.set(canon, filePath);
    for (const d of p.decls) {
      coordState.decls.push({
        ...d,
        id: d.id + idOffset,
        container: d.container === null ? null : d.container + idOffset,
      });
    }
    for (const [k, localId] of p.declKeyPairs) {
      coordState.declByKey.set(k, localId + idOffset);
    }
    for (const a of p.aliasNames) coordState.pushAliasName(a.target + idOffset, a.name);
    for (const id of p.decorated) coordState.decorated.add(id + idOffset);
    for (const id of p.externalBases) coordState.externalBases.add(id + idOffset);
    for (const id of p.potentiallyGenericDeclIds)
      coordState.potentiallyGenericDeclIds.add(id + idOffset);
    for (const id of p.scriptOpenedTargets) coordState.scriptOpenedTargets.add(id + idOffset);

    coordState.repoHasStarOrNsImport ||= p.flags.repoHasStarOrNsImport;
    coordState.hasComputedExplicitThisAccessor ||= p.flags.hasComputedExplicitThisAccessor;
    coordState.repoHasExplicitThisCallable ||= p.flags.repoHasExplicitThisCallable;
    coordState.repoDeclaresCustomCallApplyBind ||= p.flags.repoDeclaresCustomCallApplyBind;
    coordState.repoHasConstrainedTypeParams ||= p.flags.repoHasConstrainedTypeParams;
    coordState.repoHasSetAccessor ||= p.flags.repoHasSetAccessor;
    coordState.repoHasGenericSetAccessor ||= p.flags.repoHasGenericSetAccessor;
    coordState.snapshotHasConstrainedDefaultDts ||= p.flags.snapshotHasConstrainedDefaultDts;

    for (const v of p.callableNames) coordState.callableNames.add(v);
    for (const [k, v] of p.aliases) coordState.aliases.set(k, v);
    for (const v of p.moduleNames) coordState.moduleNames.add(v);
    for (const v of p.namespaceExports) coordState.namespaceExports.add(v);
    for (const s of p.importSpecs) coordState.importSpecs.push(s);
    for (const u of p.unresolvedImports) coordState.pushUnresolvedImport(u.path, u.line, u.spec);
    for (const [k, v] of p.headerStarReexports) coordState.headerStarReexports.set(k, v);
    for (const [k, v] of p.headerNsExports) coordState.headerNsExports.set(k, v);
    for (const [k, v] of p.headerNamedReexports) coordState.headerNamedReexports.set(k, v);
    for (const [k, v] of p.reexports) coordState.reexports.set(k, new Set(v));
    for (const e of p.escapes) coordState.escapes.push(e);
    for (const [k, v] of p.fileDepsOut) {
      for (const t of v) coordState.recordFileDep(k, t);
    }
    for (const [k, v] of p.fileHasModuleSyntax) coordState.fileHasModuleSyntax.set(k, v);
    for (const [k, v] of p.fileHasAmbientDecl) coordState.fileHasAmbientDecl.set(k, v);
    for (const [k, v] of p.fileDeclaredNames) coordState.fileDeclaredNames.set(k, new Set(v));

    for (const v of p.nonPredSigKeys) coordState.nonPredSigKeys.add(v);
    for (const v of p.tsBodySigDeclKeys) coordState.tsBodySigDeclKeys.add(v);
    for (const v of p.enclosingGenericContainerKeys)
      coordState.enclosingGenericContainerKeys.add(v);
    for (const v of p.primOnlySigKeys) coordState.primOnlySigKeys.add(v);
    for (const v of p.primOnlyParamsSigKeys) coordState.primOnlyParamsSigKeys.add(v);
    for (const v of p.nonCallContainerKeys) coordState.nonCallContainerKeys.add(v);
    for (const v of p.nonCtorContainerKeys) coordState.nonCtorContainerKeys.add(v);
    for (const v of p.nonStdlibNsContainerKeys) coordState.nonStdlibNsContainerKeys.add(v);
    for (const v of p.definitePredDeclKeys) coordState.definitePredDeclKeys.add(v);
    for (const v of p.predFreeDeclKeys) coordState.predFreeDeclKeys.add(v);
    for (const v of p.expandoFnCandidateNames) coordState.expandoFnCandidateNames.add(v);
    for (const v of p.mutatedContainerVarNames) coordState.mutatedContainerVarNames.add(v);
    for (const v of p.reassignedIdentNames) coordState.reassignedIdentNames.add(v);
    for (const v of p.unaliasedConstDeclKeys) coordState.unaliasedConstDeclKeys.add(v);
    for (const v of p.constUnannotatedVarDeclKeys) coordState.constUnannotatedVarDeclKeys.add(v);
    for (const v of p.freshLiteralConstVarDeclKeys) coordState.freshLiteralConstVarDeclKeys.add(v);
    for (const v of p.globalImportedExportNames) coordState.globalImportedExportNames.add(v);
    for (const v of p.readonlyPropDeclKeys) coordState.readonlyPropDeclKeys.add(v);
    for (const v of p.explicitThisAccessorNames) coordState.explicitThisAccessorNames.add(v);
    for (const [k, v] of p.externalNpmImportDeclSpecs)
      coordState.externalNpmImportDeclSpecs.set(k, v);
    for (const [k, v] of p.unresolvedExternalImportByFileAndLocal)
      coordState.unresolvedExternalImportByFileAndLocal.set(k, v);
    for (const v of p.nonImportDeclaredNamesByFile) coordState.nonImportDeclaredNamesByFile.add(v);
    for (const v of p.ambientModuleSpecs) coordState.ambientModuleSpecs.add(v);
    for (const v of p.repoMergedInterfaceNames) coordState.repoMergedInterfaceNames.add(v);
    for (const v of p.repoInterfaceDeclNames) coordState.repoInterfaceDeclNames.add(v);
    for (const v of p.repoMergedFunctionNames) coordState.repoMergedFunctionNames.add(v);
    for (const d of p.repoClassDescriptors) {
      coordState.repoClassDescriptors.push({ ...d, memberNames: new Set(d.memberNames) });
    }
    for (const d of p.repoRiskObjLitDescriptors) {
      coordState.repoRiskObjLitDescriptors.push({ ...d, memberNames: new Set(d.memberNames) });
    }
  }
  return stage1HitCap;
}

function serializeMergedStage1Payload(
  coordState: ReturnType<typeof createExtractState>,
): MergedStage1Payload {
  return {
    analysed: coordState.analysed,
    parseFailures: coordState.parseFailures,
    fileByCanon: [...coordState.fileByCanon.entries()],
    decls: coordState.decls,
    declKeyPairs: [...coordState.declByKey.entries()],
    aliasNames: coordState.aliasNames,
    decorated: [...coordState.decorated],
    externalBases: [...coordState.externalBases],
    potentiallyGenericDeclIds: [...coordState.potentiallyGenericDeclIds],
    scriptOpenedTargets: [...coordState.scriptOpenedTargets],
    flags: {
      repoHasStarOrNsImport: coordState.repoHasStarOrNsImport,
      hasComputedExplicitThisAccessor: coordState.hasComputedExplicitThisAccessor,
      repoHasExplicitThisCallable: coordState.repoHasExplicitThisCallable,
      repoDeclaresCustomCallApplyBind: coordState.repoDeclaresCustomCallApplyBind,
      repoHasConstrainedTypeParams: coordState.repoHasConstrainedTypeParams,
      repoHasSetAccessor: coordState.repoHasSetAccessor,
      repoHasGenericSetAccessor: coordState.repoHasGenericSetAccessor,
      snapshotHasConstrainedDefaultDts: coordState.snapshotHasConstrainedDefaultDts,
    },
    callableNames: [...coordState.callableNames],
    aliases: [...coordState.aliases.entries()],
    moduleNames: [...coordState.moduleNames],
    namespaceExports: [...coordState.namespaceExports],
    importSpecs: coordState.importSpecs,
    unresolvedImports: coordState.unresolvedImports,
    headerStarReexports: [...coordState.headerStarReexports.entries()],
    headerNsExports: [...coordState.headerNsExports.entries()],
    headerNamedReexports: [...coordState.headerNamedReexports.entries()],
    reexports: [...coordState.reexports.entries()].map(([k, s]) => [k, [...s]]),
    escapes: coordState.escapes,
    scriptWholeSet: [...coordState.scriptWholeSet],
    scriptReachedExports: [...coordState.scriptReachedExports.entries()].map(([k, s]) => [
      k,
      [...s],
    ]),
    nonPredSigKeys: [...coordState.nonPredSigKeys],
    tsBodySigDeclKeys: [...coordState.tsBodySigDeclKeys],
    enclosingGenericContainerKeys: [...coordState.enclosingGenericContainerKeys],
    primOnlySigKeys: [...coordState.primOnlySigKeys],
    primOnlyParamsSigKeys: [...coordState.primOnlyParamsSigKeys],
    nonCallContainerKeys: [...coordState.nonCallContainerKeys],
    nonCtorContainerKeys: [...coordState.nonCtorContainerKeys],
    nonStdlibNsContainerKeys: [...coordState.nonStdlibNsContainerKeys],
    definitePredDeclKeys: [...coordState.definitePredDeclKeys],
    predFreeDeclKeys: [...coordState.predFreeDeclKeys],
    expandoFnCandidateNames: [...coordState.expandoFnCandidateNames],
    mutatedContainerVarNames: [...coordState.mutatedContainerVarNames],
    reassignedIdentNames: [...coordState.reassignedIdentNames],
    unaliasedConstDeclKeys: [...coordState.unaliasedConstDeclKeys],
    constUnannotatedVarDeclKeys: [...coordState.constUnannotatedVarDeclKeys],
    freshLiteralConstVarDeclKeys: [...coordState.freshLiteralConstVarDeclKeys],
    globalImportedExportNames: [...coordState.globalImportedExportNames],
    readonlyPropDeclKeys: [...coordState.readonlyPropDeclKeys],
    explicitThisAccessorNames: [...coordState.explicitThisAccessorNames],
    externalNpmImportDeclSpecs: [...coordState.externalNpmImportDeclSpecs.entries()],
    unresolvedExternalImportByFileAndLocal: [
      ...coordState.unresolvedExternalImportByFileAndLocal.entries(),
    ],
    nonImportDeclaredNamesByFile: [...coordState.nonImportDeclaredNamesByFile],
    ambientModuleSpecs: [...coordState.ambientModuleSpecs],
    repoMergedInterfaceNames: [...coordState.repoMergedInterfaceNames],
    repoInterfaceDeclNames: [...coordState.repoInterfaceDeclNames],
    repoMergedFunctionNames: [...coordState.repoMergedFunctionNames],
    repoClassDescriptors: coordState.repoClassDescriptors.map((d) => ({
      ...d,
      memberNames: [...d.memberNames],
    })),
    repoRiskObjLitDescriptors: coordState.repoRiskObjLitDescriptors.map((d) => ({
      ...d,
      memberNames: [...d.memberNames],
    })),
  };
}

function mergeStage23Projects(
  coordState: ReturnType<typeof createExtractState>,
  projectIndices: readonly number[],
  stage23ByProject: ReadonlyMap<number, Stage23ProjectOutput>,
): void {
  for (const pIdx of projectIndices) {
    const out = stage23ByProject.get(pIdx);
    if (!out) continue;
    coordState.stringCode += out.stringCodeDelta;
    coordState.computedAny += out.computedAnyDelta;
    coordState.contexts += out.contextsDelta;
    coordState.typeErrors += out.typeErrorsDelta;
    for (const g of out.globalStringCodeDelta) coordState.globalStringCode.push(g);
    if (!coordState.projectCovariantMutableOpaqueSite && out.projectCovariantMutableOpaqueSite) {
      coordState.projectCovariantMutableOpaqueSite = out.projectCovariantMutableOpaqueSite;
    }
    if (
      !coordState.projectOpaqueSlotCallableOrBridgeSite &&
      out.projectOpaqueSlotCallableOrBridgeSite
    ) {
      coordState.projectOpaqueSlotCallableOrBridgeSite = out.projectOpaqueSlotCallableOrBridgeSite;
    }
    if (!coordState.projectDroppedWidthCapSite && out.projectDroppedWidthCapSite) {
      coordState.projectDroppedWidthCapSite = out.projectDroppedWidthCapSite;
    }
    if (!coordState.projectReexposedWidthCapSite && out.projectReexposedWidthCapSite) {
      coordState.projectReexposedWidthCapSite = out.projectReexposedWidthCapSite;
    }
    for (const c of out.calls) coordState.calls.push(c);
    for (const v of out.valueRefs) coordState.valueRefs.push(v);
    for (const nu of out.nameUses) coordState.nameUses.push(nu);
    for (const mr of out.memberReads) coordState.memberReads.push(mr);
    for (const al of out.aliasNames) coordState.pushAliasName(al.target, al.name);
    for (const id of out.scriptOpenedTargets) coordState.scriptOpenedTargets.add(id);
    for (const me of out.moduleEscapes) coordState.moduleEscapes.push(me);
    for (const to of out.typeOpens) coordState.typeOpens.push(to);
    for (const id of out.decorated) coordState.decorated.add(id);
    for (const [owner, bList] of out.bases) {
      const set = coordState.bases.get(owner) ?? new Set<number>();
      for (const b of bList) set.add(b);
      coordState.bases.set(owner, set);
    }
    for (const id of out.externalBases) coordState.externalBases.add(id);
    for (const ui of out.unresolvedImports)
      coordState.pushUnresolvedImport(ui.path, ui.line, ui.spec);
    for (const [k, v] of out.reexports) {
      const set = coordState.reexports.get(k) ?? new Set<string>();
      for (const t of v) set.add(t);
      coordState.reexports.set(k, set);
    }
    for (const esc of out.escapes) coordState.escapes.push(esc);
  }
}

export async function extractPreciseParallel(
  snapshot: SnapshotDirs,
  limits: Partial<PreciseLimits> = {},
  hooks: ParallelPreciseHooks = {},
): Promise<ParallelPreciseBuild> {
  const lim: PreciseLimits = { ...DEFAULT_PRECISE_LIMITS, ...limits };
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);

  let open: ReturnType<typeof openSnapshot>;
  try {
    open = openSnapshot(snapshot.dir);
  } catch {
    return {
      facts: null,
      failure: 'failed',
      ms: elapsed(),
      peakRssBytes: 0,
      parallel: false,
      workersUsed: 0,
      projectCount: 0,
      independentGroups: [],
      fallbackReason: 'snapshot-open-failed',
    };
  }
  if (open.commit !== snapshot.commit) {
    return {
      facts: null,
      failure: 'failed',
      ms: elapsed(),
      peakRssBytes: 0,
      parallel: false,
      workersUsed: 0,
      projectCount: 0,
      independentGroups: [],
      fallbackReason: 'commit-mismatch',
    };
  }

  const plan = planProjects(open, { maxFiles: lim.maxFiles });
  const independence = analyzeProjectIndependence(open, plan);
  const ownedFilesByProject = partitionOwnedFilesByProject(plan);
  const fileCounts = ownedFilesByProject.map((f) => f.length);
  const nonEmptyProjects = fileCounts.filter((n) => n > 0).length;
  const workerCount = computeParallelWorkerCount(
    nonEmptyProjects,
    lim.maxRssBytes,
    hooks.maxWorkers,
    fileCounts,
  );

  const runFallback = async (reason: string): Promise<ParallelPreciseBuild> => {
    if (!hooks.serialFallback) {
      return {
        facts: null,
        failure: 'failed',
        ms: elapsed(),
        peakRssBytes: 0,
        parallel: false,
        workersUsed: 0,
        projectCount: plan.projects.length,
        independentGroups: independence.independentGroups,
        fallbackReason: reason,
      };
    }
    const serial = await hooks.serialFallback(snapshot, limits, hooks);
    return {
      ...serial,
      parallel: false,
      workersUsed: 1,
      projectCount: plan.projects.length,
      independentGroups: independence.independentGroups,
      fallbackReason: reason,
    };
  };

  const priorityProjects = selectPriorityProjects(
    plan,
    independence,
    ownedFilesByProject,
    hooks.hintPaths,
  );
  const demandDriven =
    priorityProjects.length > 0 &&
    priorityProjects.length < plan.projects.length &&
    typeof hooks.onPartialFacts === 'function';
  const prioritySet = new Set(priorityProjects);
  const remainingProjects = Array.from({ length: plan.projects.length }, (_, i) => i).filter(
    (i) => !prioritySet.has(i),
  );

  if (plan.projects.length < 2 || (!demandDriven && workerCount < 2)) {
    return runFallback(plan.projects.length < 2 ? 'single-project' : 'rss-or-worker-cap');
  }

  let assignments: number[][];
  if (demandDriven) {
    if (workerCount >= 2) {
      const restBins = assignRemainingProjectsToWorkers(
        remainingProjects,
        ownedFilesByProject,
        workerCount - 1,
      );
      assignments = [[...priorityProjects], ...restBins];
    } else {
      // Single-worker RSS ceiling (e.g. a monorepo with one large project at 1.5 GB): run priority
      // projects first on the sole worker to emit partial facts immediately, then finish the rest.
      assignments = [[...priorityProjects, ...remainingProjects]];
    }
  } else {
    assignments = assignProjectsToWorkers(
      ownedFilesByProject,
      independence.independentGroups,
      workerCount,
      lim.maxRssBytes,
    );
    if (assignments.length < 2) {
      return runFallback('single-worker-assignment');
    }
  }

  // If project 0 is a small prefix project (<= 35% of files in a 3+ project repo), place it last
  // in its worker's Stage 1 list so it stays open for an immediate prefix-lead Stage 2/3 pass.
  const totalOwnedFiles = ownedFilesByProject.reduce((s, f) => s + f.length, 0);
  const leadProject0 =
    !demandDriven &&
    plan.projects.length >= 3 &&
    (ownedFilesByProject[0]?.length ?? 0) > 0 &&
    (ownedFilesByProject[0]?.length ?? 0) <= Math.floor(totalOwnedFiles * 0.35);
  if (leadProject0) {
    for (const bin of assignments) {
      const idx0 = bin.indexOf(0);
      if (idx0 >= 0 && idx0 < bin.length - 1) {
        bin.splice(idx0, 1);
        bin.push(0);
      }
    }
  }

  let partialEmittedMs: number | undefined;

  const rootWorkDir = join(snapshot.dir, `precise-par-${randomBytes(6).toString('hex')}`);
  mkdirSync(rootWorkDir, { mode: 0o700 });
  const outFile = hooks.outFile ?? join(rootWorkDir, 'facts.json');

  const workers: ActiveWorker[] = [];
  const projectToWorker = new Map<number, ActiveWorker>();
  let peakRssBytes = 0;
  let abortedVerdict: PreciseFailure | null = null;
  let watching = true;
  let onPrefixHint: ((seed: Stage3Seed) => void) | null = null;

  const killAllWorkers = (why: PreciseFailure): void => {
    if (abortedVerdict === null) abortedVerdict = why;
    watching = false;
    for (const w of workers) {
      const pid = w.child.pid;
      if (pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      try {
        w.child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      for (const [, p] of w.pending) p.reject(new Error(why));
      w.pending.clear();
    }
  };

  const sendWorker = (w: ActiveWorker, payload: Record<string, unknown>): Promise<void> => {
    return new Promise((resolve, reject) => {
      if (abortedVerdict !== null) {
        reject(new Error(abortedVerdict));
        return;
      }
      if (!w.child.stdin || w.child.killed || w.child.exitCode !== null) {
        reject(new Error('worker exited'));
        return;
      }
      const id = w.nextReqId++;
      w.pending.set(id, { resolve, reject });
      try {
        w.child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
      } catch (err) {
        w.pending.delete(id);
        reject(err instanceof Error ? err : new Error('worker write failed'));
      }
    });
  };

  const timer = setTimeout(() => killAllWorkers('timeout'), lim.timeoutMs);
  const pgids: number[] = [];
  const over = endsWithUs(rootWorkDir, pgids);

  try {
    const binLoads = assignments.map((bin) =>
      bin.reduce((s, idx) => s + Math.max(1, ownedFilesByProject[idx]?.length ?? 0), 0),
    );
    const totalBinLoad = Math.max(
      1,
      binLoads.reduce((a, b) => a + b, 0),
    );
    const childLimits = JSON.stringify({
      maxFiles: lim.maxFiles,
      maxDecls: lim.maxDecls,
      maxSites: lim.maxSites,
      maxReadBytes: lim.maxReadBytes,
      maxTypes: lim.maxTypes,
    });

    for (let wi = 0; wi < assignments.length; wi++) {
      const share = binLoads[wi]! / totalBinLoad;
      const heapMb = Math.max(
        192,
        Math.floor((lim.maxRssBytes * 0.24 * Math.max(0.25, Math.min(0.8, share))) / 1_048_576),
      );
      const wDir = join(rootWorkDir, `w${wi}`);
      mkdirSync(wDir, { mode: 0o700 });
      const child = spawn(
        process.execPath,
        nodeExecArgsForScript(PARALLEL_WORKER, [
          '--expose-gc',
          `--max-old-space-size=${heapMb}`,
          PARALLEL_WORKER,
          snapshot.dir,
          snapshot.commit,
          childLimits,
        ]),
        {
          cwd: wDir,
          env: parallelWorkerEnv(wDir, lim, share),
          stdio: ['pipe', 'pipe', 'ignore'],
          detached: true,
        },
      );
      if (child.pid) {
        pgids.push(child.pid);
        hooks.onSpawn?.(child.pid);
      }
      const w: ActiveWorker = {
        id: wi,
        child,
        workDir: wDir,
        nextReqId: 1,
        assignedProjects: assignments[wi]!,
        lastOpenProject: assignments[wi]![assignments[wi]!.length - 1] ?? null,
        pending: new Map(),
      };
      for (const pIdx of w.assignedProjects) projectToWorker.set(pIdx, w);

      const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const msg = JSON.parse(trimmed) as
            | { id: number; ok: boolean; error?: string }
            | { event: 'prefix-hint'; seed: Stage3Seed };
          if ('event' in msg && msg.event === 'prefix-hint') {
            onPrefixHint?.(msg.seed);
            return;
          }
          if ('id' in msg) {
            const h = w.pending.get(msg.id);
            if (h) {
              w.pending.delete(msg.id);
              if (msg.ok) h.resolve();
              else h.reject(new Error(msg.error ?? 'worker failed'));
            }
          }
        } catch {
          killAllWorkers('failed');
        }
      });
      const onExit = (): void => {
        for (const [, p] of w.pending) p.reject(new Error(abortedVerdict ?? 'worker exited'));
        w.pending.clear();
      };
      child.once('error', onExit);
      child.once('close', onExit);
      workers.push(w);
    }

    // Combined RSS monitor across all active worker process groups.
    const watchRss = async (): Promise<void> => {
      while (watching) {
        const rss = await combinedGroupRss(pgids);
        if (rss > peakRssBytes) peakRssBytes = rss;
        if (rss > lim.maxRssBytes) {
          killAllWorkers('memory');
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    void watchRss();

    const extra = new Map(plan.projects.map((p) => [p.config, p.text]));

    const emitPriorityPartial = async (w0: ActiveWorker, prioStage1File: string): Promise<void> => {
      if (!hooks.onPartialFacts || abortedVerdict !== null) return;
      const prioParsed1 = readPrivateBinary<Stage1FilePayload>(prioStage1File);
      const prioStage1Map = new Map<number, Stage1ProjectOutput>();
      for (const proj of prioParsed1.projects) prioStage1Map.set(proj.projectIndex, proj);

      const partialCoordVfs = snapshotFs(open, {
        extra,
        libDir: null,
        maxReadBytes: lim.maxReadBytes,
      });
      const partialCoordState = createExtractState(open, plan, partialCoordVfs, {
        commit: snapshot.commit,
        libDir: null,
        maxFiles: lim.maxFiles,
        maxDecls: lim.maxDecls,
        maxSites: lim.maxSites,
        maxReadBytes: lim.maxReadBytes,
        maxTypes: lim.maxTypes,
      });
      const prioHitCap = mergeStage1Projects(partialCoordState, priorityProjects, prioStage1Map);
      if (
        prioHitCap ||
        partialCoordState.partial ||
        partialCoordState.decls.length >= partialCoordState.maxDecls
      ) {
        return;
      }
      for (const s of partialCoordState.importSpecs) {
        if (partialCoordState.namespaceExports.has(s.imported))
          partialCoordState.moduleNames.add(s.local);
      }
      closeScriptBarrels(partialCoordState);

      const partialHeaderFile = join(rootWorkDir, 'partial-stage1.bin');
      writePrivateBinary(partialHeaderFile, serializeMergedStage1Payload(partialCoordState));
      const prioAnalysedSet = new Set(partialCoordState.analysed.map((a) => a.path));
      const partial23File = join(w0.workDir, 'stage23-partial.bin');
      await sendWorker(w0, {
        op: 'stage23',
        headerFile: partialHeaderFile,
        projects: priorityProjects.map((index) => ({
          index,
          files: (ownedFilesByProject[index] ?? []).filter((f) => prioAnalysedSet.has(f)),
        })),
        outFile: partial23File,
      });
      if (abortedVerdict !== null) return;

      const parsedPartial23 = readPrivateBinary<Stage23FilePayload>(partial23File);
      const prioStage23Map = new Map<number, Stage23ProjectOutput>();
      for (const proj of parsedPartial23.projects) prioStage23Map.set(proj.projectIndex, proj);
      mergeStage23Projects(partialCoordState, priorityProjects, prioStage23Map);
      const partialFacts = finalizePreciseFacts(partialCoordState);
      const remainingFileCount = remainingProjects.reduce(
        (s, idx) => s + (ownedFilesByProject[idx]?.length ?? 0),
        0,
      );
      // Hard soundness invariant: partial multi-project indexes MUST always report partial=true and
      // leftOut > 0 so PreciseIndex.buildComplete is strictly false and callers() never claims complete:true.
      partialFacts.stats.partial = true;
      partialFacts.stats.leftOut = Math.max(1, plan.leftOut + remainingFileCount);
      partialFacts.stats.vfs = parsedPartial23.vfs;
      partialEmittedMs = elapsed();
      try {
        hooks.onPartialFacts(partialFacts, {
          completedProjects: [...priorityProjects],
          totalProjects: plan.projects.length,
          ms: partialEmittedMs,
        });
      } catch {
        // Never allow an observer callback error to abort the complete build.
      }
    };

    // Phase 1: Stage 1 header walk across workers (demand-driven priority lane first when hinted).
    const stage1ByProject = new Map<number, Stage1ProjectOutput>();
    const workerVfs = new Map<number, VfsStats>();

    if (demandDriven && workers.length === 1) {
      const w0 = workers[0]!;
      const prioStage1File = join(w0.workDir, 'stage1-prio.bin');
      const restStage1File = join(w0.workDir, 'stage1-rest.bin');
      await sendWorker(w0, {
        op: 'stage1',
        projects: priorityProjects.map((index) => ({
          index,
          files: ownedFilesByProject[index] ?? [],
        })),
        outFile: prioStage1File,
      });
      if (abortedVerdict !== null) throw new Error(abortedVerdict);
      await emitPriorityPartial(w0, prioStage1File);
      if (abortedVerdict !== null) throw new Error(abortedVerdict);
      await sendWorker(w0, {
        op: 'stage1',
        projects: remainingProjects.map((index) => ({
          index,
          files: ownedFilesByProject[index] ?? [],
        })),
        outFile: restStage1File,
      });
      if (abortedVerdict !== null) throw new Error(abortedVerdict);
      w0.lastOpenProject = remainingProjects[remainingProjects.length - 1] ?? w0.lastOpenProject;

      for (const file of [prioStage1File, restStage1File]) {
        const parsed = readPrivateBinary<Stage1FilePayload>(file);
        workerVfs.set(w0.id, parsed.vfs);
        for (const proj of parsed.projects) stage1ByProject.set(proj.projectIndex, proj);
      }
    } else if (demandDriven && workers.length >= 2) {
      const stage1OutFiles = workers.map((w) => join(w.workDir, 'stage1.bin'));
      const stage1Promises = workers.map((w, wi) =>
        sendWorker(w, {
          op: 'stage1',
          projects: w.assignedProjects.map((index) => ({
            index,
            files: ownedFilesByProject[index] ?? [],
          })),
          outFile: stage1OutFiles[wi]!,
        }),
      );
      const priorityPipeline = stage1Promises[0]!.then(async () => {
        if (abortedVerdict !== null) return;
        await emitPriorityPartial(workers[0]!, stage1OutFiles[0]!);
      });
      await Promise.all([priorityPipeline, ...stage1Promises.slice(1)]);
      if (abortedVerdict !== null) throw new Error(abortedVerdict);
      for (let wi = 0; wi < stage1OutFiles.length; wi++) {
        const parsed = readPrivateBinary<Stage1FilePayload>(stage1OutFiles[wi]!);
        workerVfs.set(wi, parsed.vfs);
        for (const proj of parsed.projects) stage1ByProject.set(proj.projectIndex, proj);
      }
    } else {
      const stage1OutFiles = workers.map((w) => join(w.workDir, 'stage1.bin'));
      await Promise.all(
        workers.map((w, wi) =>
          sendWorker(w, {
            op: 'stage1',
            projects: w.assignedProjects.map((index) => ({
              index,
              files: ownedFilesByProject[index] ?? [],
            })),
            outFile: stage1OutFiles[wi]!,
          }),
        ),
      );
      if (abortedVerdict !== null) {
        throw new Error(abortedVerdict);
      }
      for (let wi = 0; wi < stage1OutFiles.length; wi++) {
        const parsed = readPrivateBinary<Stage1FilePayload>(stage1OutFiles[wi]!);
        workerVfs.set(wi, parsed.vfs);
        for (const proj of parsed.projects) stage1ByProject.set(proj.projectIndex, proj);
      }
    }

    const coordVfs = snapshotFs(open, { extra, libDir: null, maxReadBytes: lim.maxReadBytes });
    const coordState = createExtractState(open, plan, coordVfs, {
      commit: snapshot.commit,
      libDir: null,
      maxFiles: lim.maxFiles,
      maxDecls: lim.maxDecls,
      maxSites: lim.maxSites,
      maxReadBytes: lim.maxReadBytes,
      maxTypes: lim.maxTypes,
    });
    coordState.lap('plan');

    // Merge Stage 1 outputs in strict canonical `plan.projects` order (0 .. N-1).
    const allProjectIndices = Array.from({ length: plan.projects.length }, (_, i) => i);
    const stage1HitCap = mergeStage1Projects(coordState, allProjectIndices, stage1ByProject);

    if (stage1HitCap || coordState.partial || coordState.decls.length >= coordState.maxDecls) {
      watching = false;
      clearTimeout(timer);
      killAllWorkers('failed');
      await groupsGone(pgids, 5_000);
      if (hooks.serialFallback) {
        return runFallback('stage1-cap-reached');
      }
      return {
        facts: null,
        failure: 'failed',
        ms: elapsed(),
        peakRssBytes,
        parallel: false,
        workersUsed: workers.length,
        projectCount: plan.projects.length,
        independentGroups: independence.independentGroups,
        fallbackReason: 'stage1-cap-reached',
      };
    }

    for (const s of coordState.importSpecs) {
      if (coordState.namespaceExports.has(s.imported)) coordState.moduleNames.add(s.local);
    }
    closeScriptBarrels(coordState);
    coordState.lap('walk');

    // Serialize merged Stage 1 global header state once for all workers using compact V8 binary encoding.
    const mergedHeaderFile = join(rootWorkDir, 'merged-stage1.bin');
    const mergedPayload = serializeMergedStage1Payload(coordState);
    writePrivateBinary(mergedHeaderFile, mergedPayload);

    // Phase 2: Parallel Stage 2 + 3 across workers.
    // When project 0 is a small prefix project, start project 0 on its worker and pipeline all
    // other workers the instant project 0 emits a monotonic `prefix-hint` (or finishes), overlapping
    // nearly 100% of project 0 with the heaviest project while avoiding wasted unseeded checks.
    const analysedSet = new Set(coordState.analysed.map((a) => a.path));
    const stage23ByProject = new Map<number, Stage23ProjectOutput>();
    const closedWorkers = new Set<number>();
    const closeWorkerNow = async (w: ActiveWorker): Promise<void> => {
      if (closedWorkers.has(w.id)) return;
      closedWorkers.add(w.id);
      await sendWorker(w, { op: 'close' }).catch(() => {});
      if (w.child.pid) {
        try {
          process.kill(-w.child.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
    };

    const completedJobFiles: { workerId: number; outFile: string }[] = [];
    const launchWorkerJob = async (
      w: ActiveWorker,
      projects: number[],
      seed?: Stage3Seed,
    ): Promise<void> => {
      if (projects.length === 0) {
        await closeWorkerNow(w);
        return;
      }
      const ordered = [...projects];
      if (w.lastOpenProject !== null && ordered.length > 1) {
        const idx = ordered.indexOf(w.lastOpenProject);
        if (idx > 0) {
          ordered.splice(idx, 1);
          ordered.unshift(w.lastOpenProject);
        }
      }
      const outFile = join(w.workDir, `stage23-${w.nextReqId}.bin`);
      await sendWorker(w, {
        op: 'stage23',
        headerFile: mergedHeaderFile,
        projects: ordered.map((index) => ({
          index,
          files: (ownedFilesByProject[index] ?? []).filter((f) => analysedSet.has(f)),
          ...(seed ? { seed } : {}),
        })),
        outFile,
      });
      completedJobFiles.push({ workerId: w.id, outFile });
      await closeWorkerNow(w);
    };

    if (leadProject0) {
      const w0 = projectToWorker.get(0);
      if (w0) {
        let otherWorkersStarted = false;
        let otherWorkersPromise: Promise<void[]> | null = null;
        const startOtherWorkers = (seed?: Stage3Seed): void => {
          if (otherWorkersStarted) return;
          otherWorkersStarted = true;
          const others = workers.filter((w) => w.id !== w0.id);
          otherWorkersPromise = Promise.all(
            others.map((w) => launchWorkerJob(w, w.assignedProjects, seed)),
          );
        };

        onPrefixHint = (hintSeed) => {
          startOtherWorkers(hintSeed);
        };

        const p0OutFile = join(w0.workDir, 'stage23-lead0.bin');
        await sendWorker(w0, {
          op: 'stage23',
          headerFile: mergedHeaderFile,
          projects: [
            {
              index: 0,
              files: (ownedFilesByProject[0] ?? []).filter((f) => analysedSet.has(f)),
              emitPrefixHint: true,
            },
          ],
          outFile: p0OutFile,
        });
        onPrefixHint = null;
        if (abortedVerdict !== null) throw new Error(abortedVerdict);

        const parsed0 = readPrivateBinary<Stage23FilePayload>(p0OutFile);
        workerVfs.set(w0.id, parsed0.vfs);
        const out0 = parsed0.projects[0];
        let exactSeed0: Stage3Seed | undefined;
        if (out0) {
          stage23ByProject.set(0, out0);
          exactSeed0 = {
            stringCode: coordState.stringCode + out0.stringCodeDelta,
            computedAny: coordState.computedAny + out0.computedAnyDelta,
            globalStringCode: [...coordState.globalStringCode, ...out0.globalStringCodeDelta],
            projectCovariantMutableOpaqueSite:
              coordState.projectCovariantMutableOpaqueSite ??
              out0.projectCovariantMutableOpaqueSite,
            projectOpaqueSlotCallableOrBridgeSite:
              coordState.projectOpaqueSlotCallableOrBridgeSite ??
              out0.projectOpaqueSlotCallableOrBridgeSite,
            projectDroppedWidthCapSite:
              coordState.projectDroppedWidthCapSite ?? out0.projectDroppedWidthCapSite,
            projectReexposedWidthCapSite:
              coordState.projectReexposedWidthCapSite ?? out0.projectReexposedWidthCapSite,
            typeBudget: Math.max(0, coordState.maxTypes - out0.typeBudgetUsed),
            contextBudget: Math.max(0, coordState.maxTypes * 10 - out0.contextBudgetUsed),
            siteCount: coordState.siteCount + out0.siteCountDelta,
          };
        }

        startOtherWorkers(exactSeed0);
        const w0Rest = w0.assignedProjects.filter((idx) => idx !== 0);
        await Promise.all([
          launchWorkerJob(w0, w0Rest, exactSeed0),
          otherWorkersPromise ?? Promise.resolve([]),
        ]);
      } else {
        await Promise.all(workers.map((w) => launchWorkerJob(w, w.assignedProjects)));
      }
    } else {
      await Promise.all(workers.map((w) => launchWorkerJob(w, w.assignedProjects)));
    }
    if (abortedVerdict !== null) {
      throw new Error(abortedVerdict);
    }

    for (const job of completedJobFiles) {
      const parsed = readPrivateBinary<Stage23FilePayload>(job.outFile);
      workerVfs.set(job.workerId, parsed.vfs);
      for (const proj of parsed.projects) stage23ByProject.set(proj.projectIndex, proj);
    }

    // Verify exact serial prefix soundness across `plan.projects` in order 0 .. N-1.
    // Re-run only affected later projects if an earlier project changed the exact entry state.
    let runStringCode = coordState.stringCode;
    let runComputedAny = coordState.computedAny;
    const runGlobalStringCode: { path: string; line: number }[] = [...coordState.globalStringCode];
    const runOpaque = {
      covariantMutable: coordState.projectCovariantMutableOpaqueSite,
      slotCallableOrBridge: coordState.projectOpaqueSlotCallableOrBridgeSite,
      droppedWidthCap: coordState.projectDroppedWidthCapSite,
      reexposedWidthCap: coordState.projectReexposedWidthCapSite,
    };
    let totalTypeBudgetUsed = 0;
    let totalContextBudgetUsed = 0;
    let totalSiteCount = coordState.siteCount;
    let capFallback = false;
    let rerunCounter = 0;

    for (let pIdx = 0; pIdx < plan.projects.length; pIdx++) {
      let out = stage23ByProject.get(pIdx);
      if (!out) continue;

      const expectedBuildPartial =
        coordState.scriptFiles.unanalysed + runStringCode > 0 ||
        plan.leftOut > 0 ||
        coordState.parseFailures > 0;
      const expectedHasStringCode = runStringCode > 0;
      const expectedHasGlobalHazard = runComputedAny > 0 && runGlobalStringCode.length > 0;
      const expectedOpaqueMask = opaqueMask(runOpaque);
      const entryMismatch =
        out.usedEntry.buildPartialAlready !== expectedBuildPartial ||
        out.usedEntry.hasStringCode !== expectedHasStringCode ||
        out.usedEntry.hasGlobalHazard !== expectedHasGlobalHazard ||
        out.usedEntry.opaqueMask !== expectedOpaqueMask;

      if (entryMismatch) {
        // Rare case: an earlier project introduced an unexpected semantic cross-project hazard
        // after Wave 2 already closed its workers. Spawn a single clean worker for the exact seeded
        // re-run (respecting the full RSS ceiling) so 100% parity is preserved.
        const rerunDir = join(rootWorkDir, `rerun-${rerunCounter++}`);
        mkdirSync(rerunDir, { mode: 0o700 });
        const rerunOutFile = join(rerunDir, 'stage23.bin');
        const rerunChild = spawn(
          process.execPath,
          nodeExecArgsForScript(PARALLEL_WORKER, [
            '--expose-gc',
            `--max-old-space-size=${Math.max(192, Math.floor((lim.maxRssBytes * 0.24) / 1_048_576))}`,
            PARALLEL_WORKER,
            snapshot.dir,
            snapshot.commit,
            childLimits,
          ]),
          {
            cwd: rerunDir,
            env: parallelWorkerEnv(rerunDir, lim, 1),
            stdio: ['pipe', 'pipe', 'ignore'],
            detached: true,
          },
        );
        if (rerunChild.pid) pgids.push(rerunChild.pid);
        const rw: ActiveWorker = {
          id: workers.length + rerunCounter,
          child: rerunChild,
          workDir: rerunDir,
          nextReqId: 1,
          assignedProjects: [pIdx],
          lastOpenProject: null,
          pending: new Map(),
        };
        workers.push(rw);
        const rrl = createInterface({ input: rerunChild.stdout!, crlfDelay: Infinity });
        rrl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const msg = JSON.parse(trimmed) as { id: number; ok: boolean; error?: string };
            const h = rw.pending.get(msg.id);
            if (h) {
              rw.pending.delete(msg.id);
              if (msg.ok) h.resolve();
              else h.reject(new Error(msg.error ?? 'rerun worker failed'));
            }
          } catch {
            killAllWorkers('failed');
          }
        });
        rerunChild.once('error', () => {
          for (const [, p] of rw.pending) p.reject(new Error(abortedVerdict ?? 'rerun exited'));
          rw.pending.clear();
        });
        rerunChild.once('close', () => {
          for (const [, p] of rw.pending) p.reject(new Error(abortedVerdict ?? 'rerun exited'));
          rw.pending.clear();
        });
        const seed: Stage3Seed = {
          stringCode: runStringCode,
          computedAny: runComputedAny,
          globalStringCode: [...runGlobalStringCode],
          projectCovariantMutableOpaqueSite: runOpaque.covariantMutable,
          projectOpaqueSlotCallableOrBridgeSite: runOpaque.slotCallableOrBridge,
          projectDroppedWidthCapSite: runOpaque.droppedWidthCap,
          projectReexposedWidthCapSite: runOpaque.reexposedWidthCap,
          typeBudget: Math.max(0, coordState.maxTypes - totalTypeBudgetUsed),
          contextBudget: Math.max(0, coordState.maxTypes * 10 - totalContextBudgetUsed),
          siteCount: totalSiteCount,
        };
        await sendWorker(rw, {
          op: 'stage23',
          headerFile: mergedHeaderFile,
          projects: [
            {
              index: pIdx,
              files: (ownedFilesByProject[pIdx] ?? []).filter((f) => analysedSet.has(f)),
              seed,
            },
          ],
          outFile: rerunOutFile,
        });
        await closeWorkerNow(rw);
        const rerunParsed = readPrivateBinary<Stage23FilePayload>(rerunOutFile);
        workerVfs.set(rw.id, rerunParsed.vfs);
        out = rerunParsed.projects[0];
        if (!out) {
          capFallback = true;
          break;
        }
        stage23ByProject.set(pIdx, out);
      }

      if (out.partial) {
        capFallback = true;
        break;
      }
      runStringCode += out.stringCodeDelta;
      runComputedAny += out.computedAnyDelta;
      for (const g of out.globalStringCodeDelta) runGlobalStringCode.push(g);
      if (!runOpaque.covariantMutable && out.projectCovariantMutableOpaqueSite) {
        runOpaque.covariantMutable = out.projectCovariantMutableOpaqueSite;
      }
      if (!runOpaque.slotCallableOrBridge && out.projectOpaqueSlotCallableOrBridgeSite) {
        runOpaque.slotCallableOrBridge = out.projectOpaqueSlotCallableOrBridgeSite;
      }
      if (!runOpaque.droppedWidthCap && out.projectDroppedWidthCapSite) {
        runOpaque.droppedWidthCap = out.projectDroppedWidthCapSite;
      }
      if (!runOpaque.reexposedWidthCap && out.projectReexposedWidthCapSite) {
        runOpaque.reexposedWidthCap = out.projectReexposedWidthCapSite;
      }
      totalTypeBudgetUsed += out.typeBudgetUsed;
      totalContextBudgetUsed += out.contextBudgetUsed;
      totalSiteCount += out.siteCountDelta;
      if (
        totalTypeBudgetUsed >= coordState.maxTypes ||
        totalContextBudgetUsed >= coordState.maxTypes * 10 ||
        totalSiteCount >= coordState.maxSites
      ) {
        capFallback = true;
        break;
      }
    }

    // Close any remaining workers cleanly before finalizing or falling back.
    watching = false;
    clearTimeout(timer);
    await Promise.allSettled(workers.map((w) => closeWorkerNow(w)));
    for (const pgid of pgids) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    await groupsGone(pgids, 5_000);

    if (capFallback) {
      if (hooks.serialFallback) {
        return runFallback('stage23-cap-reached');
      }
      return {
        facts: null,
        failure: 'failed',
        ms: elapsed(),
        peakRssBytes,
        parallel: false,
        workersUsed: workers.length,
        projectCount: plan.projects.length,
        independentGroups: independence.independentGroups,
        fallbackReason: 'stage23-cap-reached',
      };
    }

    // Merge Stage 2 + 3 outputs in deterministic `plan.projects` order (0 .. N-1).
    mergeStage23Projects(coordState, allProjectIndices, stage23ByProject);
    coordState.lap('resolve');

    const facts: PreciseFacts = finalizePreciseFacts(coordState);
    const totalVfs = emptyVfsStats();
    for (const v of workerVfs.values()) addVfsStats(totalVfs, v);
    facts.stats.vfs = totalVfs;

    const demandMeta = {
      ...(priorityProjects.length > 0 ? { priorityProjects } : {}),
      ...(partialEmittedMs !== undefined ? { partialEmittedMs } : {}),
    };

    if (hooks.outFile) {
      writePrivateJson(outFile, facts);
      if (statSync(outFile).size > lim.maxFactsBytes) {
        return {
          facts: null,
          failure: 'too-large',
          ms: elapsed(),
          peakRssBytes,
          parallel: workers.length >= 2,
          workersUsed: workers.length,
          projectCount: plan.projects.length,
          independentGroups: independence.independentGroups,
          ...demandMeta,
        };
      }
      if (hooks.parse === false) {
        return {
          facts: null,
          file: outFile,
          failure: null,
          ms: elapsed(),
          peakRssBytes,
          parallel: workers.length >= 2,
          workersUsed: workers.length,
          projectCount: plan.projects.length,
          independentGroups: independence.independentGroups,
          ...demandMeta,
        };
      }
    } else {
      const jsonSize = Buffer.byteLength(JSON.stringify(facts), 'utf8');
      if (jsonSize > lim.maxFactsBytes) {
        return {
          facts: null,
          failure: 'too-large',
          ms: elapsed(),
          peakRssBytes,
          parallel: workers.length >= 2,
          workersUsed: workers.length,
          projectCount: plan.projects.length,
          independentGroups: independence.independentGroups,
          ...demandMeta,
        };
      }
    }

    return {
      facts,
      failure: null,
      ms: elapsed(),
      peakRssBytes,
      parallel: workers.length >= 2,
      workersUsed: workers.length,
      projectCount: plan.projects.length,
      independentGroups: independence.independentGroups,
      ...demandMeta,
    };
  } catch {
    watching = false;
    clearTimeout(timer);
    const verdict: PreciseFailure = abortedVerdict ?? 'failed';
    killAllWorkers(verdict);
    await groupsGone(pgids, 5_000);
    return {
      facts: null,
      failure: verdict,
      ms: elapsed(),
      peakRssBytes,
      parallel: false,
      workersUsed: workers.length,
      projectCount: plan.projects.length,
      independentGroups: independence.independentGroups,
      fallbackReason: verdict,
    };
  } finally {
    watching = false;
    clearTimeout(timer);
    for (const pgid of pgids) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    rmSync(rootWorkDir, { recursive: true, force: true });
    over();
  }
}
