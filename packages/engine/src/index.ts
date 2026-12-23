/**
 * `@salidium/engine`: Deterministic zero-LLM headless code comprehension engine.
 *
 * Strictly decoupled from `salidium-live`, overlay/Tauri UI, and LLM provider SDKs.
 * TypeScript compiler extraction is loaded strictly lazily on demand via dynamic import
 * so non-precise syntax, graph, review, catalog, and remote-tour workloads never load
 * the `typescript` runtime package.
 */
export * from './analytics/analytics.ts';
export * from './boundary.ts';
export * from './cache/index-cache.ts';
export * from './catalog/fingerprint.ts';
export * from './catalog/reference.ts';
export * from './catalog/store.ts';
export * from './diagnostics/dataflow.ts';
export * from './diagnostics/dead-code.ts';
export * from './diagnostics/repo-diagnostics.ts';
export * from './graph/affected-tests.ts';
export * from './graph/context-pack.ts';
export * from './graph/impact.ts';
export * from './graph/polyglot.ts';
export * from './graph/understanding.ts';
export * from './invariants/drift.ts';
export * from './invariants/registry.ts';
export * from './links/deploy.ts';
export * from './links/extract.ts';
export * from './links/manifests.ts';
export * from './links/resolve.ts';
export * from './links/types.ts';
export * from './look/bm25.ts';
export * from './look/lexical.ts';
export { MAX_DECLS_PER_FILE, type NameDecl, NameIndex, scanNames } from './look/names.ts';
export * from './pack/pack.ts';
export * from './pack/range-dedup.ts';
export type {
  CheckpointLoadResult,
  CheckpointOptions,
  CheckpointSaveResult,
  PreciseCheckpointEnvelope,
} from './precise/checkpoint.ts';
export type {
  CheckpointInspection,
  CheckpointInspectResult,
  CheckpointTransferOutcome,
  CheckpointTransferResult,
} from './precise/checkpoint-portable.ts';
export type { PartialPreciseMeta } from './precise/extract-parallel.ts';
export type {
  PreciseCall,
  PreciseDecl,
  PreciseFacts,
} from './precise/extract-types.ts';
export type {
  CheckpointBuildTelemetry,
  PreciseIncrementalPool,
  PrecisePoolStats,
} from './precise/incremental-pool.ts';
export type { PreciseIndex, TierReason } from './precise/index.ts';
export type { PreciseBuild, PreciseLimits } from './precise/run.ts';
export * from './precise/scip.ts';
export * from './remote/remote-snapshot.ts';
export * from './repo/git.ts';
export * from './repo/registry.ts';
export * from './repo/snapshot.ts';
export * from './repo/working-tree.ts';
export * from './review/change-review.ts';
export * from './review/formatters.ts';
export * from './review/patch-check.ts';
export * from './scheduler/qos.ts';
export * from './symbols/scan.ts';
export {
  type BuildOptions as SymbolBuildOptions,
  type Decl,
  parseManifestMeta,
  type SnapshotLike,
  SymbolIndex,
  type WorkingTreeOverlaySource,
} from './symbols/symbols.ts';
export * from './trust-zones.ts';
export * from './util/private-fs.ts';

/**
 * Dynamically loads the compiler-backed `PreciseIndex` runtime on demand so callers
 * running syntax/graph/review/catalog operations never pull `typescript` into memory.
 */
export async function loadCheckpointTools() {
  const [cpMod, portableMod, typesMod] = await Promise.all([
    import('./precise/checkpoint.ts'),
    import('./precise/checkpoint-portable.ts'),
    import('./precise/extract-types.ts'),
  ]);
  return {
    CHECKPOINT_VERSION: cpMod.CHECKPOINT_VERSION,
    CHECKPOINT_MAGIC: cpMod.CHECKPOINT_MAGIC,
    CHECKPOINT_HEADER_BYTES: cpMod.CHECKPOINT_HEADER_BYTES,
    CHECKPOINT_CODEC_ZSTD: cpMod.CHECKPOINT_CODEC_ZSTD,
    PRECISE_CHECKPOINT_FILE: cpMod.PRECISE_CHECKPOINT_FILE,
    DEFAULT_MAX_CHECKPOINT_BYTES: cpMod.DEFAULT_MAX_CHECKPOINT_BYTES,
    DEFAULT_MAX_DECOMPRESSED_BYTES: cpMod.DEFAULT_MAX_DECOMPRESSED_BYTES,
    encodePreciseCheckpointContainer: cpMod.encodePreciseCheckpointContainer,
    loadPreciseCheckpoint: cpMod.loadPreciseCheckpoint,
    savePreciseCheckpoint: cpMod.savePreciseCheckpoint,
    inspectPreciseCheckpoint: portableMod.inspectPreciseCheckpoint,
    exportPreciseCheckpoint: portableMod.exportPreciseCheckpoint,
    importPreciseCheckpoint: portableMod.importPreciseCheckpoint,
    repoCheckpointPath: portableMod.repoCheckpointPath,
    ANALYZER: typesMod.ANALYZER,
    PRECISE_SCHEMA: typesMod.PRECISE_SCHEMA,
  };
}

