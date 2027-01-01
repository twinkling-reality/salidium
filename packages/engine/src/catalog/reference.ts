/**
 * Ephemeral read-only `role: 'reference'` source hydration, dedicated reference TS7 pool slot
 * management, strict `RoomMemory` isolation, and dual-snapshot-verified `ComparisonView` builder.
 *
 * Security & resource invariants:
 * - Every mount re-verifies fail-closed `TrustZone` policy before reading or hydrating any snapshot.
 * - Mounted reference repos are strictly `role: 'reference'`, `readOnly: true`, `ephemeral: true`:
 *   they NEVER write to `workspaces.json` and NEVER write lessons into `RoomMemory` or source glossaries.
 * - Stage B compiler hydration runs in the dedicated `role: 'reference'` slot of `PreciseIncrementalPool`,
 *   guaranteeing zero eviction of Tier-1 active room repos.
 * - `ComparisonView` entries are double-checked via `checkView` against BOTH snapshots before emission.
 */
import { performance } from 'node:perf_hooks';
import {
  type ComparisonEntry,
  type ComparisonView,
  checkView,
  type EvidenceScope,
  excludeReason,
  isTestLikePath,
  type Loc,
  overlaySensitiveEntry,
  type ReadRange,
  safeRelPath,
  type ViewProfile,
  validView,
} from '@salidium/views';
import { extractLinks } from '../links/extract.ts';
import type { PartialPreciseMeta } from '../precise/extract-parallel.ts';
import type { PreciseIncrementalPool } from '../precise/incremental-pool.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { PreciseLimits } from '../precise/run.ts';
export interface Lesson {
  question: string;
  places: readonly (string | Record<string, unknown>)[];
  ownPlaces: readonly (string | Record<string, unknown>)[];
  carried: boolean;
}
export interface RoomMemory {
  learn(
    sourceId: string,
    roomId: string | undefined,
    lesson: Lesson,
  ): { room: boolean; source: boolean };
}

import {
  type ArchMapData,
  computeArchMap,
  computeRepoStats,
  pickRepresentativeFile,
  type RepoStatsSummary,
} from '../analytics/analytics.ts';
import { LexicalIndex } from '../look/lexical.ts';
import {
  buildSnapshot,
  type OpenSnapshot,
  openSnapshot,
  type SnapshotLimits,
} from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { canMountFromTrustZone, type RecallPolicyInput, type TrustZone } from '../trust-zones.ts';

export type SourceRole = 'primary' | 'reference';

export interface ReferenceMount {
  readonly role: 'reference';
  readonly readOnly: true;
  readonly ephemeral: true;
  readonly catalogId: string;
  readonly displayName: string;
  readonly trustZone: TrustZone;
  readonly commit: string;
  readonly snapshot: OpenSnapshot;
  readonly stats: RepoStatsSummary;
  readonly archMap: ArchMapData;
  readonly lexical: LexicalIndex;
  readonly symbols: SymbolIndex;
  precise: PreciseIndex | null;
  readonly stageAMs: number;
  stageBMs: number | null;
}

export interface HydrateStageAInput {
  catalogId: string;
  displayName: string;
  trustZone: TrustZone;
  /** Local git repo root (used when `snapshot` is not already supplied). */
  repoRoot?: string;
  /** Pre-built redacted OpenSnapshot (e.g., from `RemoteSnapshotProvider`). */
  snapshot?: OpenSnapshot;
  commit?: string;
  snapshotLimits?: Partial<SnapshotLimits>;
}

export interface HydrateStageBOptions {
  subsystemPrefixes?: readonly string[];
  query?: string;
  pool?: PreciseIncrementalPool;
  limits?: Partial<PreciseLimits>;
  onPartialIndex?: (partialIndex: PreciseIndex, meta: PartialPreciseMeta) => void;
}

export interface ComparisonRepoContext {
  sourceId: string;
  label: string;
  snapshot: OpenSnapshot;
  stats?: RepoStatsSummary;
  archMap?: ArchMapData;
  lexical?: LexicalIndex;
  symbols?: SymbolIndex;
}

export interface BuildComparisonInput {
  active: ComparisonRepoContext;
  reference: ComparisonRepoContext;
  topic?: string;
  profile?: ViewProfile;
  roots?: readonly string[];
}

