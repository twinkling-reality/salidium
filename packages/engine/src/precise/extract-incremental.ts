/**
 * Incremental compiler-precise TypeScript extraction session (`IncrementalPreciseSession`).
 *
 * Reuses a single live TypeScript 7 (`tsgo --api`) process and incremental program across commit
 * advances via `API.updateSnapshot({ fileChanges: { changed, created, deleted } })` backed by a
 * confined `MutableVirtualFs`. Supports both clean and real-world "messy" (`complete: false`)
 * single-project and multi-tsconfig monorepos (`plan.projects.length >= 1`), tracking per-file
 * and per-project soundness deltas, hazard reasons, script-file flags, and opaque-site descriptors
 * so untouched projects and untouched files are safely reused even when `complete` is `false`.
 * Escalates transparently to full extraction whenever a changed file can alter cross-project
 * soundness, canonical hazard prefix state, or global ambient types.
 */
import { performance } from 'node:perf_hooks';
import { SyntaxKind as SK, type SourceFile } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import { DECLARATION_FILE, declKind, isFunctionInit, nameOf, oneLine } from './extract-ast.ts';
import { collectWork } from './extract-collect.ts';
import { finalizePreciseFacts } from './extract-finalize.ts';
import { closeScriptBarrels, walkHeader } from './extract-header.ts';
import { resolveProjectWorks } from './extract-resolve-work.ts';
import { createExtractState, type ExtractState, type ProjectPlan } from './extract-state.ts';
import type {
  AnyNode,
  ExtractOptions,
  FileWork,
  HashedReader,
  PreciseCall,
  PreciseDecl,
  PreciseFacts,
  PreciseNameUse,
  PreciseTypeOpen,
  PreciseValueRef,
} from './extract-types.ts';
import { planProjects } from './projects.ts';
import {
  type MutableVirtualFs,
  mutableSnapshotFs,
  overlaidSnapshotReader,
  type SanitizedVfsOverlay,
  sanitizeVfsOverlay,
  type VfsOverlay,
  VROOT,
} from './vfs.ts';

export interface IncrementalBuildStats {
  /** True when untouched files reused cached per-file facts without re-extracting. */
  incremental: boolean;
  /** True when the resident TS7 API program was updated in-place via `updateSnapshot`. */
  programReused: boolean;
  /** True when this session was hydrated from a verified on-disk checkpoint prior to this build. */
  checkpointHydrated?: boolean;
  totalProjects: number;
  touchedProjects: number;
  reusedProjects: number;
  totalFiles: number;
  changedFiles: number;
  invalidatedFiles: number;
  reusedFiles: number;
  fallbackReason: string | null;
  ms: number;
}

export interface IncrementalBuildResult {
  facts: PreciseFacts;
  stats: IncrementalBuildStats;
}

export type FileHazardReason =
  | 'script-file'
  | 'ambient-decl'
  | 'string-code'
  | 'computed-any'
  | 'global-string-code'
  | 'partial-cap'
  | 'opaque-covariant-mutable'
  | 'opaque-slot-callable-or-bridge'
  | 'opaque-dropped-width-cap'
  | 'opaque-reexposed-width-cap';

export interface OpaqueSite {
  path: string;
  line: number;
}

export interface FileOpaqueSites {
  covariantMutable: OpaqueSite | null;
  slotCallableOrBridge: OpaqueSite | null;
  droppedWidthCap: OpaqueSite | null;
  reexposedWidthCap: OpaqueSite | null;
}

export interface FileEntrySoundness {
  buildPartialAlready: boolean;
  hasStringCode: boolean;
  hasGlobalHazard: boolean;
  opaqueMask: number;
}

export interface FileSoundnessFacts {
  stringCodeDelta: number;
  computedAnyDelta: number;
  contextsDelta: number;
  typeErrorsDelta: number;
  typeBudgetDelta: number;
  contextBudgetDelta: number;
  siteCountDelta: number;
  globalStringCode: OpaqueSite[];
  triggeredPartial: boolean;
  opaqueSites: FileOpaqueSites;
  entry: FileEntrySoundness;
  hazardReasons: FileHazardReason[];
}

export interface PerProjectMeta {
  config: string;
  dir: string;
  from: string | null;
  files: string[];
  complete: boolean;
  hasScriptFile: boolean;
  hasAmbientDecl: boolean;
  hazardReasons: FileHazardReason[];
  stringCode: number;
  computedAny: number;
  globalStringCodeCount: number;
  opaqueSites: FileOpaqueSites;
}

type PlannedProject = ProjectPlan['projects'][number];

export interface StoredDecl {
  key: string;
  path: string;
  name: string;
  kind: PreciseDecl['kind'];
  line: number;
  endLine: number;
  containerKey: string | null;
  overload?: true;
}

export interface StoredCall {
  path: string;
  line: number;
  callerKey: string | null;
  name: string;
  member?: true;
  super?: true;
  imported?: string;
  targetKeys: string[];
  how: PreciseCall['how'];
}

export interface StoredValueRef {
  path: string;
  line: number;
  targetKey: string;
  use: PreciseValueRef['use'];
}

export interface StoredAliasName {
  targetKey: string;
  name: string;
}

export interface StoredTypeOpen {
  path: string;
  line: number;
  targetKey: string;
  why: PreciseTypeOpen['why'];
}

export interface StoredBaseEntry {
  ownerKey: string;
  baseKeys: string[];
}

export interface PerFileHeaderMeta {
  nonPredSigKeys: string[];
  tsBodySigDeclKeys: string[];
  enclosingGenericContainerKeys: string[];
  primOnlySigKeys: string[];
  primOnlyParamsSigKeys: string[];
  nonCallContainerKeys: string[];
  nonCtorContainerKeys: string[];
  nonStdlibNsContainerKeys: string[];
  definitePredDeclKeys: string[];
  predFreeDeclKeys: string[];
  readonlyPropDeclKeys: string[];
  unaliasedConstDeclKeys: string[];
  constUnannotatedVarDeclKeys: string[];
  freshLiteralConstVarDeclKeys: string[];
  potentiallyGenericDeclKeys: string[];
  externalNpmImportSpecs: [string, string][];
  importedExportNames: string[];
  namespaceExports: string[];
  explicitThisAccessorNames: string[];
  callableNames: string[];
  moduleNames: string[];
  importSpecs: [string, string][];
  expandoFnCandidateNames: string[];
  interfaceDeclNames: string[];
}

export interface RepoFlagsSnapshot {
  repoHasStarOrNsImport: boolean;
  hasComputedExplicitThisAccessor: boolean;
  repoHasExplicitThisCallable: boolean;
  repoDeclaresCustomCallApplyBind: boolean;
  repoHasConstrainedTypeParams: boolean;
  repoHasSetAccessor: boolean;
  repoHasGenericSetAccessor: boolean;
  snapshotHasConstrainedDefaultDts: boolean;
}

export interface PerFileFacts {
  path: string;
  sha256: string;
  canonPath: string;
  hasModuleSyntax: boolean;
  hasAmbientDecl: boolean;
  fileFlags: RepoFlagsSnapshot;
  hasRiskDescriptors: boolean;
  riskDescriptorFingerprint: string;
  hasRiskConsumers: boolean;
  headerMeta: PerFileHeaderMeta;
  declaredNames: string[];
  referencedNames: string[];
  depsOut: string[];
  decls: StoredDecl[];
  calls: StoredCall[];
  valueRefs: StoredValueRef[];
  nameUses: PreciseNameUse[];
  memberReads: PreciseNameUse[];
  aliasNames: StoredAliasName[];
  escapes: { path: string; line: number; file: string }[];
  reexports: string[];
  typeOpens: StoredTypeOpen[];
  decoratedKeys: string[];
  bases: StoredBaseEntry[];
  externalBaseKeys: string[];
  unresolvedImports: { path: string; line: number; spec: string }[];
  soundness: FileSoundnessFacts;
  hasFileHazard: boolean;
}

export interface SerializedSessionCheckpoint {
  planKey: string;
  hashes: [string, string][];
  orderedFiles: string[];
  flags: RepoFlagsSnapshot;
  safeForIncremental: boolean;
  records: PerFileFacts[];
  projects: PerProjectMeta[];
}

const CONFIG_FILE_RE = /(?:^|\/)(?:[jt]sconfig(?:\.[^/]+)?\.json|package\.json)$/i;
const SCRIPT_BEARING_RE = /\.(?:vue|svelte|astro|marko|mdx|html?|xhtml)$/i;
const MAX_NAME_DELTA_SCAN = 32;

function recordCompilerModuleDeps(
  state: ExtractState,
  path: string,
  sf: AnyNode,
  checker: AnyNode,
): void {
  const stmts = (sf?.statements ?? []) as AnyNode[];
  for (const st of stmts) {
    let specNode: AnyNode | undefined;
    if (st.kind === SK.ImportDeclaration || st.kind === SK.ExportDeclaration) {
      specNode = st.moduleSpecifier;
    } else if (
      st.kind === SK.ImportEqualsDeclaration &&
      st.moduleReference?.kind === SK.ExternalModuleReference
    ) {
      specNode = st.moduleReference.expression;
    }
    if (!specNode || specNode.kind !== SK.StringLiteral) continue;
    try {
      const sym = checker.getSymbolAtLocation?.(specNode);
      const decls = (sym?.declarations ?? []) as AnyNode[];
      for (const dh of decls) {
        const dn = typeof dh?.resolve === 'function' ? dh.resolve() : dh;
        const targetSf = dn?.getSourceFile?.();
        const canon = targetSf?.path ? String(targetSf.path) : '';
        const targetPath = canon ? state.fileByCanon.get(canon) : undefined;
        if (targetPath && targetPath !== path) {
          state.recordFileDep(path, targetPath);
        }
      }
    } catch {
      // Ignore checker lookup errors on unresolved/external specifiers.
    }
  }
}

function emptyOpaqueSites(): FileOpaqueSites {
  return {
    covariantMutable: null,
    slotCallableOrBridge: null,
    droppedWidthCap: null,
    reexposedWidthCap: null,
  };
}

function opaqueSitesMask(s: FileOpaqueSites): number {
  let m = 0;
  if (s.covariantMutable !== null) m |= 1;
  if (s.slotCallableOrBridge !== null) m |= 2;
  if (s.droppedWidthCap !== null) m |= 4;
  if (s.reexposedWidthCap !== null) m |= 8;
  return m;
}

function captureStateOpaqueSites(state: ExtractState): FileOpaqueSites {
  return {
    covariantMutable: state.projectCovariantMutableOpaqueSite,
    slotCallableOrBridge: state.projectOpaqueSlotCallableOrBridgeSite,
    droppedWidthCap: state.projectDroppedWidthCapSite,
    reexposedWidthCap: state.projectReexposedWidthCapSite,
  };
}

function mergeOpaqueSitesInto(dst: FileOpaqueSites, src: FileOpaqueSites): void {
  if (!dst.covariantMutable && src.covariantMutable) dst.covariantMutable = src.covariantMutable;
  if (!dst.slotCallableOrBridge && src.slotCallableOrBridge)
    dst.slotCallableOrBridge = src.slotCallableOrBridge;
  if (!dst.droppedWidthCap && src.droppedWidthCap) dst.droppedWidthCap = src.droppedWidthCap;
  if (!dst.reexposedWidthCap && src.reexposedWidthCap)
    dst.reexposedWidthCap = src.reexposedWidthCap;
}

function sameEntrySoundness(a: FileEntrySoundness, b: FileEntrySoundness): boolean {
  return (
    a.buildPartialAlready === b.buildPartialAlready &&
    a.hasStringCode === b.hasStringCode &&
    a.hasGlobalHazard === b.hasGlobalHazard &&
    a.opaqueMask === b.opaqueMask
  );
}

function emptyHeaderMeta(): PerFileHeaderMeta {
  return {
    nonPredSigKeys: [],
    tsBodySigDeclKeys: [],
    enclosingGenericContainerKeys: [],
    primOnlySigKeys: [],
    primOnlyParamsSigKeys: [],
    nonCallContainerKeys: [],
    nonCtorContainerKeys: [],
    nonStdlibNsContainerKeys: [],
    definitePredDeclKeys: [],
    predFreeDeclKeys: [],
    readonlyPropDeclKeys: [],
    unaliasedConstDeclKeys: [],
    constUnannotatedVarDeclKeys: [],
    freshLiteralConstVarDeclKeys: [],
    potentiallyGenericDeclKeys: [],
    externalNpmImportSpecs: [],
    importedExportNames: [],
    namespaceExports: [],
    explicitThisAccessorNames: [],
    callableNames: [],
    moduleNames: [],
    importSpecs: [],
    expandoFnCandidateNames: [],
    interfaceDeclNames: [],
  };
}

export function planOptionsFingerprint(plan: ProjectPlan): string {
  return JSON.stringify(
    plan.projects.map((p) => {
      let compilerOptions: unknown = null;
      try {
        const parsed = JSON.parse(p.text) as { compilerOptions?: unknown };
        compilerOptions = parsed.compilerOptions ?? null;
      } catch {
        compilerOptions = p.text;
      }
      return {
        dir: p.dir,
        config: p.config,
        from: p.from,
        compilerOptions,
      };
    }),
  );
}

function captureRepoFlags(state: ExtractState): RepoFlagsSnapshot {
  return {
    repoHasStarOrNsImport: state.repoHasStarOrNsImport,
    hasComputedExplicitThisAccessor: state.hasComputedExplicitThisAccessor,
    repoHasExplicitThisCallable: state.repoHasExplicitThisCallable,
    repoDeclaresCustomCallApplyBind: state.repoDeclaresCustomCallApplyBind,
    repoHasConstrainedTypeParams: state.repoHasConstrainedTypeParams,
    repoHasSetAccessor: state.repoHasSetAccessor,
    repoHasGenericSetAccessor: state.repoHasGenericSetAccessor,
    snapshotHasConstrainedDefaultDts: state.snapshotHasConstrainedDefaultDts,
  };
}

