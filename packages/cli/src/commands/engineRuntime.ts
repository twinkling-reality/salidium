/**
 * Shared headless engine runtime helpers for Salidium CLI commands and stdio MCP tools.
 *
 * Security invariants:
 * - Every repository root is verified through `checkRepoRoot` before snapshotting.
 * - Private engine directories (`snapshots`, `remote`, `catalog`, `drift`) are created with `0700`.
 * - `scrubPayload` removes absolute disk roots (repo root, Salidium home, user home, temp dir)
 *   from strings before returning MCP or scrubbed JSON payloads.
 * - Zero LLM provider calls and zero eager `typescript` loading (`loadPreciseRuntime()` is
 *   invoked strictly when `precise: true` is opted in).
 * - Multi-repo attachment enforces fail-closed `TrustZone` and `ndaLock` isolation before
 *   running cross-service `resolveLinks`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { daemonPaths, SqliteStore } from '@salidium/daemon';
import {
  buildDeltaSnapshot,
  buildSnapshot,
  buildUnderstandingGraph,
  canMountFromTrustZone,
  checkRepoRoot,
  createWorkingTreeOverlay,
  ensurePrivateDir,
  extractLinksWithOverlay,
  extractLinksWithSnapshotDiff,
  folderId,
  type InvariantRule,
  loadOrBuildIndexCache,
  loadPreciseRuntime,
  type NormalizedSession,
  type NormalizedTouchedFile,
  type OpenSnapshot,
  openSnapshot,
  type PreciseIncrementalPool,
  type PreciseIndex,
  parseInvariantConfig,
  parseTrustZone,
  type RecallPolicyInput,
  repoLinkBlobCachePath,
  resolveGitRefToCommit,
  resolveLinks,
  type SessionActivityResult,
  type SourceLinks,
  type SymbolIndex,
  type TrustZone,
  type UnderstandingGraph,
  type WorkingTreeOverlay,
  type WorkspaceLinks,
} from '@salidium/engine';
import { displayName, type Loc, safeRelPath, scrubText } from '@salidium/views';

export interface EngineDataDirs {
  readonly baseDir: string;
  readonly snapshotsRoot: string;
  readonly remoteSnapshotsRoot: string;
  readonly catalogDir: string;
  readonly driftDir: string;
}

export function engineDataDirs(home: string): EngineDataDirs {
  const baseDir = join(resolve(home), 'engine');
  const snapshotsRoot = join(baseDir, 'snapshots');
  const remoteSnapshotsRoot = join(baseDir, 'remote');
  const catalogDir = join(baseDir, 'catalog');
  const driftDir = join(baseDir, 'drift');
  ensurePrivateDir(resolve(home));
  ensurePrivateDir(baseDir);
  ensurePrivateDir(snapshotsRoot);
  ensurePrivateDir(remoteSnapshotsRoot);
  ensurePrivateDir(catalogDir);
  ensurePrivateDir(driftDir);
  return {
    baseDir,
    snapshotsRoot,
    remoteSnapshotsRoot,
    catalogDir,
    driftDir,
  };
}

export interface AttachedRepoSpec {
  readonly path: string;
  readonly trustZone?: TrustZone;
}

export interface AttachedRepoInfo {
  readonly sourceId: string;
  readonly displayLabel: string;
  readonly commit: string;
  readonly trustZone: TrustZone;
}

export interface PreciseTelemetry {
  readonly enabled: boolean;
  readonly baseMs: number;
  readonly afterMs: number;
  readonly checkpointHit: boolean;
  readonly buildComplete: boolean | null;
  readonly openSites: number | null;
  readonly failure: string | null;
  readonly scipLoaded?: boolean;
  readonly scipSource?: 'in-repo' | 'cached' | null;
  readonly scipDocuments?: number;
}

export interface LoadedRepoContext {
  readonly repoRoot: string;
  readonly displayLabel: string;
  readonly sourceId: string;
  readonly baseSnapshot: OpenSnapshot;
  readonly activeSnapshot: OpenSnapshot;
  readonly overlay: WorkingTreeOverlay | null;
  readonly baseSymbols: SymbolIndex | null;
  readonly symbols: SymbolIndex;
  readonly baseLinks: SourceLinks;
  readonly sourceLinks: SourceLinks;
  readonly workspaceLinksBefore: WorkspaceLinks | null;
  readonly workspaceLinks: WorkspaceLinks | null;
  readonly attachedRepos: readonly AttachedRepoInfo[];
  readonly basePrecise: PreciseIndex | null;
  readonly afterPrecise: PreciseIndex | null;
  readonly preciseTelemetry?: PreciseTelemetry;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly indexCacheHit: boolean;
  readonly indexLoadMs: number;
  readonly graph: UnderstandingGraph;
  readonly scrubRoots: readonly string[];
  readonly dispose: () => void;
}

export interface LoadRepoContextOptions {
  readonly includeWorkingTree?: boolean;
  readonly prefixes?: readonly string[];
  readonly home?: string;
  /** Opt-in compiler-backed `PreciseIndex` (default false; preserves 0 eager `typescript` loads). */
  readonly precise?: boolean;
  /** Optional git ref for baseline snapshot (`--base <ref>`). */
  readonly baseRef?: string;
  /** Optional git ref for head snapshot (`--head <ref>`). */
  readonly headRef?: string;
  /** Optional additional local repos to attach into one cross-service workspace (`resolveLinks`). */
  readonly attachRepos?: readonly (string | AttachedRepoSpec)[];
  /** Active workspace TrustZone for multi-repo attachment enforcement. */
  readonly trustZone?: TrustZone;
  /** Allow attaching `personal` repos from a `client:*` workspace (default false). */
  readonly allowPersonal?: boolean;
  /** When true, fail-closed refuse attaching any additional repositories. */
  readonly ndaLock?: boolean;
  /** Audit rooms also forbid cross-repo attachment. */
  readonly audit?: boolean;
}

