/**
 * Loopback `/api/explorer/*` HTTP routes for the Track 2 Interactive Explorer surface.
 *
 * Security and performance invariants:
 * - Mounted behind loopback `127.0.0.1`, `checkHostOrigin`, Bearer auth, and `companion-readonly`
 *   write blocking in `httpServer.ts`.
 * - Zero raw host disk paths in any HTTP response (`scrubDeep` removes repo roots, home, tmpdir).
 * - Warm in-memory `UnderstandingGraph` cache delivers `< 5 ms` click-to-expand responses.
 * - Fail-closed `TrustZone`, `ndaLock`, and `audit` enforcement on catalog recall and comparison.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { SessionStructuralSummary } from '@salidium/core';
import {
  type AffectedTestsReport,
  ArchitectureDriftStore,
  analyzeBoundaryDataflow,
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  buildComparisonView,
  buildGuidedTour,
  buildSnapshot,
  buildUnderstandingGraph,
  type ChangeReviewReport,
  CURATED_OSS_REFERENCES,
  canMountFromTrustZone,
  checkRepoRoot,
  computeStructuralMetrics,
  createWorkingTreeOverlay,
  type DiagnosticCategory,
  ensurePrivateDir,
  exportConstraints,
  extractLinksWithOverlay,
  fetchRemoteSnapshot,
  findRepoScipFile,
  folderId,
  formatChangeReviewMarkdown,
  formatChangeReviewSarif,
  graphExpand,
  graphImpact,
  graphOverview,
  graphTrace,
  type InvariantRule,
  LexicalIndex,
  loadOrBuildIndexCache,
  loadPreciseRuntime,
  loadRepoInvariants,
  type NormalizedSession,
  type OpenSnapshot,
  openSnapshot,
  PortfolioCatalog,
  type PreciseIncrementalPool,
  type PreciseIndex,
  packContext,
  parseComprehensionLens,
  parseInvariantConfig,
  parseTrustZone,
  QoSScheduler,
  type RecallPolicyInput,
  type RepoDiagnosticsReport,
  repoLinkBlobCachePath,
  resolveLinks,
  type SourceLinks,
  SymbolIndex,
  selectAffectedTests,
  type TrustZone,
  type UnderstandingGraph,
  verifyInvariants,
  type WorkingTreeOverlay,
  type WorkspaceLinks,
  writePrivateFile,
} from '@salidium/engine';
import {
  displayName,
  excludeReason,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
  scrubText,
} from '@salidium/views';
import { listOptedInRepositories } from '../projectMap/optIn.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import {
  computeAndRecordSessionAttribution,
  computeSessionStructuralSummary,
  type SessionAttributionRepoContext,
  sessionMatchesRepo,
  syncRepoSessionAttributions,
} from './sessionAttribution.ts';
import { ExplorerRepoWatcher } from './watcher.ts';

export interface ExplorerRoutesOptions {
  readonly home: string;
  readonly store?: SalidiumStore;
  /** Optional home boundary for `PortfolioCatalog` root registration (defaults to `os.homedir()`). */
  readonly catalogHome?: string;
  /** Enable non-blocking background `PreciseIndex` upgrades on warm repos (default true). */
  readonly autoPrecise?: boolean;
  /** Optional debounce window in ms for working-tree file watcher (default 150 ms). */
  readonly watchDebounceMs?: number;
}

export type ExplorerPreciseStatus = 'idle' | 'building' | 'ready' | 'failed';

export interface ExplorerRepoSummary {
  readonly repoId: string;
  readonly displayName: string;
  readonly commit: string;
  readonly dirty: boolean;
  readonly trustZone: TrustZone;
  readonly ndaLock: boolean;
  readonly allowPersonalRecall: boolean;
  readonly readOnly: boolean;
  readonly preciseStatus: ExplorerPreciseStatus;
  readonly compilerBacked: boolean;
  readonly compilerBuildComplete: boolean | null;
  readonly compilerOpenSites: number | null;
  readonly checkpointHit: boolean;
}

interface PersistedRepoEntry {
  repoId: string;
  realRoot: string;
  displayName: string;
  trustZone: TrustZone;
  ndaLock: boolean;
  allowPersonalRecall: boolean;
}

export type ExplorerSearchKind = 'subsystem' | 'symbol' | 'file' | 'contract' | 'diagnostic';

export interface ExplorerSearchHit {
  readonly kind: ExplorerSearchKind;
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly path?: string;
  readonly subsystem?: string;
  readonly nodeId?: string;
  readonly category?: string;
  readonly severity?: string;
  readonly loc?: Loc;
}

interface SearchIndexEntry {
  readonly hit: ExplorerSearchHit;
  readonly lowerLabel: string;
  readonly lowerPath: string;
  readonly lowerSub: string;
  readonly priority: number;
}

interface BuiltSearchIndex {
  readonly overlayRevision: number;
  readonly diagStamp: number;
  readonly entries: readonly SearchIndexEntry[];
}

interface WarmRepoState {
  readonly entry: PersistedRepoEntry;
  baseSnapshot: OpenSnapshot;
  overlay: WorkingTreeOverlay | null;
  activeSnapshot: OpenSnapshot;
  symbols: SymbolIndex;
  lexical?: LexicalIndex;
  baseLinks: SourceLinks;
  sourceLinks: SourceLinks;
  graph: UnderstandingGraph;
  overlayRevision: number;
  basePrecise: PreciseIndex | null;
  afterPrecise: PreciseIndex | null;
  preciseStatus: ExplorerPreciseStatus;
  preciseBuildComplete: boolean | null;
  preciseOpenSites: number | null;
  preciseCheckpointHit: boolean;
  preciseAbort: AbortController | null;
  precisePromise: Promise<void> | null;
  expandCache: Map<string, string>;
  cachedChangeReview?: {
    overlayRevision: number;
    preciseStatus: ExplorerPreciseStatus;
    report: ChangeReviewReport;
    affectedTests: AffectedTestsReport | null;
  };
  cachedDiagnostics?: RepoDiagnosticsReport;
  diagStamp: number;
  searchIndex?: BuiltSearchIndex;
  readonly scrubRoots: readonly string[];
}

interface SseClient {
  readonly repoId: string;
  readonly res: ServerResponse;
  readonly heartbeat: ReturnType<typeof setInterval>;
}

const MAX_BODY_BYTES = 256 * 1024;
const MAX_WARM_REPOS = 12;
const MAX_SSE_CLIENTS = 32;
const MAX_WORKSPACE_ATTACH = 8;
const REPO_ID_RE = /^[0-9a-f]{16}$/;
const TS_JS_FILE_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i;

const VALID_DIAG_CATEGORIES = new Set<DiagnosticCategory>([
  'extension-point',
  'unmatched-contract',
  'soundness-hotspot',
  'complexity-churn-hub',
  'boundary-test-gap',
  'unreferenced-export',
  'boundary-dataflow',
]);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body exceeds maximum size.'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Malformed JSON request body.'), { statusCode: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Request body must be a JSON object.'), { statusCode: 400 });
  }
  return parsed as Record<string, unknown>;
}

function resolveGitRepoRoot(rawPath: string): string {
  const abs = resolve(rawPath);
  let real: string;
  try {
    real = realpathSync.native(abs);
  } catch {
    throw Object.assign(new Error('Target repository path does not exist.'), { statusCode: 400 });
  }
  let top: string;
  try {
    top = execFileSync(
      'git',
      ['-c', 'protocol.allow=never', '-C', real, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  } catch {
    throw Object.assign(new Error('Target path is not inside a git repository.'), {
      statusCode: 400,
    });
  }
  const realRoot = realpathSync.native(top);
  const check = checkRepoRoot(realRoot);
  if (check !== 'ok') {
    throw Object.assign(new Error(`Repository rejected by safety check: ${check}`), {
      statusCode: 400,
    });
  }
  return realRoot;
}

function normalizeLens(raw: unknown, defaultDepth: 0 | 1 | 2 | 3) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const direct = parseComprehensionLens(raw);
  if (direct) return direct;
  const o = raw as Record<string, unknown>;
  const reference =
    typeof o.referenceTech === 'string' && o.referenceTech.trim().length > 0
      ? { kind: 'known-tech', tech: o.referenceTech.trim() }
      : typeof o.referenceRepo === 'string' && o.referenceRepo.trim().length > 0
        ? { kind: 'known-repo', catalogId: o.referenceRepo.trim() }
        : o.reference;
  return parseComprehensionLens({
    depth: o.depth ?? defaultDepth,
    audience: o.audience ?? 'engineer',
    ...(reference !== undefined ? { reference } : {}),
    ...(o.focusNodeId !== undefined ? { focusNodeId: o.focusNodeId } : {}),
  });
}

function parseLocArray(raw: unknown, field: string): Loc[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 200) {
    throw Object.assign(new Error(`${field} must be an array of at most 200 locations.`), {
      statusCode: 400,
    });
  }
  const out: Loc[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error(`Invalid location entry in ${field}.`), { statusCode: 400 });
    }
    const o = item as Record<string, unknown>;
    const path = safeRelPath(o.path);
    const startLine = o.startLine;
    const endLine = o.endLine;
    if (
      !path ||
      typeof startLine !== 'number' ||
      typeof endLine !== 'number' ||
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      endLine > 10_000_000
    ) {
      throw Object.assign(new Error(`Invalid path or line range in ${field}.`), {
        statusCode: 400,
      });
    }
    out.push({ path, startLine, endLine });
  }
  return out;
}

function parsePrefixes(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 32) {
    throw Object.assign(new Error('prefixes must be an array of at most 32 paths.'), {
      statusCode: 400,
    });
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw Object.assign(new Error('Each prefix must be a string.'), { statusCode: 400 });
    }
    const norm = item.replace(/^\.\//, '').replace(/\/+$/, '');
    const safe = safeRelPath(norm);
    if (!safe) {
      throw Object.assign(new Error('Invalid repo-relative prefix.'), { statusCode: 400 });
    }
    out.push(safe);
  }
  return out.length > 0 ? out : undefined;
}

function parseTrustPolicy(
  body: Record<string, unknown>,
  repo?: PersistedRepoEntry,
): RecallPolicyInput {
  let workspaceTrustZone: TrustZone | undefined = repo?.trustZone;
  if (body.trustZone !== undefined && body.trustZone !== '') {
    const parsed = parseTrustZone(body.trustZone);
    if (!parsed) {
      throw Object.assign(new Error('Invalid trustZone value.'), { statusCode: 400 });
    }
    workspaceTrustZone = parsed;
  }
  const allowPersonalRecall =
    body.allowPersonal !== undefined
      ? body.allowPersonal === true
      : (repo?.allowPersonalRecall ?? false);
  const ndaLock = body.ndaLock !== undefined ? body.ndaLock === true : (repo?.ndaLock ?? false);
  const audit = body.audit === true;
  return {
    ...(workspaceTrustZone ? { workspaceTrustZone } : {}),
    allowPersonalRecall,
    ndaLock,
    ...(audit ? { roomKind: 'audit' } : {}),
  };
}