function resetWalkFlags(state: ExtractState): void {
  state.repoHasStarOrNsImport = false;
  state.hasComputedExplicitThisAccessor = false;
  state.repoHasExplicitThisCallable = false;
  state.repoDeclaresCustomCallApplyBind = false;
  state.repoHasConstrainedTypeParams = false;
  state.repoHasSetAccessor = false;
  state.repoHasGenericSetAccessor = false;
}

function mergeRepoFlags(dst: RepoFlagsSnapshot, src: RepoFlagsSnapshot): void {
  if (src.repoHasStarOrNsImport) dst.repoHasStarOrNsImport = true;
  if (src.hasComputedExplicitThisAccessor) dst.hasComputedExplicitThisAccessor = true;
  if (src.repoHasExplicitThisCallable) dst.repoHasExplicitThisCallable = true;
  if (src.repoDeclaresCustomCallApplyBind) dst.repoDeclaresCustomCallApplyBind = true;
  if (src.repoHasConstrainedTypeParams) dst.repoHasConstrainedTypeParams = true;
  if (src.repoHasSetAccessor) dst.repoHasSetAccessor = true;
  if (src.repoHasGenericSetAccessor) dst.repoHasGenericSetAccessor = true;
  if (src.snapshotHasConstrainedDefaultDts) dst.snapshotHasConstrainedDefaultDts = true;
}

function applyRepoFlags(state: ExtractState, flags: RepoFlagsSnapshot): void {
  state.repoHasStarOrNsImport = flags.repoHasStarOrNsImport;
  state.hasComputedExplicitThisAccessor = flags.hasComputedExplicitThisAccessor;
  state.repoHasExplicitThisCallable = flags.repoHasExplicitThisCallable;
  state.repoDeclaresCustomCallApplyBind = flags.repoDeclaresCustomCallApplyBind;
  state.repoHasConstrainedTypeParams = flags.repoHasConstrainedTypeParams;
  state.repoHasSetAccessor = flags.repoHasSetAccessor;
  state.repoHasGenericSetAccessor = flags.repoHasGenericSetAccessor;
  state.snapshotHasConstrainedDefaultDts = flags.snapshotHasConstrainedDefaultDts;
}

function sameRepoFlags(a: RepoFlagsSnapshot, b: RepoFlagsSnapshot): boolean {
  return (
    a.repoHasStarOrNsImport === b.repoHasStarOrNsImport &&
    a.hasComputedExplicitThisAccessor === b.hasComputedExplicitThisAccessor &&
    a.repoHasExplicitThisCallable === b.repoHasExplicitThisCallable &&
    a.repoDeclaresCustomCallApplyBind === b.repoDeclaresCustomCallApplyBind &&
    a.repoHasConstrainedTypeParams === b.repoHasConstrainedTypeParams &&
    a.repoHasSetAccessor === b.repoHasSetAccessor &&
    a.repoHasGenericSetAccessor === b.repoHasGenericSetAccessor &&
    a.snapshotHasConstrainedDefaultDts === b.snapshotHasConstrainedDefaultDts
  );
}

interface WalkTrackedExtras {
  fileFlags: RepoFlagsSnapshot;
  hasRiskDescriptors: boolean;
  riskDescriptorFingerprint: string;
  importedExportNames: string[];
  namespaceExports: string[];
  explicitThisAccessorNames: string[];
  callableNames: string[];
  moduleNames: string[];
  importSpecs: [string, string][];
  expandoFnCandidateNames: string[];
  interfaceDeclNames: string[];
  headerAliasIds: { target: number; name: string }[];
}

function computeRiskDescriptorFingerprint(
  state: ExtractState,
  prevClassCount: number,
  prevObjCount: number,
): string {
  const hasCls = state.repoClassDescriptors.length > prevClassCount;
  const hasObj = state.repoRiskObjLitDescriptors.length > prevObjCount;
  if (!hasCls && !hasObj) return '';
  const parts: string[] = [];
  for (let i = prevClassCount; i < state.repoClassDescriptors.length; i++) {
    const d = state.repoClassDescriptors[i]!;
    parts.push(
      `c:${d.name ?? ''}:${d.hasDirectRisk ? 1 : 0}:${d.extendsBaseNames.join(',')}:${[...d.memberNames].sort().join(',')}`,
    );
  }
  for (let i = prevObjCount; i < state.repoRiskObjLitDescriptors.length; i++) {
    const d = state.repoRiskObjLitDescriptors[i]!;
    parts.push(
      `o:${d.hasComputedOrAccessor ? 1 : 0}:${d.hasDynamicOrSpread ? 1 : 0}:${[...d.memberNames].sort().join(',')}`,
    );
  }
  return parts.join('|');
}

function walkHeaderWithTracking(
  state: ExtractState,
  path: string,
  sf: AnyNode,
  repoFlagsAccum: RepoFlagsSnapshot,
): WalkTrackedExtras {
  const prevClassCount = state.repoClassDescriptors.length;
  const prevObjCount = state.repoRiskObjLitDescriptors.length;
  const prevImportSpecs = state.importSpecs.length;
  const prevAliasLen = state.aliasNames.length;

  const fileCallableNames = new Set<string>();
  const fileModuleNames = new Set<string>();
  const fileNamespaceExports = new Set<string>();
  const fileGlobalImportedExportNames = new Set<string>();
  const fileExplicitThisAccessorNames = new Set<string>();
  const fileInterfaceDeclNames = new Set<string>();
  const fileAmbientModuleSpecs = new Set<string>();
  const fileMergedInterfaceNames = new Set<string>();
  const fileMergedFunctionNames = new Set<string>();
  const fileExpandoNames = new Set<string>();

  const trackingState: ExtractState = {
    ...state,
    callableNames: fileCallableNames,
    moduleNames: fileModuleNames,
    namespaceExports: fileNamespaceExports,
    globalImportedExportNames: fileGlobalImportedExportNames,
    explicitThisAccessorNames: fileExplicitThisAccessorNames,
    repoInterfaceDeclNames: fileInterfaceDeclNames,
    ambientModuleSpecs: fileAmbientModuleSpecs,
    repoMergedInterfaceNames: fileMergedInterfaceNames,
    repoMergedFunctionNames: fileMergedFunctionNames,
  };
  resetWalkFlags(trackingState);
  trackingState.partial = state.partial;

  state.expandoSink = fileExpandoNames;
  try {
    walkHeader(trackingState, path, sf);
  } finally {
    state.expandoSink = null;
  }

  if (trackingState.partial) state.partial = true;
  const fileFlags = captureRepoFlags(trackingState);
  fileFlags.snapshotHasConstrainedDefaultDts = false;
  mergeRepoFlags(repoFlagsAccum, fileFlags);

  for (const v of fileCallableNames) state.callableNames.add(v);
  for (const v of fileModuleNames) state.moduleNames.add(v);
  for (const v of fileNamespaceExports) state.namespaceExports.add(v);
  for (const v of fileGlobalImportedExportNames) state.globalImportedExportNames.add(v);
  for (const v of fileExplicitThisAccessorNames) state.explicitThisAccessorNames.add(v);
  for (const v of fileInterfaceDeclNames) state.repoInterfaceDeclNames.add(v);
  for (const v of fileAmbientModuleSpecs) state.ambientModuleSpecs.add(v);
  for (const v of fileMergedInterfaceNames) state.repoMergedInterfaceNames.add(v);
  for (const v of fileMergedFunctionNames) state.repoMergedFunctionNames.add(v);

  const hasRiskDescriptors =
    state.repoClassDescriptors.length > prevClassCount ||
    state.repoRiskObjLitDescriptors.length > prevObjCount;
  const riskDescriptorFingerprint = computeRiskDescriptorFingerprint(
    state,
    prevClassCount,
    prevObjCount,
  );

  const importSpecs: [string, string][] = [];
  for (let i = prevImportSpecs; i < state.importSpecs.length; i++) {
    const s = state.importSpecs[i]!;
    importSpecs.push([s.imported, s.local]);
    fileGlobalImportedExportNames.add(s.imported);
    state.globalImportedExportNames.add(s.imported);
  }

  const headerAliasIds = state.aliasNames.slice(prevAliasLen);

  return {
    fileFlags,
    hasRiskDescriptors,
    riskDescriptorFingerprint,
    importedExportNames: [...fileGlobalImportedExportNames],
    namespaceExports: [...fileNamespaceExports],
    explicitThisAccessorNames: [...fileExplicitThisAccessorNames],
    callableNames: [...fileCallableNames],
    moduleNames: [...fileModuleNames],
    importSpecs,
    expandoFnCandidateNames: [...fileExpandoNames],
    interfaceDeclNames: [...fileInterfaceDeclNames],
    headerAliasIds,
  };
}

interface ProbeHeaderNames {
  declaredNames: Set<string>;
  callableNames: Set<string>;
  moduleNames: Set<string>;
  namespaceExports: Set<string>;
}

/**
 * Lightweight pure-AST pass over a single dirty SourceFile to detect newly added/removed
 * declaration, callable, or namespace names without instantiating `ExtractState`.
 */
function probeDirtyHeaderNames(sf: AnyNode): ProbeHeaderNames {
  const declaredNames = new Set<string>();
  const callableNames = new Set<string>();
  const moduleNames = new Set<string>();
  const namespaceExports = new Set<string>();
  const stack: AnyNode[] = [sf];
  const childBuf: AnyNode[] = [];

  while (stack.length > 0) {
    const node = stack.pop()!;
    const kind = declKind(node);
    if (kind) {
      const name = nameOf(node);
      if (name) {
        const clean = oneLine(name);
        declaredNames.add(clean);
        if (kind !== 'variable' || isFunctionInit(node)) callableNames.add(clean);
      }
    }
    if (node.kind === SK.ImportSpecifier && node.name?.kind === SK.Identifier) {
      callableNames.add(node.name.text);
      const imported = node.propertyName?.text ?? node.name.text;
      callableNames.add(oneLine(imported));
    } else if (node.kind === SK.ImportClause && node.name?.kind === SK.Identifier) {
      callableNames.add(node.name.text);
    } else if (
      (node.kind === SK.NamespaceImport || node.kind === SK.ModuleDeclaration) &&
      node.name?.kind === SK.Identifier
    ) {
      moduleNames.add(node.name.text);
    } else if (
      node.kind === SK.ImportEqualsDeclaration &&
      node.name?.kind === SK.Identifier &&
      node.moduleReference?.kind === SK.ExternalModuleReference
    ) {
      moduleNames.add(node.name.text);
    } else if (
      node.kind === SK.NamespaceExport &&
      (node.name?.kind === SK.Identifier || node.name?.kind === SK.StringLiteral)
    ) {
      moduleNames.add(node.name.text);
      namespaceExports.add(node.name.text);
    } else if (
      node.kind === SK.ExportSpecifier &&
      (node.name?.kind === SK.Identifier || node.name?.kind === SK.StringLiteral)
    ) {
      callableNames.add(oneLine(node.name.text));
      const local = node.propertyName?.text ?? node.name.text;
      callableNames.add(oneLine(local));
    }
    childBuf.length = 0;
    node.forEachChild((child: AnyNode) => {
      childBuf.push(child);
    });
    for (let i = childBuf.length - 1; i >= 0; i--) stack.push(childBuf[i]!);
    childBuf.length = 0;
  }

  return { declaredNames, callableNames, moduleNames, namespaceExports };
}

function buildDeclKeyById(declByKey: ReadonlyMap<string, number>, count: number): string[] {
  const out = new Array<string>(count);
  for (const [k, id] of declByKey) out[id] = k;
  return out;
}

function groupDeclsByPath(decls: readonly PreciseDecl[]): Map<string, PreciseDecl[]> {
  const out = new Map<string, PreciseDecl[]>();
  for (const d of decls) {
    let list = out.get(d.path);
    if (!list) {
      list = [];
      out.set(d.path, list);
    }
    list.push(d);
  }
  return out;
}

/**
 * Partitions file-scoped header sets across paths in a single linear O(total keys) pass
 * so untouched files supply exact cross-file header metadata during incremental resolution.
 */