export function collectScrubRoots(
  home: string,
  ...repoRoots: readonly (string | undefined)[]
): string[] {
  const roots = new Set<string>();
  const add = (p: string | undefined): void => {
    if (!p || p.length <= 1) return;
    roots.add(p);
    try {
      const real = realpathSync(p);
      if (real.length > 1) roots.add(real);
    } catch {
      // Best-effort realpath collection.
    }
  };
  for (const r of repoRoots) add(r);
  add(home);
  add(homedir());
  add(tmpdir());
  return [...roots].sort((a, b) => b.length - a.length);
}

/**
 * Recursively scrubs absolute disk roots from every string in a JSON-serializable payload.
 * Guarantees MCP tools never leak host filesystem paths.
 */
export function scrubPayload<T>(value: T, roots: readonly string[], maxLen = 64_000): T {
  if (typeof value === 'string') {
    return scrubText(value, roots, maxLen) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubPayload(item, roots, maxLen)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'repoRoot' || k === 'rootPath' || k === 'absPath' || k === 'pathOnDisk') {
        continue;
      }
      out[k] = scrubPayload(v, roots, maxLen);
    }
    return out as T;
  }
  return value;
}

/** Resolves a target path inside a git repository to its canonical repo root or throws a safe error. */
export function resolveVerifiedRepoRoot(targetPath: string, scrubRoots: readonly string[]): string {
  const abs = resolve(targetPath);
  let candidateRoot: string;
  try {
    const realTarget = realpathSync.native(abs);
    const top = execFileSync(
      'git',
      ['-c', 'protocol.allow=never', '-C', realTarget, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    candidateRoot = realpathSync.native(top);
  } catch {
    throw new Error('Invalid git repository target: not inside a git repository.');
  }
  const checked = checkRepoRoot(candidateRoot);
  if (checked !== 'ok') {
    const reason = scrubText(checked, scrubRoots, 240);
    throw new Error(`Invalid git repository target: ${reason}`);
  }
  return candidateRoot;
}

/** Parses `<path>` or `<path>@<trustZone>` for CLI multi-repo `--repo` attachment. */
export function parseAttachedRepoArg(raw: string, cwd: string): AttachedRepoSpec {
  const trimmed = raw.trim();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx > 0) {
    const candidateZone = trimmed.slice(atIdx + 1);
    const parsedZone = parseTrustZone(candidateZone);
    if (parsedZone) {
      return {
        path: resolve(cwd, trimmed.slice(0, atIdx)),
        trustZone: parsedZone,
      };
    }
  }
  return { path: resolve(cwd, trimmed) };
}

function countPreciseOpenSites(precise: PreciseIndex | null): number | null {
  if (!precise) return null;
  let open = 0;
  for (const d of precise.decls) {
    if (d.overload) continue;
    open += precise.callers(d.id).tier.open;
  }
  return open;
}

/**
 * Builds or reuses the immutable redacted snapshot(s), optional live working-tree overlay,
 * optional lazy compiler-backed `PreciseIndex`, optional multi-repo `WorkspaceLinks`,
 * `SymbolIndex`, `SourceLinks`, and `UnderstandingGraph` for a git repository.
 */
export async function loadRepoContext(
  targetPath: string,
  home: string,
  options: LoadRepoContextOptions = {},
): Promise<LoadedRepoContext> {
  const dirs = engineDataDirs(home);
  const preScrub = collectScrubRoots(home, targetPath);
  const repoRoot = resolveVerifiedRepoRoot(targetPath, preScrub);
  const allRepoRoots: string[] = [repoRoot];
  const sourceId = folderId(repoRoot);
  const displayLabel = displayName(basename(repoRoot), 'repository');

  // Optional git ref range (`--base <ref>` / `--head <ref>`)
  const hasCommitRange = Boolean(options.baseRef || options.headRef);
  let baseCommit: string | undefined;
  let headCommit: string | undefined;
  if (options.baseRef) {
    const resolvedBase = resolveGitRefToCommit(repoRoot, options.baseRef);
    if (!resolvedBase) {
      throw new Error(`Invalid or unknown base git ref: ${options.baseRef}`);
    }
    baseCommit = resolvedBase;
  }
  if (options.headRef) {
    const resolvedHead = resolveGitRefToCommit(repoRoot, options.headRef);
    if (!resolvedHead) {
      throw new Error(`Invalid or unknown head git ref: ${options.headRef}`);
    }
    headCommit = resolvedHead;
  } else if (options.baseRef) {
    const resolvedHead = resolveGitRefToCommit(repoRoot, 'HEAD');
    if (!resolvedHead) {
      throw new Error('Could not resolve HEAD commit for commit-range review.');
    }
    headCommit = resolvedHead;
  }

  let baseSnapshot: OpenSnapshot;
  let overlay: WorkingTreeOverlay | null = null;
  let activeSnapshot: OpenSnapshot;
  if (hasCommitRange && headCommit) {
    // Anchor on `headCommit` (almost always already materialized in `snapshotsRoot`) and construct
    // `baseCommit` via zero-disk-write `buildDeltaSnapshot` whenever `--precise` is not requested.
    const headBuilt = await buildSnapshot({
      repoRoot,
      snapshotsRoot: dirs.snapshotsRoot,
      repoId: sourceId,
      commit: headCommit,
    });
    activeSnapshot = openSnapshot(headBuilt.dir);
    if (baseCommit && baseCommit !== activeSnapshot.commit) {
      const deltaBase =
        options.precise === true
          ? null
          : await buildDeltaSnapshot({
              repoRoot,
              referenceSnapshot: activeSnapshot,
              commit: baseCommit,
              snapshotsRoot: dirs.snapshotsRoot,
            });
      if (deltaBase) {
        baseSnapshot = deltaBase;
      } else {
        const baseBuilt = await buildSnapshot({
          repoRoot,
          snapshotsRoot: dirs.snapshotsRoot,
          repoId: sourceId,
          commit: baseCommit,
        });
        baseSnapshot = openSnapshot(baseBuilt.dir);
      }
    } else {
      baseSnapshot = activeSnapshot;
    }
  } else {
    const baseBuilt = await buildSnapshot({
      repoRoot,
      snapshotsRoot: dirs.snapshotsRoot,
      repoId: sourceId,
      ...(baseCommit ? { commit: baseCommit } : {}),
    });
    baseSnapshot = openSnapshot(baseBuilt.dir);
    activeSnapshot = baseSnapshot;
    if (options.includeWorkingTree) {
      overlay = createWorkingTreeOverlay(repoRoot, baseSnapshot);
      if (overlay) {
        overlay.refresh(true);
        activeSnapshot = overlay.wrapSnapshot(baseSnapshot);
      }
    }
  }

  const linkBlobCachePath = repoLinkBlobCachePath(dirs.snapshotsRoot, sourceId) ?? undefined;
  let baseSymbols: SymbolIndex | null;
  let symbols: SymbolIndex;
  let baseLinks: SourceLinks;
  let sourceLinks: SourceLinks;
  let indexCacheHit = false;
  let indexLoadMs = 0;
  if (activeSnapshot === baseSnapshot) {
    baseSymbols = null;
    const loaded = loadOrBuildIndexCache({
      sourceId,
      snapshot: baseSnapshot,
      ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
    });
    symbols = loaded.symbols;
    baseLinks = loaded.sourceLinks;
    sourceLinks = baseLinks;
    indexCacheHit = loaded.cacheHit;
    indexLoadMs = loaded.loadMs;
  } else if (overlay) {
    const loaded = loadOrBuildIndexCache({
      sourceId,
      snapshot: baseSnapshot,
      ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
    });
    baseSymbols = loaded.symbols;
    baseLinks = loaded.sourceLinks;
    indexCacheHit = loaded.cacheHit;
    indexLoadMs = loaded.loadMs;
    symbols = baseSymbols.withWorkingTreeOverlay(overlay);
    sourceLinks = extractLinksWithOverlay(sourceId, baseSnapshot, overlay);
  } else {
    const loaded = loadOrBuildIndexCache({
      sourceId,
      snapshot: activeSnapshot,
      ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
    });
    symbols = loaded.symbols;
    sourceLinks = loaded.sourceLinks;
    indexCacheHit = loaded.cacheHit;
    indexLoadMs = loaded.loadMs;
    baseSymbols = symbols.withSnapshotDiff(activeSnapshot, baseSnapshot);
    baseLinks = extractLinksWithSnapshotDiff(sourceId, activeSnapshot, sourceLinks, baseSnapshot);
  }

  // Optional multi-repo cross-service workspace attachment (fail-closed TrustZone + ndaLock checks).
  const attachedRepos: AttachedRepoInfo[] = [];
  const attachedSourceLinks: SourceLinks[] = [];
  const rawAttachments = options.attachRepos ?? [];
  if (rawAttachments.length > 0) {
    const activeZone: TrustZone = options.trustZone ?? 'personal';
    const policy = buildTrustPolicy({
      trustZone: activeZone,
      allowPersonal: options.allowPersonal === true,
      ndaLock: options.ndaLock === true,
      audit: options.audit === true,
    });
    if (policy.ndaLock || policy.roomKind === 'audit') {
      throw new Error(
        'Multi-repository workspace attachment blocked: NDA lock or audit mode is active.',
      );
    }
    const seenIds = new Set<string>([sourceId]);
    for (const rawItem of rawAttachments.slice(0, 12)) {
      const spec: AttachedRepoSpec = typeof rawItem === 'string' ? { path: rawItem } : rawItem;
      const attRoot = resolveVerifiedRepoRoot(
        spec.path,
        collectScrubRoots(home, ...allRepoRoots, spec.path),
      );
      const attId = folderId(attRoot);
      if (seenIds.has(attId)) continue;
      const attZone: TrustZone = spec.trustZone ?? activeZone;
      if (!canMountFromTrustZone(attZone, policy)) {
        throw new Error(
          `Multi-repository attachment refused: TrustZone "${attZone}" is blocked under active policy (${activeZone}).`,
        );
      }
      seenIds.add(attId);
      allRepoRoots.push(attRoot);
      const attBuilt = await buildSnapshot({
        repoRoot: attRoot,
        snapshotsRoot: dirs.snapshotsRoot,
        repoId: attId,
      });
      const attSnap = openSnapshot(attBuilt.dir);
      const attBlobCachePath = repoLinkBlobCachePath(dirs.snapshotsRoot, attId) ?? undefined;
      const attLoaded = loadOrBuildIndexCache({
        sourceId: attId,
        snapshot: attSnap,
        ...(attBlobCachePath ? { linkBlobCachePath: attBlobCachePath } : {}),
      });
      attachedSourceLinks.push(attLoaded.sourceLinks);
      attachedRepos.push({
        sourceId: attId,
        displayLabel: displayName(basename(attRoot), 'repository'),
        commit: attSnap.commit,
        trustZone: attZone,
      });
    }
  }

  const workspaceLinksBefore =
    attachedSourceLinks.length > 0 ? resolveLinks([baseLinks, ...attachedSourceLinks]) : null;
  const workspaceLinks =
    attachedSourceLinks.length > 0 ? resolveLinks([sourceLinks, ...attachedSourceLinks]) : null;

  // Strictly opt-in compiler-backed PreciseIndex (never loads `typescript` unless `options.precise === true`).
  let basePrecise: PreciseIndex | null = null;
  let afterPrecise: PreciseIndex | null = null;
  let preciseTelemetry: PreciseTelemetry | undefined;
  let ownedPool: PreciseIncrementalPool | null = null;

  if (options.precise === true) {
    const runtime = await loadPreciseRuntime();
    const hasTsJs = baseSnapshot.manifest.files.some((f) =>
      /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i.test(f.path),
    );
    const scipBaseRes = runtime.loadRepoScipPrecise(
      repoRoot,
      baseSnapshot,
      dirs.snapshotsRoot,
      sourceId,
    );
    const scipBaseIndex = scipBaseRes?.ok ? scipBaseRes.index : null;
    const scipLoaded = Boolean(scipBaseIndex);
    const scipSource = scipBaseRes?.ok ? scipBaseRes.source : null;
    const scipDocuments = scipBaseRes?.ok ? scipBaseRes.summary.matchedDocuments : 0;

    let baseMs = 0;
    let afterMs = 0;
    let checkpointHit = false;
    let failure: string | null = scipBaseRes && !scipBaseRes.ok ? scipBaseRes.reason : null;

    if (hasTsJs || !scipBaseIndex) {
      ownedPool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1 });
      const cpPath = runtime.repoCheckpointPath(dirs.snapshotsRoot, sourceId);
      const baseLoaded = await runtime.loadOrBuildPrecise(
        baseSnapshot,
        { timeoutMs: 45_000 },
        { repoKey: sourceId, pool: ownedPool, checkpointPath: cpPath },
      );
      baseMs = baseLoaded.ms;
      checkpointHit = baseLoaded.checkpoint?.hit === true;
      failure = baseLoaded.failure ?? failure;
      if (baseLoaded.index && scipBaseIndex) {
        basePrecise = runtime.mergePreciseIndexes(baseLoaded.index, scipBaseIndex, baseSnapshot);
      } else {
        basePrecise = baseLoaded.index ?? scipBaseIndex;
      }

      if (hasCommitRange && activeSnapshot !== baseSnapshot) {
        const headLoaded = await runtime.loadOrBuildPrecise(
          activeSnapshot,
          { timeoutMs: 45_000 },
          { repoKey: sourceId, pool: ownedPool, checkpointPath: cpPath },
        );
        const scipAfterRes = runtime.loadRepoScipPrecise(
          repoRoot,
          activeSnapshot,
          dirs.snapshotsRoot,
          sourceId,
        );
        const scipAfterIndex = scipAfterRes?.ok ? scipAfterRes.index : null;
        afterPrecise =
          headLoaded.index && scipAfterIndex
            ? runtime.mergePreciseIndexes(headLoaded.index, scipAfterIndex, activeSnapshot)
            : (headLoaded.index ?? scipAfterIndex);
        afterMs = headLoaded.ms;
        failure = headLoaded.failure ?? failure;
      } else if (overlay?.summary().dirty) {
        const vfsExport = overlay.exportVfsOverlay();
        const wtLoaded = await runtime.buildWorkingTreePrecise(
          baseSnapshot,
          { overrides: vfsExport.overrides, deleted: vfsExport.deleted },
          { timeoutMs: 45_000 },
          { repoKey: sourceId, pool: ownedPool, workingTreeRevision: overlay.revision },
        );
        afterPrecise =
          wtLoaded.index && scipBaseIndex
            ? runtime.mergePreciseIndexes(wtLoaded.index, scipBaseIndex, activeSnapshot)
            : (wtLoaded.index ?? scipBaseIndex);
        afterMs = wtLoaded.ms;
        failure = wtLoaded.failure ?? failure;
      } else {
        afterPrecise = basePrecise;
      }
    } else {
      // Pure non-TS/JS repository backed directly by SCIP compiler index.
      basePrecise = scipBaseIndex;
      baseMs = scipBaseRes?.ok ? scipBaseRes.summary.convertMs : 0;
      if (activeSnapshot !== baseSnapshot) {
        const scipAfterRes = runtime.loadRepoScipPrecise(
          repoRoot,
          activeSnapshot,
          dirs.snapshotsRoot,
          sourceId,
        );
        afterPrecise = scipAfterRes?.ok ? scipAfterRes.index : scipBaseIndex;
        afterMs = scipAfterRes?.ok ? scipAfterRes.summary.convertMs : 0;
      } else {
        afterPrecise = basePrecise;
      }
    }

    const effectivePrecise = afterPrecise ?? basePrecise;
    preciseTelemetry = {
      enabled: true,
      baseMs,
      afterMs,
      checkpointHit,
      buildComplete: effectivePrecise ? effectivePrecise.buildComplete : null,
      openSites: countPreciseOpenSites(effectivePrecise),
      failure,
      ...(scipLoaded ? { scipLoaded, scipSource, scipDocuments } : {}),
    };
  }

  const scrubRoots = collectScrubRoots(home, ...allRepoRoots);
  let cachedGraph: UnderstandingGraph | null = null;

  const dispose = (): void => {
    if (ownedPool) {
      ownedPool.close();
      ownedPool = null;
    }
  };

  return {
    repoRoot,
    displayLabel,
    sourceId,
    baseSnapshot,
    activeSnapshot,
    overlay,
    baseSymbols,
    symbols,
    baseLinks,
    sourceLinks,
    workspaceLinksBefore,
    workspaceLinks,
    attachedRepos,
    basePrecise,
    afterPrecise,
    ...(preciseTelemetry ? { preciseTelemetry } : {}),
    ...(options.baseRef ? { baseRef: options.baseRef } : {}),
    ...(options.headRef ? { headRef: options.headRef } : {}),
    indexCacheHit,
    indexLoadMs,
    get graph(): UnderstandingGraph {
      if (!cachedGraph) {
        cachedGraph = buildUnderstandingGraph({
          sourceId,
          snapshot: activeSnapshot,
          symbols,
          precise: afterPrecise,
          sourceLinks,
          workspaceLinks,
          ...(options.prefixes && options.prefixes.length > 0
            ? { prefixes: options.prefixes }
            : {}),
        });
      }
      return cachedGraph;
    },
    scrubRoots,
    dispose,
  };
}