export interface ComparisonOutcome {
  ok: true;
  view: ComparisonView;
  verifiedCounts: number[];
}

export interface ComparisonFailure {
  ok: false;
  reason: string;
}

export class ReferenceHydrationError extends Error {
  readonly code: 'forbidden_zone' | 'invalid_source' | 'snapshot_failed';
  constructor(code: 'forbidden_zone' | 'invalid_source' | 'snapshot_failed', message: string) {
    super(message);
    this.code = code;
  }
}

const SOURCE_ID_RE = /^[0-9a-f]{16}$/;
const MAX_SUBSYSTEM_HINTS = 16;

/**
 * RoomMemory isolation guard: `role: 'reference'` sources are ephemeral and strictly read-only,
 * so they NEVER teach lessons into active `RoomMemory` or source glossaries.
 */
export function learnIntoRoomMemoryGuarded(
  memory: RoomMemory,
  role: SourceRole,
  sourceId: string,
  roomId: string | undefined,
  lesson: Lesson,
): { room: boolean; source: boolean } {
  if (role === 'reference') {
    return { room: false, source: false };
  }
  return memory.learn(sourceId, roomId, lesson);
}

/**
 * Manages ephemeral read-only reference mounts, staged Stage A / Stage B hydration,
 * and room-scoped reference lifetimes (automatically dropped on room close).
 */
export class ReferenceHydrator {
  private readonly snapshotsRoot: string;
  private pool: PreciseIncrementalPool | null;
  private readonly roomMounts = new Map<string, Map<string, ReferenceMount>>();

  constructor(options: { snapshotsRoot: string; pool?: PreciseIncrementalPool }) {
    this.snapshotsRoot = options.snapshotsRoot;
    this.pool = options.pool ?? null;
  }

  /**
   * Stage A (< 150 ms typical): builds or reuses a redacted `OpenSnapshot`, `RepoStatsSummary`,
   * `ArchMapSummary`, `LexicalIndex`, and `SymbolIndex` with strict TrustZone verification.
   */
  async hydrateStageA(
    input: HydrateStageAInput,
    policy: RecallPolicyInput,
  ): Promise<ReferenceMount> {
    if (!SOURCE_ID_RE.test(input.catalogId)) {
      throw new ReferenceHydrationError('invalid_source', 'catalogId is malformed');
    }
    if (!canMountFromTrustZone(input.trustZone, policy)) {
      throw new ReferenceHydrationError(
        'forbidden_zone',
        'the requested reference repository is blocked by the active TrustZone or NDA policy',
      );
    }

    const started = performance.now();
    let snapshot: OpenSnapshot;
    if (input.snapshot) {
      snapshot = input.snapshot;
    } else if (typeof input.repoRoot === 'string' && input.repoRoot.length > 0) {
      try {
        const built = await buildSnapshot({
          repoRoot: input.repoRoot,
          snapshotsRoot: this.snapshotsRoot,
          repoId: input.catalogId,
          ...(input.commit ? { commit: input.commit } : {}),
          ...(input.snapshotLimits ? { limits: input.snapshotLimits } : {}),
        });
        snapshot = openSnapshot(built.dir);
      } catch {
        throw new ReferenceHydrationError(
          'snapshot_failed',
          'failed to build a redacted snapshot for the reference repository',
        );
      }
    } else {
      throw new ReferenceHydrationError(
        'invalid_source',
        'either repoRoot or snapshot is required for reference hydration',
      );
    }

    const stats = computeRepoStats(snapshot);
    const archMap = computeArchMap(snapshot, '', 2);
    const lexical = LexicalIndex.build(snapshot);
    const symbols = SymbolIndex.build(snapshot, { sourceId: input.catalogId, deadlineMs: 4_000 });

    return {
      role: 'reference',
      readOnly: true,
      ephemeral: true,
      catalogId: input.catalogId,
      displayName: input.displayName,
      trustZone: input.trustZone,
      commit: snapshot.commit,
      snapshot,
      stats,
      archMap,
      lexical,
      symbols,
      precise: null,
      stageAMs: Math.round((performance.now() - started) * 100) / 100,
      stageBMs: null,
    };
  }

