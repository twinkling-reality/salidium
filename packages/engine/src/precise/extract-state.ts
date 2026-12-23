/**
 * Shared extraction pass state and snapshot-level module resolution helpers.
 */
import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SyntaxKind as SK } from 'typescript/unstable/ast';
import { DECLARATION_FILE, NON_CODE, oneLine, PROBE_EXTS, unwrap } from './extract-ast.ts';
import {
  declaredPackages,
  type planProjects,
  SOURCE,
  scriptBearingFiles,
  workspacePaths,
} from './projects.ts';
import { type VirtualFs, VROOT } from './vfs.ts';

export type ProjectPlan = ReturnType<typeof planProjects>;
export type ScriptFiles = ReturnType<typeof scriptBearingFiles>;

import type {
  AnyNode,
  ExtractOptions,
  HashedReader,
  PreciseCall,
  PreciseDecl,
  PreciseNameUse,
  PreciseTypeOpen,
  PreciseValueRef,
  RepoClassDescriptor,
  RepoRiskObjLitDescriptor,
} from './extract-types.ts';

export interface ExtractState {
  readonly snapshot: HashedReader;
  readonly options: ExtractOptions;
  readonly plan: ProjectPlan;
  readonly vfs: VirtualFs;
  readonly scriptFiles: ScriptFiles;
  readonly timings: Record<string, number>;
  lap(name: string): void;

  // Core fact accumulators
  readonly decls: PreciseDecl[];
  readonly calls: PreciseCall[];
  readonly valueRefs: PreciseValueRef[];
  readonly nameUses: PreciseNameUse[];
  readonly memberReads: PreciseNameUse[];
  readonly aliasNames: { target: number; name: string }[];
  readonly seenAliases: Set<string>;
  readonly scriptOpenedTargets: Set<number>;
  readonly moduleEscapes: { path: string; line: number; file: string }[];
  readonly typeOpens: PreciseTypeOpen[];
  readonly decorated: Set<number>;
  readonly bases: Map<number, Set<number>>;
  readonly externalBases: Set<number>;
  readonly analysed: { path: string; sha256: string }[];
  readonly shaOf: Map<string, string>;
  readonly manifestPaths: Set<string>;
  readonly maxDecls: number;
  readonly maxSites: number;
  readonly maxTypes: number;

  // Mutable pass scalars
  partial: boolean;
  computedAny: number;
  contexts: number;
  typeErrors: number;
  stringCode: number;
  parseFailures: number;
  siteCount: number;
  typeBudget: number;
  contextBudget: number;
  repoHasStarOrNsImport: boolean;
  hasComputedExplicitThisAccessor: boolean;
  repoHasExplicitThisCallable: boolean;
  repoDeclaresCustomCallApplyBind: boolean;
  repoHasConstrainedTypeParams: boolean;
  repoHasSetAccessor: boolean;
  repoHasGenericSetAccessor: boolean;
  snapshotHasConstrainedDefaultDts: boolean;
  projectCovariantMutableOpaqueSite: { path: string; line: number } | null;
  projectOpaqueSlotCallableOrBridgeSite: { path: string; line: number } | null;
  projectDroppedWidthCapSite: { path: string; line: number } | null;
  projectReexposedWidthCapSite: { path: string; line: number } | null;

  // Cross-pass index tables
  readonly globalStringCode: { path: string; line: number }[];
  readonly declByKey: Map<string, number>;
  readonly fileByCanon: Map<string, string>;
  readonly callableNames: Set<string>;
  readonly aliases: Map<string, string>;
  readonly moduleNames: Set<string>;
  readonly namespaceExports: Set<string>;
  readonly importSpecs: { file: string; imported: string; local: string }[];
  readonly unresolvedImports: { path: string; line: number; spec: string }[];
  readonly scriptNames: Set<string>;
  readonly scriptNameOrigin: Map<string, string>;
  readonly scriptEscapes: { path: string; line: number; file: string }[];
  readonly scriptComputedPaths: string[];
  readonly scriptWholeSet: Set<string>;
  readonly scriptReachedExports: Map<string, Set<string>>;
  readonly headerStarReexports: Map<string, string[]>;
  readonly headerNsExports: Map<string, { exported: string; targets: string[] }[]>;
  readonly headerNamedReexports: Map<
    string,
    { exported: string; imported: string; targets: string[] }[]
  >;
  readonly ignoredConfig: string[];
  readonly reexports: Map<string, Set<string>>;
  readonly escapes: { path: string; line: number; file: string }[];
  /** Per-file resolved outgoing module dependencies (for incremental invalidation). */
  readonly fileDepsOut: Map<string, Set<string>>;
  /** Per-file indicator for whether a file has ES module syntax (for incremental soundness). */
  readonly fileHasModuleSyntax: Map<string, boolean>;
  /** Per-file indicator for whether a file declares ambient/global augmentations. */
  readonly fileHasAmbientDecl: Map<string, boolean>;
  /** Per-file declared symbol/member names (for structural invalidation). */
  readonly fileDeclaredNames: Map<string, Set<string>>;