export async function loadPreciseRuntime() {
  const [indexMod, runMod, cacheMod, poolMod, cpMod, portableMod, typesMod, scipMod] =
    await Promise.all([
      import('./precise/index.ts'),
      import('./precise/run.ts'),
      import('./precise/cache.ts'),
      import('./precise/incremental-pool.ts'),
      import('./precise/checkpoint.ts'),
      import('./precise/checkpoint-portable.ts'),
      import('./precise/extract-types.ts'),
      import('./precise/scip.ts'),
    ]);
  const loadScipPrecise = (
    filePath: string,
    snapshot: import('./repo/snapshot.ts').OpenSnapshot,
    options?: import('./precise/scip.ts').ScipToFactsOptions & {
      limits?: import('./precise/scip.ts').ScipDecodeLimits;
    },
  ) => {
    const read = scipMod.readScipFileSafe(filePath, options?.limits);
    if (!read.ok) return { ok: false as const, reason: read.reason, detail: read.detail };
    const decoded = scipMod.decodeScipIndex(read.bytes, options?.limits);
    if (!decoded.ok) {
      return { ok: false as const, reason: decoded.reason, detail: decoded.detail };
    }
    const converted = scipMod.scipToPreciseFacts(decoded.index, snapshot, options);
    return {
      ok: true as const,
      index: indexMod.PreciseIndex.fromPacked(converted.packed),
      summary: converted.summary,
    };
  };
  const loadRepoScipPrecise = (
    repoRoot: string,
    snapshot: import('./repo/snapshot.ts').OpenSnapshot,
    snapshotsRoot?: string,
    repoId?: string,
    limits?: import('./precise/scip.ts').ScipDecodeLimits,
  ) => {
    const found = scipMod.findRepoScipFile(repoRoot, snapshotsRoot, repoId);
    if (!found) return null;
    const loaded = loadScipPrecise(found.filePath, snapshot, {
      ...(found.pathPrefix ? { pathPrefix: found.pathPrefix } : {}),
      ...(limits ? { limits } : {}),
    });
    if (!loaded.ok)
      return {
        ok: false as const,
        source: found.source,
        reason: loaded.reason,
        detail: loaded.detail,
      };
    return {
      ok: true as const,
      source: found.source,
      index: loaded.index,
      summary: loaded.summary,
    };
  };
  return {
    PreciseIndex: indexMod.PreciseIndex,
    buildPrecise: runMod.buildPrecise,
    loadOrBuildPrecise: cacheMod.loadOrBuildPrecise,
    buildWorkingTreePrecise: cacheMod.buildWorkingTreePrecise,
    PreciseIncrementalPool: poolMod.PreciseIncrementalPool,
    getSharedPrecisePool: poolMod.getSharedPrecisePool,
    closeSharedPrecisePool: poolMod.closeSharedPrecisePool,
    loadPreciseCheckpoint: cpMod.loadPreciseCheckpoint,
    savePreciseCheckpoint: cpMod.savePreciseCheckpoint,
    encodePreciseCheckpointContainer: cpMod.encodePreciseCheckpointContainer,
    PRECISE_CHECKPOINT_FILE: cpMod.PRECISE_CHECKPOINT_FILE,
    CHECKPOINT_VERSION: cpMod.CHECKPOINT_VERSION,
    inspectPreciseCheckpoint: portableMod.inspectPreciseCheckpoint,
    exportPreciseCheckpoint: portableMod.exportPreciseCheckpoint,
    importPreciseCheckpoint: portableMod.importPreciseCheckpoint,
    repoCheckpointPath: portableMod.repoCheckpointPath,
    loadScipPrecise,
    loadRepoScipPrecise,
    mergePreciseIndexes: indexMod.PreciseIndex.merge,
    ANALYZER: typesMod.ANALYZER,
    PRECISE_SCHEMA: typesMod.PRECISE_SCHEMA,
  };
}
