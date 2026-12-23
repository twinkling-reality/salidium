/**
 * Bounded parallel cold-extraction worker for multi-project TypeScript 7 repositories.
 *
 * Keeps a single TS7 `API` process open for its assigned tsconfig projects so each project is
 * parsed and bound once across Stage 1 (`walkHeader`) and Stage 2/3 (`collectWork` +
 * `resolveProjectWorks`). Communicates via JSON lines on stdin/stdout and exchanges large
 * structured payloads through private 0600 files inside the coordinator's 0700 work folder.
 */
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import type { SourceFile } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import { openSnapshot } from '../repo/snapshot.ts';
import { collectWork } from './extract-collect.ts';
import { walkHeader } from './extract-header.ts';
import { resolveProjectWorks } from './extract-resolve-work.ts';
import { createExtractState, type ExtractState } from './extract-state.ts';
import type {
  AnyNode,
  FileWork,
  PreciseCall,
  PreciseDecl,
  PreciseNameUse,
  PreciseTypeOpen,
  PreciseValueRef,
  RepoClassDescriptor,
  RepoRiskObjLitDescriptor,
} from './extract-types.ts';
import { planProjects } from './projects.ts';
import { snapshotFs, type VfsStats, VROOT } from './vfs.ts';

function bundledLibDir(): string | null {
  try {
    const pkg = realpathSync(fileURLToPath(import.meta.resolve('typescript/package.json')));
    const dir = join(
      dirname(dirname(pkg)),
      '@typescript',
      `typescript-${process.platform}-${process.arch}`,
      'lib',
    );
    return existsSync(join(dir, 'lib.d.ts')) ? realpathSync(dir) : null;
  } catch {
    return null;
  }
}

export interface SerializedClassDescriptor extends Omit<RepoClassDescriptor, 'memberNames'> {
  memberNames: string[];
}

export interface SerializedRiskObjLitDescriptor
  extends Omit<RepoRiskObjLitDescriptor, 'memberNames'> {
  memberNames: string[];
}

export interface Stage1ProjectOutput {
  projectIndex: number;
  analysed: { path: string; sha256: string }[];
  parseFailures: number;
  fileByCanon: [string, string][];
  decls: PreciseDecl[];
  declKeyPairs: [string, number][];
  aliasNames: { target: number; name: string }[];
  decorated: number[];
  externalBases: number[];
  potentiallyGenericDeclIds: number[];
  scriptOpenedTargets: number[];
  partial: boolean;
  flags: {
    repoHasStarOrNsImport: boolean;
    hasComputedExplicitThisAccessor: boolean;
    repoHasExplicitThisCallable: boolean;
    repoDeclaresCustomCallApplyBind: boolean;
    repoHasConstrainedTypeParams: boolean;
    repoHasSetAccessor: boolean;
    repoHasGenericSetAccessor: boolean;
    snapshotHasConstrainedDefaultDts: boolean;
  };
  callableNames: string[];
  aliases: [string, string][];
  moduleNames: string[];
  namespaceExports: string[];
  importSpecs: { file: string; imported: string; local: string }[];
  unresolvedImports: { path: string; line: number; spec: string }[];
  headerStarReexports: [string, string[]][];
  headerNsExports: [string, { exported: string; targets: string[] }[]][];
  headerNamedReexports: [string, { exported: string; imported: string; targets: string[] }[]][];
  reexports: [string, string[]][];
  escapes: { path: string; line: number; file: string }[];
  fileDepsOut: [string, string[]][];
  fileHasModuleSyntax: [string, boolean][];
  fileHasAmbientDecl: [string, boolean][];
  fileDeclaredNames: [string, string[]][];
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
  expandoFnCandidateNames: string[];
  mutatedContainerVarNames: string[];
  reassignedIdentNames: string[];
  unaliasedConstDeclKeys: string[];
  constUnannotatedVarDeclKeys: string[];
  freshLiteralConstVarDeclKeys: string[];
  globalImportedExportNames: string[];
  readonlyPropDeclKeys: string[];
  explicitThisAccessorNames: string[];
  externalNpmImportDeclSpecs: [string, string][];
  unresolvedExternalImportByFileAndLocal: [string, string][];
  nonImportDeclaredNamesByFile: string[];
  ambientModuleSpecs: string[];
  repoMergedInterfaceNames: string[];
  repoInterfaceDeclNames: string[];
  repoMergedFunctionNames: string[];
  repoClassDescriptors: SerializedClassDescriptor[];
  repoRiskObjLitDescriptors: SerializedRiskObjLitDescriptor[];
}