  // Header/collection static property sets
  readonly nonPredSigKeys: Set<string>;
  readonly tsBodySigDeclKeys: Set<string>;
  readonly potentiallyGenericDeclIds: Set<number>;
  readonly enclosingGenericContainerKeys: Set<string>;
  readonly primOnlySigKeys: Set<string>;
  readonly primOnlyParamsSigKeys: Set<string>;
  readonly nonCallContainerKeys: Set<string>;
  readonly nonCtorContainerKeys: Set<string>;
  readonly nonStdlibNsContainerKeys: Set<string>;
  readonly definitePredDeclKeys: Set<string>;
  readonly predFreeDeclKeys: Set<string>;
  readonly expandoFnCandidateNames: Set<string>;
  /** Optional per-file collector sink for incremental header tracking. */
  expandoSink?: Set<string> | null;
  readonly mutatedContainerVarNames: Set<string>;
  readonly reassignedIdentNames: Set<string>;
  readonly unaliasedConstDeclKeys: Set<string>;
  readonly constUnannotatedVarDeclKeys: Set<string>;
  readonly freshLiteralConstVarDeclKeys: Set<string>;
  readonly globalImportedExportNames: Set<string>;
  readonly readonlyPropDeclKeys: Set<string>;
  readonly explicitThisAccessorNames: Set<string>;
  readonly externalNpmImportDeclSpecs: Map<string, string>;
  readonly unresolvedExternalImportByFileAndLocal: Map<string, string>;
  readonly nonImportDeclaredNamesByFile: Set<string>;
  readonly ambientModuleSpecs: Set<string>;
  readonly repoMergedInterfaceNames: Set<string>;
  readonly repoInterfaceDeclNames: Set<string>;
  readonly repoMergedFunctionNames: Set<string>;
  readonly repoClassDescriptors: RepoClassDescriptor[];
  readonly repoRiskObjLitDescriptors: RepoRiskObjLitDescriptor[];
  readonly declared: Set<string>;
  readonly snapshotNodeModulePaths: string[];

  // Helper methods
  pushAliasName(target: number, name: string): void;
  pushUnresolvedImport(path: string, line: number, spec: string): void;
  possiblyHere(spec: string, from: string): boolean;
  resolveScriptSpec(spec: string, fromPath: string): string[];
  pushChildrenReversed(node: AnyNode, targetStack: AnyNode[]): void;
  pushChildrenWithContainerReversed(
    node: AnyNode,
    inner: number | null,
    targetStack: [AnyNode, number | null][],
  ): void;
  room(): boolean;
  addMutatedRootIdents(rawTarget: AnyNode, recordExpando: boolean, sfCanon: string): void;
  recordFileDep(fromPath: string, toPath: string): void;
}