function partitionHeaderMetaByPath(
  state: ExtractState,
  declKeyById: readonly string[],
  extrasByPath?: ReadonlyMap<string, WalkTrackedExtras>,
): Map<string, PerFileHeaderMeta> {
  const out = new Map<string, PerFileHeaderMeta>();
  const metaFor = (path: string): PerFileHeaderMeta => {
    let m = out.get(path);
    if (!m) {
      m = emptyHeaderMeta();
      out.set(path, m);
    }
    return m;
  };
  type StringListField =
    | 'nonPredSigKeys'
    | 'tsBodySigDeclKeys'
    | 'enclosingGenericContainerKeys'
    | 'primOnlySigKeys'
    | 'primOnlyParamsSigKeys'
    | 'nonCallContainerKeys'
    | 'nonCtorContainerKeys'
    | 'nonStdlibNsContainerKeys'
    | 'definitePredDeclKeys'
    | 'predFreeDeclKeys'
    | 'readonlyPropDeclKeys'
    | 'unaliasedConstDeclKeys'
    | 'constUnannotatedVarDeclKeys'
    | 'freshLiteralConstVarDeclKeys';
  const addKeyed = (src: ReadonlySet<string>, field: StringListField): void => {
    for (const key of src) {
      const colon = key.lastIndexOf(':');
      if (colon <= 0) continue;
      const path = state.fileByCanon.get(key.slice(0, colon));
      if (path) metaFor(path)[field].push(key);
    }
  };
  addKeyed(state.nonPredSigKeys, 'nonPredSigKeys');
  addKeyed(state.tsBodySigDeclKeys, 'tsBodySigDeclKeys');
  addKeyed(state.enclosingGenericContainerKeys, 'enclosingGenericContainerKeys');
  addKeyed(state.primOnlySigKeys, 'primOnlySigKeys');
  addKeyed(state.primOnlyParamsSigKeys, 'primOnlyParamsSigKeys');
  addKeyed(state.nonCallContainerKeys, 'nonCallContainerKeys');
  addKeyed(state.nonCtorContainerKeys, 'nonCtorContainerKeys');
  addKeyed(state.nonStdlibNsContainerKeys, 'nonStdlibNsContainerKeys');
  addKeyed(state.definitePredDeclKeys, 'definitePredDeclKeys');
  addKeyed(state.predFreeDeclKeys, 'predFreeDeclKeys');
  addKeyed(state.readonlyPropDeclKeys, 'readonlyPropDeclKeys');
  addKeyed(state.unaliasedConstDeclKeys, 'unaliasedConstDeclKeys');
  addKeyed(state.constUnannotatedVarDeclKeys, 'constUnannotatedVarDeclKeys');
  addKeyed(state.freshLiteralConstVarDeclKeys, 'freshLiteralConstVarDeclKeys');

  for (const [key, spec] of state.externalNpmImportDeclSpecs) {
    const colon = key.lastIndexOf(':');
    if (colon <= 0) continue;
    const path = state.fileByCanon.get(key.slice(0, colon));
    if (path) metaFor(path).externalNpmImportSpecs.push([key, spec]);
  }
  for (const id of state.potentiallyGenericDeclIds) {
    const d = state.decls[id];
    const key = declKeyById[id];
    if (d && key) metaFor(d.path).potentiallyGenericDeclKeys.push(key);
  }
  if (extrasByPath) {
    for (const [path, ex] of extrasByPath) {
      const m = metaFor(path);
      m.importedExportNames = ex.importedExportNames;
      m.namespaceExports = ex.namespaceExports;
      m.explicitThisAccessorNames = ex.explicitThisAccessorNames;
      m.callableNames = ex.callableNames;
      m.moduleNames = ex.moduleNames;
      m.importSpecs = ex.importSpecs;
      m.expandoFnCandidateNames = ex.expandoFnCandidateNames;
      m.interfaceDeclNames = ex.interfaceDeclNames;
    }
  }
  return out;
}

function replayHeaderMeta(
  state: ExtractState,
  path: string,
  meta: PerFileHeaderMeta,
  keyToNewId: ReadonlyMap<string, number>,
): void {
  for (const k of meta.nonPredSigKeys) state.nonPredSigKeys.add(k);
  for (const k of meta.tsBodySigDeclKeys) state.tsBodySigDeclKeys.add(k);
  for (const k of meta.enclosingGenericContainerKeys) state.enclosingGenericContainerKeys.add(k);
  for (const k of meta.primOnlySigKeys) state.primOnlySigKeys.add(k);
  for (const k of meta.primOnlyParamsSigKeys) state.primOnlyParamsSigKeys.add(k);
  for (const k of meta.nonCallContainerKeys) state.nonCallContainerKeys.add(k);
  for (const k of meta.nonCtorContainerKeys) state.nonCtorContainerKeys.add(k);
  for (const k of meta.nonStdlibNsContainerKeys) state.nonStdlibNsContainerKeys.add(k);
  for (const k of meta.definitePredDeclKeys) state.definitePredDeclKeys.add(k);
  for (const k of meta.predFreeDeclKeys) state.predFreeDeclKeys.add(k);
  for (const k of meta.readonlyPropDeclKeys) state.readonlyPropDeclKeys.add(k);
  for (const k of meta.unaliasedConstDeclKeys) state.unaliasedConstDeclKeys.add(k);
  for (const k of meta.constUnannotatedVarDeclKeys) state.constUnannotatedVarDeclKeys.add(k);
  for (const k of meta.freshLiteralConstVarDeclKeys) state.freshLiteralConstVarDeclKeys.add(k);
  for (const [k, spec] of meta.externalNpmImportSpecs)
    state.externalNpmImportDeclSpecs.set(k, spec);
  for (const nm of meta.importedExportNames) state.globalImportedExportNames.add(nm);
  for (const nm of meta.namespaceExports) {
    state.namespaceExports.add(nm);
    state.moduleNames.add(nm);
  }
  for (const nm of meta.explicitThisAccessorNames) state.explicitThisAccessorNames.add(nm);
  for (const nm of meta.callableNames) state.callableNames.add(nm);
  for (const nm of meta.moduleNames) state.moduleNames.add(nm);
  for (const [imported, local] of meta.importSpecs)
    state.importSpecs.push({ file: path, imported, local });
  for (const nm of meta.expandoFnCandidateNames) state.expandoFnCandidateNames.add(nm);
  for (const nm of meta.interfaceDeclNames) state.repoInterfaceDeclNames.add(nm);
  for (const dk of meta.potentiallyGenericDeclKeys) {
    const id = keyToNewId.get(dk);
    if (id !== undefined) state.potentiallyGenericDeclIds.add(id);
  }
}

interface FileCursor {
  calls: number;
  valueRefs: number;
  nameUses: number;
  memberReads: number;
  aliasNames: number;
  escapes: number;
  typeOpens: number;
  unresolvedImports: number;
  stringCode: number;
  computedAny: number;
  contexts: number;
  typeErrors: number;
  typeBudget: number;
  contextBudget: number;
  siteCount: number;
  globalStringCode: number;
  partial: boolean;
  opaqueSites: FileOpaqueSites;
}

function takeCursor(state: ExtractState): FileCursor {
  return {
    calls: state.calls.length,
    valueRefs: state.valueRefs.length,
    nameUses: state.nameUses.length,
    memberReads: state.memberReads.length,
    aliasNames: state.aliasNames.length,
    escapes: state.escapes.length,
    typeOpens: state.typeOpens.length,
    unresolvedImports: state.unresolvedImports.length,
    stringCode: state.stringCode,
    computedAny: state.computedAny,
    contexts: state.contexts,
    typeErrors: state.typeErrors,
    typeBudget: state.typeBudget,
    contextBudget: state.contextBudget,
    siteCount: state.siteCount,
    globalStringCode: state.globalStringCode.length,
    partial: state.partial,
    opaqueSites: captureStateOpaqueSites(state),
  };
}

function computeFileHazardReasons(
  hasModuleSyntax: boolean,
  hasAmbientDecl: boolean,
  stringCodeDelta: number,
  computedAnyDelta: number,
  globalStringCodeCount: number,
  triggeredPartial: boolean,
  opaqueSites: FileOpaqueSites,
): FileHazardReason[] {
  const reasons: FileHazardReason[] = [];
  if (!hasModuleSyntax) reasons.push('script-file');
  if (hasAmbientDecl) reasons.push('ambient-decl');
  if (stringCodeDelta > 0) reasons.push('string-code');
  if (computedAnyDelta > 0) reasons.push('computed-any');
  if (globalStringCodeCount > 0) reasons.push('global-string-code');
  if (triggeredPartial) reasons.push('partial-cap');
  if (opaqueSites.covariantMutable !== null) reasons.push('opaque-covariant-mutable');
  if (opaqueSites.slotCallableOrBridge !== null) reasons.push('opaque-slot-callable-or-bridge');
  if (opaqueSites.droppedWidthCap !== null) reasons.push('opaque-dropped-width-cap');
  if (opaqueSites.reexposedWidthCap !== null) reasons.push('opaque-reexposed-width-cap');
  return reasons;
}

function extractPerFileRecord(
  state: ExtractState,
  path: string,
  canonPath: string,
  fileDecls: readonly PreciseDecl[],
  declKeyById: readonly string[],
  start: FileCursor,
  end: FileCursor,
  entry: FileEntrySoundness,
  fileFlags: RepoFlagsSnapshot,
  hasRiskDescriptors: boolean,
  riskDescriptorFingerprint: string,
  hasRiskConsumers: boolean,
  headerMeta: PerFileHeaderMeta,
  headerAliasIds: readonly { target: number; name: string }[],
  globalStringCodeDelta: OpaqueSite[],
): PerFileFacts {
  const fileDeclIds = new Set<number>();
  const storedDecls: StoredDecl[] = [];
  for (const d of fileDecls) {
    fileDeclIds.add(d.id);
    const key = declKeyById[d.id] ?? `${d.path}:${d.line}:${d.id}`;
    storedDecls.push({
      key,
      path: d.path,
      name: d.name,
      kind: d.kind,
      line: d.line,
      endLine: d.endLine,
      containerKey: d.container !== null ? (declKeyById[d.container] ?? null) : null,
      ...(d.overload ? { overload: true as const } : {}),
    });
  }

  // Capture all resolved module imports plus every resolved cross-file target declaration path
  // (calls, value refs, aliases, type opens, re-exports, escapes, and base/interface links) so
  // `prevDepsIn` tracks exact intra-project and cross-project reverse dependencies.
  const depsOut = new Set<string>(state.fileDepsOut.get(path) ?? []);
  const addTargetDep = (tid: number): void => {
    const tp = state.decls[tid]?.path;
    if (tp && tp !== path) depsOut.add(tp);
  };

  const refNames = new Set<string>();
  const storedCalls: StoredCall[] = [];
  for (let i = start.calls; i < end.calls; i++) {
    const c = state.calls[i]!;
    refNames.add(c.name);
    if (c.imported) refNames.add(c.imported);
    for (const tid of c.targets) addTargetDep(tid);
    storedCalls.push({
      path: c.path,
      line: c.line,
      callerKey: c.caller !== null ? (declKeyById[c.caller] ?? null) : null,
      name: c.name,
      ...(c.member ? { member: true as const } : {}),
      ...(c.super ? { super: true as const } : {}),
      ...(c.imported !== undefined ? { imported: c.imported } : {}),
      targetKeys: c.targets.map((t) => declKeyById[t] ?? '').filter((k) => k.length > 0),
      how: c.how,
    });
  }

  const storedValueRefs: StoredValueRef[] = [];
  for (let i = start.valueRefs; i < end.valueRefs; i++) {
    const v = state.valueRefs[i]!;
    addTargetDep(v.target);
    const tk = declKeyById[v.target];
    if (tk) storedValueRefs.push({ path: v.path, line: v.line, targetKey: tk, use: v.use });
  }

  const storedNameUses = state.nameUses.slice(start.nameUses, end.nameUses);
  for (const nu of storedNameUses) refNames.add(nu.name);

  const storedMemberReads = state.memberReads.slice(start.memberReads, end.memberReads);
  for (const mr of storedMemberReads) refNames.add(mr.name);

  const storedAliasNames: StoredAliasName[] = [];
  const seenAliasKey = new Set<string>();
  const recordAlias = (target: number, name: string): void => {
    addTargetDep(target);
    const tk = declKeyById[target];
    if (!tk) return;
    const ak = `${tk}\u0000${name}`;
    if (seenAliasKey.has(ak)) return;
    seenAliasKey.add(ak);
    storedAliasNames.push({ targetKey: tk, name });
  };
  for (const a of headerAliasIds) recordAlias(a.target, a.name);
  for (let i = start.aliasNames; i < end.aliasNames; i++) {
    const a = state.aliasNames[i]!;
    recordAlias(a.target, a.name);
  }

  const storedEscapes = state.escapes.slice(start.escapes, end.escapes);
  for (const esc of storedEscapes) {
    if (esc.file !== path) depsOut.add(esc.file);
  }
  const storedReexports = [...(state.reexports.get(path) ?? [])];
  for (const re of storedReexports) {
    if (re !== path) depsOut.add(re);
  }

  const storedTypeOpens: StoredTypeOpen[] = [];
  for (let i = start.typeOpens; i < end.typeOpens; i++) {
    const o = state.typeOpens[i]!;
    addTargetDep(o.target);
    const tk = declKeyById[o.target];
    if (tk) storedTypeOpens.push({ path: o.path, line: o.line, targetKey: tk, why: o.why });
  }

  const decoratedKeys: string[] = [];
  for (const id of fileDeclIds) {
    if (state.decorated.has(id)) {
      const k = declKeyById[id];
      if (k) decoratedKeys.push(k);
    }
  }

  const storedBases: StoredBaseEntry[] = [];
  for (const id of fileDeclIds) {
    const set = state.bases.get(id);
    if (!set || set.size === 0) continue;
    const ownerKey = declKeyById[id];
    if (!ownerKey) continue;
    const baseKeys: string[] = [];
    for (const b of set) {
      addTargetDep(b);
      const bk = declKeyById[b];
      if (bk) baseKeys.push(bk);
    }
    if (baseKeys.length > 0) storedBases.push({ ownerKey, baseKeys });
  }

  const externalBaseKeys: string[] = [];
  for (const id of fileDeclIds) {
    if (state.externalBases.has(id)) {
      const k = declKeyById[id];
      if (k) externalBaseKeys.push(k);
    }
  }

  const storedUnresolved = state.unresolvedImports.slice(
    start.unresolvedImports,
    end.unresolvedImports,
  );

  const stringCodeDelta = Math.max(0, end.stringCode - start.stringCode);
  const computedAnyDelta = Math.max(0, end.computedAny - start.computedAny);
  const contextsDelta = Math.max(0, end.contexts - start.contexts);
  const typeErrorsDelta = Math.max(0, end.typeErrors - start.typeErrors);
  const typeBudgetDelta = Math.max(0, start.typeBudget - end.typeBudget);
  const contextBudgetDelta = Math.max(0, start.contextBudget - end.contextBudget);
  const siteCountDelta = Math.max(0, end.siteCount - start.siteCount);
  const triggeredPartial = end.partial && !start.partial;

  const opaqueSites: FileOpaqueSites = {
    covariantMutable:
      start.opaqueSites.covariantMutable === null && end.opaqueSites.covariantMutable !== null
        ? end.opaqueSites.covariantMutable
        : null,
    slotCallableOrBridge:
      start.opaqueSites.slotCallableOrBridge === null &&
      end.opaqueSites.slotCallableOrBridge !== null
        ? end.opaqueSites.slotCallableOrBridge
        : null,
    droppedWidthCap:
      start.opaqueSites.droppedWidthCap === null && end.opaqueSites.droppedWidthCap !== null
        ? end.opaqueSites.droppedWidthCap
        : null,
    reexposedWidthCap:
      start.opaqueSites.reexposedWidthCap === null && end.opaqueSites.reexposedWidthCap !== null
        ? end.opaqueSites.reexposedWidthCap
        : null,
  };

  const hasModuleSyntax = state.fileHasModuleSyntax.get(path) ?? false;
  const hasAmbientDecl = state.fileHasAmbientDecl.get(path) ?? false;
  const hazardReasons = computeFileHazardReasons(
    hasModuleSyntax,
    hasAmbientDecl,
    stringCodeDelta,
    computedAnyDelta,
    globalStringCodeDelta.length,
    triggeredPartial,
    opaqueSites,
  );
  const soundness: FileSoundnessFacts = {
    stringCodeDelta,
    computedAnyDelta,
    contextsDelta,
    typeErrorsDelta,
    typeBudgetDelta,
    contextBudgetDelta,
    siteCountDelta,
    globalStringCode: globalStringCodeDelta,
    triggeredPartial,
    opaqueSites,
    entry,
    hazardReasons,
  };

  return {
    path,
    sha256: state.shaOf.get(path) ?? '',
    canonPath,
    hasModuleSyntax,
    hasAmbientDecl,
    fileFlags,
    hasRiskDescriptors,
    riskDescriptorFingerprint,
    hasRiskConsumers,
    headerMeta,
    declaredNames: [...(state.fileDeclaredNames.get(path) ?? [])],
    referencedNames: [...refNames],
    depsOut: [...depsOut],
    decls: storedDecls,
    calls: storedCalls,
    valueRefs: storedValueRefs,
    nameUses: storedNameUses,
    memberReads: storedMemberReads,
    aliasNames: storedAliasNames,
    escapes: storedEscapes,
    reexports: storedReexports,
    typeOpens: storedTypeOpens,
    decoratedKeys,
    bases: storedBases,
    externalBaseKeys,
    unresolvedImports: storedUnresolved,
    soundness,
    hasFileHazard: hazardReasons.length > 0,
  };
}