/**
 * Fail-open read-only lookup of local Salidium coding-agent sessions touching `repoRoot`
 * so `ChangeReview` correlates dirty edits with recent agent sessions.
 */
export function loadSessionActivityForRepo(
  home: string,
  repoRoot: string,
): SessionActivityResult | null {
  try {
    const paths = daemonPaths(home);
    if (!existsSync(paths.db)) return null;
    const store = new SqliteStore(paths.db, { readOnly: true });
    try {
      const normalizedRoot = realpathSync(repoRoot);
      const summaries = store.listSessions(30);
      const sessions: NormalizedSession[] = [];
      for (const summary of summaries) {
        const projectDir = summary.repoRoot ?? summary.cwd;
        if (!projectDir) continue;
        let matches = false;
        try {
          const realProj = realpathSync(projectDir);
          matches =
            realProj === normalizedRoot ||
            realProj.startsWith(`${normalizedRoot}/`) ||
            normalizedRoot.startsWith(`${realProj}/`);
        } catch {
          matches = projectDir === repoRoot || projectDir === normalizedRoot;
        }
        if (!matches) continue;

        const touchedFiles: NormalizedTouchedFile[] = [];
        sessions.push({
          id: summary.id,
          provider: summary.provider,
          status: summary.status,
          ...(summary.title ? { title: summary.title } : {}),
          updatedAt: summary.lastEventAt,
          touchedFiles,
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
    } finally {
      store.close();
    }
  } catch {
    return null;
  }
}

/** Parses `path:start-end` or `path:line` into a validated `Loc`. */
export function parseLocSpec(raw: string): Loc | null {
  const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const rel = safeRelPath(m[1]);
  if (!rel) return null;
  const startLine = Number(m[2]);
  const endLine = m[3] ? Number(m[3]) : startLine;
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > 10_000_000
  ) {
    return null;
  }
  return { path: rel, startLine, endLine };
}

/** Reads and validates an external invariant JSON file safely (regular file, bounded size). */
export function loadCustomInvariantsFile(filePath: string): InvariantRule[] {
  const abs = resolve(filePath);
  const st = lstatSync(abs);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 200_000) {
    throw new Error('Invariants file must be a regular file of at most 200 KB.');
  }
  const parsed = JSON.parse(readFileSync(abs, 'utf8')) as unknown;
  const checked = parseInvariantConfig(parsed);
  if (!checked.ok) {
    throw new Error(`Invalid invariants file: ${checked.error}`);
  }
  return checked.rules;
}

/** Builds a fail-closed `RecallPolicyInput` from CLI or MCP flags. */
export function buildTrustPolicy(input: {
  trustZone?: unknown;
  allowPersonal?: unknown;
  ndaLock?: unknown;
  audit?: unknown;
}): RecallPolicyInput {
  let activeTrustZone: TrustZone | undefined;
  if (input.trustZone !== undefined && input.trustZone !== '') {
    const parsed = parseTrustZone(input.trustZone);
    if (!parsed) {
      throw new Error(
        'Invalid trustZone: expected "personal", "oss-reference", or "client:<slug>".',
      );
    }
    activeTrustZone = parsed;
  }
  return {
    ...(activeTrustZone ? { workspaceTrustZone: activeTrustZone } : {}),
    allowPersonalRecall: input.allowPersonal === true,
    ndaLock: input.ndaLock === true,
    ...(input.audit === true ? { roomKind: 'audit' } : {}),
  };
}