export interface MergedStage1Payload {
  analysed: { path: string; sha256: string }[];
  parseFailures: number;
  fileByCanon: [string, string][];
  decls: PreciseDecl[];
  declKeyPairs: [string, number][];
  aliasNames: { target: number; name: string }[];
  decorated: number[];
  externalBases: number[];
  potentiallyGenericDeclIds: number[];
  scriptOpenedTargets: number[];
  flags: Stage1ProjectOutput['flags'];
  callableNames: string[];
  aliases: [string, string][];
  moduleNames: string[];
  namespaceExports: string[];
  importSpecs: { file: string; imported: string; local: string }[];
  unresolvedImports: { path: string; line: number; spec: string }[];
  headerStarReexports: [string, string[]][];
  headerNsExports: [string, { exported: string; targets: string[] }[]][];
  headerNamedReexports: [string, { exported: string; imported: string; targets: string[] }[]][];
  reexports: [string, string[]][];
  escapes: { path: string; line: number; file: string }[];
  scriptWholeSet: string[];
  scriptReachedExports: [string, string[]][];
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
  expandoFnCandidateNames: string[];
  mutatedContainerVarNames: string[];
  reassignedIdentNames: string[];
  unaliasedConstDeclKeys: string[];
  constUnannotatedVarDeclKeys: string[];
  freshLiteralConstVarDeclKeys: string[];
  globalImportedExportNames: string[];
  readonlyPropDeclKeys: string[];
  explicitThisAccessorNames: string[];
  externalNpmImportDeclSpecs: [string, string][];
  unresolvedExternalImportByFileAndLocal: [string, string][];
  nonImportDeclaredNamesByFile: string[];
  ambientModuleSpecs: string[];
  repoMergedInterfaceNames: string[];
  repoInterfaceDeclNames: string[];
  repoMergedFunctionNames: string[];
  repoClassDescriptors: SerializedClassDescriptor[];
  repoRiskObjLitDescriptors: SerializedRiskObjLitDescriptor[];
}

export interface Stage3Seed {
  stringCode: number;
  computedAny: number;
  globalStringCode: { path: string; line: number }[];
  projectCovariantMutableOpaqueSite: { path: string; line: number } | null;
  projectOpaqueSlotCallableOrBridgeSite: { path: string; line: number } | null;
  projectDroppedWidthCapSite: { path: string; line: number } | null;
  projectReexposedWidthCapSite: { path: string; line: number } | null;
  typeBudget: number;
  contextBudget: number;
  siteCount: number;
}

export interface Stage23EntryState {
  buildPartialAlready: boolean;
  hasStringCode: boolean;
  hasGlobalHazard: boolean;
  opaqueMask: number;
}

export interface Stage23ProjectOutput {
  projectIndex: number;
  usedEntry: Stage23EntryState;
  partial: boolean;
  stringCodeDelta: number;
  computedAnyDelta: number;
  contextsDelta: number;
  typeErrorsDelta: number;
  typeBudgetUsed: number;
  contextBudgetUsed: number;
  siteCountDelta: number;
  globalStringCodeDelta: { path: string; line: number }[];
  projectCovariantMutableOpaqueSite: { path: string; line: number } | null;
  projectOpaqueSlotCallableOrBridgeSite: { path: string; line: number } | null;
  projectDroppedWidthCapSite: { path: string; line: number } | null;
  projectReexposedWidthCapSite: { path: string; line: number } | null;
  calls: PreciseCall[];
  valueRefs: PreciseValueRef[];
  nameUses: PreciseNameUse[];
  memberReads: PreciseNameUse[];
  aliasNames: { target: number; name: string }[];
  scriptOpenedTargets: number[];
  moduleEscapes: { path: string; line: number; file: string }[];
  typeOpens: PreciseTypeOpen[];
  decorated: number[];
  bases: [number, number[]][];
  externalBases: number[];
  unresolvedImports: { path: string; line: number; spec: string }[];
  reexports: [string, string[]][];
  escapes: { path: string; line: number; file: string }[];
}