function buildProjectMeta(
  plan: ProjectPlan,
  records: ReadonlyMap<string, PerFileFacts>,
): PerProjectMeta[] {
  const seen = new Set<string>();
  const out: PerProjectMeta[] = [];
  for (const planned of plan.projects) {
    const ownedFiles: string[] = [];
    const reasonSet = new Set<FileHazardReason>();
    let hasScriptFile = false;
    let hasAmbientDecl = false;
    let stringCode = 0;
    let computedAny = 0;
    let globalStringCodeCount = 0;
    let triggeredPartial = false;
    const opaqueSites = emptyOpaqueSites();

    for (const p of planned.files) {
      if (seen.has(p)) continue;
      seen.add(p);
      ownedFiles.push(p);
      const rec = records.get(p);
      if (!rec) continue;
      if (!rec.hasModuleSyntax) hasScriptFile = true;
      if (rec.hasAmbientDecl) hasAmbientDecl = true;
      stringCode += rec.soundness.stringCodeDelta;
      computedAny += rec.soundness.computedAnyDelta;
      globalStringCodeCount += rec.soundness.globalStringCode.length;
      if (rec.soundness.triggeredPartial) triggeredPartial = true;
      mergeOpaqueSitesInto(opaqueSites, rec.soundness.opaqueSites);
      for (const r of rec.soundness.hazardReasons) reasonSet.add(r);
    }

    const complete =
      !triggeredPartial &&
      stringCode === 0 &&
      computedAny === 0 &&
      globalStringCodeCount === 0 &&
      opaqueSitesMask(opaqueSites) === 0;

    out.push({
      config: planned.config,
      dir: planned.dir,
      from: planned.from,
      files: ownedFiles,
      complete,
      hasScriptFile,
      hasAmbientDecl,
      hazardReasons: [...reasonSet],
      stringCode,
      computedAny,
      globalStringCodeCount,
      opaqueSites,
    });
  }
  return out;
}

/**
 * Maintains a persistent TS7 native compiler process (`API`) and per-file/per-project extracted
 * fact cache across commit advances and working-tree overlays for one repository (single-tsconfig
 * or multi-tsconfig monorepo, clean or messy).
 */
export class IncrementalPreciseSession {
  private readonly baseOptions: Omit<ExtractOptions, 'commit'>;
  private mvfs: MutableVirtualFs | null = null;
  private api: API | null = null;
  private curSnap: AnyNode = null;
  /** Invariant: holds at most 1 open TS7 project config so peak RSS stays bounded. */
  private openConfigs: string[] = [];
  private prevExtra = new Map<string, string>();
  private prevPlanKey = '';
  private prevHashes = new Map<string, string>();
  private prevFileRecords = new Map<string, PerFileFacts>();
  private prevProjectMeta: PerProjectMeta[] = [];
  private prevDepsIn = new Map<string, Set<string>>();
  private prevFlags: RepoFlagsSnapshot | null = null;
  private prevSafeForIncremental = false;
  private prevOrderedFiles: string[] = [];
  private hydratedFromCheckpoint = false;
  private closed = false;

  constructor(options: Partial<Omit<ExtractOptions, 'commit'>> = {}) {
    this.baseOptions = { libDir: null, ...options };
  }

  /** Returns cached per-project soundness metadata from the most recent build or checkpoint. */
  projectMeta(): readonly PerProjectMeta[] {
    return this.prevProjectMeta;
  }

  /** Exports pure JSON-serializable session cache state for verified disk checkpoints. */
  exportCheckpointData(): SerializedSessionCheckpoint | null {
    if (
      this.closed ||
      !this.prevSafeForIncremental ||
      !this.prevFlags ||
      this.prevFileRecords.size === 0
    ) {
      return null;
    }
    const records: PerFileFacts[] = [];
    for (const p of this.prevOrderedFiles) {
      const rec = this.prevFileRecords.get(p);
      if (!rec) return null;
      records.push(rec);
    }
    return {
      planKey: this.prevPlanKey,
      hashes: [...this.prevHashes.entries()],
      orderedFiles: [...this.prevOrderedFiles],
      flags: { ...this.prevFlags },
      safeForIncremental: this.prevSafeForIncremental,
      records,
      projects: this.prevProjectMeta.map((pm) => ({
        ...pm,
        files: [...pm.files],
        hazardReasons: [...pm.hazardReasons],
        opaqueSites: { ...pm.opaqueSites },
      })),
    };
  }

  /**
   * Hydrates cached per-file and per-project facts from a verified checkpoint without starting
   * `tsgo` eagerly. The next `build()` call computes exact diffs against the hydrated hashes and
   * opens only touched projects (or zero projects when nothing changed).
   */
  hydrateCheckpointData(data: SerializedSessionCheckpoint): boolean {
    if (this.closed || this.api !== null) return false;
    if (!data.safeForIncremental || data.records.length === 0 || !data.planKey) return false;
    const records = new Map<string, PerFileFacts>();
    for (const rec of data.records) {
      records.set(rec.path, rec);
    }
    for (const p of data.orderedFiles) {
      if (!records.has(p)) return false;
    }
    this.prevPlanKey = data.planKey;
    this.prevHashes = new Map(data.hashes);
    this.prevFileRecords = records;
    this.prevOrderedFiles = [...data.orderedFiles];
    this.prevFlags = { ...data.flags };
    this.prevSafeForIncremental = data.safeForIncremental;
    this.prevProjectMeta = data.projects;
    this.rebuildDepsIn(records);
    this.hydratedFromCheckpoint = true;
    return true;
  }

  /**
   * Ensures `cfg` is the ONLY open TS7 project on `this.api`. Keeps `cfg` warm in-place when it
   * is already open and `forceReopen` is false, otherwise closes any prior open project first so
   * multi-project monorepos never hold more than one TypeChecker in memory at once.
   */
  private ensureOnlyProjectOpen(cfg: string, forceReopen = false): AnyNode | null {
    const api = this.api;
    if (!api) return null;
    if (
      !forceReopen &&
      this.openConfigs.length === 1 &&
      this.openConfigs[0] === cfg &&
      this.curSnap
    ) {
      const existing = this.curSnap.getProject(cfg);
      if (existing) return existing;
    }
    const closeProjects = this.openConfigs.length > 0 ? [...this.openConfigs] : undefined;
    const nextSnap = api.updateSnapshot({
      ...(closeProjects ? { closeProjects } : {}),
      openProjects: [cfg],
    });
    this.curSnap?.dispose?.();
    this.curSnap = nextSnap;
    this.openConfigs = [cfg];
    return this.curSnap.getProject(cfg) ?? null;
  }

  private ensureApiStarted(
    snapshot: HashedReader,
    extra: Map<string, string>,
    options: ExtractOptions,
  ): void {
    if (!this.mvfs) {
      this.mvfs = mutableSnapshotFs(snapshot, {
        extra,
        libDir: options.libDir,
        maxReadBytes: options.maxReadBytes,
      });
    } else {
      this.mvfs.update(snapshot, extra);
    }
    if (!this.api) {
      this.api = new API({ cwd: VROOT, fs: this.mvfs.fs });
      this.prevExtra = new Map(extra);
    }
  }

  /**
   * Builds or incrementally updates compiler-precise facts for a dirty working-tree overlay on top
   * of an immutable committed `baseSnapshot` without mutating `baseSnapshot`.
   */
  buildWithOverlay(
    baseSnapshot: HashedReader,
    commit: string,
    overlay: VfsOverlay | SanitizedVfsOverlay,
  ): IncrementalBuildResult {
    const basePaths = new Set(baseSnapshot.manifest.files.map((f) => f.path));
    const sanitized = sanitizeVfsOverlay(overlay, basePaths);
    const effective = sanitized.dirty
      ? overlaidSnapshotReader(baseSnapshot, sanitized)
      : baseSnapshot;
    return this.build(effective, commit);
  }

  /** Builds commit 1 (or advances an active/hydrated session to `snapshot` at `commit`). */
  build(snapshot: HashedReader, commit: string): IncrementalBuildResult {
    if (this.closed) throw new Error('IncrementalPreciseSession is closed');
    const started = performance.now();
    const options: ExtractOptions = { ...this.baseOptions, commit };
    const plan = planProjects(snapshot, {
      maxFiles: options.maxFiles,
      workspacePackages: options.workspacePackages,
    });
    const extra = new Map(plan.projects.map((p) => [p.config, p.text]));
    const nextPlanKey = planOptionsFingerprint(plan);

    const nextHashes = new Map<string, string>();
    for (const f of snapshot.manifest.files) {
      nextHashes.set(f.path, f.sha256 ?? '');
    }

    const wasHydrated = this.hydratedFromCheckpoint;
    this.hydratedFromCheckpoint = false;

    // Cold first build with no prior cache or hydrated checkpoint:
    if (!this.api && !this.prevSafeForIncremental) {
      this.ensureApiStarted(snapshot, extra, options);
      return this.runFullExtraction(
        snapshot,
        plan,
        options,
        nextPlanKey,
        nextHashes,
        false,
        wasHydrated,
        'cold-build',
        started,
      );
    }

    // Compute manifest diff against previous commit (or hydrated checkpoint).
    const changed: string[] = [];
    const created: string[] = [];
    const deleted: string[] = [];
    for (const [p, h] of nextHashes) {
      const prev = this.prevHashes.get(p);
      if (prev === undefined) created.push(p);
      else if (prev !== h) changed.push(p);
    }
    for (const p of this.prevHashes.keys()) {
      if (!nextHashes.has(p)) deleted.push(p);
    }
    const allDirty = [...changed, ...created, ...deleted];

    // Check whether partial per-file invalidation is sound for this commit delta.
    const fallbackReason = this.checkIncrementalFallback(
      plan,
      nextPlanKey,
      allDirty,
      changed,
      created,
      deleted,
    );

    const hadLiveApi = this.api !== null;
    if (hadLiveApi && this.mvfs) {
      // Notify TS7 of any changed/created/deleted virtual analysis configs (e.g. updated "files" list).
      const changedVConfigs: string[] = [];
      const createdVConfigs: string[] = [];
      const deletedVConfigs: string[] = [];
      for (const [cfg, txt] of extra) {
        const prevTxt = this.prevExtra.get(cfg);
        if (prevTxt === undefined) createdVConfigs.push(cfg);
        else if (prevTxt !== txt) changedVConfigs.push(cfg);
      }
      for (const cfg of this.prevExtra.keys()) {
        if (!extra.has(cfg)) deletedVConfigs.push(cfg);
      }
      this.prevExtra = new Map(extra);

      // Swap confined VFS backing snapshot atomically.
      this.mvfs.update(snapshot, extra);

      const allChanged = [...changed.map((p) => `${VROOT}/${p}`), ...changedVConfigs];
      const allCreated = [...created.map((p) => `${VROOT}/${p}`), ...createdVConfigs];
      const allDeleted = [...deleted.map((p) => `${VROOT}/${p}`), ...deletedVConfigs];
      const hasAnyFileChange = allChanged.length + allCreated.length + allDeleted.length > 0;
      const fileChanges = {
        ...(allChanged.length > 0 ? { changed: allChanged } : {}),
        ...(allCreated.length > 0 ? { created: allCreated } : {}),
        ...(allDeleted.length > 0 ? { deleted: allDeleted } : {}),
      };

      const nextCfgSet = new Set(plan.projects.map((p) => p.config));
      const staleOpenConfigs = this.openConfigs.filter((cfg) => !nextCfgSet.has(cfg));
      const keepOpenConfigs = this.openConfigs.filter((cfg) => nextCfgSet.has(cfg));

      if (staleOpenConfigs.length > 0 || hasAnyFileChange) {
        const nextSnap = this.api!.updateSnapshot({
          ...(staleOpenConfigs.length > 0 ? { closeProjects: staleOpenConfigs } : {}),
          ...(hasAnyFileChange ? { fileChanges } : {}),
        });
        this.curSnap?.dispose?.();
        this.curSnap = nextSnap;
        this.openConfigs = keepOpenConfigs;
      }

      // If the currently warm open project had files created/deleted or its virtual config changed,
      // verify TS7's program reflects every added/removed file and reopen that single config if needed.
      if (this.openConfigs.length === 1 && nextPlanKey === this.prevPlanKey) {
        const warmCfg = this.openConfigs[0]!;
        const warmPlanned = plan.projects.find((p) => p.config === warmCfg);
        const proj = this.curSnap?.getProject(warmCfg);
        const warmFileSet = new Set(warmPlanned?.files ?? []);
        const needsReopen =
          !warmPlanned ||
          !proj ||
          changedVConfigs.includes(warmCfg) ||
          created.some((p) => warmFileSet.has(p) && !proj.program.getSourceFile(`${VROOT}/${p}`)) ||
          deleted.some((p) => Boolean(proj.program.getSourceFile(`${VROOT}/${p}`)));
        if (needsReopen && warmPlanned) {
          this.ensureOnlyProjectOpen(warmCfg, true);
        }
      } else if (nextPlanKey !== this.prevPlanKey && this.openConfigs.length > 0) {
        const closeSnap = this.api!.updateSnapshot({ closeProjects: [...this.openConfigs] });
        this.curSnap?.dispose?.();
        this.curSnap = closeSnap;
        this.openConfigs = [];
      }
    } else {
      // Hydrated from checkpoint with no live TS7 API yet: prepare in-memory VFS now, deferring
      // `new API(...)` until `tryIncrementalBuild` actually needs to analyze >= 1 dirty file.
      this.mvfs = mutableSnapshotFs(snapshot, {
        extra,
        libDir: options.libDir,
        maxReadBytes: options.maxReadBytes,
      });
      this.prevExtra = new Map(extra);
    }

    if (fallbackReason === null) {
      const inc = this.tryIncrementalBuild(
        snapshot,
        plan,
        extra,
        options,
        nextPlanKey,
        nextHashes,
        changed,
        created,
        deleted,
        hadLiveApi,
        wasHydrated,
        started,
      );
      if (inc !== null) return inc;
      // Soundness escalation (e.g. edited file changed canonical hazard prefix, flag flip, or missing target):
      this.ensureApiStarted(snapshot, extra, options);
      return this.runFullExtraction(
        snapshot,
        plan,
        options,
        nextPlanKey,
        nextHashes,
        hadLiveApi,
        wasHydrated,
        'soundness-escalation',
        started,
      );
    }

    this.ensureApiStarted(snapshot, extra, options);
    return this.runFullExtraction(
      snapshot,
      plan,
      options,
      nextPlanKey,
      nextHashes,
      hadLiveApi,
      wasHydrated,
      fallbackReason,
      started,
    );
  }

