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
import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Worker } from 'node:worker_threads';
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
  clientZoneOf,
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
  isClientTrustZone,
  LexicalIndex,
  loadOrBuildIndexCache,
  loadPreciseRuntime,
  loadRepoInvariants,
  type NormalizedSession,
  narrowPolicy,
  noCompilerIndexText,
  noStartText,
  type OpenSnapshot,
  openSnapshot,
  PortfolioCatalog,
  type PreciseFailure,
  type PreciseIncrementalPool,
  type PreciseIndex,
  packContext,
  parseComprehensionLens,
  parseInvariantConfig,
  parseTrustZone,
  QoSScheduler,
  type RecallPolicyInput,
  type RegisteredRepo,
  RegisteredReposError,
  type RepoDiagnosticsReport,
  readRegisteredRepos,
  registeredReposPath,
  repoLinkBlobCachePath,
  resolveGitRefToCommit,
  resolveLinks,
  rulesOnDiskOnly,
  SnapshotError,
  type SourceLinks,
  type SymbolIndex,
  selectAffectedTests,
  suggestClient,
  symbolIndexNotes,
  type TrustZone,
  UNNAMED_CLIENT,
  type UnderstandingGraph,
  unreadNotes,
  verifyInvariants,
  verifyInvariantsOfChange,
  type WorkingTreeOverlay,
  type WorkspaceLinks,
  workingTreeTop,
  writeRegisteredRepos,
} from '@salidium/engine';
import {
  displayName,
  excludeReason,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
  scrubText,
} from '@salidium/views';
import { readCheckedOutCommit } from '../projectMap/head.ts';
import { listOptedInRepositories } from '../projectMap/optIn.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import { indexMadeAside } from './indexAside.ts';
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

/** `unavailable`: this version has no compiler index, so there is nothing to build or to try again. */
export type ExplorerPreciseStatus = 'idle' | 'building' | 'ready' | 'failed' | 'unavailable';