  /**
   * Stage B (on-demand): loads verified `SLCP` checkpoint or runs subsystem-scoped demand TS7
   * inside the dedicated `role: 'reference'` pool slot (zero Tier-1 active room eviction).
   */
  async hydrateStageB(
    mount: ReferenceMount,
    options: HydrateStageBOptions = {},
  ): Promise<PreciseIndex | null> {
    const started = performance.now();
    // Lazy dynamic import preserves Unit 55: `typescript` is never loaded unless Stage B actually runs.
    const [{ loadOrBuildPrecise }, poolMod] = await Promise.all([
      import('../precise/cache.ts'),
      options.pool || this.pool ? Promise.resolve(null) : import('../precise/incremental-pool.ts'),
    ]);
    if (!this.pool && poolMod) {
      this.pool = poolMod.getSharedPrecisePool();
    }
    const pool = options.pool ?? (this.pool as PreciseIncrementalPool);
    const hintPaths = collectReferenceHintPaths(mount, options.subsystemPrefixes, options.query);
    const loaded = await loadOrBuildPrecise(mount.snapshot, options.limits ?? {}, {
      repoKey: `ref:${mount.catalogId}`,
      role: 'reference',
      pool,
      ...(hintPaths.length > 0 ? { hintPaths } : {}),
      ...(options.onPartialIndex ? { onPartialIndex: options.onPartialIndex } : {}),
    });
    mount.stageBMs = Math.round((performance.now() - started) * 100) / 100;
    if (loaded.index) {
      mount.precise = loaded.index;
    }
    return loaded.index;
  }

  /** Attaches an ephemeral reference mount to a live room (dropped on room close, never persisted). */
  attachToRoom(roomId: string, mount: ReferenceMount): void {
    let byId = this.roomMounts.get(roomId);
    if (!byId) {
      byId = new Map();
      this.roomMounts.set(roomId, byId);
    }
    byId.set(mount.catalogId, mount);
  }

  /** Lists all ephemeral reference mounts currently attached to `roomId`. */
  listRoomReferences(roomId: string): ReferenceMount[] {
    return [...(this.roomMounts.get(roomId)?.values() ?? [])];
  }

  /** Drops all ephemeral reference mounts when `roomId` closes and releases unused reference pool slots. */
  detachRoom(roomId: string): number {
    const existing = this.roomMounts.get(roomId);
    if (!existing) return 0;
    const dropped = existing.size;
    const droppedIds = [...existing.keys()];
    this.roomMounts.delete(roomId);
    for (const cid of droppedIds) {
      const stillReferenced = [...this.roomMounts.values()].some((m) => m.has(cid));
      if (!stillReferenced && this.pool) {
        this.pool.forget(`ref:${cid}`, 'reference');
      }
    }
    return dropped;
  }
}