  private checkIncrementalFallback(
    plan: ProjectPlan,
    nextPlanKey: string,
    allDirty: readonly string[],
    changed: readonly string[],
    created: readonly string[],
    deleted: readonly string[],
  ): string | null {
    if (!this.prevSafeForIncremental) return 'prev-not-incremental-safe';
    if (plan.projects.length === 0) return 'no-projects';
    if (nextPlanKey !== this.prevPlanKey) return 'config-plan-changed';
    if (plan.leftOut > 0) return 'files-left-out';
    if (changed.length + created.length + deleted.length === 0) return null;
    for (const p of allDirty) {
      if (CONFIG_FILE_RE.test(p)) return 'config-file-changed';
      if (DECLARATION_FILE.test(p)) return 'ambient-dts-changed';
      if (p.startsWith('node_modules/') || p.includes('/node_modules/'))
        return 'node-modules-changed';
      if (SCRIPT_BEARING_RE.test(p)) return 'script-bearing-file-changed';
      const prevRec = this.prevFileRecords.get(p);
      if (prevRec) {
        if (!prevRec.hasModuleSyntax) return 'script-file-changed';
        if (prevRec.hasAmbientDecl) return 'ambient-file-changed';
      }
    }
    return null;
  }

  private computeInvalidatedSet(
    planFiles: readonly string[],
    changed: readonly string[],
    created: readonly string[],
    deleted: readonly string[],
  ): Set<string> {
    const planFileSet = new Set(planFiles);
    const invalidated = new Set<string>();
    const queue: string[] = [];

    const enqueue = (p: string): void => {
      if (invalidated.has(p)) return;
      invalidated.add(p);
      queue.push(p);
    };

    for (const p of changed) enqueue(p);
    for (const p of created) enqueue(p);
    for (const p of deleted) enqueue(p);

    // Transitive reverse dependency closure over prevDepsIn (across all projects).
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      const rev = this.prevDepsIn.get(cur);
      if (!rev) continue;
      for (const dep of rev) {
        if (planFileSet.has(dep)) enqueue(dep);
      }
    }

    // Any file that previously had unresolved imports could resolve to a newly created file.
    if (created.length > 0) {
      for (const [p, rec] of this.prevFileRecords) {
        if (rec.unresolvedImports.length > 0 && planFileSet.has(p)) {
          enqueue(p);
        }
      }
    }

    // Re-run reverse closure in case newly added files with unresolved imports have importers.
    while (head < queue.length) {
      const cur = queue[head++]!;
      const rev = this.prevDepsIn.get(cur);
      if (!rev) continue;
      for (const dep of rev) {
        if (planFileSet.has(dep)) enqueue(dep);
      }
    }