export interface Stage1FilePayload {
  projects: Stage1ProjectOutput[];
  vfs: VfsStats;
}

export interface Stage23FilePayload {
  projects: Stage23ProjectOutput[];
  vfs: VfsStats;
}

type WorkerRequest =
  | {
      op: 'stage1';
      id: number;
      projects: { index: number; files: string[] }[];
      outFile: string;
    }
  | {
      op: 'stage23';
      id: number;
      projects: { index: number; files: string[]; seed?: Stage3Seed; emitPrefixHint?: boolean }[];
      headerFile: string;
      outFile: string;
    }
  | { op: 'release-project'; id: number }
  | { op: 'close'; id: number };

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

function hydrateMergedStage1(state: ExtractState, merged: MergedStage1Payload): void {
  state.parseFailures = merged.parseFailures;
  for (const a of merged.analysed) state.analysed.push(a);
  for (const [k, v] of merged.fileByCanon) state.fileByCanon.set(k, v);
  for (const d of merged.decls) state.decls.push({ ...d });
  for (const [k, id] of merged.declKeyPairs) state.declByKey.set(k, id);
  for (const a of merged.aliasNames) state.pushAliasName(a.target, a.name);
  for (const id of merged.decorated) state.decorated.add(id);
  for (const id of merged.externalBases) state.externalBases.add(id);
  for (const id of merged.potentiallyGenericDeclIds) state.potentiallyGenericDeclIds.add(id);
  for (const id of merged.scriptOpenedTargets) state.scriptOpenedTargets.add(id);

  state.repoHasStarOrNsImport ||= merged.flags.repoHasStarOrNsImport;
  state.hasComputedExplicitThisAccessor ||= merged.flags.hasComputedExplicitThisAccessor;
  state.repoHasExplicitThisCallable ||= merged.flags.repoHasExplicitThisCallable;
  state.repoDeclaresCustomCallApplyBind ||= merged.flags.repoDeclaresCustomCallApplyBind;
  state.repoHasConstrainedTypeParams ||= merged.flags.repoHasConstrainedTypeParams;
  state.repoHasSetAccessor ||= merged.flags.repoHasSetAccessor;
  state.repoHasGenericSetAccessor ||= merged.flags.repoHasGenericSetAccessor;
  state.snapshotHasConstrainedDefaultDts ||= merged.flags.snapshotHasConstrainedDefaultDts;

  for (const v of merged.callableNames) state.callableNames.add(v);
  for (const [k, v] of merged.aliases) state.aliases.set(k, v);
  for (const v of merged.moduleNames) state.moduleNames.add(v);
  for (const v of merged.namespaceExports) state.namespaceExports.add(v);
  for (const v of merged.importSpecs) state.importSpecs.push(v);
  // Replace initial unresolvedImports / escapes with canonical post-Stage-1 arrays so lengths match cleanly.
  state.unresolvedImports.length = 0;
  for (const u of merged.unresolvedImports) state.pushUnresolvedImport(u.path, u.line, u.spec);
  for (const [k, v] of merged.headerStarReexports) state.headerStarReexports.set(k, [...v]);
  for (const [k, v] of merged.headerNsExports)
    state.headerNsExports.set(
      k,
      v.map((x) => ({ exported: x.exported, targets: [...x.targets] })),
    );
  for (const [k, v] of merged.headerNamedReexports) {
    state.headerNamedReexports.set(
      k,
      v.map((x) => ({ exported: x.exported, imported: x.imported, targets: [...x.targets] })),
    );
  }
  for (const [k, v] of merged.reexports) state.reexports.set(k, new Set(v));
  state.escapes.length = 0;
  for (const e of merged.escapes) state.escapes.push(e);
  state.scriptWholeSet.clear();
  for (const f of merged.scriptWholeSet) state.scriptWholeSet.add(f);
  state.scriptReachedExports.clear();
  for (const [k, v] of merged.scriptReachedExports) state.scriptReachedExports.set(k, new Set(v));

  for (const v of merged.nonPredSigKeys) state.nonPredSigKeys.add(v);
  for (const v of merged.tsBodySigDeclKeys) state.tsBodySigDeclKeys.add(v);
  for (const v of merged.enclosingGenericContainerKeys) state.enclosingGenericContainerKeys.add(v);
  for (const v of merged.primOnlySigKeys) state.primOnlySigKeys.add(v);
  for (const v of merged.primOnlyParamsSigKeys) state.primOnlyParamsSigKeys.add(v);
  for (const v of merged.nonCallContainerKeys) state.nonCallContainerKeys.add(v);
  for (const v of merged.nonCtorContainerKeys) state.nonCtorContainerKeys.add(v);
  for (const v of merged.nonStdlibNsContainerKeys) state.nonStdlibNsContainerKeys.add(v);
  for (const v of merged.definitePredDeclKeys) state.definitePredDeclKeys.add(v);
  for (const v of merged.predFreeDeclKeys) state.predFreeDeclKeys.add(v);
  for (const v of merged.expandoFnCandidateNames) state.expandoFnCandidateNames.add(v);
  for (const v of merged.mutatedContainerVarNames) state.mutatedContainerVarNames.add(v);
  for (const v of merged.reassignedIdentNames) state.reassignedIdentNames.add(v);
  for (const v of merged.unaliasedConstDeclKeys) state.unaliasedConstDeclKeys.add(v);
  for (const v of merged.constUnannotatedVarDeclKeys) state.constUnannotatedVarDeclKeys.add(v);
  for (const v of merged.freshLiteralConstVarDeclKeys) state.freshLiteralConstVarDeclKeys.add(v);
  for (const v of merged.globalImportedExportNames) state.globalImportedExportNames.add(v);
  for (const v of merged.readonlyPropDeclKeys) state.readonlyPropDeclKeys.add(v);
  for (const v of merged.explicitThisAccessorNames) state.explicitThisAccessorNames.add(v);
  for (const [k, v] of merged.externalNpmImportDeclSpecs)
    state.externalNpmImportDeclSpecs.set(k, v);
  for (const [k, v] of merged.unresolvedExternalImportByFileAndLocal)
    state.unresolvedExternalImportByFileAndLocal.set(k, v);
  for (const v of merged.nonImportDeclaredNamesByFile) state.nonImportDeclaredNamesByFile.add(v);
  for (const v of merged.ambientModuleSpecs) state.ambientModuleSpecs.add(v);
  for (const v of merged.repoMergedInterfaceNames) state.repoMergedInterfaceNames.add(v);
  for (const v of merged.repoInterfaceDeclNames) state.repoInterfaceDeclNames.add(v);
  for (const v of merged.repoMergedFunctionNames) state.repoMergedFunctionNames.add(v);
  for (const d of merged.repoClassDescriptors) {
    state.repoClassDescriptors.push({ ...d, memberNames: new Set(d.memberNames) });
  }
  for (const d of merged.repoRiskObjLitDescriptors) {
    state.repoRiskObjLitDescriptors.push({ ...d, memberNames: new Set(d.memberNames) });
  }
}