export function isExplorerPath(pathname: string): boolean {
  return pathname === '/api/explorer' || pathname.startsWith('/api/explorer/');
}

export function createExplorerRoutes(options: ExplorerRoutesOptions) {
  const home = resolve(options.home);
  const engineDir = join(home, 'engine');
  const snapshotsRoot = join(engineDir, 'snapshots');
  const remoteSnapshotsRoot = join(engineDir, 'remote');
  const catalogDir = join(engineDir, 'catalog');
  const driftDir = join(engineDir, 'drift');
  const registryPath = join(engineDir, 'explorer-repos.json');
  const catalogHome = options.catalogHome ?? homedir();

  const warmRepos = new Map<string, WarmRepoState>();
  const watchers = new Map<string, { watcher: ExplorerRepoWatcher; refCount: number }>();
  const sseClients = new Set<SseClient>();
  const qos = new QoSScheduler({ maxConcurrent: 4, maxBackgroundConcurrent: 1 });
  const autoPrecise = options.autoPrecise !== false;
  const watchDebounceMs = options.watchDebounceMs ?? 150;
  let precisePool: PreciseIncrementalPool | null = null;
  let catalogInstance: PortfolioCatalog | null = null;
  let driftInstance: ArchitectureDriftStore | null = null;
  let closed = false;

  function countOpenSites(precise: PreciseIndex | null): number | null {
    if (!precise) return null;
    let total = 0;
    for (const d of precise.decls) {
      if (d.overload) continue;
      total += precise.callers(d.id).tier.open;
    }
    return total;
  }

  function hasTsJsFiles(snapshot: OpenSnapshot): boolean {
    return snapshot.manifest.files.some((f) => TS_JS_FILE_RE.test(f.path));
  }

  function sendSseEvent(client: SseClient, eventName: string, data: unknown): void {
    try {
      if (client.res.writableEnded || client.res.destroyed) return;
      client.res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Ignore broken pipes; close handler will clean up.
    }
  }

  function broadcastRepoEvent(repoId: string, eventName: string, payload: unknown): void {
    const warm = warmRepos.get(repoId);
    const roots = warm ? warm.scrubRoots : collectScrubRoots();
    const clean = scrubDeep(payload, roots);
    for (const client of sseClients) {
      if (client.repoId === repoId) {
        sendSseEvent(client, eventName, clean);
      }
    }
  }

  function rebuildWarmWorkingTree(warm: WarmRepoState): boolean {
    if (!warm.overlay) return false;
    const beforeRev = warm.overlay.revision;
    warm.overlay.refresh(true);
    if (warm.overlay.revision === beforeRev) return false;

    warm.activeSnapshot = warm.overlay.wrapSnapshot(warm.baseSnapshot);
    warm.symbols = SymbolIndex.build(warm.activeSnapshot);
    warm.lexical = undefined;
    warm.sourceLinks = extractLinksWithOverlay(warm.entry.repoId, warm.baseSnapshot, warm.overlay);
    warm.overlayRevision = warm.overlay.revision;
    warm.cachedChangeReview = undefined;
    if (warm.overlay.summary().dirty) {
      warm.afterPrecise = null;
    } else {
      warm.afterPrecise = warm.basePrecise;
    }
    warm.graph = buildUnderstandingGraph({
      sourceId: warm.entry.repoId,
      snapshot: warm.activeSnapshot,
      symbols: warm.symbols,
      precise: warm.afterPrecise,
      sourceLinks: warm.sourceLinks,
    });
    warm.expandCache.clear();
    return true;
  }

  function schedulePreciseUpgrade(warm: WarmRepoState, force = false): Promise<void> {
    if (closed) return Promise.resolve();
    const hasTsJs = hasTsJsFiles(warm.activeSnapshot);
    const hasScip =
      findRepoScipFile(warm.entry.realRoot, snapshotsRoot, warm.entry.repoId) !== null;
    if (!hasTsJs && !hasScip) {
      warm.preciseStatus = 'idle';
      return Promise.resolve();
    }
    if (!force && warm.preciseStatus === 'ready' && warm.afterPrecise) {
      return Promise.resolve();
    }
    if (warm.precisePromise && !force) {
      return warm.precisePromise;
    }

    warm.preciseAbort?.abort();
    const ac = new AbortController();
    warm.preciseAbort = ac;
    warm.preciseStatus = 'building';
    const targetRev = warm.overlayRevision;
    const repoId = warm.entry.repoId;
    const started = performance.now();

    const task = qos
      .schedule(
        {
          lane: 'background-agent',
          label: `precise-upgrade:${repoId}`,
          signal: ac.signal,
        },
        async (signal) => {
          if (closed || signal.aborted) return;
          const runtime = await loadPreciseRuntime();
          if (closed || signal.aborted) return;
          const scipLoaded = runtime.loadRepoScipPrecise(
            warm.entry.realRoot,
            warm.baseSnapshot,
            snapshotsRoot,
            repoId,
          );
          const scipIndex = scipLoaded?.ok ? scipLoaded.index : null;

          if (!hasTsJs && scipIndex) {
            warm.basePrecise = scipIndex;
          } else {
            if (!precisePool) {
              precisePool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 2 });
            }
            const cpPath = runtime.repoCheckpointPath(snapshotsRoot, repoId);

            // Step 1: Committed baseline PreciseIndex (reusing/saving SLCP v2 checkpoint).
            if (!warm.basePrecise) {
              const baseLoaded = await runtime.loadOrBuildPrecise(
                warm.baseSnapshot,
                { timeoutMs: 45_000, threads: 1 },
                { repoKey: repoId, pool: precisePool, checkpointPath: cpPath },
              );
              if (closed || signal.aborted) return;
              if ((!baseLoaded.index || baseLoaded.failure) && !scipIndex) {
                warm.preciseStatus = 'failed';
                return;
              }
              warm.basePrecise =
                baseLoaded.index && scipIndex
                  ? runtime.mergePreciseIndexes(baseLoaded.index, scipIndex, warm.baseSnapshot)
                  : (baseLoaded.index ?? scipIndex);
              warm.preciseCheckpointHit = baseLoaded.checkpoint?.hit === true;
            }
          }

          // Step 2: Live working-tree overlay PreciseIndex if dirty.
          let effectiveAfter: PreciseIndex | null = warm.basePrecise;
          if (hasTsJs && warm.overlay?.summary().dirty && precisePool) {
            const vfsExport = warm.overlay.exportVfsOverlay();
            const wtLoaded = await runtime.buildWorkingTreePrecise(
              warm.baseSnapshot,
              { overrides: vfsExport.overrides, deleted: vfsExport.deleted },
              { timeoutMs: 45_000, threads: 1 },
              {
                repoKey: repoId,
                pool: precisePool,
                workingTreeRevision: targetRev,
                signal,
              },
            );
            if (closed || signal.aborted) return;
            if (wtLoaded.index && !wtLoaded.failure) {
              effectiveAfter = scipIndex
                ? runtime.mergePreciseIndexes(wtLoaded.index, scipIndex, warm.activeSnapshot)
                : wtLoaded.index;
            }
          }

          // Only apply if this repo is still warm and at the same working-tree revision.
          if (
            closed ||
            signal.aborted ||
            warmRepos.get(repoId) !== warm ||
            warm.overlayRevision !== targetRev
          ) {
            return;
          }
          warm.afterPrecise = effectiveAfter;
          warm.preciseBuildComplete = effectiveAfter ? effectiveAfter.buildComplete : null;
          warm.preciseOpenSites = countOpenSites(effectiveAfter);
          warm.preciseStatus = effectiveAfter ? 'ready' : 'failed';
          warm.graph = buildUnderstandingGraph({
            sourceId: repoId,
            snapshot: warm.activeSnapshot,
            symbols: warm.symbols,
            precise: warm.afterPrecise,
            sourceLinks: warm.sourceLinks,
          });
          warm.expandCache.clear();
          warm.cachedChangeReview = undefined;
          broadcastRepoEvent(repoId, 'precise-upgraded', {
            repoId,
            commit: warm.baseSnapshot.commit,
            overlayRevision: warm.overlayRevision,
            buildComplete: warm.preciseBuildComplete,
            openSites: warm.preciseOpenSites,
            checkpointHit: warm.preciseCheckpointHit,
            elapsedMs: Math.round(performance.now() - started),
          });
        },
      )
      .catch(() => {
        if (warm.preciseAbort === ac && warm.preciseStatus === 'building') {
          warm.preciseStatus = 'failed';
        }
      })
      .finally(() => {
        if (warm.precisePromise === task) warm.precisePromise = null;
      });

    warm.precisePromise = task;
    return task;
  }

  function retainRepoWatcher(warm: WarmRepoState): () => void {
    const repoId = warm.entry.repoId;
    const existing = watchers.get(repoId);
    if (existing) {
      existing.refCount++;
    } else {
      const watcher = new ExplorerRepoWatcher({
        repoRoot: warm.entry.realRoot,
        debounceMs: watchDebounceMs,
        onChange: (changedPaths) => {
          if (closed) return;
          const current = warmRepos.get(repoId);
          if (!current) return;
          const changed = rebuildWarmWorkingTree(current);
          const summary = current.overlay?.summary();
          broadcastRepoEvent(repoId, 'working-tree-changed', {
            repoId,
            overlayRevision: current.overlayRevision,
            dirty: summary?.dirty ?? false,
            changedFilesCount: summary?.files.length ?? changedPaths.length,
            changedPaths: changedPaths.slice(0, 24),
          });
          if (changed && autoPrecise) {
            void schedulePreciseUpgrade(current, true);
          }
        },
      });
      watchers.set(repoId, { watcher, refCount: 1 });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const rec = watchers.get(repoId);
      if (!rec) return;
      rec.refCount--;
      if (rec.refCount <= 0) {
        rec.watcher.close();
        watchers.delete(repoId);
      }
    };
  }

  async function resolveWorkspaceLinksForRequest(
    primary: WarmRepoState,
    rawWorkspaceRepoIds: unknown,
  ): Promise<{
    workspaceLinksBefore: WorkspaceLinks | null;
    workspaceLinksAfter: WorkspaceLinks | null;
    attachedSummaries: ExplorerRepoSummary[];
    extraScrubRoots: string[];
  }> {
    if (!Array.isArray(rawWorkspaceRepoIds) || rawWorkspaceRepoIds.length === 0) {
      return {
        workspaceLinksBefore: null,
        workspaceLinksAfter: null,
        attachedSummaries: [],
        extraScrubRoots: [],
      };
    }
    const ids: string[] = [];
    const seen = new Set<string>([primary.entry.repoId]);
    for (const item of rawWorkspaceRepoIds.slice(0, MAX_WORKSPACE_ATTACH)) {
      if (typeof item !== 'string' || !REPO_ID_RE.test(item.trim())) {
        throw Object.assign(new Error('workspaceRepoIds entries must be 16-hex repo IDs.'), {
          statusCode: 400,
        });
      }
      const id = item.trim();
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    if (ids.length === 0) {
      return {
        workspaceLinksBefore: null,
        workspaceLinksAfter: null,
        attachedSummaries: [],
        extraScrubRoots: [],
      };
    }
    const policy = parseTrustPolicy({}, primary.entry);
    if (policy.ndaLock || policy.roomKind === 'audit') {
      throw Object.assign(
        new Error('Multi-repository workspace linking blocked: NDA lock is enabled.'),
        { statusCode: 403 },
      );
    }

    const attachedLinks: SourceLinks[] = [];
    const attachedSummaries: ExplorerRepoSummary[] = [];
    const extraScrubRoots: string[] = [];
    for (const id of ids) {
      const sibling = await ensureWarmRepo(id, false);
      if (!canMountFromTrustZone(sibling.entry.trustZone, policy)) {
        throw Object.assign(
          new Error(
            `Multi-repository linking blocked by TrustZone isolation policy (${sibling.entry.trustZone}).`,
          ),
          { statusCode: 403 },
        );
      }
      attachedLinks.push(sibling.sourceLinks);
      attachedSummaries.push(summarizeEntry(sibling.entry, sibling));
      extraScrubRoots.push(sibling.entry.realRoot);
    }

    return {
      workspaceLinksBefore: resolveLinks([primary.baseLinks, ...attachedLinks]),
      workspaceLinksAfter: resolveLinks([primary.sourceLinks, ...attachedLinks]),
      attachedSummaries,
      extraScrubRoots,
    };
  }

  function ensureDirs(): void {
    ensurePrivateDir(home);
    ensurePrivateDir(engineDir);
    ensurePrivateDir(snapshotsRoot);
    ensurePrivateDir(remoteSnapshotsRoot);
    ensurePrivateDir(catalogDir);
    ensurePrivateDir(driftDir);
  }

  function getCatalog(): PortfolioCatalog {
    if (!catalogInstance) {
      ensureDirs();
      catalogInstance = PortfolioCatalog.open({ dataDir: catalogDir, home: catalogHome });
    }
    return catalogInstance;
  }

  function getDriftStore(): ArchitectureDriftStore {
    if (!driftInstance) {
      ensureDirs();
      driftInstance = ArchitectureDriftStore.open(driftDir);
    }
    return driftInstance;
  }

  const baseScrubRoots: string[] = (() => {
    const set = new Set<string>();
    const add = (p: string | undefined) => {
      if (!p || p.length <= 1) return;
      set.add(p);
      try {
        const real = realpathSync(p);
        if (real.length > 1) set.add(real);
      } catch {
        // ignore
      }
    };
    add(home);
    add(homedir());
    add(tmpdir());
    return [...set].sort((a, b) => b.length - a.length);
  })();

  function collectScrubRoots(extraRoots: readonly string[] = []): string[] {
    if (extraRoots.length === 0 && warmRepos.size === 0) return baseScrubRoots;
    const set = new Set<string>(baseScrubRoots);
    const add = (p: string | undefined) => {
      if (!p || p.length <= 1) return;
      set.add(p);
    };
    for (const r of extraRoots) add(r);
    for (const w of warmRepos.values()) add(w.entry.realRoot);
    return [...set].sort((a, b) => b.length - a.length);
  }

  function scrubDeep<T>(value: T, roots: readonly string[], maxLen = 64_000): T {
    if (typeof value === 'string') {
      return scrubText(value, roots, maxLen) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => scrubDeep(item, roots, maxLen)) as unknown as T;
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (
          k === 'repoRoot' ||
          k === 'realRoot' ||
          k === 'rootPath' ||
          k === 'absPath' ||
          k === 'pathOnDisk'
        ) {
          continue;
        }
        out[k] = scrubDeep(v, roots, maxLen);
      }
      return out as T;
    }
    return value;
  }

  function loadPersistedRepos(): Map<string, PersistedRepoEntry> {
    const out = new Map<string, PersistedRepoEntry>();
    try {
      if (!existsSync(registryPath)) return out;
      const st = lstatSync(registryPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 200_000) return out;
      const raw = JSON.parse(readFileSync(registryPath, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return out;
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const o = item as Record<string, unknown>;
        if (
          typeof o.repoId !== 'string' ||
          !/^[0-9a-f]{16}$/.test(o.repoId) ||
          typeof o.realRoot !== 'string'
        ) {
          continue;
        }
        const tz = parseTrustZone(o.trustZone) ?? 'personal';
        out.set(o.repoId, {
          repoId: o.repoId,
          realRoot: o.realRoot,
          displayName: displayName(
            typeof o.displayName === 'string' ? o.displayName : basename(o.realRoot),
            'repository',
          ),
          trustZone: tz,
          ndaLock: o.ndaLock === true,
          allowPersonalRecall: o.allowPersonalRecall === true,
        });
      }
    } catch {
      // Fail-open on corrupt persisted file.
    }
    return out;
  }

  function savePersistedRepos(map: Map<string, PersistedRepoEntry>): void {
    ensureDirs();
    writePrivateFile(registryPath, JSON.stringify([...map.values()], null, 2));
  }

  function discoverKnownRepos(): Map<string, PersistedRepoEntry> {
    const map = loadPersistedRepos();

    // Also discover opted-in project-map repositories (read-only)
    try {
      for (const opted of listOptedInRepositories(home)) {
        try {
          const realRoot = realpathSync.native(opted.root);
          if (checkRepoRoot(realRoot) !== 'ok') continue;
          const id = folderId(realRoot);
          if (!map.has(id)) {
            map.set(id, {
              repoId: id,
              realRoot,
              displayName: displayName(basename(realRoot), 'repository'),
              trustZone: 'personal',
              ndaLock: false,
              allowPersonalRecall: false,
            });
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    // Also discover recent session repositories if available
    if (options.store) {
      try {
        for (const s of options.store.listSessions(20)) {
          const candidate = s.repoRoot ?? s.cwd;
          if (!candidate) continue;
          try {
            const realRoot = resolveGitRepoRoot(candidate);
            const id = folderId(realRoot);
            if (!map.has(id)) {
              map.set(id, {
                repoId: id,
                realRoot,
                displayName: displayName(basename(realRoot), 'repository'),
                trustZone: 'personal',
                ndaLock: false,
                allowPersonalRecall: false,
              });
            }
          } catch {
            // ignore non-git cwd
          }
        }
      } catch {
        // ignore
      }
    }

    return map;
  }

  async function ensureWarmRepo(
    repoId: string,
    refreshWorkingTree = false,
  ): Promise<WarmRepoState> {
    const existing = warmRepos.get(repoId);
    if (existing) {
      if (refreshWorkingTree && rebuildWarmWorkingTree(existing) && autoPrecise) {
        void schedulePreciseUpgrade(existing, true);
      }
      return existing;
    }

    const known = discoverKnownRepos();
    const entry = known.get(repoId);
    if (!entry) {
      throw Object.assign(new Error(`Unknown repository id: ${repoId}`), { statusCode: 404 });
    }

    ensureDirs();
    const built = await buildSnapshot({
      repoRoot: entry.realRoot,
      snapshotsRoot,
      repoId: entry.repoId,
    });
    const baseSnapshot = openSnapshot(built.dir);
    const overlay = createWorkingTreeOverlay(entry.realRoot, baseSnapshot);
    let activeSnapshot: OpenSnapshot = baseSnapshot;
    if (overlay) {
      overlay.refresh(true);
      activeSnapshot = overlay.wrapSnapshot(baseSnapshot);
    }
    const linkBlobCachePath = repoLinkBlobCachePath(snapshotsRoot, repoId) ?? undefined;
    const loadedBase = loadOrBuildIndexCache({
      sourceId: repoId,
      snapshot: baseSnapshot,
      ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
    });
    const baseLinks = loadedBase.sourceLinks;
    const symbols = overlay?.summary().dirty
      ? loadedBase.symbols.withWorkingTreeOverlay(overlay)
      : loadedBase.symbols;
    const sourceLinks = overlay?.summary().dirty
      ? extractLinksWithOverlay(repoId, baseSnapshot, overlay)
      : baseLinks;
    const graph = buildUnderstandingGraph({
      sourceId: repoId,
      snapshot: activeSnapshot,
      symbols,
      sourceLinks,
    });

    if (warmRepos.size >= MAX_WARM_REPOS) {
      const oldestKey = warmRepos.keys().next().value;
      if (oldestKey) {
        const evicted = warmRepos.get(oldestKey);
        evicted?.preciseAbort?.abort();
        warmRepos.delete(oldestKey);
      }
    }
    const state: WarmRepoState = {
      entry,
      baseSnapshot,
      overlay,
      activeSnapshot,
      symbols,
      baseLinks,
      sourceLinks,
      graph,
      overlayRevision: overlay?.revision ?? 0,
      basePrecise: null,
      afterPrecise: null,
      preciseStatus: 'idle',
      preciseBuildComplete: null,
      preciseOpenSites: null,
      preciseCheckpointHit: false,
      preciseAbort: null,
      precisePromise: null,
      expandCache: new Map<string, string>(),
      diagStamp: 0,
      scrubRoots: collectScrubRoots([entry.realRoot]),
    };
    warmRepos.set(repoId, state);
    if (autoPrecise) {
      void schedulePreciseUpgrade(state, false);
    }
    return state;
  }

  function loadSessionsForRepo(
    repoRoot: string,
  ): { available: boolean; sessions: NormalizedSession[] } | null {
    if (!options.store) return null;
    try {
      const normRoot = realpathSync(repoRoot);
      const sessions: NormalizedSession[] = [];
      for (const summary of options.store.listSessions(25)) {
        const dir = summary.repoRoot ?? summary.cwd;
        if (!dir) continue;
        let match = false;
        try {
          const real = realpathSync(dir);
          match = real === normRoot || real.startsWith(`${normRoot}/`);
        } catch {
          match = dir === repoRoot || dir === normRoot;
        }
        if (!match) continue;
        sessions.push({
          id: summary.id,
          provider: summary.provider,
          status: summary.status,
          ...(summary.title ? { title: summary.title } : {}),
          updatedAt: summary.lastEventAt,
          touchedFiles: [],
          counts: {
            turns: summary.counts.turns,
            toolCalls: summary.counts.toolCalls,
            filesChanged: summary.counts.filesChanged,
            linesAdded: summary.counts.linesAdded,
            linesRemoved: summary.counts.linesRemoved,
          },
        });
      }
      return { available: true, sessions };
    } catch {
      return null;
    }
  }

  const VALID_SEARCH_KINDS = new Set<ExplorerSearchKind>([
    'subsystem',
    'symbol',
    'file',
    'contract',
    'diagnostic',
  ]);

  function getOrComputeWarmReview(warm: WarmRepoState): {
    report: ChangeReviewReport;
    affectedTests: AffectedTestsReport | null;
  } {
    if (
      warm.cachedChangeReview &&
      warm.cachedChangeReview.overlayRevision === warm.overlayRevision &&
      warm.cachedChangeReview.preciseStatus === warm.preciseStatus
    ) {
      return {
        report: warm.cachedChangeReview.report,
        affectedTests: warm.cachedChangeReview.affectedTests,
      };
    }
    const report = analyzeChangeReview({
      sourceId: warm.entry.repoId,
      baseSnapshot: warm.baseSnapshot,
      workingTree: warm.overlay,
      afterSnapshot: warm.activeSnapshot,
      afterSymbols: warm.symbols,
      ...(warm.basePrecise ? { basePrecise: warm.basePrecise } : {}),
      ...(warm.afterPrecise ? { afterPrecise: warm.afterPrecise } : {}),
      baseLinks: warm.baseLinks,
      afterLinks: warm.sourceLinks,
      invariants: loadRepoInvariants(warm.activeSnapshot),
    });
    const affectedTests =
      report.changedFiles.length > 0
        ? selectAffectedTests({
            sourceId: warm.entry.repoId,
            baseSnapshot: warm.baseSnapshot,
            workingTree: warm.overlay,
            afterSnapshot: warm.activeSnapshot,
            afterSymbols: warm.symbols,
            ...(warm.afterPrecise ? { afterPrecise: warm.afterPrecise } : {}),
            afterLinks: warm.sourceLinks,
          })
        : null;
    warm.cachedChangeReview = {
      overlayRevision: warm.overlayRevision,
      preciseStatus: warm.preciseStatus,
      report,
      affectedTests,
    };
    return { report, affectedTests };
  }

  function getOrBuildSearchIndex(warm: WarmRepoState): BuiltSearchIndex {
    if (
      warm.searchIndex &&
      warm.searchIndex.overlayRevision === warm.overlayRevision &&
      warm.searchIndex.diagStamp === warm.diagStamp
    ) {
      return warm.searchIndex;
    }

    const entries: SearchIndexEntry[] = [];
    const sourceId = warm.entry.repoId;
    const commit = warm.activeSnapshot.commit;

    // 1. Subsystems
    for (const sub of warm.graph.subsystems) {
      const label = sub.label;
      const subtitle = `${sub.fileCount} files, ${sub.lineCount} lines (${sub.topLanguage})`;
      entries.push({
        hit: {
          kind: 'subsystem',
          id: sub.id,
          label,
          subtitle,
          subsystem: sub.label,
          nodeId: sub.id,
        },
        lowerLabel: label.toLowerCase(),
        lowerPath: label.toLowerCase(),
        lowerSub: subtitle.toLowerCase(),
        priority: 40,
      });
    }

    // 2. Files (strictly filtered against excluded/sensitive paths & safeRelPath)
    const fileLinesByPath = new Map<string, number>();
    for (const mf of warm.activeSnapshot.manifest.files) {
      const clean = safeRelPath(mf.path);
      if (!clean || clean !== mf.path) continue;
      if (excludeReason(clean) !== null || overlaySensitiveEntry(clean)) continue;
      fileLinesByPath.set(clean, Math.max(1, mf.lines));
      const base = basename(clean);
      const subParts = clean.split('/');
      const subLabel =
        subParts.length > 1
          ? subParts.slice(0, Math.min(2, subParts.length - 1)).join('/')
          : '(root)';
      entries.push({
        hit: {
          kind: 'file',
          id: `file:${clean}`,
          label: base,
          subtitle: clean,
          path: clean,
          subsystem: subLabel,
          loc: {
            sourceId,
            commit,
            path: clean,
            startLine: 1,
            endLine: Math.min(40, Math.max(1, mf.lines)),
          },
        },
        lowerLabel: base.toLowerCase(),
        lowerPath: clean.toLowerCase(),
        lowerSub: subLabel.toLowerCase(),
        priority: 30,
      });
    }

    // 3. Symbols (exported first, bounded to 25,000 for guaranteed < 15 ms p95 on 10k+ repos)
    let symAdded = 0;
    const MAX_INDEXED_SYMBOLS = 25_000;
    for (const passExported of [true, false]) {
      if (symAdded >= MAX_INDEXED_SYMBOLS) break;
      for (let i = 0; i < warm.symbols.decls.length; i++) {
        const d = warm.symbols.decls[i];
        if (!d || d.local || d.exported !== passExported) continue;
        const p = warm.symbols.pathOf(d);
        if (!fileLinesByPath.has(p)) continue;
        const maxLn = fileLinesByPath.get(p) ?? 1;
        const startLine = Math.max(1, Math.min(maxLn, d.line));
        const endLine = Math.max(startLine, Math.min(maxLn, d.endLine));
        const label = d.qualified || d.name;
        const subtitle = `${d.kind}${d.exported ? ' (exported)' : ''} in ${p}:${startLine}`;
        entries.push({
          hit: {
            kind: 'symbol',
            id: `sym:${d.id}`,
            label,
            subtitle,
            path: p,
            loc: { sourceId, commit, path: p, startLine, endLine },
          },
          lowerLabel: label.toLowerCase(),
          lowerPath: p.toLowerCase(),
          lowerSub: d.kind.toLowerCase(),
          priority: d.exported ? 35 : 20,
        });
        if (++symAdded >= MAX_INDEXED_SYMBOLS) break;
      }
    }

    // 4. Contracts (non-package endpoints, strictly filtered)
    let contractsAdded = 0;
    const seenContract = new Set<string>();
    for (const ep of warm.sourceLinks.endpoints) {
      if (ep.kind === 'package') continue;
      if (!fileLinesByPath.has(ep.path)) continue;
      const ck = `${ep.kind}:${ep.role}:${ep.key}:${ep.path}:${ep.line}`;
      if (seenContract.has(ck)) continue;
      seenContract.add(ck);
      const maxLn = fileLinesByPath.get(ep.path) ?? 1;
      const ln = Math.max(1, Math.min(maxLn, ep.line));
      const label = ep.key;
      const subtitle = `${ep.kind} (${ep.role}) in ${ep.path}:${ln}`;
      entries.push({
        hit: {
          kind: 'contract',
          id: `contract:${ck}`,
          label,
          subtitle,
          path: ep.path,
          loc: { sourceId, commit, path: ep.path, startLine: ln, endLine: ln },
        },
        lowerLabel: label.toLowerCase(),
        lowerPath: ep.path.toLowerCase(),
        lowerSub: `${ep.kind} ${ep.role}`.toLowerCase(),
        priority: 32,
      });
      if (++contractsAdded >= 2_000) break;
    }

    // 5. Diagnostics (from latest cached RepoDiagnostics report when available)
    if (warm.cachedDiagnostics) {
      for (const f of warm.cachedDiagnostics.findings.slice(0, 200)) {
        if (f.path && !fileLinesByPath.has(f.path)) continue;
        const primaryLoc = f.locs[0];
        const lineSuffix = primaryLoc ? `:${primaryLoc.startLine}` : '';
        const subtitle = `${f.category} (${f.severity}) in ${f.path}${lineSuffix}`;
        entries.push({
          hit: {
            kind: 'diagnostic',
            id: `diag:${f.id}`,
            label: f.title,
            subtitle,
            path: f.path,
            subsystem: f.subsystem,
            category: f.category,
            severity: f.severity,
            ...(primaryLoc ? { loc: primaryLoc } : {}),
          },
          lowerLabel: f.title.toLowerCase(),
          lowerPath: f.path.toLowerCase(),
          lowerSub: `${f.category} ${f.severity}`.toLowerCase(),
          priority: 38,
        });
      }
    }

    const built: BuiltSearchIndex = {
      overlayRevision: warm.overlayRevision,
      diagStamp: warm.diagStamp,
      entries,
    };
    warm.searchIndex = built;
    return built;
  }

  function stripControlChars(input: string): string {
    let out = '';
    for (let i = 0; i < input.length; i++) {
      const code = input.charCodeAt(i);
      out += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : (input[i] ?? ' ');
    }
    return out;
  }

  function runFastExplorerSearch(
    warm: WarmRepoState,
    rawQuery: string,
    kindsFilter: ReadonlySet<ExplorerSearchKind> | null,
    limit: number,
  ): {
    readonly hits: ExplorerSearchHit[];
    readonly totalIndexed: number;
    readonly elapsedMs: number;
  } {
    const started = performance.now();
    const index = getOrBuildSearchIndex(warm);
    const cleaned = stripControlChars(rawQuery).trim().slice(0, 160).toLowerCase();

    if (!cleaned) {
      const defaults: ExplorerSearchHit[] = [];
      for (const e of index.entries) {
        if (defaults.length >= limit) break;
        if (kindsFilter && !kindsFilter.has(e.hit.kind)) continue;
        defaults.push(e.hit);
      }
      return {
        hits: defaults,
        totalIndexed: index.entries.length,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      };
    }

    const tokens = cleaned.split(/\s+/).filter(Boolean).slice(0, 6);
    const firstTok = tokens[0];
    if (!firstTok) {
      return {
        hits: [],
        totalIndexed: index.entries.length,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      };
    }
    const scored: Array<{ score: number; hit: ExplorerSearchHit }> = [];

    for (const e of index.entries) {
      if (kindsFilter && !kindsFilter.has(e.hit.kind)) continue;
      // Fast single-token rejection before multi-token scoring
      const lblIdx = e.lowerLabel.indexOf(firstTok);
      const pathIdx = lblIdx >= 0 ? -1 : e.lowerPath.indexOf(firstTok);
      const subIdx = lblIdx >= 0 || pathIdx >= 0 ? -1 : e.lowerSub.indexOf(firstTok);
      if (lblIdx < 0 && pathIdx < 0 && subIdx < 0) continue;

      let allMatch = true;
      for (let ti = 1; ti < tokens.length; ti++) {
        const tok = tokens[ti];
        if (
          tok &&
          !e.lowerLabel.includes(tok) &&
          !e.lowerPath.includes(tok) &&
          !e.lowerSub.includes(tok)
        ) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;

      let score = e.priority;
      if (e.lowerLabel === cleaned) score += 100;
      else if (lblIdx === 0) score += 60;
      else if (lblIdx > 0) score += 30;
      else if (pathIdx === 0) score += 25;
      else if (pathIdx > 0) score += 15;
      else score += 5;

      scored.push({ score, hit: e.hit });
      if (scored.length >= 250 && score >= 95) {
        // Early-exit only if we already accumulated a strong candidate pool.
        if (scored.length >= 400) break;
      }
    }

    scored.sort((a, b) => b.score - a.score || a.hit.label.localeCompare(b.hit.label));
    return {
      hits: scored.slice(0, limit).map((s) => s.hit),
      totalIndexed: index.entries.length,
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  function summarizeEntry(entry: PersistedRepoEntry, warm?: WarmRepoState): ExplorerRepoSummary {
    return {
      repoId: entry.repoId,
      displayName: entry.displayName,
      commit: warm?.baseSnapshot.commit ?? '',
      dirty: warm?.overlay ? warm.overlay.summary().dirty : false,
      trustZone: entry.trustZone,
      ndaLock: entry.ndaLock,
      allowPersonalRecall: entry.allowPersonalRecall,
      readOnly: false,
      preciseStatus: warm?.preciseStatus ?? 'idle',
      compilerBacked: Boolean(warm?.afterPrecise),
      compilerBuildComplete: warm?.preciseBuildComplete ?? null,
      compilerOpenSites: warm?.preciseOpenSites ?? null,
      checkpointHit: warm?.preciseCheckpointHit === true,
    };
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!isExplorerPath(url.pathname)) return false;

    try {
      // GET /api/explorer/qos
      if (req.method === 'GET' && url.pathname === '/api/explorer/qos') {
        sendJson(res, 200, {
          qos: qos.stats(),
          sseClients: sseClients.size,
          watchers: watchers.size,
        });
        return true;
      }

      // GET /api/explorer/events?repoId=<16-hex>&watch=true|false
      if (req.method === 'GET' && url.pathname === '/api/explorer/events') {
        const repoId = (url.searchParams.get('repoId') ?? '').trim();
        if (!REPO_ID_RE.test(repoId)) {
          sendJson(res, 400, { error: 'repoId must be a 16-hex repository id.' });
          return true;
        }
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          sendJson(res, 429, { error: 'Maximum Explorer SSE subscriber limit reached.' });
          return true;
        }
        const warm = await ensureWarmRepo(repoId, false);
        const enableWatch = url.searchParams.get('watch') !== 'false';
        const releaseWatcher = enableWatch ? retainRepoWatcher(warm) : () => {};

        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const client: SseClient = {
          repoId,
          res,
          heartbeat: setInterval(() => {
            sendSseEvent(client, 'heartbeat', { ts: Date.now() });
          }, 25_000),
        };
        client.heartbeat.unref();
        sseClients.add(client);

        sendSseEvent(
          client,
          'connected',
          scrubDeep(
            {
              repo: summarizeEntry(warm.entry, warm),
              watching: enableWatch,
              overlayRevision: warm.overlayRevision,
            },
            warm.scrubRoots,
          ),
        );

        const cleanup = (): void => {
          clearInterval(client.heartbeat);
          sseClients.delete(client);
          releaseWatcher();
        };
        req.once('close', cleanup);
        res.once('close', cleanup);
        return true;
      }

      // POST /api/explorer/precise/upgrade
      if (req.method === 'POST' && url.pathname === '/api/explorer/precise/upgrade') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await ensureWarmRepo(repoId, false);
        rebuildWarmWorkingTree(warm);
        const wait = body.wait === true;
        const force = body.force === true;
        const promise = schedulePreciseUpgrade(warm, force);
        if (wait) await promise;
        sendJson(
          res,
          200,
          scrubDeep({ repo: summarizeEntry(warm.entry, warm), qos: qos.stats() }, warm.scrubRoots),
        );
        return true;
      }

      // GET /api/explorer/repos
      if (req.method === 'GET' && url.pathname === '/api/explorer/repos') {
        const known = discoverKnownRepos();
        const repos: ExplorerRepoSummary[] = [];
        for (const entry of known.values()) {
          repos.push(summarizeEntry(entry, warmRepos.get(entry.repoId)));
        }
        sendJson(res, 200, { repos });
        return true;
      }

      // POST /api/explorer/repos/register
      if (req.method === 'POST' && url.pathname === '/api/explorer/repos/register') {
        const body = await readJsonBody(req);
        if (typeof body.path !== 'string' || body.path.trim().length === 0) {
          sendJson(res, 400, { error: 'path is required.' });
          return true;
        }
        const realRoot = resolveGitRepoRoot(body.path.trim());
        const trustZone =
          body.trustZone !== undefined ? parseTrustZone(body.trustZone) : 'personal';
        if (!trustZone) {
          sendJson(res, 400, { error: 'Invalid trustZone.' });
          return true;
        }
        const repoId = folderId(realRoot);
        const label = displayName(
          typeof body.label === 'string' && body.label.trim().length > 0
            ? body.label.trim()
            : basename(realRoot),
          'repository',
        );
        const entry: PersistedRepoEntry = {
          repoId,
          realRoot,
          displayName: label,
          trustZone,
          ndaLock: body.ndaLock === true,
          allowPersonalRecall: body.allowPersonalRecall === true,
        };
        const persisted = loadPersistedRepos();
        persisted.set(repoId, entry);
        savePersistedRepos(persisted);
        warmRepos.delete(repoId);
        const warm = await ensureWarmRepo(repoId, true);
        sendJson(res, 200, { repo: summarizeEntry(entry, warm) });
        return true;
      }

      // POST /api/explorer/graph/overview
      if (req.method === 'POST' && url.pathname === '/api/explorer/graph/overview') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await qos.schedule({ lane: 'interactive-ui', label: 'graph.overview' }, () =>
          ensureWarmRepo(repoId),
        );
        const ws = await resolveWorkspaceLinksForRequest(warm, body.workspaceRepoIds);
        const depth = body.depth === 0 ? 0 : 1;
        const lens = body.lens !== undefined ? normalizeLens(body.lens, depth) : null;
        const activeGraph = ws.workspaceLinksAfter
          ? buildUnderstandingGraph({
              sourceId: warm.entry.repoId,
              snapshot: warm.activeSnapshot,
              symbols: warm.symbols,
              precise: warm.afterPrecise,
              sourceLinks: warm.sourceLinks,
              workspaceLinks: ws.workspaceLinksAfter,
            })
          : warm.graph;
        const overview = graphOverview(activeGraph, {
          depth,
          ...(lens ? { lens } : {}),
          profile: 'canvas',
        });
        const roots = collectScrubRoots([warm.entry.realRoot, ...ws.extraScrubRoots]);
        sendJson(
          res,
          200,
          scrubDeep(
            {
              repo: summarizeEntry(warm.entry, warm),
              ...(ws.attachedSummaries.length > 0 ? { attachedRepos: ws.attachedSummaries } : {}),
              overview,
            },
            roots,
          ),
        );
        return true;
      }

      // POST /api/explorer/graph/expand
      if (req.method === 'POST' && url.pathname === '/api/explorer/graph/expand') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : '';
        if (!nodeId) {
          sendJson(res, 400, { error: 'nodeId is required.' });
          return true;
        }
        const warm =
          warmRepos.get(repoId) ??
          (await qos.schedule({ lane: 'live-call', label: 'graph.expand' }, () =>
            ensureWarmRepo(repoId),
          ));
        const lens = body.lens !== undefined ? normalizeLens(body.lens, 1) : null;
        const cacheKey = `${warm.overlayRevision}:${warm.preciseStatus}:${nodeId}:${lens ? JSON.stringify(lens) : ''}`;
        const cachedPayload = warm.expandCache.get(cacheKey);
        if (cachedPayload !== undefined) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(cachedPayload);
          return true;
        }
        const expanded = graphExpand(warm.graph, nodeId, { ...(lens ? { lens } : {}) });
        if (!expanded) {
          sendJson(res, 404, { error: `Unknown nodeId: ${nodeId}` });
          return true;
        }
        // Progressive disclosure wire cap (Track 2): expanding a subsystem returns bounded
        // file summaries (full declarations remain available when expanding a `file:` node).
        const boundedExpanded =
          expanded.kind === 'subsystem' && expanded.childFiles && expanded.childFiles.length > 0
            ? {
                ...expanded,
                childFiles: expanded.childFiles.slice(0, 48).map((f) => ({
                  ...f,
                  declarations: f.declarations.slice(0, 6),
                  endpoints: f.endpoints.slice(0, 8),
                })),
              }
            : expanded;
        const serialized = JSON.stringify(
          scrubDeep({ expanded: boundedExpanded }, warm.scrubRoots),
        );
        if (warm.expandCache.size >= 64) {
          const oldest = warm.expandCache.keys().next().value;
          if (oldest !== undefined) warm.expandCache.delete(oldest);
        }
        warm.expandCache.set(cacheKey, serialized);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(serialized);
        return true;
      }

      // POST /api/explorer/graph/trace
      if (req.method === 'POST' && url.pathname === '/api/explorer/graph/trace') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await qos.schedule({ lane: 'interactive-ui', label: 'graph.trace' }, () =>
          ensureWarmRepo(repoId),
        );
        const ws = await resolveWorkspaceLinksForRequest(warm, body.workspaceRepoIds);
        const symbol = typeof body.symbol === 'string' ? body.symbol.trim() : undefined;
        const path =
          typeof body.file === 'string' && body.file.trim().length > 0
            ? (safeRelPath(body.file.trim()) ?? undefined)
            : typeof body.path === 'string' && body.path.trim().length > 0
              ? (safeRelPath(body.path.trim()) ?? undefined)
              : undefined;
        const line =
          typeof body.line === 'number' && Number.isInteger(body.line) && body.line >= 1
            ? body.line
            : undefined;
        const maxHops =
          typeof body.maxHops === 'number' && Number.isInteger(body.maxHops)
            ? Math.max(1, Math.min(16, body.maxHops))
            : 8;
        const activeGraph = ws.workspaceLinksAfter
          ? buildUnderstandingGraph({
              sourceId: warm.entry.repoId,
              snapshot: warm.activeSnapshot,
              symbols: warm.symbols,
              precise: warm.afterPrecise,
              sourceLinks: warm.sourceLinks,
              workspaceLinks: ws.workspaceLinksAfter,
            })
          : warm.graph;
        const trace = graphTrace(activeGraph, {
          ...(symbol ? { symbol } : {}),
          ...(path ? { path } : {}),
          ...(line !== undefined ? { line } : {}),
          maxHops,
        });
        sendJson(
          res,
          200,
          scrubDeep({ trace }, collectScrubRoots([warm.entry.realRoot, ...ws.extraScrubRoots])),
        );
        return true;
      }

      // POST /api/explorer/graph/impact
      if (req.method === 'POST' && url.pathname === '/api/explorer/graph/impact') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await qos.schedule({ lane: 'interactive-ui', label: 'graph.impact' }, () =>
          ensureWarmRepo(repoId),
        );
        const ws = await resolveWorkspaceLinksForRequest(warm, body.workspaceRepoIds);
        const symbol = typeof body.symbol === 'string' ? body.symbol.trim() : undefined;
        const file =
          typeof body.file === 'string' && body.file.trim().length > 0
            ? (safeRelPath(body.file.trim()) ?? undefined)
            : undefined;
        const direction =
          body.direction === 'forward' || body.direction === 'both' ? body.direction : 'reverse';
        const maxHops =
          typeof body.maxHops === 'number' && Number.isInteger(body.maxHops)
            ? Math.max(1, Math.min(8, body.maxHops))
            : 5;
        const activeGraph = ws.workspaceLinksAfter
          ? buildUnderstandingGraph({
              sourceId: warm.entry.repoId,
              snapshot: warm.activeSnapshot,
              symbols: warm.symbols,
              precise: warm.afterPrecise,
              sourceLinks: warm.sourceLinks,
              workspaceLinks: ws.workspaceLinksAfter,
            })
          : warm.graph;
        const impact = graphImpact(activeGraph, {
          ...(symbol ? { symbol } : {}),
          ...(file ? { file } : {}),
          direction,
          maxHops,
        });
        sendJson(
          res,
          200,
          scrubDeep({ impact }, collectScrubRoots([warm.entry.realRoot, ...ws.extraScrubRoots])),
        );
        return true;
      }

      // POST /api/explorer/context/pack
      if (req.method === 'POST' && url.pathname === '/api/explorer/context/pack') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await ensureWarmRepo(repoId);
        const query =
          typeof body.query === 'string' && body.query.trim().length > 0
            ? body.query.trim().slice(0, 500)
            : undefined;
        const symbolNames = Array.isArray(body.symbolNames)
          ? body.symbolNames
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .slice(0, 32)
          : undefined;
        const locs = parseLocArray(body.locs, 'locs');
        const alreadyShown = parseLocArray(body.alreadyShown, 'alreadyShown');
        const prefixes = parsePrefixes(body.prefixes);
        const budgetTokens =
          typeof body.budgetTokens === 'number' && Number.isInteger(body.budgetTokens)
            ? Math.max(200, Math.min(24_000, body.budgetTokens))
            : 2_400;
        if (query && !warm.lexical) {
          warm.lexical = LexicalIndex.build(warm.activeSnapshot);
        }
        const pack = packContext({
          snapshot: warm.activeSnapshot,
          sourceId: warm.entry.repoId,
          symbols: warm.symbols,
          ...(warm.lexical ? { lexical: warm.lexical } : {}),
          workingTree: warm.overlay,
          ...(query ? { query } : {}),
          ...(symbolNames && symbolNames.length > 0 ? { symbolNames } : {}),
          ...(locs && locs.length > 0 ? { locs } : {}),
          ...(alreadyShown && alreadyShown.length > 0 ? { alreadyShown } : {}),
          ...(prefixes ? { prefixes } : {}),
          budgetTokens,
        });
        sendJson(res, 200, scrubDeep({ pack }, warm.scrubRoots));
        return true;
      }

      // GET|POST /api/explorer/search (instant Jump Palette search across subsystems, symbols, files, contracts, diagnostics)
      if (
        (req.method === 'GET' || req.method === 'POST') &&
        url.pathname === '/api/explorer/search'
      ) {
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const repoId = (
          req.method === 'POST'
            ? typeof body.repoId === 'string'
              ? body.repoId
              : ''
            : (url.searchParams.get('repoId') ?? '')
        ).trim();
        if (!REPO_ID_RE.test(repoId)) {
          sendJson(res, 400, { error: 'Valid 16-hex repoId is required.' });
          return true;
        }
        const rawQ =
          req.method === 'POST'
            ? typeof body.query === 'string'
              ? body.query
              : typeof body.q === 'string'
                ? body.q
                : ''
            : (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '');
        const rawLimit =
          req.method === 'POST'
            ? typeof body.limit === 'number'
              ? body.limit
              : 24
            : Number(url.searchParams.get('limit') ?? 24);
        const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(50, rawLimit) : 24;

        let kindsFilter: Set<ExplorerSearchKind> | null = null;
        const rawKinds =
          req.method === 'POST'
            ? Array.isArray(body.kinds)
              ? body.kinds
              : null
            : (url.searchParams.get('kinds')?.split(',').filter(Boolean) ?? null);
        if (rawKinds && rawKinds.length > 0) {
          kindsFilter = new Set<ExplorerSearchKind>();
          for (const k of rawKinds) {
            if (typeof k === 'string' && VALID_SEARCH_KINDS.has(k as ExplorerSearchKind)) {
              kindsFilter.add(k as ExplorerSearchKind);
            }
          }
          if (kindsFilter.size === 0) kindsFilter = null;
        }

        const warm = await qos.schedule({ lane: 'interactive-ui', label: 'explorer.search' }, () =>
          ensureWarmRepo(repoId, false),
        );
        // Fail-closed TrustZone isolation check when caller asserts a TrustZone.
        const reqZoneRaw =
          req.method === 'POST' ? body.trustZone : (url.searchParams.get('trustZone') ?? undefined);
        if (reqZoneRaw !== undefined) {
          const parsedZone = parseTrustZone(reqZoneRaw);
          if (!parsedZone || parsedZone !== warm.entry.trustZone) {
            sendJson(res, 403, { error: 'Search blocked by TrustZone isolation policy.' });
            return true;
          }
        }
        const searchRes = runFastExplorerSearch(warm, rawQ, kindsFilter, limit);
        sendJson(
          res,
          200,
          scrubDeep(
            {
              repoId: warm.entry.repoId,
              trustZone: warm.entry.trustZone,
              ndaLock: warm.entry.ndaLock,
              query: stripControlChars(rawQ).trim().slice(0, 160),
              totalIndexed: searchRes.totalIndexed,
              elapsedMs: searchRes.elapsedMs,
              hits: searchRes.hits,
            },
            warm.scrubRoots,
          ),
        );
        return true;
      }

      // POST /api/explorer/review/change
      if (req.method === 'POST' && url.pathname === '/api/explorer/review/change') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await qos.schedule({ lane: 'interactive-ui', label: 'review.change' }, () =>
          ensureWarmRepo(repoId, true),
        );
        const ws = await resolveWorkspaceLinksForRequest(warm, body.workspaceRepoIds);
        const prefixes = parsePrefixes(body.prefixes);
        let customInvariants: InvariantRule[] | undefined;
        if (body.invariants !== undefined) {
          const parsed = parseInvariantConfig(body.invariants);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return true;
          }
          customInvariants = parsed.rules;
        }
        const sessions = loadSessionsForRepo(warm.entry.realRoot);
        const review = analyzeChangeReview({
          sourceId: warm.entry.repoId,
          baseSnapshot: warm.baseSnapshot,
          workingTree: warm.overlay,
          afterSnapshot: warm.activeSnapshot,
          afterSymbols: warm.symbols,
          ...(warm.basePrecise ? { basePrecise: warm.basePrecise } : {}),
          ...(warm.afterPrecise ? { afterPrecise: warm.afterPrecise } : {}),
          baseLinks: warm.baseLinks,
          afterLinks: warm.sourceLinks,
          ...(ws.workspaceLinksBefore ? { workspaceLinksBefore: ws.workspaceLinksBefore } : {}),
          ...(ws.workspaceLinksAfter ? { workspaceLinksAfter: ws.workspaceLinksAfter } : {}),
          sessions,
          ...(prefixes ? { prefixes } : {}),
          ...(customInvariants ? { invariants: customInvariants } : {}),
        });
        const affectedTests = selectAffectedTests({
          sourceId: warm.entry.repoId,
          baseSnapshot: warm.baseSnapshot,
          workingTree: warm.overlay,
          afterSnapshot: warm.activeSnapshot,
          afterSymbols: warm.symbols,
          ...(warm.afterPrecise ? { afterPrecise: warm.afterPrecise } : {}),
          afterLinks: warm.sourceLinks,
          ...(prefixes ? { prefixes } : {}),
        });
        const constraints = exportConstraints(review);
        sendJson(
          res,
          200,
          scrubDeep(
            {
              repo: summarizeEntry(warm.entry, warm),
              ...(ws.attachedSummaries.length > 0 ? { attachedRepos: ws.attachedSummaries } : {}),
              review,
              affectedTests,
              constraints,
            },
            collectScrubRoots([warm.entry.realRoot, ...ws.extraScrubRoots]),
          ),
        );
        return true;
      }

      // POST /api/explorer/review/export (SARIF 2.1.0 or Markdown export for ChangeReview)
      if (req.method === 'POST' && url.pathname === '/api/explorer/review/export') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const format =
          body.format === 'sarif' ? 'sarif' : body.format === 'markdown' ? 'markdown' : null;
        if (!format) {
          sendJson(res, 400, { error: 'format must be "sarif" or "markdown".' });
          return true;
        }
        const warm = await qos.schedule({ lane: 'interactive-ui', label: 'review.export' }, () =>
          ensureWarmRepo(repoId, true),
        );
        const prefixes = parsePrefixes(body.prefixes);
        const review = analyzeChangeReview({
          sourceId: warm.entry.repoId,
          baseSnapshot: warm.baseSnapshot,
          workingTree: warm.overlay,
          afterSnapshot: warm.activeSnapshot,
          afterSymbols: warm.symbols,
          ...(warm.basePrecise ? { basePrecise: warm.basePrecise } : {}),
          ...(warm.afterPrecise ? { afterPrecise: warm.afterPrecise } : {}),
          baseLinks: warm.baseLinks,
          afterLinks: warm.sourceLinks,
          ...(prefixes ? { prefixes } : {}),
        });
        const scrubRoots = collectScrubRoots([warm.entry.realRoot]);
        const safeLabel = warm.entry.displayName.replace(/[^A-Za-z0-9._-]/g, '-');
        if (format === 'sarif') {
          const sarif = formatChangeReviewSarif(review, {
            repoLabel: warm.entry.displayName,
            scrubRoots,
          });
          sendJson(
            res,
            200,
            scrubDeep(
              {
                format: 'sarif',
                filename: `${safeLabel}-change-review.sarif.json`,
                content: JSON.stringify(sarif, null, 2),
                sarif,
              },
              scrubRoots,
            ),
          );
          return true;
        }
        const markdown = formatChangeReviewMarkdown(review, {
          repoLabel: warm.entry.displayName,
          scrubRoots,
        });
        sendJson(
          res,
          200,
          scrubDeep(
            {
              format: 'markdown',
              filename: `${safeLabel}-change-review.md`,
              content: markdown,
            },
            scrubRoots,
          ),
        );
        return true;
      }

      // POST /api/explorer/diagnostics/repo
      if (req.method === 'POST' && url.pathname === '/api/explorer/diagnostics/repo') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await qos.schedule({ lane: 'interactive-ui', label: 'diagnostics.repo' }, () =>
          ensureWarmRepo(repoId, true),
        );
        const ws = await resolveWorkspaceLinksForRequest(warm, body.workspaceRepoIds);
        const prefixes = parsePrefixes(body.prefixes);
        let categories: DiagnosticCategory[] | undefined;
        if (Array.isArray(body.categories) && body.categories.length > 0) {
          categories = [];
          for (const c of body.categories) {
            if (typeof c !== 'string' || !VALID_DIAG_CATEGORIES.has(c as DiagnosticCategory)) {
              sendJson(res, 400, { error: `Unknown diagnostic category: ${String(c)}` });
              return true;
            }
            categories.push(c as DiagnosticCategory);
          }
        }
        const maxPerCategory =
          typeof body.maxPerCategory === 'number' && Number.isInteger(body.maxPerCategory)
            ? Math.max(1, Math.min(50, body.maxPerCategory))
            : 12;
        const roots = collectScrubRoots([warm.entry.realRoot, ...ws.extraScrubRoots]);
        const diagnostics = analyzeRepoDiagnostics({
          sourceId: warm.entry.repoId,
          snapshot: warm.activeSnapshot,
          symbols: warm.symbols,
          ...(warm.afterPrecise ? { precise: warm.afterPrecise } : {}),
          sourceLinks: warm.sourceLinks,
          ...(ws.workspaceLinksAfter ? { workspaceLinks: ws.workspaceLinksAfter } : {}),
          repoRoot: warm.entry.realRoot,
          ...(prefixes ? { prefixes } : {}),
          ...(categories ? { categories } : {}),
          maxPerCategory,
        });
        if (!categories && !prefixes) {
          warm.cachedDiagnostics = diagnostics;
          warm.diagStamp++;
        }
        const dataflow =
          !categories || categories.includes('boundary-dataflow')
            ? analyzeBoundaryDataflow({
                sourceId: warm.entry.repoId,
                snapshot: warm.activeSnapshot,
                symbols: warm.symbols,
                ...(warm.afterPrecise ? { precise: warm.afterPrecise } : {}),
                ...(prefixes ? { prefixes } : {}),
                scrubRoots: roots,
              })
            : undefined;
        sendJson(
          res,
          200,
          scrubDeep(
            {
              repo: summarizeEntry(warm.entry, warm),
              ...(ws.attachedSummaries.length > 0 ? { attachedRepos: ws.attachedSummaries } : {}),
              diagnostics,
              ...(dataflow ? { dataflow } : {}),
            },
            roots,
          ),
        );
        return true;
      }

      // GET /api/explorer/catalog/repos
      if (req.method === 'GET' && url.pathname === '/api/explorer/catalog/repos') {
        const policy = parseTrustPolicy({
          trustZone: url.searchParams.get('trustZone') ?? undefined,
          allowPersonal: url.searchParams.get('allowPersonal') === 'true',
          ndaLock: url.searchParams.get('ndaLock') === 'true',
          audit: url.searchParams.get('audit') === 'true',
        });
        const listed = getCatalog().listRepos(policy, { limit: 60 });
        sendJson(res, 200, scrubDeep(listed, collectScrubRoots()));
        return true;
      }

      // POST /api/explorer/catalog/roots
      if (req.method === 'POST' && url.pathname === '/api/explorer/catalog/roots') {
        const body = await readJsonBody(req);
        const report = getCatalog().addRoot({
          path: body.path,
          trustZone: body.trustZone ?? 'oss-reference',
          ...(body.label !== undefined ? { label: body.label } : {}),
        });
        sendJson(res, 200, scrubDeep({ report }, collectScrubRoots()));
        return true;
      }

      // POST /api/explorer/catalog/recall
      if (req.method === 'POST' && url.pathname === '/api/explorer/catalog/recall') {
        const body = await readJsonBody(req);
        const policy = parseTrustPolicy(body);
        const query = typeof body.query === 'string' ? body.query.slice(0, 240) : '';
        const limit =
          typeof body.limit === 'number' && Number.isInteger(body.limit)
            ? Math.max(1, Math.min(50, body.limit))
            : 12;
        const result = getCatalog().recall({ query, limit }, policy);
        sendJson(res, 200, scrubDeep(result, collectScrubRoots()));
        return true;
      }

      // POST /api/explorer/catalog/compare
      if (req.method === 'POST' && url.pathname === '/api/explorer/catalog/compare') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const referenceCatalogId =
          typeof body.referenceCatalogId === 'string' ? body.referenceCatalogId.trim() : '';
        if (!/^[0-9a-f]{16}$/.test(referenceCatalogId)) {
          sendJson(res, 400, { error: 'referenceCatalogId must be a 16-hex opaque catalog id.' });
          return true;
        }
        const warm = await ensureWarmRepo(repoId);
        const policy = parseTrustPolicy(body, warm.entry);
        const cat = getCatalog();
        const refMeta = cat.getRepo(referenceCatalogId, policy);
        if (!refMeta || !canMountFromTrustZone(refMeta.trustZone, policy)) {
          sendJson(res, 403, {
            error: policy.ndaLock
              ? 'Cross-repository comparison blocked: NDA lock is enabled for this workspace.'
              : 'Cross-repository comparison blocked by TrustZone isolation policy.',
          });
          return true;
        }
        const refResolved = cat.resolveRepoRootForHydration(referenceCatalogId, policy);
        if (!refResolved) {
          sendJson(res, 403, {
            error: 'Reference repository is not accessible under the active TrustZone policy.',
          });
          return true;
        }
        const refBuilt = await buildSnapshot({
          repoRoot: refResolved.realRoot,
          snapshotsRoot,
          repoId: refMeta.catalogId,
        });
        const refSnap = openSnapshot(refBuilt.dir);
        const topic =
          typeof body.topic === 'string' && body.topic.trim().length > 0
            ? body.topic.trim().slice(0, 120)
            : undefined;
        const compared = buildComparisonView({
          active: {
            sourceId: warm.entry.repoId,
            label: warm.entry.displayName,
            snapshot: warm.activeSnapshot,
            symbols: warm.symbols,
          },
          reference: {
            sourceId: refMeta.catalogId,
            label: refMeta.displayName,
            snapshot: refSnap,
          },
          ...(topic ? { topic } : {}),
          profile: 'canvas',
        });
        if (!compared.ok) {
          sendJson(res, 422, { error: compared.reason });
          return true;
        }
        sendJson(
          res,
          200,
          scrubDeep(
            {
              active: summarizeEntry(warm.entry, warm),
              reference: {
                catalogId: refMeta.catalogId,
                displayName: refMeta.displayName,
                commit: refSnap.commit,
                trustZone: refMeta.trustZone,
                role: 'reference',
                readOnly: true,
              },
              view: compared.view,
            },
            collectScrubRoots([warm.entry.realRoot, refResolved.realRoot]),
          ),
        );
        return true;
      }

      // GET /api/explorer/remote/catalog
      if (req.method === 'GET' && url.pathname === '/api/explorer/remote/catalog') {
        sendJson(res, 200, { curated: CURATED_OSS_REFERENCES });
        return true;
      }

      // POST /api/explorer/remote/tour
      if (req.method === 'POST' && url.pathname === '/api/explorer/remote/tour') {
        const body = await readJsonBody(req);
        const maxSteps =
          typeof body.maxSteps === 'number' && Number.isInteger(body.maxSteps)
            ? Math.max(1, Math.min(24, body.maxSteps))
            : 8;
        const curatedId =
          typeof body.curatedId === 'string' && body.curatedId.trim().length > 0
            ? body.curatedId.trim()
            : undefined;
        const rawUrl =
          typeof body.url === 'string' && body.url.trim().length > 0 ? body.url.trim() : undefined;
        const mode = body.mode === 'git' ? 'git' : 'tarball';

        if (curatedId || rawUrl) {
          const curated = curatedId
            ? CURATED_OSS_REFERENCES.find((c) => c.id === curatedId || c.name === curatedId)
            : undefined;
          if (curatedId && !curated) {
            sendJson(res, 404, { error: `Unknown curated OSS reference: ${curatedId}` });
            return true;
          }
          ensureDirs();
          const remote = await fetchRemoteSnapshot({
            url: curated ? (mode === 'git' ? curated.url : curated.tarballUrl) : (rawUrl ?? ''),
            mode,
            ...(typeof body.ref === 'string' && body.ref.trim()
              ? { ref: body.ref.trim() }
              : curated
                ? { ref: curated.defaultRef }
                : {}),
            ...(curated ? { displayName: curated.name } : {}),
            snapshotsRoot: remoteSnapshotsRoot,
          });
          const tour = buildGuidedTour({
            sourceId: remote.sourceId,
            title: `${remote.displayName} Architecture Tour`,
            snapshot: remote.snapshot,
            trustZone: remote.trustZone,
            profile: 'canvas',
            maxSteps,
          });
          sendJson(
            res,
            200,
            scrubDeep(
              {
                sourceId: remote.sourceId,
                displayName: remote.displayName,
                commit: remote.commit,
                trustZone: remote.trustZone,
                readOnly: true,
                valid: tour.valid,
                view: tour.view,
              },
              collectScrubRoots(),
            ),
          );
          return true;
        }

        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await ensureWarmRepo(repoId);
        const tour = buildGuidedTour({
          sourceId: warm.entry.repoId,
          title: `${warm.entry.displayName} Architecture Tour`,
          snapshot: warm.baseSnapshot,
          symbols: warm.symbols,
          trustZone: warm.entry.trustZone,
          profile: 'canvas',
          maxSteps,
        });
        sendJson(
          res,
          200,
          scrubDeep(
            {
              sourceId: warm.entry.repoId,
              displayName: warm.entry.displayName,
              commit: warm.baseSnapshot.commit,
              trustZone: warm.entry.trustZone,
              readOnly: true,
              valid: tour.valid,
              view: tour.view,
            },
            collectScrubRoots([warm.entry.realRoot]),
          ),
        );
        return true;
      }

      // POST /api/explorer/invariants/verify
      if (req.method === 'POST' && url.pathname === '/api/explorer/invariants/verify') {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await ensureWarmRepo(repoId, true);
        let rules = loadRepoInvariants(warm.activeSnapshot);
        if (body.rules !== undefined) {
          const parsed = parseInvariantConfig(body.rules);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return true;
          }
          rules = [...rules, ...parsed.rules];
        }
        const report = verifyInvariants({
          sourceId: warm.entry.repoId,
          snapshot: warm.activeSnapshot,
          rules,
          symbols: warm.symbols,
          precise: warm.afterPrecise,
          sourceLinks: warm.sourceLinks,
        });
        sendJson(res, 200, scrubDeep({ report }, collectScrubRoots([warm.entry.realRoot])));
        return true;
      }

      // GET /api/explorer/drift?repoId=...
      if (req.method === 'GET' && url.pathname === '/api/explorer/drift') {
        const repoId = (url.searchParams.get('repoId') ?? '').trim();
        const warm = await ensureWarmRepo(repoId, false);
        const tzRaw = url.searchParams.get('trustZone');
        let trustZone = warm.entry.trustZone;
        if (tzRaw !== null && tzRaw.trim().length > 0) {
          const parsedTz = parseTrustZone(tzRaw);
          if (!parsedTz) {
            sendJson(res, 400, { error: 'Invalid trustZone query parameter.' });
            return true;
          }
          if (parsedTz !== warm.entry.trustZone) {
            sendJson(res, 403, { error: 'Drift partition blocked by TrustZone isolation policy.' });
            return true;
          }
          trustZone = parsedTz;
        }
        const workspaceId =
          (url.searchParams.get('workspaceId') ?? '').trim().slice(0, 64) || warm.entry.repoId;
        const limitRaw = Number(url.searchParams.get('limit') ?? 30);
        const limit = Number.isInteger(limitRaw) ? Math.max(1, Math.min(100, limitRaw)) : 30;
        const store = getDriftStore();
        const drift = store.analyzeDrift({
          trustZone,
          workspaceId,
          sourceId: warm.entry.repoId,
        });
        const snapshots = store.listSnapshots(
          { trustZone, workspaceId, sourceId: warm.entry.repoId },
          limit,
        );
        const repoCtx: SessionAttributionRepoContext = {
          repoId: warm.entry.repoId,
          realRoot: warm.entry.realRoot,
          trustZone,
          baseSnapshot: warm.baseSnapshot,
          activeSnapshot: warm.activeSnapshot,
          overlay: warm.overlay,
          symbols: warm.symbols,
          baseLinks: warm.baseLinks,
          sourceLinks: warm.sourceLinks,
          basePrecise: warm.basePrecise,
          afterPrecise: warm.afterPrecise,
          scrubRoots: warm.scrubRoots,
        };
        const { report: cachedReview } = getOrComputeWarmReview(warm);
        const sessionAttributions = syncRepoSessionAttributions({
          store: options.store,
          repo: repoCtx,
          driftStore: store,
          workspaceId,
          limit: 16,
          precomputedReview: cachedReview,
        });
        sendJson(
          res,
          200,
          scrubDeep(
            { repo: summarizeEntry(warm.entry, warm), drift, snapshots, sessionAttributions },
            collectScrubRoots([warm.entry.realRoot]),
          ),
        );
        return true;
      }

      // POST /api/explorer/drift or POST /api/explorer/drift/analyze
      if (
        req.method === 'POST' &&
        (url.pathname === '/api/explorer/drift' || url.pathname === '/api/explorer/drift/analyze')
      ) {
        const body = await readJsonBody(req);
        const repoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        const warm = await ensureWarmRepo(repoId, true);
        let trustZone = warm.entry.trustZone;
        if (body.trustZone !== undefined && body.trustZone !== '') {
          const parsedTz = parseTrustZone(body.trustZone);
          if (!parsedTz) {
            sendJson(res, 400, { error: 'Invalid trustZone value.' });
            return true;
          }
          if (parsedTz !== warm.entry.trustZone) {
            sendJson(res, 403, { error: 'Drift partition blocked by TrustZone isolation policy.' });
            return true;
          }
          trustZone = parsedTz;
        }
        const workspaceId =
          typeof body.workspaceId === 'string' && body.workspaceId.trim().length > 0
            ? body.workspaceId.trim().slice(0, 64)
            : warm.entry.repoId;
        const store = getDriftStore();
        if (body.record === true) {
          const rules = loadRepoInvariants(warm.activeSnapshot);
          const invReport =
            rules.length > 0
              ? verifyInvariants({
                  sourceId: warm.entry.repoId,
                  snapshot: warm.activeSnapshot,
                  rules,
                  symbols: warm.symbols,
                  precise: warm.afterPrecise,
                  sourceLinks: warm.sourceLinks,
                })
              : null;
          const metrics = computeStructuralMetrics({
            snapshot: warm.activeSnapshot,
            sourceLinks: warm.sourceLinks,
            precise: warm.afterPrecise,
            invariants: invReport,
            ...(typeof body.sessionId === 'string' && body.sessionId.trim().length > 0
              ? { sessionId: body.sessionId.trim().slice(0, 64) }
              : {}),
          });
          store.recordSnapshot({ trustZone, workspaceId, sourceId: warm.entry.repoId }, metrics);
        }
        const drift = store.analyzeDrift({
          trustZone,
          workspaceId,
          sourceId: warm.entry.repoId,
        });
        const snapshots = store.listSnapshots(
          { trustZone, workspaceId, sourceId: warm.entry.repoId },
          30,
        );
        const repoCtx: SessionAttributionRepoContext = {
          repoId: warm.entry.repoId,
          realRoot: warm.entry.realRoot,
          trustZone,
          baseSnapshot: warm.baseSnapshot,
          activeSnapshot: warm.activeSnapshot,
          overlay: warm.overlay,
          symbols: warm.symbols,
          baseLinks: warm.baseLinks,
          sourceLinks: warm.sourceLinks,
          basePrecise: warm.basePrecise,
          afterPrecise: warm.afterPrecise,
          scrubRoots: warm.scrubRoots,
        };
        const { report: cachedReview } = getOrComputeWarmReview(warm);
        const sessionAttributions = syncRepoSessionAttributions({
          store: options.store,
          repo: repoCtx,
          driftStore: store,
          workspaceId,
          limit: 16,
          precomputedReview: cachedReview,
        });
        sendJson(
          res,
          200,
          scrubDeep(
            { repo: summarizeEntry(warm.entry, warm), drift, snapshots, sessionAttributions },
            collectScrubRoots([warm.entry.realRoot]),
          ),
        );
        return true;
      }

      // GET|POST /api/explorer/sessions/:sessionId/attribution
      const sessionAttrMatch = /^\/api\/explorer\/sessions\/([^/]+)\/attribution$/.exec(
        url.pathname,
      );
      if (sessionAttrMatch && (req.method === 'GET' || req.method === 'POST')) {
        const rawSessionId = decodeURIComponent(sessionAttrMatch[1] ?? '').trim();
        if (
          !rawSessionId ||
          rawSessionId.length > 128 ||
          !/^[A-Za-z0-9._:-]+$/.test(rawSessionId)
        ) {
          sendJson(res, 400, { error: 'Invalid sessionId parameter.' });
          return true;
        }
        if (!options.store) {
          sendJson(res, 200, { available: false, reason: 'Session store unavailable.' });
          return true;
        }
        const session = options.store.getSession(rawSessionId);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found.' });
          return true;
        }
        const candidateDir = session.repoRoot ?? session.cwd;
        if (!candidateDir) {
          sendJson(res, 200, { available: false, reason: 'Session has no working directory.' });
          return true;
        }
        let realRoot: string;
        try {
          realRoot = resolveGitRepoRoot(candidateDir);
        } catch {
          sendJson(res, 200, {
            available: false,
            reason: 'Session directory is not inside a verified git repository.',
          });
          return true;
        }
        const repoId = folderId(realRoot);
        const registry = loadPersistedRepos();
        if (!registry.has(repoId)) {
          registry.set(repoId, {
            repoId,
            realRoot,
            displayName: displayName(basename(realRoot), 'repository'),
            trustZone: 'personal',
            ndaLock: false,
            allowPersonalRecall: false,
          });
          savePersistedRepos(registry);
        }
        const warm = await ensureWarmRepo(repoId, req.method === 'POST');
        const driftStore = getDriftStore();
        const repoCtx: SessionAttributionRepoContext = {
          repoId: warm.entry.repoId,
          realRoot: warm.entry.realRoot,
          trustZone: warm.entry.trustZone,
          baseSnapshot: warm.baseSnapshot,
          activeSnapshot: warm.activeSnapshot,
          overlay: warm.overlay,
          symbols: warm.symbols,
          baseLinks: warm.baseLinks,
          sourceLinks: warm.sourceLinks,
          basePrecise: warm.basePrecise,
          afterPrecise: warm.afterPrecise,
          scrubRoots: warm.scrubRoots,
        };
        const { report: warmReview, affectedTests } = getOrComputeWarmReview(warm);
        const attribution = computeAndRecordSessionAttribution({
          session,
          store: options.store,
          repo: repoCtx,
          driftStore,
          workspaceId: warm.entry.repoId,
          precomputedReview: warmReview,
        });
        const summary = computeSessionStructuralSummary({
          session,
          store: options.store,
          repo: repoCtx,
          displayName: warm.entry.displayName,
          review: warmReview,
          affectedTests,
        });
        sendJson(
          res,
          200,
          scrubDeep(
            {
              available: true,
              repoId: warm.entry.repoId,
              displayName: warm.entry.displayName,
              attribution,
              summary,
            },
            collectScrubRoots([warm.entry.realRoot]),
          ),
        );
        return true;
      }

      sendJson(res, 404, { error: 'Explorer endpoint not found.' });
      return true;
    } catch (error) {
      const status =
        typeof (error as { statusCode?: unknown })?.statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : 400;
      const msg = error instanceof Error ? error.message : String(error);
      sendJson(res, status, { error: scrubText(msg, collectScrubRoots(), 300) });
      return true;
    }
  }

  function close(): void {
    closed = true;
    qos.close();
    for (const client of sseClients) {
      clearInterval(client.heartbeat);
      try {
        client.res.end();
      } catch {
        // Ignore already closed streams.
      }
    }
    sseClients.clear();
    for (const entry of watchers.values()) {
      entry.watcher.close();
    }
    watchers.clear();
    for (const warm of warmRepos.values()) {
      warm.preciseAbort?.abort();
    }
    warmRepos.clear();
    precisePool?.close();
    precisePool = null;
    catalogInstance?.close();
    catalogInstance = null;
    driftInstance?.close();
    driftInstance = null;
  }

  /**
   * Non-blocking lookup of cached structural findings for a session from already-warm repos.
   * Never triggers git snapshots or cold scans so callers like `/api/sessions/:id/brief` stay fast.
   */
  function getCachedSessionStructuralSummary(
    sessionId: string,
  ): SessionStructuralSummary | undefined {
    if (closed || !options.store) return undefined;
    const session = options.store.getSession(sessionId);
    if (!session) return undefined;
    for (const warm of warmRepos.values()) {
      if (!warm.cachedChangeReview) continue;
      if (!sessionMatchesRepo(session, warm.entry.realRoot)) continue;
      const repoCtx: SessionAttributionRepoContext = {
        repoId: warm.entry.repoId,
        realRoot: warm.entry.realRoot,
        trustZone: warm.entry.trustZone,
        baseSnapshot: warm.baseSnapshot,
        activeSnapshot: warm.activeSnapshot,
        overlay: warm.overlay,
        symbols: warm.symbols,
        baseLinks: warm.baseLinks,
        sourceLinks: warm.sourceLinks,
        basePrecise: warm.basePrecise,
        afterPrecise: warm.afterPrecise,
        scrubRoots: warm.scrubRoots,
      };
      return computeSessionStructuralSummary({
        session,
        store: options.store,
        repo: repoCtx,
        displayName: warm.entry.displayName,
        review: warm.cachedChangeReview.report,
        affectedTests: warm.cachedChangeReview.affectedTests,
      });
    }
    return undefined;
  }

  return { handle, close, getCachedSessionStructuralSummary };
}