export interface ExplorerRepoSummary {
  readonly repoId: string;
  readonly displayName: string;
  readonly commit: string;
  readonly dirty: boolean;
  readonly trustZone: TrustZone;
  readonly ndaLock: boolean;
  /** The clients, when more than one claims it. Then it is hidden from all of them, as with a lock. */
  readonly claimedBy?: readonly TrustZone[];
  readonly allowPersonalRecall: boolean;
  readonly readOnly: boolean;
  readonly preciseStatus: ExplorerPreciseStatus;
  /** What a person has to know about the index, in whole sentences. */
  readonly preciseNotes: readonly string[];
  readonly compilerBacked: boolean;
  readonly compilerBuildComplete: boolean | null;
  readonly compilerOpenSites: number | null;
  readonly checkpointHit: boolean;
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
  readonly entry: RegisteredRepo;
  baseSnapshot: OpenSnapshot;
  overlay: WorkingTreeOverlay | null;
  activeSnapshot: OpenSnapshot;
  /** The names of the commit. Those of the edits are read on top of them. */
  readonly baseSymbols: SymbolIndex;
  symbols: SymbolIndex;
  lexical?: LexicalIndex;
  baseLinks: SourceLinks;
  sourceLinks: SourceLinks;
  graph: UnderstandingGraph;
  overlayRevision: number;
  basePrecise: PreciseIndex | null;
  /** Which SCIP file `basePrecise` was made with, and what was said about it. */
  scipState: string | null;
  scipNotes: readonly string[];
  afterPrecise: PreciseIndex | null;
  preciseStatus: ExplorerPreciseStatus;
  preciseNotes: readonly string[];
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
/**
 * How often an open page looks whether another commit is checked out. The watcher does not see `.git`.
 * In a repository with more folders than it follows, the page looks for edits as well.
 */
const HEAD_LOOK_MS = 2_000;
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
  // A relative one would be taken from the folder that the service was started in.
  if (!isAbsolute(rawPath)) {
    throw Object.assign(new Error('Enter the full path of the folder.'), { statusCode: 400 });
  }
  let real: string;
  try {
    real = realpathSync.native(rawPath);
  } catch {
    throw Object.assign(new Error('Target repository path does not exist.'), { statusCode: 400 });
  }
  let realRoot: string | null;
  try {
    realRoot = workingTreeTop(real);
  } catch (error) {
    // There is no git that can be started, and the sentence says so.
    throw Object.assign(error as Error, { statusCode: 400 });
  }
  if (realRoot === null) {
    throw Object.assign(new Error('Target path is not inside a git repository.'), {
      statusCode: 400,
    });
  }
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

/**
 * What a request may see. From a repository, its own zone and lock count and the request can only narrow
 * them. Whether personal repositories are shown too is asked each time, in the panel.
 */
function parseTrustPolicy(
  body: Record<string, unknown>,
  repo?: Pick<RegisteredRepo, 'trustZone' | 'ndaLock' | 'allowPersonalRecall'>,
): RecallPolicyInput {
  let trustZone: TrustZone | undefined;
  if (body.trustZone !== undefined && body.trustZone !== '') {
    trustZone = parseTrustZone(body.trustZone) ?? undefined;
    if (!trustZone) {
      throw Object.assign(new Error('Invalid trustZone value.'), { statusCode: 400 });
    }
  }
  const request = {
    ...(trustZone ? { trustZone } : {}),
    allowPersonal:
      body.allowPersonal !== undefined
        ? body.allowPersonal === true
        : (repo?.allowPersonalRecall ?? false),
    ndaLock: body.ndaLock === true,
    audit: body.audit === true,
  };
  if (repo) return narrowPolicy({ ...repo, allowPersonalRecall: true }, request);
  return {
    ...(trustZone ? { workspaceTrustZone: trustZone } : {}),
    allowPersonalRecall: request.allowPersonal,
    ndaLock: request.ndaLock,
    ...(request.audit ? { roomKind: 'audit' } : {}),
  };
}

/** A repository that nobody has added, as it is shown. */
function notAdded(realRoot: string): RegisteredRepo {
  return {
    repoId: folderId(realRoot),
    realRoot,
    displayName: displayName(basename(realRoot), 'repository'),
    trustZone: 'personal',
    ndaLock: false,
    allowPersonalRecall: false,
  };
}

/** A repository's zone and lock, whoever set them. */
type Standing = Pick<RegisteredRepo, 'trustZone' | 'ndaLock' | 'allowPersonalRecall'> &
  Pick<ExplorerRepoSummary, 'claimedBy'>;

/** What a new entry would take away from the one that is there. The person has to say that twice. */
function whatItOpens(before: RegisteredRepo, entry: RegisteredRepo): string[] {
  const wider =
    before.trustZone !== entry.trustZone &&
    before.trustZone !== 'oss-reference' &&
    (before.trustZone !== 'personal' || before.zoneChosen === true);
  return [
    ...(wider ? [`take it from ${before.trustZone} to ${entry.trustZone}`] : []),
    ...(before.ndaLock && !entry.ndaLock ? ['take its NDA lock off'] : []),
  ];
}

/** Said when the catalog or a copy keeps a repository narrower than the person asked for here. */
function whyNarrower(entry: RegisteredRepo, chosen: TrustZone | null, now: Standing): string[] {
  const command = 'npx salidium catalog add <its folder>';
  if (now.claimedBy) {
    return [
      `${entry.displayName} is hidden from both ${now.claimedBy.join(' and ')}, because the catalog and the Explorer each name another client for it or a copy of it. To change that, give it the same client in both.`,
    ];
  }
  return [
    ...(now.ndaLock && !entry.ndaLock
      ? [
          `${entry.displayName} stays under an NDA lock, because the catalog has it or a copy of it locked. To take that off: ${command} --no-nda-lock`,
        ]
      : []),
    ...(chosen && now.trustZone !== chosen
      ? [
          `${entry.displayName} stays in ${now.trustZone}, because the catalog has it or a copy of it there. To change that: ${command} --trust-zone=${chosen} --widen`,
        ]
      : []),
  ];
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
  const registryPath = registeredReposPath(engineDir);
  const catalogHome = options.catalogHome ?? homedir();

  const warmRepos = new Map<string, WarmRepoState>();
  /** What is being built, so that two requests at once wait for the same build. */
  const builds = new Map<string, Promise<WarmRepoState>>();
  const indexWorkers = new Set<Worker>();
  const watchers = new Map<
    string,
    { watcher: ExplorerRepoWatcher; refCount: number; headLook: ReturnType<typeof setInterval> }
  >();
  const sseClients = new Set<SseClient>();
  /** Streams whose repository is still being loaded. They count toward the limit too. */
  let openingStreams = 0;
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

  /** Edits that were noticed and are not in the index in memory. */
  const hasNewerEdits = ({ overlay, overlayRevision }: WarmRepoState): boolean =>
    overlay !== null && overlay.revision !== overlayRevision;

  function rebuildWarmWorkingTree(warm: WarmRepoState, look = true): boolean {
    if (!warm.overlay) return false;
    if (look) warm.overlay.refresh(true);
    // Not what this look found: another question can have noticed the edit before.
    if (!hasNewerEdits(warm)) return false;

    const active = warm.overlay.wrapSnapshot(warm.baseSnapshot);
    warm.activeSnapshot = active;
    warm.symbols = warm.overlay.summary().dirty
      ? warm.baseSymbols.withWorkingTreeOverlay(warm.overlay)
      : warm.baseSymbols;
    warm.lexical = undefined;
    warm.sourceLinks = extractLinksWithOverlay(warm.entry.repoId, warm.baseSnapshot, warm.overlay);
    // An edit that comes while the index is made is for the next one.
    warm.overlayRevision = active.overlayRevision;
    warm.cachedChangeReview = undefined;
    if (warm.overlay.summary().dirty) {
      warm.afterPrecise = null;
    } else {
      warm.afterPrecise =
        warm.basePrecise?.withEditsNotRead(warm.overlay.summary().notRead) ?? null;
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

  const fileState = (path: string): string | null => {
    try {
      const st = lstatSync(path);
      return `${path}:${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  };

  /** What a person has to know about the two indexes of a repository. */
  const notesOf = (warm: WarmRepoState): string[] => [
    ...warm.preciseNotes,
    ...symbolIndexNotes(warm.symbols),
  ];

  /** An open Explorer waits for the index. It is told as well when there will be none. */
  function sayPreciseStatus(warm: WarmRepoState): void {
    broadcastRepoEvent(warm.entry.repoId, 'precise-status', {
      repoId: warm.entry.repoId,
      preciseStatus: warm.preciseStatus,
      notes: notesOf(warm),
    });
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
          const dirty = warm.overlay?.summary().dirty === true;
          const scipFile = findRepoScipFile(warm.entry.realRoot, snapshotsRoot, repoId);
          const scipState = scipFile ? fileState(scipFile.filePath) : null;
          if (scipState !== warm.scipState) {
            // Built or imported again while this repository was open.
            warm.scipState = scipState;
            warm.basePrecise = null;
          }
          let scipSays: readonly string[] = warm.scipNotes;
          const scipOf = (snapshot: OpenSnapshot) => {
            const loaded = runtime.loadRepoScipPrecise(
              warm.entry.realRoot,
              snapshot,
              snapshotsRoot,
              repoId,
            );
            scipSays = loaded?.notes ?? [];
            return loaded?.ok ? loaded.index : null;
          };
          let failure: PreciseFailure | null = null;
          if (hasTsJs && !precisePool) {
            precisePool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 2 });
          }

          // Step 1: Committed baseline PreciseIndex (reusing/saving SLCP v2 checkpoint).
          if (!warm.basePrecise) {
            const scipIndex = scipOf(warm.baseSnapshot);
            warm.scipNotes = scipSays;
            if (!hasTsJs || !precisePool) {
              warm.basePrecise = scipIndex;
            } else {
              const checkpointPath = runtime.repoCheckpointPath(snapshotsRoot, repoId);
              const baseLoaded = await runtime.loadOrBuildPrecise(
                warm.baseSnapshot,
                { timeoutMs: 45_000, threads: 1 },
                {
                  repoKey: repoId,
                  pool: precisePool,
                  checkpointPath,
                },
              );
              // Its copy was deleted while this ran, so what it left beside the copy goes too.
              if (!copyIsThere(warm)) rmSync(checkpointPath, { force: true });
              if (closed || signal.aborted || !copyIsThere(warm)) return;
              failure = baseLoaded.failure;
              warm.basePrecise =
                baseLoaded.index && scipIndex
                  ? runtime.mergePreciseIndexes(baseLoaded.index, scipIndex, warm.baseSnapshot)
                  : (baseLoaded.index ?? scipIndex);
              warm.preciseCheckpointHit = baseLoaded.checkpoint?.hit === true;
            }
          }

          // Step 2: Live working-tree overlay PreciseIndex if dirty. The index of the commit does
          // not know the edits, so it never stands in when this one cannot be made.
          let effectiveAfter: PreciseIndex | null = warm.basePrecise;
          if (dirty && warm.overlay) {
            const scipIndex = scipOf(warm.activeSnapshot);
            effectiveAfter = scipIndex;
            if (hasTsJs && precisePool) {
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
              failure = wtLoaded.failure ?? failure;
              if (wtLoaded.index && !wtLoaded.failure) {
                effectiveAfter = scipIndex
                  ? runtime.mergePreciseIndexes(wtLoaded.index, scipIndex, warm.activeSnapshot)
                  : wtLoaded.index;
              }
            }
          }

          effectiveAfter =
            effectiveAfter?.withEditsNotRead(warm.overlay?.summary().notRead ?? []) ?? null;

          // Only apply if this repo is still warm and at the same working-tree revision.
          if (
            closed ||
            signal.aborted ||
            warmRepos.get(repoId) !== warm ||
            warm.overlayRevision !== targetRev
          ) {
            return;
          }
          warm.preciseNotes = [
            ...(failure ? [noCompilerIndexText(failure, effectiveAfter ? 'scip' : 'names')] : []),
            ...scipSays,
            ...unreadNotes(effectiveAfter?.unread ?? []),
          ];
          warm.afterPrecise = effectiveAfter;
          warm.preciseBuildComplete = effectiveAfter ? effectiveAfter.buildComplete : null;
          warm.preciseOpenSites = countOpenSites(effectiveAfter);
          if (!effectiveAfter) {
            warm.preciseStatus =
              failure === 'not-in-this-version' && !scipFile ? 'unavailable' : 'failed';
            sayPreciseStatus(warm);
            return;
          }
          warm.preciseStatus = 'ready';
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
            notes: notesOf(warm),
            elapsedMs: Math.round(performance.now() - started),
          });
        },
      )
      .catch(() => {
        if (warm.preciseAbort === ac && warm.preciseStatus === 'building') {
          warm.preciseStatus = 'failed';
          warm.preciseNotes = [noCompilerIndexText('failed', 'names')];
          sayPreciseStatus(warm);
        }
      })
      .finally(() => {
        if (warm.precisePromise === task) warm.precisePromise = null;
      });

    warm.precisePromise = task;
    return task;
  }

  async function tellPages(repoId: string, changedPaths: readonly string[]): Promise<void> {
    if (closed) return;
    // What was deleted comes back when somebody opens it, and not because a file changed.
    const open = warmRepos.get(repoId);
    if (!open) return;
    if (!copyIsThere(open)) return dropWarm(repoId);
    try {
      const warm = await ensureWarmRepo(repoId, true);
      if (closed) return;
      broadcastRepoEvent(repoId, 'working-tree-changed', {
        repoId,
        commit: warm.baseSnapshot.commit,
        overlayRevision: warm.overlayRevision,
        dirty: isDirty(warm),
        changedFilesCount: warm.overlay?.summary().files.length ?? changedPaths.length,
        changedPaths: changedPaths.slice(0, 24),
      });
    } catch {
      // The next request says what is wrong with the folder.
    }
  }

  /** An edit that was not read is an edit too. */
  function isDirty(warm: WarmRepoState): boolean {
    const summary = warm.overlay?.summary();
    return summary !== undefined && (summary.dirty || summary.notRead.length > 0);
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
        onChange: (changedPaths) => void tellPages(repoId, changedPaths),
      });
      let told = warm.baseSnapshot.commit;
      let looking = false;
      let editsAfter = 0;
      const headLook = setInterval(async () => {
        if (looking) return;
        looking = true;
        try {
          const head = await checkedOutCommit(warm.entry.realRoot);
          if (head !== null && head !== told) {
            told = head;
            await tellPages(repoId, []);
          } else if (watcher.stats().incomplete && Date.now() >= editsAfter) {
            const began = Date.now();
            const open = warmRepos.get(repoId);
            await open?.overlay?.refreshAsync(true);
            // At most a tenth of the time, also where git is slow.
            editsAfter = Date.now() + (Date.now() - began) * 9;
            if (open && hasNewerEdits(open)) await tellPages(repoId, []);
          }
        } finally {
          looking = false;
        }
      }, HEAD_LOOK_MS);
      headLook.unref();
      watchers.set(repoId, { watcher, refCount: 1, headLook });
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
        clearInterval(rec.headLook);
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
    const active = standingOf(primary.entry);
    const policy = parseTrustPolicy({}, active);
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
      const entry = entryOf(id);
      const other = entry && standingOf(entry);
      if (other && (other.ndaLock || !canMountFromTrustZone(other.trustZone, policy))) {
        throw Object.assign(
          new Error(
            other.ndaLock
              ? 'Multi-repository workspace linking blocked: one of the repositories is under an NDA lock.'
              : `Multi-repository linking blocked by TrustZone isolation policy (${other.trustZone}).`,
          ),
          { statusCode: 403 },
        );
      }
      const sibling = await ensureWarmRepo(id, false);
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
      catalogInstance = PortfolioCatalog.open({
        dataDir: catalogDir,
        home: catalogHome,
        snapshotsRoot,
      });
    }
    return catalogInstance;
  }

  /** The zone and the lock of a repository, with what the catalog and its copies say about it. */
  function standingsOf(entries: readonly RegisteredRepo[]): Standing[] {
    const known = getCatalog().standingsOf(entries.map((entry) => entry.realRoot));
    return entries.map((entry, i) => {
      const { ndaLock = false, zones = [], trustZone = null } = known[i] ?? {};
      const claimed = trustZone === null && zones.length > 0;
      return {
        // Two clients claim it: then it is nobody's to compare.
        ndaLock: ndaLock || claimed,
        ...(claimed ? { claimedBy: zones } : {}),
        trustZone: trustZone ?? entry.trustZone,
        allowPersonalRecall: entry.allowPersonalRecall,
      };
    });
  }
  const standingOf = (entry: RegisteredRepo): Standing => standingsOf([entry])[0] as Standing;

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

  // Not fail-open: the list holds the locks, so a damaged one is an error and is never written over.
  const loadPersistedRepos = () => readRegisteredRepos(registryPath);

  function savePersistedRepos(map: Map<string, RegisteredRepo>): void {
    ensureDirs();
    writeRegisteredRepos(registryPath, map);
  }

  function discoverKnownRepos(): Map<string, RegisteredRepo> {
    const map = loadPersistedRepos();

    // Also discover opted-in project-map repositories (read-only)
    try {
      for (const opted of listOptedInRepositories(home)) {
        try {
          const realRoot = realpathSync.native(opted.root);
          if (checkRepoRoot(realRoot) !== 'ok') continue;
          const entry = notAdded(realRoot);
          if (!map.has(entry.repoId)) map.set(entry.repoId, entry);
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
            const entry = notAdded(realRoot);
            if (!map.has(entry.repoId)) map.set(entry.repoId, entry);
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

  /** Two or three small files, so that every request can ask. Git answers where they do not. */
  async function checkedOutCommit(root: string): Promise<string | null> {
    return (await readCheckedOutCommit(root)) ?? resolveGitRefToCommit(root, 'HEAD');
  }

  /** Whether the stored copy that an open repository was read from is still there. */
  const copyIsThere = (warm: WarmRepoState) =>
    existsSync(join(warm.baseSnapshot.dir, 'manifest.json'));

  /** What is in memory, if its commit is still the one checked out and its stored copy is still there. */
  async function currentWarm(repoId: string): Promise<WarmRepoState | null> {
    const warm = warmRepos.get(repoId);
    if (!warm || !copyIsThere(warm)) return null;
    const head = await checkedOutCommit(warm.entry.realRoot);
    return head === null || head === warm.baseSnapshot.commit ? warm : null;
  }

  /** Looks for it where that is quick first: the others are found by asking git about recent sessions. */
  const entryOf = (repoId: string): RegisteredRepo | undefined =>
    loadPersistedRepos().get(repoId) ??
    warmRepos.get(repoId)?.entry ??
    discoverKnownRepos().get(repoId);

  function dropWarm(repoId: string): void {
    warmRepos.get(repoId)?.preciseAbort?.abort();
    warmRepos.delete(repoId);
  }

  function dropAll(): void {
    for (const repoId of [...warmRepos.keys()]) dropWarm(repoId);
  }

  async function ensureWarmRepo(
    repoId: string,
    refreshWorkingTree = false,
    /** Taken when the repository is in no list, as that of an older session. */
    unlisted?: RegisteredRepo,
  ): Promise<WarmRepoState> {
    const existing = await currentWarm(repoId);
    if (existing) {
      if (rebuildWarmWorkingTree(existing, refreshWorkingTree) && autoPrecise) {
        void schedulePreciseUpgrade(existing, true);
      }
      return existing;
    }
    const running = builds.get(repoId);
    if (running) {
      await running;
      // It may have begun before the last commit.
      return ensureWarmRepo(repoId, refreshWorkingTree, unlisted);
    }
    const build = buildWarmRepo(repoId, unlisted).finally(() => builds.delete(repoId));
    builds.set(repoId, build);
    return build;
  }

  async function buildWarmRepo(repoId: string, unlisted?: RegisteredRepo): Promise<WarmRepoState> {
    const open = warmRepos.get(repoId);
    const entry =
      discoverKnownRepos().get(repoId) ??
      unlisted ??
      // On a new commit it stays open, but not when its copy was deleted.
      (open && copyIsThere(open) ? open.entry : undefined);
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
    const madeAside = await indexMadeAside(
      { snapshotDir: built.dir, snapshotsRoot, repoId },
      indexWorkers,
    );
    if (closed) throw Object.assign(new Error('Salidium is stopping.'), { statusCode: 503 });
    const overlay = createWorkingTreeOverlay(entry.realRoot, baseSnapshot);
    // Going on would show the committed files as if nothing had been edited.
    if (!overlay) throw new Error('The edits in this folder could not be read.');
    overlay.refresh(true);
    const activeSnapshot = overlay.wrapSnapshot(baseSnapshot);
    const linkBlobCachePath = repoLinkBlobCachePath(snapshotsRoot, repoId) ?? undefined;
    const loadedBase =
      madeAside ??
      loadOrBuildIndexCache({
        sourceId: repoId,
        snapshot: baseSnapshot,
        ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
      });
    const baseLinks = loadedBase.sourceLinks;
    const symbols = overlay.summary().dirty
      ? loadedBase.symbols.withWorkingTreeOverlay(overlay)
      : loadedBase.symbols;
    const sourceLinks = overlay.summary().dirty
      ? extractLinksWithOverlay(repoId, baseSnapshot, overlay)
      : baseLinks;
    const graph = buildUnderstandingGraph({
      sourceId: repoId,
      snapshot: activeSnapshot,
      symbols,
      sourceLinks,
    });

    warmRepos.get(repoId)?.preciseAbort?.abort();
    if (!warmRepos.has(repoId) && warmRepos.size >= MAX_WARM_REPOS) {
      const oldestKey = warmRepos.keys().next().value;
      if (oldestKey) dropWarm(oldestKey);
    }
    const state: WarmRepoState = {
      entry,
      baseSnapshot,
      overlay,
      activeSnapshot,
      baseSymbols: loadedBase.symbols,
      symbols,
      baseLinks,
      sourceLinks,
      graph,
      overlayRevision: activeSnapshot.overlayRevision,
      basePrecise: null,
      scipState: null,
      scipNotes: [],
      afterPrecise: null,
      preciseStatus: 'idle',
      preciseNotes: [],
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
    const affectedTests =
      (warm.overlay?.summary().files.length ?? 0) > 0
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
    const report = analyzeChangeReview({
      affectedTests,
      sourceId: warm.entry.repoId,
      baseSnapshot: warm.baseSnapshot,
      workingTree: warm.overlay,
      afterSnapshot: warm.activeSnapshot,
      afterSymbols: warm.symbols,
      ...(warm.basePrecise ? { basePrecise: warm.basePrecise } : {}),
      ...(warm.afterPrecise ? { afterPrecise: warm.afterPrecise } : {}),
      baseLinks: warm.baseLinks,
      afterLinks: warm.sourceLinks,
    });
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

  function summarizeEntry(
    entry: RegisteredRepo,
    warm?: WarmRepoState,
    { trustZone, ndaLock, claimedBy } = standingOf(entry),
  ): ExplorerRepoSummary {
    return {
      repoId: entry.repoId,
      displayName: entry.displayName,
      commit: warm?.baseSnapshot.commit ?? '',
      dirty: warm ? isDirty(warm) : false,
      trustZone,
      ndaLock,
      ...(claimedBy ? { claimedBy } : {}),
      allowPersonalRecall: entry.allowPersonalRecall,
      readOnly: false,
      preciseStatus: warm?.preciseStatus ?? 'idle',
      preciseNotes: warm ? notesOf(warm) : [],
      compilerBacked: Boolean(warm?.afterPrecise),
      compilerBuildComplete: warm?.preciseBuildComplete ?? null,
      compilerOpenSites: warm?.preciseOpenSites ?? null,
      checkpointHit: warm?.preciseCheckpointHit === true,
    };
  }

  /** The repository that a catalog request is made from, when it names one. */
  function askingRepo(raw: unknown): Standing | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const entry = typeof raw === 'string' ? entryOf(raw.trim()) : undefined;
    if (!entry) throw Object.assign(new Error('Unknown repository id.'), { statusCode: 404 });
    return standingOf(entry);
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
        if (sseClients.size + openingStreams >= MAX_SSE_CLIENTS) {
          sendJson(res, 429, { error: 'Maximum Explorer SSE subscriber limit reached.' });
          return true;
        }
        openingStreams++;
        let warm: WarmRepoState;
        try {
          warm = await ensureWarmRepo(repoId, false);
        } finally {
          openingStreams--;
        }
        // Loading a repository takes a while, and the page may have been closed meanwhile.
        if (res.destroyed) return true;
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
        const known = [...discoverKnownRepos().values()];
        const standings = standingsOf(known);
        const repos: ExplorerRepoSummary[] = [];
        for (const [i, entry] of known.entries()) {
          const warm = (await currentWarm(entry.repoId)) ?? undefined;
          repos.push(summarizeEntry(entry, warm, standings[i]));
        }
        sendJson(res, 200, { repos });
        return true;
      }

      // POST /api/explorer/repos/zone: what a repository is now, before the person chooses a zone for it
      if (req.method === 'POST' && url.pathname === '/api/explorer/repos/zone') {
        const body = await readJsonBody(req);
        if (typeof body.path !== 'string' || body.path.trim().length === 0) {
          sendJson(res, 400, { error: 'path is required.' });
          return true;
        }
        const realRoot = resolveGitRepoRoot(body.path.trim());
        const { zones } = getCatalog().standingOf(realRoot);
        const listed = discoverKnownRepos().has(folderId(realRoot));
        const client = zones.find((zone) => isClientTrustZone(zone) && zone !== UNNAMED_CLIENT);
        sendJson(res, 200, {
          zone: zones.length > 0 ? zones.join(' and ') : listed ? 'personal' : null,
          client:
            client?.slice('client:'.length) ??
            suggestClient(realRoot, getCatalog().zonesInUse(realRoot)),
        });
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
        const named = body.trustZone !== undefined && body.trustZone !== '';
        const client = typeof body.client === 'string' ? body.client : null;
        const chosen =
          client !== null ? clientZoneOf(client) : named ? parseTrustZone(body.trustZone) : null;
        if (client !== null && !chosen) {
          sendJson(res, 400, {
            error: `${client.trim() === '' ? 'An empty field' : `"${displayName(client, '?')}"`} cannot be the name of a client. Use letters a to z, numbers, spaces, - and _, at most 63, and begin with a letter or a number.`,
          });
          return true;
        }
        if (named && !chosen) {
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
        const persisted = loadPersistedRepos();
        const before = persisted.get(repoId);
        const entry: RegisteredRepo = {
          repoId,
          realRoot,
          displayName: label,
          trustZone: chosen ?? before?.trustZone ?? 'personal',
          ndaLock: typeof body.ndaLock === 'boolean' ? body.ndaLock : (before?.ndaLock ?? false),
          allowPersonalRecall:
            typeof body.allowPersonalRecall === 'boolean'
              ? body.allowPersonalRecall
              : (before?.allowPersonalRecall ?? false),
          ...(chosen || before?.zoneChosen ? { zoneChosen: true as const } : {}),
        };
        const opens = before ? whatItOpens(before, entry) : [];
        if (opens.length > 0 && body.widen !== true) {
          sendJson(res, 409, {
            error: `${label} is here already, and this would ${opens.join(' and ')}.`,
          });
          return true;
        }
        persisted.set(repoId, entry);
        savePersistedRepos(persisted);
        // A build that began before knows the old zone and lock.
        await builds.get(repoId)?.catch(() => undefined);
        dropWarm(repoId);
        const warm = await ensureWarmRepo(repoId, true).catch((error: unknown) => {
          // Not added, so not in the list either. One that was there keeps what was set now.
          const now = loadPersistedRepos();
          if (!before && now.delete(repoId)) savePersistedRepos(now);
          throw error;
        });
        const standing = standingOf(entry);
        const notes = whyNarrower(entry, chosen, standing);
        sendJson(res, 200, {
          repo: summarizeEntry(entry, warm, standing),
          ...(notes.length > 0 ? { notes } : {}),
        });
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
          (await currentWarm(repoId)) ??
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
        if (trace.hops.length === 0) {
          sendJson(res, 404, { error: noStartText(activeGraph, { symbol, path }) });
          return true;
        }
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
          ...(file ? { path: file } : {}),
          direction,
          maxHops,
        });
        if (impact.seeds.length === 0) {
          sendJson(res, 404, { error: noStartText(activeGraph, { symbol, path: file }) });
          return true;
        }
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
        const indexNotes = symbolIndexNotes(warm.symbols);
        sendJson(
          res,
          200,
          scrubDeep({ pack, ...(indexNotes.length > 0 ? { indexNotes } : {}) }, warm.scrubRoots),
        );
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
        const standing = standingOf(warm.entry);
        if (reqZoneRaw !== undefined) {
          const parsedZone = parseTrustZone(reqZoneRaw);
          if (!parsedZone || parsedZone !== standing.trustZone) {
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
              trustZone: standing.trustZone,
              ndaLock: standing.ndaLock,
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
        const review = analyzeChangeReview({
          affectedTests,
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
        const policy = parseTrustPolicy(
          {
            trustZone: url.searchParams.get('trustZone') ?? undefined,
            allowPersonal: url.searchParams.get('allowPersonal') === 'true',
            ndaLock: url.searchParams.get('ndaLock') === 'true',
            audit: url.searchParams.get('audit') === 'true',
          },
          askingRepo(url.searchParams.get('repoId')),
        );
        const listed = getCatalog().listRepos(policy, { limit: 60 });
        sendJson(res, 200, scrubDeep(listed, collectScrubRoots()));
        return true;
      }

      // POST /api/explorer/catalog/roots
      if (req.method === 'POST' && url.pathname === '/api/explorer/catalog/roots') {
        const body = await readJsonBody(req);
        const report = getCatalog().addRoot({
          path: body.path,
          ...(body.trustZone !== undefined ? { trustZone: body.trustZone } : {}),
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(typeof body.ndaLock === 'boolean' ? { ndaLock: body.ndaLock } : {}),
          widen: body.widen === true,
        });
        sendJson(res, 200, scrubDeep({ report }, collectScrubRoots()));
        return true;
      }

      // POST /api/explorer/catalog/recall
      if (req.method === 'POST' && url.pathname === '/api/explorer/catalog/recall') {
        const body = await readJsonBody(req);
        const policy = parseTrustPolicy(body, askingRepo(body.repoId));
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
        const policy = parseTrustPolicy(body, standingOf(warm.entry));
        const cat = getCatalog();
        const refMeta = cat.getRepo(referenceCatalogId, policy);
        if (!refMeta) {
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
        let extraRules: InvariantRule[] = [];
        if (body.rules !== undefined) {
          const parsed = parseInvariantConfig(body.rules);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return true;
          }
          extraRules = parsed.rules;
        }
        const check = {
          sourceId: warm.entry.repoId,
          snapshot: warm.activeSnapshot,
          symbols: warm.symbols,
          precise: warm.afterPrecise,
          sourceLinks: warm.sourceLinks,
        };
        const report =
          verifyInvariantsOfChange({
            ...check,
            before: warm.baseSnapshot,
            extraRules,
            rulesNotSeen: rulesOnDiskOnly(warm.entry.realRoot, [
              warm.baseSnapshot,
              warm.activeSnapshot,
            ]),
          }) ?? verifyInvariants({ ...check, rules: [] });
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
        const entry = notAdded(realRoot);
        // Only looking at a session does not add its repository to the list.
        if (req.method === 'POST') {
          const registry = loadPersistedRepos();
          if (!registry.has(entry.repoId)) {
            registry.set(entry.repoId, entry);
            savePersistedRepos(registry);
          }
        }
        const warm = await ensureWarmRepo(entry.repoId, req.method === 'POST', entry);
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
      // Each is looked over when it is opened again, and built again where something is missing.
      if (error instanceof SnapshotError && error.code === 'copy-gone') dropAll();
      const status =
        typeof (error as { statusCode?: unknown })?.statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : error instanceof RegisteredReposError
            ? 500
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
      clearInterval(entry.headLook);
    }
    watchers.clear();
    dropAll();
    for (const worker of indexWorkers) void worker.terminate();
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
      if (!warm.cachedChangeReview || !copyIsThere(warm)) continue;
      if (!sessionMatchesRepo(session, warm.entry.realRoot)) continue;
      try {
        // A lock of the catalog holds here like one of the Explorer.
        if (standingOf(warm.entry).ndaLock) return undefined;
      } catch {
        // Nobody can tell whether it is locked, and the brief has to be answered without it.
        return undefined;
      }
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

  /** Waits for what is being opened: it writes a copy, and that must not land behind a deletion. */
  async function settle(): Promise<void> {
    await Promise.allSettled([...builds.values()]);
  }

  return { handle, close, dropAll, settle, getCachedSessionStructuralSummary };
}