export function createExtractState(
  snapshot: HashedReader,
  plan: ProjectPlan,
  vfs: VirtualFs,
  options: ExtractOptions,
): ExtractState {
  const timings: Record<string, number> = {};
  let last = performance.now();
  const lap = (name: string): void => {
    const now = performance.now();
    timings[name] = Math.round(now - last);
    last = now;
  };
  const scriptFiles = scriptBearingFiles(snapshot);
  const decls: PreciseDecl[] = [];
  const calls: PreciseCall[] = [];
  const valueRefs: PreciseValueRef[] = [];
  const nameUses: PreciseNameUse[] = [];
  const memberReads: PreciseNameUse[] = [];
  const aliasNames: { target: number; name: string }[] = [];
  const seenAliases = new Set<string>();
  const scriptOpenedTargets = new Set<number>();
  const moduleEscapes: { path: string; line: number; file: string }[] = [];
  const typeOpens: PreciseTypeOpen[] = [];
  const decorated = new Set<number>();
  const bases = new Map<number, Set<number>>();
  const externalBases = new Set<number>();
  const analysed: { path: string; sha256: string }[] = [];
  const shaOf = new Map(snapshot.manifest.files.map((f) => [f.path, f.sha256 ?? '']));
  const manifestPaths = new Set(snapshot.manifest.files.map((f) => f.path));
  const maxDecls = options.maxDecls ?? 2_000_000;
  const maxSites = options.maxSites ?? 4_000_000;
  const maxTypes = options.maxTypes ?? 20_000;
  const globalStringCode: { path: string; line: number }[] = [];
  const declByKey = new Map<string, number>();
  const fileByCanon = new Map<string, string>();
  const callableNames = new Set<string>(['default']);
  const aliases = new Map<string, string>();
  const moduleNames = new Set<string>();
  const namespaceExports = new Set<string>();
  const importSpecs: { file: string; imported: string; local: string }[] = [];
  const workspaceMap = workspacePaths(snapshot);
  const workspaceNames = new Set(
    Object.keys(workspaceMap)
      .filter((k) => !k.endsWith('/*'))
      .concat(
        Object.keys(workspaceMap)
          .filter((k) => k.endsWith('/*'))
          .map((k) => k.slice(0, -2)),
      ),
  );
  const declared = declaredPackages(snapshot);
  const topFolders = new Set(snapshot.manifest.files.map((f) => f.path.split('/')[0] as string));
  const unresolvedImports: { path: string; line: number; spec: string }[] = [];
  const pathMaps: Record<string, string[]>[] = [workspaceMap];
  const baseUrls = new Set<string>();
  for (const p of plan.projects) {
    try {
      const parsed = JSON.parse(p.text) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      };
      if (parsed.compilerOptions?.paths) pathMaps.push(parsed.compilerOptions.paths);
      if (typeof parsed.compilerOptions?.baseUrl === 'string')
        baseUrls.add(parsed.compilerOptions.baseUrl);
    } catch {
      // Planned JSON was generated internally.
    }
  }
  const probeSource = (rawCandidate: string, out: Set<string>): void => {
    const clean = posix.normalize(rawCandidate).replace(/^\.\//, '');
    if (clean === '' || clean === '..' || clean.startsWith('../') || clean.startsWith('/')) return;
    const addIfSource = (p: string): void => {
      if (SOURCE.test(p) && !DECLARATION_FILE.test(p) && manifestPaths.has(p)) out.add(p);
    };
    addIfSource(clean);
    if (/\.(m|c)?jsx?$/.test(clean)) {
      const stem = clean.replace(/\.(m|c)?jsx?$/, '');
      for (const ext of PROBE_EXTS) addIfSource(stem + ext);
    }
    for (const ext of PROBE_EXTS) addIfSource(clean + ext);
    for (const ext of PROBE_EXTS) addIfSource(`${clean}/index${ext}`);
  };
  const resolveScriptSpec = (spec: string, fromPath: string): string[] => {
    const clean = spec.replace(/[?#].*$/, '');
    if (NON_CODE.test(clean) || /^(node|https?|data|npm|jsr|bun):/.test(spec)) return [];
    const matched = new Set<string>();
    if (clean === '.' || clean === '..' || clean.startsWith('./') || clean.startsWith('../')) {
      const rel = posix.normalize(posix.join(posix.dirname(fromPath), clean));
      probeSource(rel === '.' ? 'index' : rel, matched);
      return [...matched];
    }
    if (clean.startsWith('/') && !clean.startsWith('//')) {
      probeSource(clean.slice(1), matched);
      if (matched.size > 0) return [...matched];
    }
    const stripVroot = (t: string): string =>
      t === VROOT ? '' : t.startsWith(`${VROOT}/`) ? t.slice(VROOT.length + 1) : t;
    for (const map of pathMaps) {
      const exact = map[clean];
      if (exact) for (const t of exact) probeSource(stripVroot(t), matched);
      for (const [pat, targets] of Object.entries(map)) {
        const star = pat.indexOf('*');
        if (star < 0) continue;
        const pre = pat.slice(0, star);
        const suf = pat.slice(star + 1);
        if (
          clean.length >= pre.length + suf.length &&
          clean.startsWith(pre) &&
          clean.endsWith(suf)
        ) {
          const mid = clean.slice(pre.length, clean.length - suf.length);
          for (const t of targets) probeSource(stripVroot(t).replace('*', mid), matched);
        }
      }
    }
    for (const base of baseUrls) {
      const b = stripVroot(base);
      probeSource(b === '' ? clean : posix.join(b, clean), matched);
    }
    return [...matched];
  };
  const possiblyHere = (spec: string, from: string): boolean => {
    if (NON_CODE.test(spec.replace(/[?#].*$/, ''))) return false;
    if (spec.startsWith('.')) {
      const clean = spec.replace(/[?#].*$/, '');
      const parts = from.split('/').slice(0, -1);
      for (const part of clean.split('/')) {
        if (part === '..') parts.pop();
        else if (part !== '.' && part !== '') parts.push(part);
      }
      const target = parts.join('/');
      if (
        manifestPaths.has(target) &&
        !/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(target) &&
        !scriptFiles.paths.has(target)
      )
        return false;
      return true;
    }
    if (
      spec.startsWith('/') ||
      spec.startsWith('@/') ||
      spec.startsWith('~') ||
      spec.startsWith('#') ||
      spec.startsWith('$')
    )
      return true;
    if (/^(node|https?|data|npm|jsr|bun):/.test(spec)) return false;
    const parts = spec.split('/');
    const pkg = spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] as string);
    if (workspaceNames.has(pkg) || (parts.length > 1 && topFolders.has(parts[0] as string)))
      return true;
    return !(declared.has(pkg) || declared.has(spec));
  };

  const childBuf: AnyNode[] = [];
  const pushChildrenReversed = (node: AnyNode, targetStack: AnyNode[]): void => {
    childBuf.length = 0;
    node.forEachChild((child: AnyNode) => {
      childBuf.push(child);
    });
    for (let i = childBuf.length - 1; i >= 0; i--) targetStack.push(childBuf[i]!);
    childBuf.length = 0;
  };
  const pushChildrenWithContainerReversed = (
    node: AnyNode,
    inner: number | null,
    targetStack: [AnyNode, number | null][],
  ): void => {
    childBuf.length = 0;
    node.forEachChild((child: AnyNode) => {
      childBuf.push(child);
    });
    for (let i = childBuf.length - 1; i >= 0; i--) targetStack.push([childBuf[i]!, inner]);
    childBuf.length = 0;
  };

  const expandoFnCandidateNames = new Set<string>();
  const mutatedContainerVarNames = new Set<string>();
  const addMutatedRootIdents = (
    rawTarget: AnyNode,
    recordExpando: boolean,
    sfCanon: string,
  ): void => {
    let recv = unwrap(rawTarget);
    if (!recv) return;
    while (recv?.kind === SK.BinaryExpression && recv.operatorToken?.kind === SK.CommaToken) {
      recv = unwrap(recv.right);
    }
    if (recv?.kind === SK.ConditionalExpression) {
      addMutatedRootIdents(recv.whenTrue, recordExpando, sfCanon);
      addMutatedRootIdents(recv.whenFalse, recordExpando, sfCanon);
      return;
    }
    if (recordExpando) {
      if (recv?.kind === SK.Identifier) {
        const name = recv.text as string;
        expandoFnCandidateNames.add(name);
        state.expandoSink?.add(name);
      } else if (recv?.kind === SK.PropertyAccessExpression && recv.name?.kind === SK.Identifier) {
        const name = recv.name.text as string;
        expandoFnCandidateNames.add(name);
        state.expandoSink?.add(name);
      }
    }
    let rootRecv = recv;
    while (
      rootRecv?.kind === SK.PropertyAccessExpression ||
      rootRecv?.kind === SK.ElementAccessExpression
    ) {
      rootRecv = unwrap(rootRecv.expression);
    }
    while (
      rootRecv?.kind === SK.BinaryExpression &&
      rootRecv.operatorToken?.kind === SK.CommaToken
    ) {
      rootRecv = unwrap(rootRecv.right);
    }
    if (rootRecv?.kind === SK.ConditionalExpression) {
      addMutatedRootIdents(rootRecv.whenTrue, false, sfCanon);
      addMutatedRootIdents(rootRecv.whenFalse, false, sfCanon);
      return;
    }
    if (rootRecv?.kind === SK.Identifier) {
      mutatedContainerVarNames.add(`${sfCanon}\u0000${rootRecv.text as string}`);
    }
  };

  const fileDepsOut = new Map<string, Set<string>>();
  const recordFileDep = (fromPath: string, toPath: string): void => {
    if (fromPath === toPath) return;
    let set = fileDepsOut.get(fromPath);
    if (!set) {
      set = new Set();
      fileDepsOut.set(fromPath, set);
    }
    set.add(toPath);
  };

  const snapshotNodeModulePaths = snapshot.manifest.files
    .map((f) => f.path)
    .filter((p) => p.startsWith('node_modules/') || p.includes('/node_modules/'));

  const state: ExtractState = {
    snapshot,
    options,
    plan,
    vfs,
    scriptFiles,
    timings,
    lap,
    decls,
    calls,
    valueRefs,
    nameUses,
    memberReads,
    aliasNames,
    seenAliases,
    scriptOpenedTargets,
    moduleEscapes,
    typeOpens,
    decorated,
    bases,
    externalBases,
    analysed,
    shaOf,
    manifestPaths,
    maxDecls,
    maxSites,
    maxTypes,
    partial: false,
    computedAny: 0,
    contexts: 0,
    typeErrors: 0,
    stringCode: 0,
    parseFailures: 0,
    siteCount: 0,
    typeBudget: maxTypes,
    contextBudget: maxTypes * 10,
    repoHasStarOrNsImport: false,
    hasComputedExplicitThisAccessor: false,
    repoHasExplicitThisCallable: false,
    repoDeclaresCustomCallApplyBind: false,
    repoHasConstrainedTypeParams: false,
    repoHasSetAccessor: false,
    repoHasGenericSetAccessor: false,
    snapshotHasConstrainedDefaultDts: false,
    projectCovariantMutableOpaqueSite: null,
    projectOpaqueSlotCallableOrBridgeSite: null,
    projectDroppedWidthCapSite: null,
    projectReexposedWidthCapSite: null,
    globalStringCode,
    declByKey,
    fileByCanon,
    callableNames,
    aliases,
    moduleNames,
    namespaceExports,
    importSpecs,
    unresolvedImports,
    scriptNames: new Set<string>(),
    scriptNameOrigin: new Map<string, string>(),
    scriptEscapes: [],
    scriptComputedPaths: [],
    scriptWholeSet: new Set<string>(),
    scriptReachedExports: new Map<string, Set<string>>(),
    headerStarReexports: new Map<string, string[]>(),
    headerNsExports: new Map<string, { exported: string; targets: string[] }[]>(),
    headerNamedReexports: new Map<
      string,
      { exported: string; imported: string; targets: string[] }[]
    >(),
    ignoredConfig: plan.projects
      .flatMap((p) => p.ignored.map((i) => `${p.from}: ${i}`))
      .slice(0, 50),
    reexports: new Map<string, Set<string>>(),
    escapes: [],
    fileDepsOut,
    fileHasModuleSyntax: new Map<string, boolean>(),
    fileHasAmbientDecl: new Map<string, boolean>(),
    fileDeclaredNames: new Map<string, Set<string>>(),
    nonPredSigKeys: new Set<string>(),
    tsBodySigDeclKeys: new Set<string>(),
    potentiallyGenericDeclIds: new Set<number>(),
    enclosingGenericContainerKeys: new Set<string>(),
    primOnlySigKeys: new Set<string>(),
    primOnlyParamsSigKeys: new Set<string>(),
    nonCallContainerKeys: new Set<string>(),
    nonCtorContainerKeys: new Set<string>(),
    nonStdlibNsContainerKeys: new Set<string>(),
    definitePredDeclKeys: new Set<string>(),
    predFreeDeclKeys: new Set<string>(),
    expandoFnCandidateNames,
    mutatedContainerVarNames,
    reassignedIdentNames: new Set<string>(),
    unaliasedConstDeclKeys: new Set<string>(),
    constUnannotatedVarDeclKeys: new Set<string>(),
    freshLiteralConstVarDeclKeys: new Set<string>(),
    globalImportedExportNames: new Set<string>(),
    readonlyPropDeclKeys: new Set<string>(),
    explicitThisAccessorNames: new Set<string>(),
    externalNpmImportDeclSpecs: new Map<string, string>(),
    unresolvedExternalImportByFileAndLocal: new Map<string, string>(),
    nonImportDeclaredNamesByFile: new Set<string>(),
    ambientModuleSpecs: new Set<string>(),
    repoMergedInterfaceNames: new Set<string>(),
    repoInterfaceDeclNames: new Set<string>(),
    repoMergedFunctionNames: new Set<string>(),
    repoClassDescriptors: [],
    repoRiskObjLitDescriptors: [],
    declared,
    snapshotNodeModulePaths,
    pushAliasName(target: number, name: string): void {
      const key = `${target}\u0000${name}`;
      if (seenAliases.has(key)) return;
      seenAliases.add(key);
      aliasNames.push({ target, name });
    },
    pushUnresolvedImport(path: string, line: number, spec: string): void {
      if (unresolvedImports.length < 1_000)
        unresolvedImports.push({ path, line, spec: oneLine(spec) });
      else state.partial = true;
    },
    possiblyHere,
    resolveScriptSpec,
    pushChildrenReversed,
    pushChildrenWithContainerReversed,
    room(): boolean {
      if (state.siteCount >= maxSites) {
        state.partial = true;
        return false;
      }
      state.siteCount++;
      return true;
    },
    addMutatedRootIdents,
    recordFileDep,
  };

  // Initialize script-bearing file metadata
  for (const sf of scriptFiles.analysed) {
    for (const rawName of sf.names) {
      const n = oneLine(rawName);
      if (n !== 'default') {
        state.scriptNames.add(n);
        if (!state.scriptNameOrigin.has(n)) state.scriptNameOrigin.set(n, sf.path);
      }
    }
    if (sf.computed) {
      state.computedAny++;
      nameUses.push({ path: sf.path, line: 1, name: 'default' });
      state.scriptComputedPaths.push(sf.path);
    }
    for (const spec of sf.namedSpecs) {
      const matched = resolveScriptSpec(spec, sf.path);
      if (matched.length === 0 && possiblyHere(spec, sf.path))
        state.pushUnresolvedImport(sf.path, 1, spec);
    }
    for (const spec of sf.wholeSpecs) {
      const matched = resolveScriptSpec(spec, sf.path);
      if (matched.length > 0) {
        for (const file of matched) state.scriptEscapes.push({ path: sf.path, line: 1, file });
      } else if (possiblyHere(spec, sf.path)) {
        nameUses.push({ path: sf.path, line: 1, name: 'default' });
        state.pushUnresolvedImport(sf.path, 1, spec);
      }
    }
  }
  for (const e of state.scriptEscapes) {
    state.scriptWholeSet.add(e.file);
    state.escapes.push(e);
  }

  // Scan snapshot node_modules & ambient .d.ts files for repo-level risk flags
  if (snapshotNodeModulePaths.length > 0) {
    state.repoHasExplicitThisCallable = true;
    state.repoDeclaresCustomCallApplyBind = true;
    state.repoHasConstrainedTypeParams = true;
  }
  for (const mf of snapshot.manifest.files) {
    if (!DECLARATION_FILE.test(mf.path)) continue;
    const raw = snapshot.read(mf.path)?.text;
    if (raw === undefined) continue;
    if (/\bthis\b|\\u00|\\u\{/i.test(raw)) {
      state.repoHasExplicitThisCallable = true;
      state.hasComputedExplicitThisAccessor = true;
    }
    if (/\b(?:call|apply|bind)\b|\\u00|\\u\{|\[|`|declare\s+module/.test(raw)) {
      state.repoDeclaresCustomCallApplyBind = true;
    }
    if (/\bextends\b|\\u00|\\u\{/.test(raw)) {
      state.repoHasConstrainedTypeParams = true;
    }
    if (/\bextends\b[^;{}]*=/.test(raw)) {
      state.snapshotHasConstrainedDefaultDts = true;
    }
    if (
      /\bset\s+(?:(?:[A-Za-z_$\\][A-Za-z0-9_$\\]*|\\u00[0-9a-fA-F]{2}|\\u\{[0-9a-fA-F]+\})\s*\(|['"`][^'"`\r\n]*['"`]\s*\(|\[[^\]\r\n]*\]\s*\()/.test(
        raw,
      )
    ) {
      state.repoHasSetAccessor = true;
      if (raw.includes('<')) state.repoHasGenericSetAccessor = true;
    }
    for (const m of raw.matchAll(/\bdeclare\s+module\s+['"]([^'"\r\n]+)['"]/g)) {
      if (m[1]) state.ambientModuleSpecs.add(m[1]);
    }
    if (!/\b(?:import|export)\b/.test(raw) || /\bdeclare\s+(?:module|global)\b/.test(raw)) {
      for (const m of raw.matchAll(/\binterface\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
        if (m[1]) state.repoMergedInterfaceNames.add(m[1]);
      }
      for (const m of raw.matchAll(/\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
        if (m[1]) state.repoMergedFunctionNames.add(m[1]);
      }
    }
  }

  return state;
}
