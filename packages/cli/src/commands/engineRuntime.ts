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
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { daemonPaths, SqliteStore } from '@salidium/daemon';
import {
  buildDeltaSnapshot,
  buildSnapshot,
  buildStagedSnapshot,
  buildUnderstandingGraph,
  canMountFromTrustZone,
  checkRepoRoot,
  createWorkingTreeOverlay,
  type DataflowFinding,
  ensurePrivateDir,
  extractLinksWithOverlay,
  extractLinksWithSnapshotDiff,
  folderId,
  GATE_INDEX_MS,
  type InvariantRule,
  loadOrBuildIndexCache,
  loadPreciseRuntime,
  type NormalizedSession,
  type NormalizedTouchedFile,
  type NotRead,
  noCompilerIndexText,
  noStartText,
  notReadText,
  type OpenSnapshot,
  openSnapshot,
  PortfolioCatalog,
  type PreciseFailure,
  type PreciseIncrementalPool,
  type PreciseIndex,
  parseInvariantConfig,
  parseTrustZone,
  REPO_INVARIANTS_PATH,
  type RecallPolicyInput,
  type RepoStanding,
  registeredReposPath,
  repoLinkBlobCachePath,
  resolveGitRefToCommit,
  resolveLinks,
  rulesOnDiskOnly,
  type SessionActivityResult,
  type SourceLinks,
  type SymbolIndex,
  symbolIndexNotes,
  type TrustZone,
  type UnderstandingGraph,
  unreadNotes,
  type WorkingTreeOverlay,
  type WorkspaceLinks,
  withoutMark,
  workingTreeTop,
} from '@salidium/engine';
import { displayName, type Loc, safeRelPath, scrubText } from '@salidium/views';
import { plainText } from '../render.ts';
import type { EngineCliIo } from './engineCli.ts';

export interface EngineDataDirs {
  readonly baseDir: string;
  readonly snapshotsRoot: string;
  readonly remoteSnapshotsRoot: string;
  readonly catalogDir: string;
  readonly driftDir: string;
}

/** Where the engine keeps its data. Nothing is made. */
function engineDataPaths(home: string): EngineDataDirs {
  const baseDir = join(resolve(home), 'engine');
  return {
    baseDir,
    snapshotsRoot: join(baseDir, 'snapshots'),
    remoteSnapshotsRoot: join(baseDir, 'remote'),
    catalogDir: join(baseDir, 'catalog'),
    driftDir: join(baseDir, 'drift'),
  };
}

export function engineDataDirs(home: string): EngineDataDirs {
  const dirs = engineDataPaths(home);
  ensurePrivateDir(resolve(home));
  ensurePrivateDir(dirs.baseDir);
  ensurePrivateDir(dirs.snapshotsRoot);
  ensurePrivateDir(dirs.remoteSnapshotsRoot);
  ensurePrivateDir(dirs.catalogDir);
  ensurePrivateDir(dirs.driftDir);
  return dirs;
}

/** Opens the catalog for one question or change, and closes it again. */
export async function withCatalog<T>(
  home: string,
  work: (catalog: PortfolioCatalog, dirs: EngineDataDirs) => T | Promise<T>,
): Promise<T> {
  const dirs = engineDataDirs(home);
  const catalog = PortfolioCatalog.open({
    dataDir: dirs.catalogDir,
    home: homedir(),
    snapshotsRoot: dirs.snapshotsRoot,
  });
  try {
    return await work(catalog, dirs);
  } finally {
    catalog.close();
  }
}

export const NOTHING_STORED: RepoStanding = {
  trustZone: null,
  ndaLock: false,
  allowPersonalRecall: false,
  zones: [],
};

/** Whether a file is there. One that cannot be looked at is an error: a lock may stand in it. */
function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** What is stored about these repositories. Asking makes nothing where there is nothing yet. */
export async function standingsOf(home: string, roots: readonly string[]): Promise<RepoStanding[]> {
  const { catalogDir } = engineDataPaths(home);
  const stored = [join(catalogDir, 'catalog.db'), registeredReposPath(dirname(catalogDir))];
  if (!stored.some(isThere)) return roots.map(() => NOTHING_STORED);
  return withCatalog(home, (catalog) => catalog.standingsOf(roots));
}

/**
 * The zone that a command works under: the one it names, or the one that is stored for the repository.
 * Refuses for a locked repository, and when that would put the code of two clients side by side.
 */