function collectReferenceHintPaths(
  mount: ReferenceMount,
  subsystemPrefixes?: readonly string[],
  query?: string,
): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    if (hints.length >= MAX_SUBSYSTEM_HINTS || seen.has(p)) return;
    if (safeRelPath(p) !== p || excludeReason(p) !== null || overlaySensitiveEntry(p)) return;
    seen.add(p);
    hints.push(p);
  };

  if (subsystemPrefixes && subsystemPrefixes.length > 0) {
    const cleanPrefixes = subsystemPrefixes
      .map((s) => s.trim().replace(/^\.\//, '').replace(/\/+$/, ''))
      .filter((s) => s.length > 0 && safeRelPath(s) === s);
    for (const f of mount.snapshot.manifest.files) {
      if (isTestLikePath(f.path)) continue;
      if (cleanPrefixes.some((pref) => f.path === pref || f.path.startsWith(`${pref}/`))) {
        add(f.path);
      }
    }
  }

  if (query && query.trim().length > 0) {
    for (const hit of mount.lexical.search(query, 8)) {
      add(hit.path);
    }
  }

  if (hints.length === 0) {
    for (const mod of mount.archMap.modules.slice(0, 4)) {
      const ep = mod.entrypoints[0]?.path;
      if (ep) add(ep);
    }
  }
  return hints;
}

function isAllowedCodePath(path: string): boolean {
  return safeRelPath(path) === path && excludeReason(path) === null && !overlaySensitiveEntry(path);
}

function safeLocInSnapshot(
  snapshot: OpenSnapshot,
  sourceId: string,
  path: string,
  startLine: number,
  endLine: number,
): Loc | null {
  if (!isAllowedCodePath(path)) return null;
  const file = snapshot.read(path);
  if (!file || file.lines < 1) return null;
  const s = Math.max(1, Math.min(file.lines, Math.floor(startLine)));
  const e = Math.max(s, Math.min(file.lines, Math.min(s + 15, Math.floor(endLine))));
  return { path, startLine: s, endLine: e, sourceId, commit: snapshot.commit };
}

function pickPrimaryLoc(ctx: ComparisonRepoContext, stats: RepoStatsSummary): Loc | null {
  const rep = pickRepresentativeFile(stats, (p) => isAllowedCodePath(p));
  if (rep) {
    const loc = safeLocInSnapshot(ctx.snapshot, ctx.sourceId, rep.path, 1, Math.min(rep.lines, 12));
    if (loc) return loc;
  }
  for (const f of ctx.snapshot.manifest.files) {
    if (!isAllowedCodePath(f.path) || f.lines < 1) continue;
    const loc = safeLocInSnapshot(ctx.snapshot, ctx.sourceId, f.path, 1, Math.min(f.lines, 12));
    if (loc) return loc;
  }
  return null;
}

function pickTopicLoc(
  ctx: ComparisonRepoContext,
  topic: string,
): { loc: Loc; symbolName?: string } | null {
  const lexical = ctx.lexical ?? LexicalIndex.build(ctx.snapshot);
  const hits = lexical.search(topic, 6);
  for (const h of hits) {
    if (!isAllowedCodePath(h.path) || isTestLikePath(h.path)) continue;
    const loc = safeLocInSnapshot(ctx.snapshot, ctx.sourceId, h.path, h.startLine, h.endLine);
    if (!loc) continue;
    const sym = ctx.symbols?.declAt(h.path, h.startLine);
    return sym ? { loc, symbolName: sym.qualified } : { loc };
  }
  for (const h of hits) {
    if (!isAllowedCodePath(h.path)) continue;
    const loc = safeLocInSnapshot(ctx.snapshot, ctx.sourceId, h.path, h.startLine, h.endLine);
    if (loc) return { loc };
  }
  return null;
}

function pickExtensionSeam(
  ctx: ComparisonRepoContext,
): { loc: Loc; kind: string; name: string; count: number; isAll: boolean } | null {
  const symbols = ctx.symbols;
  if (!symbols) return null;
  const seams = symbols.decls.filter(
    (d) =>
      !d.local &&
      !symbols.isOutdated(d) &&
      (d.kind === 'interface' ||
        d.kind === 'trait' ||
        d.kind === 'protocol' ||
        d.kind === 'class') &&
      isAllowedCodePath(symbols.pathOf(d)) &&
      !isTestLikePath(symbols.pathOf(d)),
  );
  if (seams.length === 0) return null;
  const primary =
    seams.find((d) => d.kind === 'interface' || d.kind === 'trait' || d.kind === 'protocol') ??
    seams[0]!;
  const loc = safeLocInSnapshot(
    ctx.snapshot,
    ctx.sourceId,
    symbols.pathOf(primary),
    primary.line,
    Math.min(primary.endLine, primary.line + 12),
  );
  if (!loc) return null;
  return {
    loc,
    kind: primary.kind,
    name: primary.name,
    count: seams.length,
    isAll: !symbols.stats.partial,
  };
}

/** The count ends when its time is over, and then there can be more. */
const waysOf = ({ endpoints, stats }: ReturnType<typeof extractLinks>): string =>
  `Places where data comes in or goes out: ${stats.partial ? 'at least ' : ''}${endpoints.length}`;

/**
 * Deterministically builds and double-verifies a `ComparisonView` (`kind: 'comparison'`) across
 * an active repository snapshot and an ephemeral reference repository snapshot.
 */
export function buildComparisonView(
  input: BuildComparisonInput,
): ComparisonOutcome | ComparisonFailure {
  const profile = input.profile ?? 'canvas';
  const roots = input.roots ?? [];
  if (input.active.sourceId === input.reference.sourceId) {
    return { ok: false, reason: 'active and reference repositories must be distinct sources' };
  }

  const activeStats = input.active.stats ?? computeRepoStats(input.active.snapshot);
  const refStats = input.reference.stats ?? computeRepoStats(input.reference.snapshot);
  const activeArch = input.active.archMap ?? computeArchMap(input.active.snapshot, '', 2);
  const refArch = input.reference.archMap ?? computeArchMap(input.reference.snapshot, '', 2);

  const activePrimary = pickPrimaryLoc(input.active, activeStats);
  const refPrimary = pickPrimaryLoc(input.reference, refStats);
  if (!activePrimary || !refPrimary) {
    return { ok: false, reason: 'one of the snapshots has no eligible code files to compare' };
  }

  const entries: ComparisonEntry[] = [];
  const activeRanges: ReadRange[] = [];
  const refRanges: ReadRange[] = [];
  const verifiedNums = new Set<number>([
    activeStats.totalFiles,
    activeStats.productFiles,
    activeStats.totalLines,
    activeArch.modules.length,
    activeArch.edges.length,
    refStats.totalFiles,
    refStats.productFiles,
    refStats.totalLines,
    refArch.modules.length,
    refArch.edges.length,
  ]);

  const pushEntry = (entry: ComparisonEntry): void => {
    activeRanges.push({
      path: entry.active.loc.path,
      startLine: entry.active.loc.startLine,
      endLine: entry.active.loc.endLine,
    });
    refRanges.push({
      path: entry.reference.loc.path,
      startLine: entry.reference.loc.startLine,
      endLine: entry.reference.loc.endLine,
    });
    entries.push(entry);
  };

  // 1. Topic-focused implementation comparison (when a topic query is given)
  if (input.topic && input.topic.trim().length > 0) {
    const aHit = pickTopicLoc(input.active, input.topic);
    const rHit = pickTopicLoc(input.reference, input.topic);
    if (aHit && rHit) {
      pushEntry({
        topic: input.topic.trim().slice(0, 60),
        active: {
          summary: aHit.symbolName
            ? `Mostly in \`${aHit.symbolName}\` in \`${aHit.loc.path}\``
            : `Mostly in \`${aHit.loc.path}\``,
          loc: aHit.loc,
        },
        reference: {
          summary: rHit.symbolName
            ? `Mostly in \`${rHit.symbolName}\` in \`${rHit.loc.path}\``
            : `Mostly in \`${rHit.loc.path}\``,
          loc: rHit.loc,
        },
        tradeoff: `Compare how \`${aHit.loc.path}\` and \`${rHit.loc.path}\` do it, also when something fails.`,
      });
    }
  }

  // 2. Codebase Footprint & Primary Language
  const activeLang = activeStats.languages[0]?.language ?? 'source';
  const refLang = refStats.languages[0]?.language ?? 'source';
  pushEntry({
    topic: 'Size',
    active: {
      summary: `${activeStats.productFiles} files of code without tests (${activeStats.totalFiles} files in all), mostly ${activeLang}`,
      loc: activePrimary,
    },
    reference: {
      summary: `${refStats.productFiles} files of code without tests (${refStats.totalFiles} files in all), mostly ${refLang}`,
      loc: refPrimary,
    },
    tradeoff:
      activeStats.productFiles > refStats.productFiles
        ? `${input.active.label} is larger than ${input.reference.label}.`
        : `${input.reference.label} is as large as ${input.active.label}, or larger.`,
  });

  // 3. Subsystem & Module Topology
  const aTopMod = activeArch.modules[0];
  const rTopMod = refArch.modules[0];
  const aTopEp = aTopMod?.entrypoints[0]?.path;
  const rTopEp = rTopMod?.entrypoints[0]?.path;
  const aModLoc = aTopEp
    ? safeLocInSnapshot(input.active.snapshot, input.active.sourceId, aTopEp, 1, 10)
    : null;
  const rModLoc = rTopEp
    ? safeLocInSnapshot(input.reference.snapshot, input.reference.sourceId, rTopEp, 1, 10)
    : null;
  if (aTopMod && rTopMod && aModLoc && rModLoc) {
    pushEntry({
      topic: 'Parts',
      active: {
        summary: `${activeArch.modules.length} parts with ${activeArch.edges.length} links between them. The largest is ${aTopMod.name}`,
        loc: aModLoc,
      },
      reference: {
        summary: `${refArch.modules.length} parts with ${refArch.edges.length} links between them. The largest is ${rTopMod.name}`,
        loc: rModLoc,
      },
      tradeoff:
        activeArch.edges.length <= refArch.edges.length
          ? `${input.active.label} has as many links between its parts as ${input.reference.label}, or fewer.`
          : `${input.active.label} has more links between its parts than ${input.reference.label}.`,
    });
  }

  // 4. Service & Protocol Boundaries
  const aLinks = extractLinks(input.active.sourceId, input.active.snapshot, { deadlineMs: 1_500 });
  const rLinks = extractLinks(input.reference.sourceId, input.reference.snapshot, {
    deadlineMs: 1_500,
  });
  const aEndpoint = aLinks.endpoints.find(
    (e) => isAllowedCodePath(e.path) && !isTestLikePath(e.path),
  );
  const rEndpoint = rLinks.endpoints.find(
    (e) => isAllowedCodePath(e.path) && !isTestLikePath(e.path),
  );
  if (aEndpoint && rEndpoint) {
    const aEpLoc = safeLocInSnapshot(
      input.active.snapshot,
      input.active.sourceId,
      aEndpoint.path,
      aEndpoint.line,
      aEndpoint.line + 3,
    );
    const rEpLoc = safeLocInSnapshot(
      input.reference.snapshot,
      input.reference.sourceId,
      rEndpoint.path,
      rEndpoint.line,
      rEndpoint.line + 3,
    );
    if (aEpLoc && rEpLoc) {
      verifiedNums.add(aLinks.endpoints.length);
      verifiedNums.add(rLinks.endpoints.length);
      pushEntry({
        topic: 'Ways In And Out',
        active: {
          summary: waysOf(aLinks),
          loc: aEpLoc,
        },
        reference: {
          summary: waysOf(rLinks),
          loc: rEpLoc,
        },
        tradeoff: 'Compare how both check what comes in.',
      });
    }
  }

  // 5. Extension Seams (Interfaces / Traits / Classes)
  const aSeam = pickExtensionSeam(input.active);
  const rSeam = pickExtensionSeam(input.reference);
  if (aSeam && rSeam) {
    verifiedNums.add(aSeam.count);
    verifiedNums.add(rSeam.count);
    pushEntry({
      topic: 'Extension Points',
      active: {
        summary: `${aSeam.isAll ? '' : 'At least '}${aSeam.count} types on which other code can build. The first is the ${aSeam.kind} \`${aSeam.name}\``,
        loc: aSeam.loc,
      },
      reference: {
        summary: `${rSeam.isAll ? '' : 'At least '}${rSeam.count} types on which other code can build. The first is the ${rSeam.kind} \`${rSeam.name}\``,
        loc: rSeam.loc,
      },
      tradeoff: `Compare what \`${aSeam.name}\` and \`${rSeam.name}\` ask of the code that builds on them.`,
    });
  }

  const candidate: ComparisonView = {
    kind: 'comparison',
    title: `${input.active.label} vs ${input.reference.label}`,
    activeLabel: input.active.label,
    referenceLabel: input.reference.label,
    entries,
  };

  const scopes: EvidenceScope[] = [
    { sourceId: input.active.sourceId, snapshot: input.active.snapshot, ranges: activeRanges },
    { sourceId: input.reference.sourceId, snapshot: input.reference.snapshot, ranges: refRanges },
  ];
  const commits = new Map<string, string>([
    [input.active.sourceId, input.active.snapshot.commit],
    [input.reference.sourceId, input.reference.snapshot.commit],
  ]);

  // Double-check against BOTH snapshots and verify wire shape cleanly.
  const checked = checkView(candidate, {
    scopes,
    establishes: 'answer',
    roots,
    commits,
    verifiedNumbers: verifiedNums,
    profile,
  });
  if (!checked.ok || checked.view.kind !== 'comparison') {
    return { ok: false, reason: checked.ok ? 'unexpected view kind' : checked.reason };
  }
  const secondPass = validView(checked.view, roots, profile);
  if (!secondPass || secondPass.kind !== 'comparison') {
    return { ok: false, reason: 'comparison view failed second-pass wire validation' };
  }
  return {
    ok: true,
    view: secondPass,
    verifiedCounts: [...verifiedNums],
  };
}