const [snapshotDir, commit, limitsJson] = process.argv.slice(2);
if (!snapshotDir || !commit) {
  process.stderr.write('usage: parallel-worker <snapshotDir> <commit> [limits json]\n');
  process.exit(2);
}

let limits: {
  maxFiles?: number;
  maxDecls?: number;
  maxSites?: number;
  maxReadBytes?: number;
  maxTypes?: number;
  workspacePackages?: boolean;
} = {};
try {
  limits = limitsJson ? (JSON.parse(limitsJson) as typeof limits) : {};
} catch {
  process.exit(2);
}

const snapshot = openSnapshot(snapshotDir);
if (snapshot.commit !== commit) process.exit(3);

const libDir = bundledLibDir();
const plan = planProjects(snapshot, {
  maxFiles: limits.maxFiles,
  workspacePackages: limits.workspacePackages,
});
const extra = new Map(plan.projects.map((p) => [p.config, p.text]));
const vfs = snapshotFs(snapshot, { extra, libDir, maxReadBytes: limits.maxReadBytes });
const extractOptions = {
  commit,
  libDir,
  maxFiles: limits.maxFiles,
  maxDecls: limits.maxDecls,
  maxSites: limits.maxSites,
  maxReadBytes: limits.maxReadBytes,
  maxTypes: limits.maxTypes,
  workspacePackages: limits.workspacePackages,
};