export function workingPolicy(
  standing: RepoStanding,
  flags: { trustZone?: TrustZone; allowPersonal?: boolean; ndaLock?: boolean; audit?: boolean },
): RecallPolicyInput {
  if (standing.ndaLock) {
    throw new Error(
      'This repository is under an NDA lock, so it is not compared or linked with another one.',
    );
  }
  const theirs = standing.zones.filter(
    (zone) => zone.startsWith('client:') && zone !== (flags.trustZone ?? standing.trustZone),
  );
  if (theirs.length > 0) {
    throw new Error(
      `This repository belongs to ${theirs.join(' and ')}, so it is not compared or linked with one of another client.`,
    );
  }
  // What is personal is shown only when the command asks for it, also from a personal repository.
  const stored = standing.trustZone === 'personal' ? undefined : (standing.trustZone ?? undefined);
  return buildTrustPolicy({ ...flags, trustZone: flags.trustZone ?? stored });
}

/** Whether somebody with this policy may see a repository that something is stored about. */
export function mayUse(standing: RepoStanding, policy: RecallPolicyInput): boolean {
  return !standing.ndaLock && standing.zones.every((zone) => canMountFromTrustZone(zone, policy));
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
  /** What a person has to know about the index that was asked for, in whole sentences. */
  readonly notes: readonly string[];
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
  /** A rules file on the disk that is in none of the snapshots. */
  readonly rulesNotSeen: readonly NotRead[];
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
  /** Judge what is staged in this index file against HEAD, instead of the folder or a range. */
  readonly stagedIndex?: string;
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
  /** For an agent: what the repository its server was started in may see. It counts besides the flags. */
  readonly ceiling?: RecallPolicyInput;
  /** The answer decides whether something may go on, so it gets more time than one that is read. */
  readonly gate?: boolean;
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

/**
 * Where a command prints. Most of what these commands say holds names and code of a repository, which
 * anybody can have written, so all of it is made safe for a terminal here.
 */
export function plainIo(io?: EngineCliIo): EngineCliIo {
  const out = io?.out ?? ((text: string) => process.stdout.write(text));
  const err = io?.err ?? ((text: string) => process.stderr.write(text));
  return { out: (text) => out(plainText(text)), err: (text) => err(plainText(text)) };
}

/** What a command prints about the files that it does not cover to the end. Empty when there are none. */
export function notReadLines(
  notRead: readonly NotRead[],
  roots: readonly string[],
  title = 'Not read to the end, so this answer can miss something',
  most = 12,
): string {
  if (notRead.length === 0) return '';
  const shown = notRead
    .slice(0, most)
    .map((edit) => `    ${scrubText(notReadText(edit), roots, 600)}\n`);
  const more = notRead.length - shown.length;
  if (more > 0) shown.push(`    ... and ${more} more, with --json\n`);
  return `  ${title}:\n${shown.join('')}`;
}

export function formatLoc(loc: Loc): string {
  return loc.startLine === loc.endLine
    ? `${loc.path}:${loc.startLine}`
    : `${loc.path}:${loc.startLine}-${loc.endLine}`;
}

/** The first data flows with their places, and how many more there are. */
export function dataFlowLines(
  findings: readonly DataflowFinding[] = [],
  all = findings.length,
): string {
  const shown = findings.slice(0, 12);
  const left = all - shown.length;
  return [
    ...shown.map(
      (df) =>
        `  [${df.severity.toUpperCase()}] ${df.sourceKind} -> ${df.sinkKind}: ${formatLoc(df.sourceLoc)} -> ${formatLoc(df.sinkLoc)}\n`,
    ),
    ...(shown.length > 0 && left > 0
      ? [`  ${left} more data ${left === 1 ? 'flow is' : 'flows are'} not listed.\n`]
      : []),
  ].join('');
}

/** The same about the search for data flows, where no gate asked for it. */
export function notSearchedLines(notRead: readonly NotRead[], roots: readonly string[]): string {
  return notReadLines(notRead, roots, 'Not searched for data flows', 3);
}

/** Says the notes on the index in a text answer, one line each. JSON holds them in `indexFields`. */
export function sayPreciseNotes(
  say: (text: string) => void,
  ctx: Pick<LoadedRepoContext, 'preciseTelemetry' | 'symbols'>,
): void {
  for (const note of [...(ctx.preciseTelemetry?.notes ?? []), ...symbolIndexNotes(ctx.symbols)])
    say(`Note: ${note}\n`);
}

/** What a JSON answer says about the indexes it was made from. */
export function indexFields(ctx: Pick<LoadedRepoContext, 'preciseTelemetry' | 'symbols'>): {
  precise?: PreciseTelemetry;
  indexNotes?: string[];
} {
  const indexNotes = symbolIndexNotes(ctx.symbols);
  return {
    ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
    ...(indexNotes.length > 0 ? { indexNotes } : {}),
  };
}

/** The folders that `--prefix` names, as the paths in a repository are written. */
export function cleanPrefixes(raw: readonly string[]): string[] | undefined {
  if (raw.length === 0) return undefined;
  return raw.map((given) => {
    const path = safeRelPath(given.replace(/^\.\//, '').replace(/\/+$/, ''));
    if (!path) throw new Error(`Invalid --prefix path: ${given}`);
    return path;
  });
}

/** The file that `--file` names, as the paths in a repository are written: `./` and the full path are both usual. */
export function fileInRepo(repoRoot: string, given: string | undefined): string | undefined {
  if (!given) return undefined;
  if (!isAbsolute(given)) return given.replace(/^(\.\/)+/, '');
  let real = given;
  try {
    real = realpathSync.native(given);
  } catch {
    // A file that is deleted can still be asked for.
  }
  for (const path of [relative(repoRoot, given), relative(repoRoot, real)])
    if (path && !isAbsolute(path) && path.split(sep)[0] !== '..') return path.split(sep).join('/');
  throw new Error('The file that --file names is not in this repository.');
}

/** Resolves a target path inside a git repository to its canonical repo root or throws a safe error. */
export function resolveVerifiedRepoRoot(targetPath: string, scrubRoots: readonly string[]): string {
  let realTarget: string | undefined;
  try {
    realTarget = realpathSync.native(resolve(targetPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('Invalid git repository target: the folder does not exist.');
  }
  const candidateRoot = realTarget === undefined ? null : workingTreeTop(realTarget);
  if (candidateRoot === null)
    throw new Error('Invalid git repository target: not inside a git repository.');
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
  // The end of a range alone would be compared with itself, and nothing is wrong with no change.
  if (options.headRef && !options.baseRef)
    throw new Error('A head ref needs the base ref that it is compared with.');
  const hasCommitRange = Boolean(options.baseRef);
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
    if (options.stagedIndex) {
      const staged = await buildStagedSnapshot({
        repoRoot,
        referenceSnapshot: baseSnapshot,
        indexFile: options.stagedIndex,
      });
      if (!staged)
        throw new Error(
          'The staged files could not be read, or there are more than 2,000 of them.',
        );
      activeSnapshot = staged;
    } else if (options.includeWorkingTree) {
      overlay = createWorkingTreeOverlay(repoRoot, baseSnapshot);
      // Going on would show the committed files as if nothing had been edited.
      if (!overlay) throw new Error('The edits in this folder could not be read.');
      overlay.refresh(true);
      activeSnapshot = overlay.wrapSnapshot(baseSnapshot);
    }
  }

  const linkBlobCachePath = repoLinkBlobCachePath(dirs.snapshotsRoot, sourceId) ?? undefined;
  let baseSymbols: SymbolIndex | null;
  let symbols: SymbolIndex;
  let baseLinks: SourceLinks;
  let sourceLinks: SourceLinks;
  let indexCacheHit = false;
  let indexLoadMs = 0;
  const symbolOptions = options.gate ? { deadlineMs: GATE_INDEX_MS } : {};
  if (activeSnapshot === baseSnapshot) {
    baseSymbols = null;
    const loaded = loadOrBuildIndexCache({
      sourceId,
      symbolOptions,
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
      symbolOptions,
      snapshot: baseSnapshot,
      ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
    });
    baseSymbols = loaded.symbols;
    baseLinks = loaded.sourceLinks;
    indexCacheHit = loaded.cacheHit;
    indexLoadMs = loaded.loadMs;
    symbols = baseSymbols.withWorkingTreeOverlay(overlay, symbolOptions);
    sourceLinks = extractLinksWithOverlay(sourceId, baseSnapshot, overlay);
  } else if (options.stagedIndex) {
    // Only the snapshot of HEAD is on the disk, so everything else is made from it.
    const loaded = loadOrBuildIndexCache({
      sourceId,
      snapshot: baseSnapshot,
      ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
    });
    baseSymbols = loaded.symbols;
    baseLinks = loaded.sourceLinks;
    indexCacheHit = loaded.cacheHit;
    indexLoadMs = loaded.loadMs;
    symbols = baseSymbols.withSnapshotDiff(baseSnapshot, activeSnapshot);
    sourceLinks = extractLinksWithSnapshotDiff(sourceId, baseSnapshot, baseLinks, activeSnapshot);
  } else {
    const loaded = loadOrBuildIndexCache({
      sourceId,
      symbolOptions,
      snapshot: activeSnapshot,
      ...(linkBlobCachePath ? { linkBlobCachePath } : {}),
    });
    symbols = loaded.symbols;
    sourceLinks = loaded.sourceLinks;
    indexCacheHit = loaded.cacheHit;
    indexLoadMs = loaded.loadMs;
    baseSymbols = symbols.withSnapshotDiff(activeSnapshot, baseSnapshot, symbolOptions);
    baseLinks = extractLinksWithSnapshotDiff(sourceId, activeSnapshot, sourceLinks, baseSnapshot);
  }

  // Optional multi-repo cross-service workspace attachment (fail-closed TrustZone + ndaLock checks).
  const attachedRepos: AttachedRepoInfo[] = [];
  const attachedSourceLinks: SourceLinks[] = [];
  const rawAttachments = options.attachRepos ?? [];
  if (rawAttachments.length > 0) {
    if (options.ndaLock === true || options.audit === true || options.ceiling?.ndaLock === true) {
      throw new Error(
        'Multi-repository workspace attachment blocked: NDA lock or audit mode is active.',
      );
    }
    const wanted = rawAttachments.slice(0, 12).map((rawItem) => {
      const spec: AttachedRepoSpec = typeof rawItem === 'string' ? { path: rawItem } : rawItem;
      const scrub = collectScrubRoots(home, ...allRepoRoots, spec.path);
      return { spec, attRoot: resolveVerifiedRepoRoot(spec.path, scrub) };
    });
    const [active = NOTHING_STORED, ...others] = await standingsOf(home, [
      repoRoot,
      ...wanted.map((w) => w.attRoot),
    ]);
    const policy = workingPolicy(active, options);
    const activeZone: TrustZone = options.trustZone ?? active.trustZone ?? 'personal';
    const seenIds = new Set<string>([sourceId]);
    for (const [index, { spec, attRoot }] of wanted.entries()) {
      const standing = others[index] ?? NOTHING_STORED;
      const attId = folderId(attRoot);
      if (seenIds.has(attId)) continue;
      // What is stored for the repository counts, and the zone named here only when nothing is stored.
      const attZone: TrustZone = standing.trustZone ?? spec.trustZone ?? activeZone;
      if (standing.ndaLock) {
        throw new Error('Multi-repository attachment refused: a repository is under an NDA lock.');
      }
      if (
        !canMountFromTrustZone(attZone, policy) ||
        !mayUse(standing, policy) ||
        (options.ceiling && !mayUse(standing, options.ceiling))
      ) {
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
    // Both states of the files are asked for: an index can fit the commit and not the edits on top.
    const scipOf = (snapshot: OpenSnapshot) =>
      runtime.loadRepoScipPrecise(repoRoot, snapshot, dirs.snapshotsRoot, sourceId);
    const scipBaseRes = scipOf(baseSnapshot);
    const scipAfterRes = activeSnapshot === baseSnapshot ? scipBaseRes : scipOf(activeSnapshot);
    const scipBaseIndex = scipBaseRes?.ok ? scipBaseRes.index : null;
    const scipAfterIndex = scipAfterRes?.ok ? scipAfterRes.index : null;
    const scipLoaded = Boolean(scipAfterIndex);
    const scipSource = scipAfterRes?.ok ? scipAfterRes.source : null;
    const scipDocuments = scipAfterRes?.ok ? scipAfterRes.summary.matchedDocuments : 0;

    let baseMs = 0;
    let afterMs = 0;
    let checkpointHit = false;
    let compilerFailure: PreciseFailure | null = null;

    if (hasTsJs || !scipBaseRes) {
      ownedPool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1 });
      const cpPath = runtime.repoCheckpointPath(dirs.snapshotsRoot, sourceId);
      const baseLoaded = await runtime.loadOrBuildPrecise(
        baseSnapshot,
        { timeoutMs: 45_000 },
        { repoKey: sourceId, pool: ownedPool, checkpointPath: cpPath },
      );
      baseMs = baseLoaded.ms;
      checkpointHit = baseLoaded.checkpoint?.hit === true;
      compilerFailure = baseLoaded.failure;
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
        afterPrecise =
          headLoaded.index && scipAfterIndex
            ? runtime.mergePreciseIndexes(headLoaded.index, scipAfterIndex, activeSnapshot)
            : (headLoaded.index ?? scipAfterIndex);
        afterMs = headLoaded.ms;
        compilerFailure = headLoaded.failure ?? compilerFailure;
      } else if (overlay?.summary().dirty) {
        const vfsExport = overlay.exportVfsOverlay();
        const wtLoaded = await runtime.buildWorkingTreePrecise(
          baseSnapshot,
          { overrides: vfsExport.overrides, deleted: vfsExport.deleted },
          { timeoutMs: 45_000 },
          { repoKey: sourceId, pool: ownedPool, workingTreeRevision: overlay.revision },
        );
        afterPrecise =
          wtLoaded.index && scipAfterIndex
            ? runtime.mergePreciseIndexes(wtLoaded.index, scipAfterIndex, activeSnapshot)
            : (wtLoaded.index ?? scipAfterIndex);
        afterMs = wtLoaded.ms;
        compilerFailure = wtLoaded.failure ?? compilerFailure;
      } else {
        afterPrecise = basePrecise;
      }
    } else {
      // Pure non-TS/JS repository backed directly by SCIP compiler index.
      basePrecise = scipBaseIndex;
      afterPrecise = scipAfterIndex;
      baseMs = scipBaseRes.ok ? scipBaseRes.summary.convertMs : 0;
      afterMs =
        scipAfterRes?.ok && scipAfterRes !== scipBaseRes ? scipAfterRes.summary.convertMs : 0;
    }

    const editsNotRead = hasCommitRange ? [] : (overlay?.summary().notRead ?? []);
    afterPrecise = afterPrecise?.withEditsNotRead(editsNotRead) ?? null;

    const failure = compilerFailure ?? (scipAfterRes?.ok === false ? scipAfterRes.reason : null);
    const notes: string[] = [];
    if (compilerFailure)
      notes.push(noCompilerIndexText(compilerFailure, afterPrecise ? 'scip' : 'names'));
    notes.push(...(scipAfterRes?.notes ?? []), ...unreadNotes(afterPrecise?.unread ?? []));
    preciseTelemetry = {
      enabled: true,
      baseMs,
      afterMs,
      checkpointHit,
      buildComplete: afterPrecise ? afterPrecise.buildComplete : null,
      openSites: countPreciseOpenSites(afterPrecise),
      failure,
      notes,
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
    rulesNotSeen: rulesOnDiskOnly(repoRoot, [baseSnapshot, activeSnapshot], hasCommitRange),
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

/** The rules file that no snapshot has, unless it is the one that the person named with `--invariants`. */
export function rulesNotSeenBut(
  ctx: Pick<LoadedRepoContext, 'repoRoot' | 'rulesNotSeen'>,
  named: string | undefined,
): readonly NotRead[] {
  if (named === undefined || ctx.rulesNotSeen.length === 0) return ctx.rulesNotSeen;
  return realpathSync(named) === join(ctx.repoRoot, REPO_INVARIANTS_PATH) ? [] : ctx.rulesNotSeen;
}

/** Reads and validates an external invariant JSON file safely (regular file, bounded size). */
export function loadCustomInvariantsFile(filePath: string): InvariantRule[] {
  const abs = resolve(filePath);
  const st = lstatSync(abs);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 200_000) {
    throw new Error('Invariants file must be a regular file of at most 200 KB.');
  }
  const parsed = JSON.parse(withoutMark(readFileSync(abs, 'utf8'))) as unknown;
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
    // Whoever names the personal zone wants to see what is personal.
    allowPersonalRecall: input.allowPersonal === true || activeTrustZone === 'personal',
    ndaLock: input.ndaLock === true,
    ...(input.audit === true ? { roomKind: 'audit' } : {}),
  };
}

/**
 * The start of a trace or an impact list from a name and a file together. The name means what stands in
 * that file, not everything that is called so.
 */
export function nameInFile(
  graph: UnderstandingGraph,
  symbol: string,
  file: string,
): { line: number } | { error: string } {
  const defs = graph.symbols.defs(symbol).filter((d) => !d.local);
  const here = defs.find((d) => graph.symbols.pathOf(d) === file);
  if (here) return { line: here.line };
  if (defs.length === 0) return { error: noStartText(graph, { symbol }) };
  if (!graph.fileByPath.has(file)) return { error: noStartText(graph, { path: file }) };
  const others = [...new Set(defs.map((d) => graph.symbols.pathOf(d)))];
  const more = others.length > 5 ? ` and ${others.length - 5} more files` : '';
  return {
    error: `${symbol} is not in ${file}. It stands in ${others.slice(0, 5).join(', ')}${more}.`,
  };
}

/** A sentence for each name that a pack was asked for and that this repository does not have. */
export function unknownNames(
  ctx: Pick<LoadedRepoContext, 'symbols' | 'graph'>,
  names: readonly string[],
): string[] {
  return names
    .filter((name) => !ctx.symbols.defs(name).some((d) => !d.local))
    .map((symbol) => noStartText(ctx.graph, { symbol }));
}