    return invalidated;
  }

  private tryIncrementalBuild(
    snapshot: HashedReader,
    plan: ProjectPlan,
    extra: Map<string, string>,
    options: ExtractOptions,
    nextPlanKey: string,
    nextHashes: Map<string, string>,
    changed: readonly string[],
    created: readonly string[],
    deleted: readonly string[],
    hadLiveApi: boolean,
    wasHydrated: boolean,
    started: number,
  ): IncrementalBuildResult | null {
    // Deduplicate file ownership across projects using the exact same first-project rule as cold extraction.
    const allPlanFiles: string[] = [];
    const fileToProject = new Map<string, PlannedProject>();
    const projectOrder = new Map<string, number>();
    for (const [idx, p] of plan.projects.entries()) projectOrder.set(p.config, idx);
    for (const planned of plan.projects) {
      for (const p of planned.files) {
        if (fileToProject.has(p)) continue;
        fileToProject.set(p, planned);
        allPlanFiles.push(p);
      }
    }

    let invalidated = this.computeInvalidatedSet(allPlanFiles, changed, created, deleted);
    let dirtyToAnalyze = allPlanFiles.filter((p) => invalidated.has(p));
    let untouchedFiles = allPlanFiles.filter(
      (p) => !invalidated.has(p) && this.prevFileRecords.has(p),
    );

    // If any newly created/previously unseen file is missing from prevFileRecords without being in
    // invalidated, ensure it is analyzed rather than silently dropped.
    for (const p of allPlanFiles) {
      if (!invalidated.has(p) && !this.prevFileRecords.has(p)) {
        invalidated.add(p);
      }
    }
    dirtyToAnalyze = allPlanFiles.filter((p) => invalidated.has(p));
    untouchedFiles = allPlanFiles.filter((p) => !invalidated.has(p) && this.prevFileRecords.has(p));

    // If every file is invalidated (or nothing can be reused), run full extraction directly.
    if (untouchedFiles.length === 0) return null;

    // Never incrementally mutate a non-module script file or ambient-declaration file.
    for (const p of invalidated) {
      const prevRec = this.prevFileRecords.get(p);
      if (prevRec && (!prevRec.hasModuleSyntax || prevRec.hasAmbientDecl)) return null;
    }

    const groupByProject = (
      paths: readonly string[],
      preferWarmFirst: boolean,
    ): { project: PlannedProject; files: string[] }[] => {
      const buckets = new Map<string, { project: PlannedProject; files: string[] }>();
      for (const path of paths) {
        const proj = fileToProject.get(path);
        if (!proj) continue;
        let b = buckets.get(proj.config);
        if (!b) {
          b = { project: proj, files: [] };
          buckets.set(proj.config, b);
        }
        b.files.push(path);
      }
      const list = [...buckets.values()].sort(
        (a, b) =>
          (projectOrder.get(a.project.config) ?? 0) - (projectOrder.get(b.project.config) ?? 0),
      );
      if (preferWarmFirst && this.openConfigs.length === 1 && list.length > 1) {
        const warmCfg = this.openConfigs[0]!;
        const idx = list.findIndex((g) => g.project.config === warmCfg);
        if (idx > 0) {
          const [warm] = list.splice(idx, 1);
          list.unshift(warm!);
        }
      }
      return list;
    };

    // Fast path: 0 dirty files to analyze (same commit, no TS changes, or hydrated exact match).
    // Does not even need to spawn `tsgo`.
    if (dirtyToAnalyze.length === 0 && deleted.length === 0) {
      const state = createExtractState(snapshot, plan, this.mvfs!, options);
      state.lap('plan');
      if (state.scriptFiles.analysed.length > 0) return null;
      const zeroRes = this.assembleAndFinalize(
        state,
        plan,
        allPlanFiles,
        fileToProject,
        untouchedFiles,
        new Map<string, PerFileFacts>(),
        nextPlanKey,
        nextHashes,
        0,
        0,
        hadLiveApi,
        wasHydrated,
        started,
      );
      return zeroRes;
    }

    // Start TS7 lazily if hydrated from a checkpoint and dirty files need compilation.
    this.ensureApiStarted(snapshot, extra, options);

    // Pre-compute baseline repo-wide callable/module name counts across untouched files so we can
    // detect any cross-file name-set delta caused by dirty files in O(1) on normal leaf edits.
    const untouchedCallableCounts = new Map<string, number>();
    const untouchedModuleCounts = new Map<string, number>();
    const prevAllCallableNames = new Set<string>();
    const prevAllModuleNames = new Set<string>();
    for (const rec of this.prevFileRecords.values()) {
      for (const n of rec.headerMeta.callableNames) prevAllCallableNames.add(n);
      for (const n of rec.headerMeta.moduleNames) prevAllModuleNames.add(n);
    }

    const rebuildUntouchedCounts = (): void => {
      untouchedCallableCounts.clear();
      untouchedModuleCounts.clear();
      for (const p of untouchedFiles) {
        const rec = this.prevFileRecords.get(p)!;
        for (const n of rec.headerMeta.callableNames) {
          untouchedCallableCounts.set(n, (untouchedCallableCounts.get(n) ?? 0) + 1);
        }
        for (const n of rec.headerMeta.moduleNames) {
          untouchedModuleCounts.set(n, (untouchedModuleCounts.get(n) ?? 0) + 1);
        }
      }
    };
    rebuildUntouchedCounts();

    // Lightweight pure-AST probe on dirty files (no `createExtractState` inside the loop and no
    // premature `clearSourceFileCache` when dirty set is small) to expand `extraDirty` cleanly.
    const probedPaths = new Set<string>();
    const probedResults = new Map<string, ProbeHeaderNames>();
    for (let expandRound = 0; expandRound < 2 && dirtyToAnalyze.length > 0; expandRound++) {
      const unprobed = dirtyToAnalyze.filter((p) => !probedPaths.has(p));
      if (unprobed.length === 0) break;
      const addedDeclNames = new Set<string>();
      for (const group of groupByProject(unprobed, true)) {
        const project = this.ensureOnlyProjectOpen(group.project.config);
        if (!project) return null;
        for (const path of group.files) {
          probedPaths.add(path);
          const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
          if (!sf) return null;
          const probed = probeDirtyHeaderNames(sf as AnyNode);
          probedResults.set(path, probed);
          const prevNames = new Set(this.prevFileRecords.get(path)?.declaredNames ?? []);
          for (const nm of probed.declaredNames) {
            if (!prevNames.has(nm)) addedDeclNames.add(nm);
          }
        }
        if (group.files.length > 16) this.api!.clearSourceFileCache?.();
      }

      // Compute repo-wide callableNames & moduleNames deltas across all currently dirty files.
      const dirtyCallableUnion = new Set<string>();
      const dirtyModuleUnion = new Set<string>();
      for (const p of dirtyToAnalyze) {
        const pr = probedResults.get(p);
        if (!pr) continue;
        for (const n of pr.callableNames) dirtyCallableUnion.add(n);
        for (const n of pr.moduleNames) dirtyModuleUnion.add(n);
      }

      const nameSetDeltas = new Set<string>();
      for (const n of dirtyCallableUnion) {
        if (!prevAllCallableNames.has(n)) nameSetDeltas.add(n);
      }
      for (const n of dirtyModuleUnion) {
        if (!prevAllModuleNames.has(n)) nameSetDeltas.add(n);
      }
      for (const p of [...dirtyToAnalyze, ...deleted]) {
        const prevRec = this.prevFileRecords.get(p);
        if (!prevRec) continue;
        for (const n of prevRec.headerMeta.callableNames) {
          if (!dirtyCallableUnion.has(n) && !untouchedCallableCounts.has(n)) {
            nameSetDeltas.add(n);
          }
        }
        for (const n of prevRec.headerMeta.moduleNames) {
          if (!dirtyModuleUnion.has(n) && !untouchedModuleCounts.has(n)) {
            nameSetDeltas.add(n);
          }
        }
      }

      if (nameSetDeltas.size > MAX_NAME_DELTA_SCAN) return null;

      const extraDirty = new Set<string>();
      if (addedDeclNames.size > 0) {
        for (const path of untouchedFiles) {
          const rec = this.prevFileRecords.get(path)!;
          if (rec.referencedNames.some((n) => addedDeclNames.has(n))) {
            extraDirty.add(path);
          }
        }
      }
      if (nameSetDeltas.size > 0) {
        const deltaList = [...nameSetDeltas];
        for (const path of untouchedFiles) {
          if (extraDirty.has(path)) continue;
          const text = snapshot.read(path)?.text;
          if (text === undefined) return null;
          for (const nm of deltaList) {
            if (text.includes(nm)) {
              extraDirty.add(path);
              break;
            }
          }
        }
      }

      if (extraDirty.size === 0) break;
      invalidated = this.computeInvalidatedSet(
        allPlanFiles,
        [...changed, ...extraDirty],
        created,
        deleted,
      );
      for (const p of allPlanFiles) {
        if (!invalidated.has(p) && !this.prevFileRecords.has(p)) invalidated.add(p);
      }
      for (const p of invalidated) {
        const prevRec = this.prevFileRecords.get(p);
        if (prevRec && (!prevRec.hasModuleSyntax || prevRec.hasAmbientDecl)) return null;
      }
      dirtyToAnalyze = allPlanFiles.filter((p) => invalidated.has(p));
      untouchedFiles = allPlanFiles.filter(
        (p) => !invalidated.has(p) && this.prevFileRecords.has(p),
      );
      if (untouchedFiles.length === 0) return null;
      rebuildUntouchedCounts();
    }

    const state = createExtractState(snapshot, plan, this.mvfs!, options);
    state.lap('plan');
    if (state.scriptFiles.analysed.length > 0) return null;

    // 1. Pre-populate `decls`, `declByKey`, `fileByCanon`, header metadata, and repo flags from
    //    untouched cached files across ALL projects (dense IDs 0..K-1) so cross-project and
    //    intra-project `targetsOf` resolve into untouched files without opening untouched projects.
    const repoFlags = captureRepoFlags(state);
    let anyUntouchedRiskDescriptors = false;
    let anyUntouchedPreHazardRiskConsumer = false;
    let anyUntouchedPreHazard = false;
    const untouchedKeyToNewId = new Map<string, number>();

    for (const path of untouchedFiles) {
      const rec = this.prevFileRecords.get(path)!;
      mergeRepoFlags(repoFlags, rec.fileFlags);
      if (rec.hasRiskDescriptors) anyUntouchedRiskDescriptors = true;
      const preHazard =
        !rec.soundness.entry.hasGlobalHazard &&
        !rec.soundness.entry.hasStringCode &&
        !rec.soundness.entry.buildPartialAlready;
      if (preHazard) {
        anyUntouchedPreHazard = true;
        if (rec.hasRiskConsumers) anyUntouchedPreHazardRiskConsumer = true;
      }
      state.fileByCanon.set(rec.canonPath, path);
      state.fileHasModuleSyntax.set(path, rec.hasModuleSyntax);
      state.fileHasAmbientDecl.set(path, rec.hasAmbientDecl);
      state.fileDeclaredNames.set(path, new Set(rec.declaredNames));
      for (const dep of rec.depsOut) state.recordFileDep(path, dep);

      for (const sd of rec.decls) {
        const id = state.decls.length;
        untouchedKeyToNewId.set(sd.key, id);
        state.declByKey.set(sd.key, id);
        state.decls.push({
          id,
          path: sd.path,
          name: sd.name,
          kind: sd.kind,
          line: sd.line,
          endLine: sd.endLine,
          container: null,
          ...(sd.overload ? { overload: true as const } : {}),
        });
        if (sd.kind === 'interface') {
          state.repoInterfaceDeclNames.add(sd.name);
        }
      }
      for (const sd of rec.decls) {
        if (sd.containerKey !== null) {
          const id = untouchedKeyToNewId.get(sd.key);
          const cid = untouchedKeyToNewId.get(sd.containerKey);
          if (id === undefined || cid === undefined) return null;
          state.decls[id]!.container = cid;
        }
      }
      replayHeaderMeta(state, path, rec.headerMeta, untouchedKeyToNewId);
    }

    // 2. Walk headers ONLY for invalidated files, opening at most one touched project at a time.
    const prevAllExplicitThis = new Set<string>();
    const prevAllExpando = new Set<string>();
    const prevAllGlobalImp = new Set<string>();
    for (const rec of this.prevFileRecords.values()) {
      for (const n of rec.headerMeta.explicitThisAccessorNames) prevAllExplicitThis.add(n);
      for (const n of rec.headerMeta.expandoFnCandidateNames) prevAllExpando.add(n);
      for (const n of rec.headerMeta.importedExportNames) prevAllGlobalImp.add(n);
    }

    const touchedGroups = groupByProject(dirtyToAnalyze, true);
    const dirtyCanonByPath = new Map<string, string>();
    const dirtyExtrasByPath = new Map<string, WalkTrackedExtras>();
    const newlyAddedNames = new Set<string>();
    let anyDirtyRiskDescriptors = false;
    let anyDirtyRiskFingerprintChanged = false;

    for (const group of touchedGroups) {
      const project = this.ensureOnlyProjectOpen(group.project.config);
      if (!project) return null;
      let walked = 0;
      for (const path of group.files) {
        const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
        if (!sf) return null;
        const canon = String((sf as AnyNode).path);
        dirtyCanonByPath.set(path, canon);
        state.fileByCanon.set(canon, path);
        const tracked = walkHeaderWithTracking(state, path, sf as AnyNode, repoFlags);
        dirtyExtrasByPath.set(path, tracked);
        if (
          state.fileHasModuleSyntax.get(path) !== true ||
          state.fileHasAmbientDecl.get(path) === true
        ) {
          return null;
        }
        if (tracked.hasRiskDescriptors) anyDirtyRiskDescriptors = true;
        const prevRec = this.prevFileRecords.get(path);
        if (tracked.riskDescriptorFingerprint !== (prevRec?.riskDescriptorFingerprint ?? '')) {
          anyDirtyRiskFingerprintChanged = true;
        }
        const prevNames = new Set(prevRec?.declaredNames ?? []);
        for (const nm of state.fileDeclaredNames.get(path) ?? []) {
          if (!prevNames.has(nm)) newlyAddedNames.add(nm);
        }
        if ((++walked & 15) === 0) this.api!.clearSourceFileCache?.();
      }
      if (group.files.length > 16) this.api!.clearSourceFileCache?.();
    }

    applyRepoFlags(state, repoFlags);

    // Compare REPO-WIDE sets (not per-file diffs) so importing a symbol that another file already
    // imports never causes a spurious escalation.
    let anyExplicitThisChanged = prevAllExplicitThis.size !== state.explicitThisAccessorNames.size;
    if (!anyExplicitThisChanged) {
      for (const n of state.explicitThisAccessorNames) {
        if (!prevAllExplicitThis.has(n)) {
          anyExplicitThisChanged = true;
          break;
        }
      }
    }
    const changedExpandoOrGlobalImpNames = new Set<string>();
    for (const n of state.expandoFnCandidateNames) {
      if (!prevAllExpando.has(n)) changedExpandoOrGlobalImpNames.add(n);
    }
    for (const n of prevAllExpando) {
      if (!state.expandoFnCandidateNames.has(n)) changedExpandoOrGlobalImpNames.add(n);
    }
    for (const n of state.globalImportedExportNames) {
      if (!prevAllGlobalImp.has(n)) changedExpandoOrGlobalImpNames.add(n);
    }
    for (const n of prevAllGlobalImp) {
      if (!state.globalImportedExportNames.has(n)) changedExpandoOrGlobalImpNames.add(n);
    }

    // If a dirty file introduced a brand-new declaration name referenced by an untouched file
    // (structural/unresolved-name interaction), escalate to full extraction for 100% parity.
    if (newlyAddedNames.size > 0) {
      for (const path of untouchedFiles) {
        const rec = this.prevFileRecords.get(path)!;
        if (rec.referencedNames.some((n) => newlyAddedNames.has(n))) {
          return null;
        }
      }
    }

    // Escalate on any repo-level soundness flag flip, ambient module spec, declaration merge,
    // explicit-this accessor name set change, or pre-hazard expando/global-import change.
    if (this.prevFlags && !sameRepoFlags(repoFlags, this.prevFlags)) {
      return null;
    }
    if (
      state.ambientModuleSpecs.size > 0 ||
      state.repoMergedInterfaceNames.size > 0 ||
      state.repoMergedFunctionNames.size > 0 ||
      anyExplicitThisChanged
    ) {
      return null;
    }
    if (anyUntouchedPreHazard && changedExpandoOrGlobalImpNames.size > 0) {
      for (const path of untouchedFiles) {
        const rec = this.prevFileRecords.get(path)!;
        if (
          rec.soundness.entry.hasGlobalHazard ||
          rec.soundness.entry.hasStringCode ||
          rec.soundness.entry.buildPartialAlready
        ) {
          continue;
        }
        if (
          rec.declaredNames.some((n) => changedExpandoOrGlobalImpNames.has(n)) ||
          rec.referencedNames.some((n) => changedExpandoOrGlobalImpNames.has(n))
        ) {
          return null;
        }
      }
    }

    for (const s of state.importSpecs) {
      if (state.namespaceExports.has(s.imported)) state.moduleNames.add(s.local);
    }
    closeScriptBarrels(state);
    state.lap('walk');

    // Compute exact pre-resolve canonical entry state for dirty files to check the risk-descriptor
    // soundness gate before opening/resolving.
    const dirtySet = new Set(dirtyToAnalyze);
    const hasConstrainedTp =
      Boolean(this.prevFlags?.repoHasConstrainedTypeParams) || state.repoHasConstrainedTypeParams;
    if (hasConstrainedTp) {
      if (anyUntouchedPreHazardRiskConsumer && anyDirtyRiskFingerprintChanged) {
        return null;
      }
      if (anyUntouchedRiskDescriptors || anyDirtyRiskDescriptors) {
        // Check if any dirty file enters WITHOUT an active global hazard / stringCode / buildPartial.
        let scanStr = 0;
        let scanComp = 0;
        let scanGlobalLen = 0;
        let scanProjCfg = '';
        let scanProjStartStr = 0;
        for (const p of allPlanFiles) {
          const projCfg = fileToProject.get(p)!.config;
          if (projCfg !== scanProjCfg) {
            scanProjCfg = projCfg;
            scanProjStartStr = scanStr;
          }
          const buildPartial =
            state.scriptFiles.unanalysed + scanProjStartStr > 0 ||
            plan.leftOut > 0 ||
            state.parseFailures > 0;
          const hasGlobal = scanComp > 0 && scanGlobalLen > 0;
          if (dirtySet.has(p)) {
            if (!buildPartial && scanStr === 0 && !hasGlobal) {
              return null;
            }
          }
          const prevRec = this.prevFileRecords.get(p);
          if (prevRec) {
            scanStr += prevRec.soundness.stringCodeDelta;
            scanComp += prevRec.soundness.computedAnyDelta;
            scanGlobalLen += prevRec.soundness.globalStringCode.length;
          }
        }
      }
    }

    // 3. Collect & resolve ONLY invalidated files in canonical project and file order, seeding
    //    exact canonical prefix soundness state before each dirty file.
    const declKeyById = buildDeclKeyById(state.declByKey, state.decls.length);
    const declsByPath = groupDeclsByPath(state.decls);
    const headerMetaByPath = partitionHeaderMetaByPath(state, declKeyById, dirtyExtrasByPath);
    const resolveGroups = groupByProject(dirtyToAnalyze, false);

    let canonIdx = 0;
    let curProjCfg = '';
    let runProjStartStringCode = 0;
    let runStringCode = 0;
    let runComputedAny = 0;
    const runGlobalStringCode: OpaqueSite[] = [];
    const runOpaque = emptyOpaqueSites();

    const advanceUntouchedUpTo = (targetPath: string): void => {
      while (canonIdx < allPlanFiles.length) {
        const p = allPlanFiles[canonIdx]!;
        const pCfg = fileToProject.get(p)!.config;
        if (pCfg !== curProjCfg) {
          curProjCfg = pCfg;
          runProjStartStringCode = runStringCode;
        }
        if (p === targetPath) {
          canonIdx++;
          return;
        }
        canonIdx++;
        const rec = this.prevFileRecords.get(p);
        if (rec) {
          runStringCode += rec.soundness.stringCodeDelta;
          runComputedAny += rec.soundness.computedAnyDelta;
          for (const g of rec.soundness.globalStringCode) runGlobalStringCode.push(g);
          mergeOpaqueSitesInto(runOpaque, rec.soundness.opaqueSites);
        }
      }
    };

    const seedStateFromRunningPrefix = (): void => {
      state.stringCode = runStringCode;
      state.computedAny = runComputedAny;
      state.globalStringCode.length = 0;
      for (const g of runGlobalStringCode) state.globalStringCode.push(g);
      state.projectCovariantMutableOpaqueSite = runOpaque.covariantMutable;
      state.projectOpaqueSlotCallableOrBridgeSite = runOpaque.slotCallableOrBridge;
      state.projectDroppedWidthCapSite = runOpaque.droppedWidthCap;
      state.projectReexposedWidthCapSite = runOpaque.reexposedWidthCap;
    };

    interface DirtySpan {
      path: string;
      start: FileCursor;
      end: FileCursor;
      entry: FileEntrySoundness;
      hasRiskConsumers: boolean;
      globalStringCodeDelta: OpaqueSite[];
    }
    const fileSpans: DirtySpan[] = [];

    for (const group of resolveGroups) {
      const project = this.ensureOnlyProjectOpen(group.project.config);
      if (!project) return null;
      const dirtyPaths = group.files;

      // Advance untouched files before this group's first dirty file to compute this project's
      // exact `projectStartStringCode` (matching multi-project cold extraction).
      const firstDirty = dirtyPaths[0]!;
      while (canonIdx < allPlanFiles.length && allPlanFiles[canonIdx] !== firstDirty) {
        const p = allPlanFiles[canonIdx]!;
        const pCfg = fileToProject.get(p)!.config;
        if (pCfg !== curProjCfg) {
          curProjCfg = pCfg;
          runProjStartStringCode = runStringCode;
        }
        canonIdx++;
        const rec = this.prevFileRecords.get(p);
        if (rec) {
          runStringCode += rec.soundness.stringCodeDelta;
          runComputedAny += rec.soundness.computedAnyDelta;
          for (const g of rec.soundness.globalStringCode) runGlobalStringCode.push(g);
          mergeOpaqueSitesInto(runOpaque, rec.soundness.opaqueSites);
        }
      }
      if (group.project.config !== curProjCfg) {
        curProjCfg = group.project.config;
        runProjStartStringCode = runStringCode;
      }

      const projectBuildPartialAlready =
        state.scriptFiles.unanalysed + runProjStartStringCode > 0 ||
        plan.leftOut > 0 ||
        state.parseFailures > 0;

      let active: {
        path: string;
        start: FileCursor;
        entry: FileEntrySoundness;
        hasRiskConsumers: boolean;
      } | null = null;

      const finishActive = (): void => {
        if (!active) return;
        const end = takeCursor(state);
        const gDelta = state.globalStringCode.slice(
          active.start.globalStringCode,
          end.globalStringCode,
        );
        const sDelta = Math.max(0, end.stringCode - active.start.stringCode);
        const cDelta = Math.max(0, end.computedAny - active.start.computedAny);
        runStringCode += sDelta;
        runComputedAny += cDelta;
        for (const g of gDelta) runGlobalStringCode.push(g);
        mergeOpaqueSitesInto(runOpaque, end.opaqueSites);
        fileSpans.push({
          path: active.path,
          start: active.start,
          end,
          entry: active.entry,
          hasRiskConsumers: active.hasRiskConsumers,
          globalStringCodeDelta: gDelta,
        });
        active = null;
      };

      function* dirtyWorks(
        apiRef: API,
      ): Generator<{ work: FileWork; checker: AnyNode; program?: AnyNode }> {
        let count = 0;
        for (const path of dirtyPaths) {
          finishActive();
          advanceUntouchedUpTo(path);
          seedStateFromRunningPrefix();
          const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
          if (!sf) continue;
          const entry: FileEntrySoundness = {
            buildPartialAlready: projectBuildPartialAlready,
            hasStringCode: runStringCode > 0,
            hasGlobalHazard: runComputedAny > 0 && runGlobalStringCode.length > 0,
            opaqueMask: opaqueSitesMask(runOpaque),
          };
          const start = takeCursor(state);
          recordCompilerModuleDeps(state, path, sf, project.checker);
          const work = collectWork(state, path, sf);
          const hasRiskConsumers =
            work.overloadedImplNodes.length > 0 ||
            work.heritageCheckPairs.length > 0 ||
            work.classDeclNodes.length > 0;
          active = { path, start, entry, hasRiskConsumers };
          yield { work, checker: project.checker, program: project.program };
          if ((++count & 15) === 0) apiRef.clearSourceFileCache?.();
        }
        finishActive();
      }

      resolveProjectWorks(state, dirtyWorks(this.api!), projectBuildPartialAlready);
      if (dirtyPaths.length > 16) this.api!.clearSourceFileCache?.();
      if (plan.projects.length > 1 && dirtyPaths.length > 32)
        (globalThis as { gc?: () => void }).gc?.();
    }
    state.lap('resolve');

    if (state.partial || fileSpans.length !== dirtyToAnalyze.length) return null;

    const newRecords = new Map<string, PerFileFacts>();
    for (const span of fileSpans) {
      const canon = dirtyCanonByPath.get(span.path) ?? `${VROOT}/${span.path}`;
      const ex = dirtyExtrasByPath.get(span.path);
      const rec = extractPerFileRecord(
        state,
        span.path,
        canon,
        declsByPath.get(span.path) ?? [],
        declKeyById,
        span.start,
        span.end,
        span.entry,
        ex?.fileFlags ?? captureRepoFlags(state),
        ex?.hasRiskDescriptors ?? false,
        ex?.riskDescriptorFingerprint ?? '',
        span.hasRiskConsumers,
        headerMetaByPath.get(span.path) ?? emptyHeaderMeta(),
        ex?.headerAliasIds ?? [],
        span.globalStringCodeDelta,
      );
      if (rec.soundness.triggeredPartial) return null;
      const prevRec = this.prevFileRecords.get(span.path);
      // Escalate cleanly if a dirty file changed `stringCode` (e.g. introduced/removed `eval()`)
      // or introduced/removed any project-level opaque site descriptor.
      if (rec.soundness.stringCodeDelta !== (prevRec?.soundness.stringCodeDelta ?? 0)) {
        return null;
      }
      if (
        opaqueSitesMask(rec.soundness.opaqueSites) !==
        opaqueSitesMask(prevRec?.soundness.opaqueSites ?? emptyOpaqueSites())
      ) {
        return null;
      }
      newRecords.set(span.path, rec);
    }

    return this.assembleAndFinalize(
      state,
      plan,
      allPlanFiles,
      fileToProject,
      untouchedFiles,
      newRecords,
      nextPlanKey,
      nextHashes,
      changed.length + created.length + deleted.length,
      resolveGroups.length,
      hadLiveApi,
      wasHydrated,
      started,
    );
  }

  /**
   * Verifies canonical prefix soundness across ALL untouched files, rebuilds canonical global
   * hazard & unresolved-import state, replays cached untouched file facts, runs
   * `finalizePreciseFacts`, and commits the updated session cache.
   */
  private assembleAndFinalize(
    state: ExtractState,
    plan: ProjectPlan,
    allPlanFiles: readonly string[],
    fileToProject: ReadonlyMap<string, PlannedProject>,
    untouchedFiles: readonly string[],
    newRecords: ReadonlyMap<string, PerFileFacts>,
    nextPlanKey: string,
    nextHashes: Map<string, string>,
    changedFileCount: number,
    touchedProjectCount: number,
    programReused: boolean,
    checkpointHydrated: boolean,
    started: number,
  ): IncrementalBuildResult | null {
    // Verify canonical prefix soundness for every untouched file and accumulate exact totals.
    let totalStringCode = 0;
    let totalComputedAny = 0;
    let totalContexts = 0;
    let totalTypeErrors = 0;
    let totalTypeBudgetUsed = 0;
    let totalContextBudgetUsed = 0;
    let totalSiteCount = 0;
    let curProjCfg = '';
    let curProjStartStringCode = 0;
    const canonGlobalStringCode: OpaqueSite[] = [];
    const canonOpaque = emptyOpaqueSites();

    for (const path of allPlanFiles) {
      const pCfg = fileToProject.get(path)!.config;
      if (pCfg !== curProjCfg) {
        curProjCfg = pCfg;
        curProjStartStringCode = totalStringCode;
      }
      const isDirty = newRecords.has(path);
      const rec = isDirty ? newRecords.get(path)! : this.prevFileRecords.get(path);
      if (!rec) return null;

      if (!isDirty) {
        const expectedEntry: FileEntrySoundness = {
          buildPartialAlready:
            state.scriptFiles.unanalysed + curProjStartStringCode > 0 ||
            plan.leftOut > 0 ||
            state.parseFailures > 0,
          hasStringCode: totalStringCode > 0,
          hasGlobalHazard: totalComputedAny > 0 && canonGlobalStringCode.length > 0,
          opaqueMask: opaqueSitesMask(canonOpaque),
        };
        if (!sameEntrySoundness(expectedEntry, rec.soundness.entry)) {
          return null;
        }
      }

      if (rec.soundness.triggeredPartial) return null;
      totalStringCode += rec.soundness.stringCodeDelta;
      totalComputedAny += rec.soundness.computedAnyDelta;
      totalContexts += rec.soundness.contextsDelta;
      totalTypeErrors += rec.soundness.typeErrorsDelta;
      totalTypeBudgetUsed += rec.soundness.typeBudgetDelta;
      totalContextBudgetUsed += rec.soundness.contextBudgetDelta;
      totalSiteCount += rec.soundness.siteCountDelta;
      for (const g of rec.soundness.globalStringCode) canonGlobalStringCode.push(g);
      mergeOpaqueSitesInto(canonOpaque, rec.soundness.opaqueSites);
    }

    // Budget / cap soundness verification: if combined usage could hit any cap, escalate cleanly.
    if (
      state.partial ||
      totalTypeBudgetUsed >= state.maxTypes ||
      totalContextBudgetUsed >= state.maxTypes * 10 ||
      totalSiteCount >= state.maxSites ||
      state.decls.length >= state.maxDecls
    ) {
      return null;
    }

    // If this was the 0-dirty path, `state.decls` has not been populated yet; populate it now.
    if (newRecords.size === 0 && state.decls.length === 0) {
      const repoFlags = captureRepoFlags(state);
      const untouchedKeyToNewId = new Map<string, number>();
      for (const path of untouchedFiles) {
        const rec = this.prevFileRecords.get(path)!;
        mergeRepoFlags(repoFlags, rec.fileFlags);
        state.fileByCanon.set(rec.canonPath, path);
        state.fileHasModuleSyntax.set(path, rec.hasModuleSyntax);
        state.fileHasAmbientDecl.set(path, rec.hasAmbientDecl);
        state.fileDeclaredNames.set(path, new Set(rec.declaredNames));
        for (const dep of rec.depsOut) state.recordFileDep(path, dep);
        for (const sd of rec.decls) {
          const id = state.decls.length;
          untouchedKeyToNewId.set(sd.key, id);
          state.declByKey.set(sd.key, id);
          state.decls.push({
            id,
            path: sd.path,
            name: sd.name,
            kind: sd.kind,
            line: sd.line,
            endLine: sd.endLine,
            container: null,
            ...(sd.overload ? { overload: true as const } : {}),
          });
          if (sd.kind === 'interface') state.repoInterfaceDeclNames.add(sd.name);
        }
        for (const sd of rec.decls) {
          if (sd.containerKey !== null) {
            const id = untouchedKeyToNewId.get(sd.key);
            const cid = untouchedKeyToNewId.get(sd.containerKey);
            if (id === undefined || cid === undefined) return null;
            state.decls[id]!.container = cid;
          }
        }
        replayHeaderMeta(state, path, rec.headerMeta, untouchedKeyToNewId);
      }
      applyRepoFlags(state, repoFlags);
      if (this.prevFlags && !sameRepoFlags(repoFlags, this.prevFlags)) return null;
      if (state.decls.length >= state.maxDecls) return null;
      state.lap('walk');
      state.lap('resolve');
    }

    // Rebuild canonical `analysed`, global hazard scalars/sites, and `unresolvedImports`.
    state.analysed.length = 0;
    state.unresolvedImports.length = 0;
    for (const path of allPlanFiles) {
      const rec = newRecords.get(path) ?? this.prevFileRecords.get(path)!;
      state.analysed.push({ path, sha256: state.shaOf.get(path) ?? rec.sha256 });
      for (const ui of rec.unresolvedImports) state.pushUnresolvedImport(ui.path, ui.line, ui.spec);
    }

    state.stringCode = totalStringCode;
    state.computedAny = totalComputedAny;
    state.contexts = totalContexts;
    state.typeErrors = totalTypeErrors;
    state.globalStringCode.length = 0;
    for (const g of canonGlobalStringCode) state.globalStringCode.push(g);
    state.projectCovariantMutableOpaqueSite = canonOpaque.covariantMutable;
    state.projectOpaqueSlotCallableOrBridgeSite = canonOpaque.slotCallableOrBridge;
    state.projectDroppedWidthCapSite = canonOpaque.droppedWidthCap;
    state.projectReexposedWidthCapSite = canonOpaque.reexposedWidthCap;

    // Replay cached facts from untouched files across all projects using current dense `state.declByKey`.
    for (const path of untouchedFiles) {
      const rec = this.prevFileRecords.get(path)!;
      for (const sc of rec.calls) {
        let caller: number | null = null;
        if (sc.callerKey !== null) {
          const cid = state.declByKey.get(sc.callerKey);
          if (cid === undefined) return null;
          caller = cid;
        }
        const targets: number[] = [];
        for (const tk of sc.targetKeys) {
          const tid = state.declByKey.get(tk);
          if (tid === undefined) return null;
          targets.push(tid);
        }
        state.calls.push({
          path: sc.path,
          line: sc.line,
          caller,
          name: sc.name,
          ...(sc.member ? { member: true as const } : {}),
          ...(sc.super ? { super: true as const } : {}),
          ...(sc.imported !== undefined ? { imported: sc.imported } : {}),
          targets,
          how: sc.how,
        });
      }
      for (const sv of rec.valueRefs) {
        const tid = state.declByKey.get(sv.targetKey);
        if (tid === undefined) return null;
        state.valueRefs.push({ path: sv.path, line: sv.line, target: tid, use: sv.use });
      }
      for (const nu of rec.nameUses) state.nameUses.push(nu);
      for (const mr of rec.memberReads) state.memberReads.push(mr);
      for (const al of rec.aliasNames) {
        const tid = state.declByKey.get(al.targetKey);
        if (tid === undefined) return null;
        state.pushAliasName(tid, al.name);
      }
      for (const esc of rec.escapes) state.escapes.push(esc);
      if (rec.reexports.length > 0) {
        state.reexports.set(path, new Set(rec.reexports));
      }
      for (const to of rec.typeOpens) {
        const tid = state.declByKey.get(to.targetKey);
        if (tid === undefined) return null;
        state.typeOpens.push({ path: to.path, line: to.line, target: tid, why: to.why });
      }
      for (const dk of rec.decoratedKeys) {
        const did = state.declByKey.get(dk);
        if (did === undefined) return null;
        state.decorated.add(did);
      }
      for (const be of rec.bases) {
        const oid = state.declByKey.get(be.ownerKey);
        if (oid === undefined) return null;
        const bset = state.bases.get(oid) ?? new Set<number>();
        for (const bk of be.baseKeys) {
          const bid = state.declByKey.get(bk);
          if (bid === undefined) return null;
          bset.add(bid);
        }
        state.bases.set(oid, bset);
      }
      for (const ebk of rec.externalBaseKeys) {
        const eid = state.declByKey.get(ebk);
        if (eid === undefined) return null;
        state.externalBases.add(eid);
      }
    }

    const facts = finalizePreciseFacts(state);

    // Update session cache state for the next commit advance.
    const nextRecords = new Map<string, PerFileFacts>();
    for (const path of untouchedFiles) nextRecords.set(path, this.prevFileRecords.get(path)!);
    for (const [path, rec] of newRecords) nextRecords.set(path, rec);
    this.commitCacheState(nextPlanKey, nextHashes, nextRecords, allPlanFiles, state);

    return {
      facts,
      stats: {
        incremental: true,
        programReused,
        ...(checkpointHydrated ? { checkpointHydrated: true } : {}),
        totalProjects: plan.projects.length,
        touchedProjects: touchedProjectCount,
        reusedProjects: plan.projects.length - touchedProjectCount,
        totalFiles: allPlanFiles.length,
        changedFiles: changedFileCount,
        invalidatedFiles: newRecords.size,
        reusedFiles: untouchedFiles.length,
        fallbackReason: null,
        ms: Math.round(performance.now() - started),
      },
    };
  }

  private runFullExtraction(
    snapshot: HashedReader,
    plan: ProjectPlan,
    options: ExtractOptions,
    nextPlanKey: string,
    nextHashes: Map<string, string>,
    programReused: boolean,
    checkpointHydrated: boolean,
    fallbackReason: string,
    started: number,
  ): IncrementalBuildResult {
    const api = this.api!;
    const state = createExtractState(snapshot, plan, this.mvfs!, options);
    state.lap('plan');

    const capturedRecords = new Map<string, PerFileFacts>();
    const repoFlags = captureRepoFlags(state);
    const canonByPath = new Map<string, string>();
    const extrasByPath = new Map<string, WalkTrackedExtras>();
    const orderedAnalysed: string[] = [];

    interface FullSpan {
      path: string;
      canon: string;
      start: FileCursor;
      end: FileCursor;
      entry: FileEntrySoundness;
      hasRiskConsumers: boolean;
      globalStringCodeDelta: OpaqueSite[];
    }

    if (plan.projects.length <= 1) {
      const planned = plan.projects[0];
      if (planned) {
        const project = this.ensureOnlyProjectOpen(planned.config, false);
        state.lap('open');
        const liveFiles: { path: string; canon: string; project: AnyNode }[] = [];
        const seen = new Set<string>();
        if (!project) {
          state.parseFailures += planned.files.length;
        } else {
          for (const path of planned.files) {
            if (seen.has(path)) continue;
            const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
            if (!sf) {
              state.parseFailures++;
              continue;
            }
            seen.add(path);
            const canon = String((sf as AnyNode).path);
            canonByPath.set(path, canon);
            orderedAnalysed.push(path);
            state.analysed.push({ path, sha256: state.shaOf.get(path) ?? '' });
            state.fileByCanon.set(canon, path);
            const tracked = walkHeaderWithTracking(state, path, sf as AnyNode, repoFlags);
            extrasByPath.set(path, tracked);
            liveFiles.push({ path, canon, project });
            if ((seen.size & 15) === 0) api.clearSourceFileCache?.();
          }
        }
        applyRepoFlags(state, repoFlags);
        api.clearSourceFileCache?.();
        for (const s of state.importSpecs) {
          if (state.namespaceExports.has(s.imported)) state.moduleNames.add(s.local);
        }
        closeScriptBarrels(state);
        state.lap('walk');

        const declKeyById = buildDeclKeyById(state.declByKey, state.decls.length);
        const declsByPath = groupDeclsByPath(state.decls);
        const headerMetaByPath = partitionHeaderMetaByPath(state, declKeyById, extrasByPath);
        const buildPartialAlready =
          state.scriptFiles.unanalysed + state.stringCode > 0 ||
          plan.leftOut > 0 ||
          state.parseFailures > 0;
        const fileSpans: FullSpan[] = [];
        let activeItem: {
          path: string;
          canon: string;
          start: FileCursor;
          entry: FileEntrySoundness;
          hasRiskConsumers: boolean;
        } | null = null;

        const finishActive = (): void => {
          if (!activeItem) return;
          const end = takeCursor(state);
          fileSpans.push({
            ...activeItem,
            end,
            globalStringCodeDelta: state.globalStringCode.slice(
              activeItem.start.globalStringCode,
              end.globalStringCode,
            ),
          });
          activeItem = null;
        };

        function* singleProjectWorks(): Generator<{
          work: FileWork;
          checker: AnyNode;
          program?: AnyNode;
        }> {
          let count = 0;
          for (const { path, canon, project: proj } of liveFiles) {
            finishActive();
            const sf = proj.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
            if (!sf) continue;
            const start = takeCursor(state);
            const entry: FileEntrySoundness = {
              buildPartialAlready,
              hasStringCode: start.stringCode > 0,
              hasGlobalHazard: start.computedAny > 0 && start.globalStringCode > 0,
              opaqueMask: opaqueSitesMask(start.opaqueSites),
            };
            recordCompilerModuleDeps(state, path, sf, proj.checker);
            const work = collectWork(state, path, sf);
            const hasRiskConsumers =
              work.overloadedImplNodes.length > 0 ||
              work.heritageCheckPairs.length > 0 ||
              work.classDeclNodes.length > 0;
            activeItem = { path, canon, start, entry, hasRiskConsumers };
            yield { work, checker: proj.checker, program: proj.program };
            if ((++count & 15) === 0) api.clearSourceFileCache?.();
          }
          finishActive();
        }
        resolveProjectWorks(state, singleProjectWorks(), buildPartialAlready);
        api.clearSourceFileCache?.();
        state.lap('resolve');

        for (const span of fileSpans) {
          const ex = extrasByPath.get(span.path);
          capturedRecords.set(
            span.path,
            extractPerFileRecord(
              state,
              span.path,
              span.canon,
              declsByPath.get(span.path) ?? [],
              declKeyById,
              span.start,
              span.end,
              span.entry,
              ex?.fileFlags ?? captureRepoFlags(state),
              ex?.hasRiskDescriptors ?? false,
              ex?.riskDescriptorFingerprint ?? '',
              span.hasRiskConsumers,
              headerMetaByPath.get(span.path) ?? emptyHeaderMeta(),
              ex?.headerAliasIds ?? [],
              span.globalStringCodeDelta,
            ),
          );
        }
      } else {
        state.lap('open');
        state.lap('walk');
        state.lap('resolve');
      }
    } else {
      // Multi-project: stream one project at a time (at most 1 TS7 project open at once) while
      // capturing per-file cached facts and soundness deltas across EVERY project.
      const seen1 = new Set<string>();
      for (const planned of plan.projects) {
        const project = this.ensureOnlyProjectOpen(planned.config, false);
        if (!project) {
          state.parseFailures += planned.files.length;
          continue;
        }
        for (const path of planned.files) {
          if (seen1.has(path)) continue;
          const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
          if (!sf) {
            state.parseFailures++;
            continue;
          }
          seen1.add(path);
          const canon = String((sf as AnyNode).path);
          canonByPath.set(path, canon);
          orderedAnalysed.push(path);
          state.analysed.push({ path, sha256: state.shaOf.get(path) ?? '' });
          state.fileByCanon.set(canon, path);
          const tracked = walkHeaderWithTracking(state, path, sf as AnyNode, repoFlags);
          extrasByPath.set(path, tracked);
          if ((seen1.size & 15) === 0) api.clearSourceFileCache?.();
        }
        api.clearSourceFileCache?.();
        (globalThis as { gc?: () => void }).gc?.();
      }
      applyRepoFlags(state, repoFlags);
      for (const s of state.importSpecs) {
        if (state.namespaceExports.has(s.imported)) state.moduleNames.add(s.local);
      }
      closeScriptBarrels(state);
      state.lap('walk');

      const declKeyById = buildDeclKeyById(state.declByKey, state.decls.length);
      const declsByPath = groupDeclsByPath(state.decls);
      const headerMetaByPath = partitionHeaderMetaByPath(state, declKeyById, extrasByPath);

      const seen2 = new Set<string>();
      for (const planned of plan.projects) {
        const project = this.ensureOnlyProjectOpen(planned.config, false);
        if (!project) continue;
        const buildPartialAlready =
          state.scriptFiles.unanalysed + state.stringCode > 0 ||
          plan.leftOut > 0 ||
          state.parseFailures > 0;
        const projSpans: FullSpan[] = [];
        let activeItem: {
          path: string;
          canon: string;
          start: FileCursor;
          entry: FileEntrySoundness;
          hasRiskConsumers: boolean;
        } | null = null;

        const finishActive = (): void => {
          if (!activeItem) return;
          const end = takeCursor(state);
          projSpans.push({
            ...activeItem,
            end,
            globalStringCodeDelta: state.globalStringCode.slice(
              activeItem.start.globalStringCode,
              end.globalStringCode,
            ),
          });
          activeItem = null;
        };

        function* streamProjectWorks(): Generator<{
          work: FileWork;
          checker: AnyNode;
          program?: AnyNode;
        }> {
          let count = 0;
          for (const path of planned.files) {
            if (!seen1.has(path) || seen2.has(path)) continue;
            finishActive();
            const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
            if (!sf) continue;
            seen2.add(path);
            const canon = canonByPath.get(path) ?? String((sf as AnyNode).path);
            const start = takeCursor(state);
            const entry: FileEntrySoundness = {
              buildPartialAlready,
              hasStringCode: start.stringCode > 0,
              hasGlobalHazard: start.computedAny > 0 && start.globalStringCode > 0,
              opaqueMask: opaqueSitesMask(start.opaqueSites),
            };
            recordCompilerModuleDeps(state, path, sf, project.checker);
            const work = collectWork(state, path, sf);
            const hasRiskConsumers =
              work.overloadedImplNodes.length > 0 ||
              work.heritageCheckPairs.length > 0 ||
              work.classDeclNodes.length > 0;
            activeItem = { path, canon, start, entry, hasRiskConsumers };
            yield { work, checker: project.checker, program: project.program };
            if ((++count & 15) === 0) api.clearSourceFileCache?.();
          }
          finishActive();
        }
        resolveProjectWorks(state, streamProjectWorks(), buildPartialAlready);
        api.clearSourceFileCache?.();
        (globalThis as { gc?: () => void }).gc?.();

        for (const span of projSpans) {
          const ex = extrasByPath.get(span.path);
          capturedRecords.set(
            span.path,
            extractPerFileRecord(
              state,
              span.path,
              span.canon,
              declsByPath.get(span.path) ?? [],
              declKeyById,
              span.start,
              span.end,
              span.entry,
              ex?.fileFlags ?? captureRepoFlags(state),
              ex?.hasRiskDescriptors ?? false,
              ex?.riskDescriptorFingerprint ?? '',
              span.hasRiskConsumers,
              headerMetaByPath.get(span.path) ?? emptyHeaderMeta(),
              ex?.headerAliasIds ?? [],
              span.globalStringCodeDelta,
            ),
          );
        }
      }
      state.lap('resolve');
    }

    const facts = finalizePreciseFacts(state);
    this.commitCacheState(nextPlanKey, nextHashes, capturedRecords, orderedAnalysed, state);

    const totalAnalysed = orderedAnalysed.length;
    return {
      facts,
      stats: {
        incremental: false,
        programReused,
        ...(checkpointHydrated ? { checkpointHydrated: true } : {}),
        totalProjects: plan.projects.length,
        touchedProjects: plan.projects.length,
        reusedProjects: 0,
        totalFiles: totalAnalysed,
        changedFiles: totalAnalysed,
        invalidatedFiles: totalAnalysed,
        reusedFiles: 0,
        fallbackReason,
        ms: Math.round(performance.now() - started),
      },
    };
  }

  private rebuildDepsIn(records: ReadonlyMap<string, PerFileFacts>): void {
    const depsIn = new Map<string, Set<string>>();
    for (const [fromPath, rec] of records) {
      for (const toPath of rec.depsOut) {
        let rev = depsIn.get(toPath);
        if (!rev) {
          rev = new Set();
          depsIn.set(toPath, rev);
        }
        rev.add(fromPath);
      }
      for (const toPath of rec.reexports) {
        let rev = depsIn.get(toPath);
        if (!rev) {
          rev = new Set();
          depsIn.set(toPath, rev);
        }
        rev.add(fromPath);
      }
    }
    this.prevDepsIn = depsIn;
  }

  private commitCacheState(
    planKey: string,
    hashes: Map<string, string>,
    records: Map<string, PerFileFacts>,
    orderedFiles: readonly string[],
    state: ExtractState,
  ): void {
    this.prevPlanKey = planKey;
    this.prevHashes = hashes;
    this.prevFileRecords = records;
    this.prevOrderedFiles = [...orderedFiles];
    this.prevFlags = captureRepoFlags(state);
    this.prevProjectMeta = buildProjectMeta(state.plan, records);
    this.rebuildDepsIn(records);

    // Messy monorepos with `complete: false` (e.g. untouched script files, `computedAny > 0`,
    // `globalStringCode.length > 0`, `stringCode > 0`, or project-level opaque sites) remain
    // incremental-safe because per-file soundness deltas and canonical entry states are tracked
    // and verified across every untouched file.
    this.prevSafeForIncremental =
      records.size > 0 &&
      state.plan.projects.length >= 1 &&
      state.plan.leftOut === 0 &&
      state.parseFailures === 0 &&
      state.scriptFiles.analysed.length === 0 &&
      !state.partial &&
      state.snapshotNodeModulePaths.length === 0 &&
      state.ambientModuleSpecs.size === 0 &&
      state.repoMergedInterfaceNames.size === 0 &&
      state.repoMergedFunctionNames.size === 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.curSnap?.dispose?.();
    } catch {
      // Ignore already disposed snapshot.
    }
    this.curSnap = null;
    try {
      this.api?.close();
    } catch {
      // Ignore already closed API.
    }
    this.api = null;
    this.mvfs = null;
    this.openConfigs = [];
    this.prevFileRecords.clear();
    this.prevProjectMeta = [];
    this.prevDepsIn.clear();
    this.prevHashes.clear();
    this.prevOrderedFiles = [];
  }
}