const api = new API({ cwd: VROOT, fs: vfs.fs });
let openCfg: string | null = null;
let curSnap: AnyNode = null;

function ensureProjectOpen(config: string): AnyNode {
  if (openCfg === config && curSnap) {
    return curSnap.getProject(config);
  }
  const nextSnap = api.updateSnapshot({
    openProjects: [config],
    ...(openCfg ? { closeProjects: [openCfg] } : {}),
  });
  curSnap?.dispose?.();
  curSnap = nextSnap;
  openCfg = config;
  return curSnap.getProject(config);
}

function send(
  msg: { id: number; ok: boolean; error?: string } | { event: 'prefix-hint'; seed: Stage3Seed },
): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: WorkerRequest;
  try {
    req = JSON.parse(trimmed) as WorkerRequest;
  } catch {
    send({ id: -1, ok: false, error: 'invalid request json' });
    return;
  }

  if (req.op === 'release-project') {
    try {
      if (openCfg) {
        const endSnap = api.updateSnapshot({ closeProjects: [openCfg] });
        curSnap?.dispose?.();
        endSnap.dispose();
        openCfg = null;
        curSnap = null;
      }
      api.clearSourceFileCache?.();
      (globalThis as { gc?: () => void }).gc?.();
    } catch {
      // Ignore release errors.
    }
    send({ id: req.id, ok: true });
    return;
  }

  if (req.op === 'close') {
    try {
      if (openCfg) {
        const endSnap = api.updateSnapshot({ closeProjects: [openCfg] });
        curSnap?.dispose?.();
        endSnap.dispose();
        openCfg = null;
        curSnap = null;
      }
      api.close();
    } catch {
      // Ignore shutdown errors.
    }
    send({ id: req.id, ok: true });
    process.exit(0);
  }

  try {
    if (req.op === 'stage1') {
      const outputs: Stage1ProjectOutput[] = [];
      for (const spec of req.projects) {
        const planned = plan.projects[spec.index];
        if (!planned) continue;
        const state = createExtractState(snapshot, plan, vfs, extractOptions);
        const initUnresolved = state.unresolvedImports.length;
        const initEscapes = state.escapes.length;
        const project = ensureProjectOpen(planned.config);
        if (!project) {
          state.parseFailures += spec.files.length;
        } else {
          let seenCount = 0;
          for (const path of spec.files) {
            const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
            if (!sf) {
              state.parseFailures++;
              continue;
            }
            seenCount++;
            state.analysed.push({ path, sha256: state.shaOf.get(path) ?? '' });
            state.fileByCanon.set(String((sf as AnyNode).path), path);
            walkHeader(state, path, sf as AnyNode);
            if ((seenCount & 15) === 0) api.clearSourceFileCache?.();
          }
          api.clearSourceFileCache?.();
          (globalThis as { gc?: () => void }).gc?.();
        }
        outputs.push({
          projectIndex: spec.index,
          analysed: state.analysed,
          parseFailures: state.parseFailures,
          fileByCanon: [...state.fileByCanon.entries()],
          decls: state.decls,
          declKeyPairs: [...state.declByKey.entries()],
          aliasNames: state.aliasNames,
          decorated: [...state.decorated],
          externalBases: [...state.externalBases],
          potentiallyGenericDeclIds: [...state.potentiallyGenericDeclIds],
          scriptOpenedTargets: [...state.scriptOpenedTargets],
          partial: state.partial,
          flags: {
            repoHasStarOrNsImport: state.repoHasStarOrNsImport,
            hasComputedExplicitThisAccessor: state.hasComputedExplicitThisAccessor,
            repoHasExplicitThisCallable: state.repoHasExplicitThisCallable,
            repoDeclaresCustomCallApplyBind: state.repoDeclaresCustomCallApplyBind,
            repoHasConstrainedTypeParams: state.repoHasConstrainedTypeParams,
            repoHasSetAccessor: state.repoHasSetAccessor,
            repoHasGenericSetAccessor: state.repoHasGenericSetAccessor,
            snapshotHasConstrainedDefaultDts: state.snapshotHasConstrainedDefaultDts,
          },
          callableNames: [...state.callableNames],
          aliases: [...state.aliases.entries()],
          moduleNames: [...state.moduleNames],
          namespaceExports: [...state.namespaceExports],
          importSpecs: state.importSpecs,
          unresolvedImports: state.unresolvedImports.slice(initUnresolved),
          headerStarReexports: [...state.headerStarReexports.entries()],
          headerNsExports: [...state.headerNsExports.entries()],
          headerNamedReexports: [...state.headerNamedReexports.entries()],
          reexports: [...state.reexports.entries()].map(([k, s]) => [k, [...s]]),
          escapes: state.escapes.slice(initEscapes),
          fileDepsOut: [...state.fileDepsOut.entries()].map(([k, s]) => [k, [...s]]),
          fileHasModuleSyntax: [...state.fileHasModuleSyntax.entries()],
          fileHasAmbientDecl: [...state.fileHasAmbientDecl.entries()],
          fileDeclaredNames: [...state.fileDeclaredNames.entries()].map(([k, s]) => [k, [...s]]),
          nonPredSigKeys: [...state.nonPredSigKeys],
          tsBodySigDeclKeys: [...state.tsBodySigDeclKeys],
          enclosingGenericContainerKeys: [...state.enclosingGenericContainerKeys],
          primOnlySigKeys: [...state.primOnlySigKeys],
          primOnlyParamsSigKeys: [...state.primOnlyParamsSigKeys],
          nonCallContainerKeys: [...state.nonCallContainerKeys],
          nonCtorContainerKeys: [...state.nonCtorContainerKeys],
          nonStdlibNsContainerKeys: [...state.nonStdlibNsContainerKeys],
          definitePredDeclKeys: [...state.definitePredDeclKeys],
          predFreeDeclKeys: [...state.predFreeDeclKeys],
          expandoFnCandidateNames: [...state.expandoFnCandidateNames],
          mutatedContainerVarNames: [...state.mutatedContainerVarNames],
          reassignedIdentNames: [...state.reassignedIdentNames],
          unaliasedConstDeclKeys: [...state.unaliasedConstDeclKeys],
          constUnannotatedVarDeclKeys: [...state.constUnannotatedVarDeclKeys],
          freshLiteralConstVarDeclKeys: [...state.freshLiteralConstVarDeclKeys],
          globalImportedExportNames: [...state.globalImportedExportNames],
          readonlyPropDeclKeys: [...state.readonlyPropDeclKeys],
          explicitThisAccessorNames: [...state.explicitThisAccessorNames],
          externalNpmImportDeclSpecs: [...state.externalNpmImportDeclSpecs.entries()],
          unresolvedExternalImportByFileAndLocal: [
            ...state.unresolvedExternalImportByFileAndLocal.entries(),
          ],
          nonImportDeclaredNamesByFile: [...state.nonImportDeclaredNamesByFile],
          ambientModuleSpecs: [...state.ambientModuleSpecs],
          repoMergedInterfaceNames: [...state.repoMergedInterfaceNames],
          repoInterfaceDeclNames: [...state.repoInterfaceDeclNames],
          repoMergedFunctionNames: [...state.repoMergedFunctionNames],
          repoClassDescriptors: state.repoClassDescriptors.map((d) => ({
            ...d,
            memberNames: [...d.memberNames],
          })),
          repoRiskObjLitDescriptors: state.repoRiskObjLitDescriptors.map((d) => ({
            ...d,
            memberNames: [...d.memberNames],
          })),
        });
      }
      const payload: Stage1FilePayload = { projects: outputs, vfs: { ...vfs.stats } };
      writePrivateBinary(req.outFile, payload);
      outputs.length = 0;
      (globalThis as { gc?: () => void }).gc?.();
      send({ id: req.id, ok: true });
      return;
    }

    if (req.op === 'stage23') {
      let merged: MergedStage1Payload | null = readPrivateBinary<MergedStage1Payload>(
        req.headerFile,
      );
      const outputs: Stage23ProjectOutput[] = [];
      for (let si = 0; si < req.projects.length; si++) {
        const spec = req.projects[si]!;
        const planned = plan.projects[spec.index];
        if (!planned) continue;
        const state = createExtractState(snapshot, plan, vfs, extractOptions);
        hydrateMergedStage1(state, merged!);
        if (si === req.projects.length - 1) {
          // Release deserialized Stage 1 object before resolving the final (often sole) project to cut peak V8 RSS.
          merged = null;
          (globalThis as { gc?: () => void }).gc?.();
        }

        if (spec.seed) {
          state.stringCode = spec.seed.stringCode;
          state.computedAny = spec.seed.computedAny;
          state.globalStringCode.length = 0;
          for (const g of spec.seed.globalStringCode) state.globalStringCode.push(g);
          state.projectCovariantMutableOpaqueSite = spec.seed.projectCovariantMutableOpaqueSite;
          state.projectOpaqueSlotCallableOrBridgeSite =
            spec.seed.projectOpaqueSlotCallableOrBridgeSite;
          state.projectDroppedWidthCapSite = spec.seed.projectDroppedWidthCapSite;
          state.projectReexposedWidthCapSite = spec.seed.projectReexposedWidthCapSite;
          state.typeBudget = spec.seed.typeBudget;
          state.contextBudget = spec.seed.contextBudget;
          state.siteCount = spec.seed.siteCount;
        }

        const startStringCode = state.stringCode;
        const startComputedAny = state.computedAny;
        const startContexts = state.contexts;
        const startTypeErrors = state.typeErrors;
        const startTypeBudget = state.typeBudget;
        const startContextBudget = state.contextBudget;
        const startSiteCount = state.siteCount;
        const startGlobalLen = state.globalStringCode.length;
        const startNameUses = state.nameUses.length;
        const startMemberReads = state.memberReads.length;
        const startAliasNames = state.aliasNames.length;
        const startUnresolved = state.unresolvedImports.length;
        const startEscapes = state.escapes.length;
        const startDecorated = new Set(state.decorated);
        const startExternalBases = new Set(state.externalBases);
        const startScriptOpened = new Set(state.scriptOpenedTargets);
        const startReexportsKeys = new Set(state.reexports.keys());

        const buildPartialAlready =
          state.scriptFiles.unanalysed + state.stringCode > 0 ||
          plan.leftOut > 0 ||
          state.parseFailures > 0;
        const usedOpaqueMask =
          (state.projectCovariantMutableOpaqueSite ? 1 : 0) |
          (state.projectOpaqueSlotCallableOrBridgeSite ? 2 : 0) |
          (state.projectDroppedWidthCapSite ? 4 : 0) |
          (state.projectReexposedWidthCapSite ? 8 : 0);
        const usedEntry: Stage23EntryState = {
          buildPartialAlready,
          hasStringCode: state.stringCode > 0,
          hasGlobalHazard: state.computedAny > 0 && state.globalStringCode.length > 0,
          opaqueMask: usedOpaqueMask,
        };

        const project = ensureProjectOpen(planned.config);
        if (project) {
          let emittedHint = false;
          const maybeEmitHint = (): void => {
            if (emittedHint || !spec.emitPrefixHint) return;
            if (state.computedAny > 0 && state.globalStringCode.length > 0) {
              emittedHint = true;
              send({
                event: 'prefix-hint',
                seed: {
                  stringCode: state.stringCode,
                  computedAny: state.computedAny,
                  globalStringCode: state.globalStringCode.slice(0, 1),
                  projectCovariantMutableOpaqueSite: state.projectCovariantMutableOpaqueSite,
                  projectOpaqueSlotCallableOrBridgeSite:
                    state.projectOpaqueSlotCallableOrBridgeSite,
                  projectDroppedWidthCapSite: state.projectDroppedWidthCapSite,
                  projectReexposedWidthCapSite: state.projectReexposedWidthCapSite,
                  typeBudget: state.typeBudget,
                  contextBudget: state.contextBudget,
                  siteCount: state.siteCount,
                },
              });
            }
          };
          function* streamWorks(): Generator<{
            work: FileWork;
            checker: AnyNode;
            program?: AnyNode;
          }> {
            let count = 0;
            for (const path of spec.files) {
              maybeEmitHint();
              const sf = project.program.getSourceFile(`${VROOT}/${path}`) as
                | SourceFile
                | undefined;
              if (!sf) continue;
              yield {
                work: collectWork(state, path, sf),
                checker: project.checker,
                program: project.program,
              };
              if ((++count & 15) === 0) api.clearSourceFileCache?.();
            }
          }
          resolveProjectWorks(state, streamWorks(), buildPartialAlready);
          api.clearSourceFileCache?.();
          (globalThis as { gc?: () => void }).gc?.();
        }

        const addedDecorated: number[] = [];
        for (const id of state.decorated) if (!startDecorated.has(id)) addedDecorated.push(id);
        const addedExternalBases: number[] = [];
        for (const id of state.externalBases)
          if (!startExternalBases.has(id)) addedExternalBases.push(id);
        const addedScriptOpened: number[] = [];
        for (const id of state.scriptOpenedTargets)
          if (!startScriptOpened.has(id)) addedScriptOpened.push(id);
        const specFileSet = new Set(spec.files);
        const addedReexports: [string, string[]][] = [];
        for (const [k, s] of state.reexports) {
          if (specFileSet.has(k) || !startReexportsKeys.has(k)) {
            addedReexports.push([k, [...s]]);
          }
        }

        outputs.push({
          projectIndex: spec.index,
          usedEntry,
          partial: state.partial,
          stringCodeDelta: state.stringCode - startStringCode,
          computedAnyDelta: state.computedAny - startComputedAny,
          contextsDelta: state.contexts - startContexts,
          typeErrorsDelta: state.typeErrors - startTypeErrors,
          typeBudgetUsed: startTypeBudget - state.typeBudget,
          contextBudgetUsed: startContextBudget - state.contextBudget,
          siteCountDelta: state.siteCount - startSiteCount,
          globalStringCodeDelta: state.globalStringCode.slice(startGlobalLen),
          projectCovariantMutableOpaqueSite: state.projectCovariantMutableOpaqueSite,
          projectOpaqueSlotCallableOrBridgeSite: state.projectOpaqueSlotCallableOrBridgeSite,
          projectDroppedWidthCapSite: state.projectDroppedWidthCapSite,
          projectReexposedWidthCapSite: state.projectReexposedWidthCapSite,
          calls: state.calls,
          valueRefs: state.valueRefs,
          nameUses: state.nameUses.slice(startNameUses),
          memberReads: state.memberReads.slice(startMemberReads),
          aliasNames: state.aliasNames.slice(startAliasNames),
          scriptOpenedTargets: addedScriptOpened,
          moduleEscapes: state.moduleEscapes,
          typeOpens: state.typeOpens,
          decorated: addedDecorated,
          bases: [...state.bases.entries()].map(([k, s]) => [k, [...s]]),
          externalBases: addedExternalBases,
          unresolvedImports: state.unresolvedImports.slice(startUnresolved),
          reexports: addedReexports,
          escapes: state.escapes.slice(startEscapes),
        });
      }
      const payload: Stage23FilePayload = { projects: outputs, vfs: { ...vfs.stats } };
      writePrivateBinary(req.outFile, payload);
      outputs.length = 0;
      (globalThis as { gc?: () => void }).gc?.();
      send({ id: req.id, ok: true });
      return;
    }

    send({ id: (req as { id?: number }).id ?? -1, ok: false, error: 'unknown op' });
  } catch (error) {
    send({
      id: req.id,
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 200) : 'parallel worker failed',
    });
  }
});

rl.on('close', () => {
  try {
    api.close();
  } catch {
    // Ignore close errors.
  }
  process.exit(0);
});
