import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join, posix } from 'node:path';
import { isSensitivePath } from '@salidium/core';
import {
  type EdgeKind,
  FILE_EDGE_KINDS,
  type FileNode,
  fileNodeId,
  hasUnprintable,
  type MapEdge,
  type MapNode,
  type ModuleNode,
  PROJECT_MAP_LIMITS,
  type ProjectMap,
} from '@salidium/project-map';
import {
  DECLARATION_FILE_RE,
  edgeId,
  edgeKindOfSpecifier,
  inferTestRole,
  languageOfPath,
  SCRIPT_FILE_RE,
} from './build.ts';
import {
  parseCargoToml,
  parseGoMod,
  parseJsonc,
  parsePackageSwift,
  parsePyprojectToml,
} from './manifests.ts';
import {
  type CargoWorkspaceCrate,
  createResolver,
  type GoModuleConfig,
  openReferences,
  type PackageImportsOwner,
  type PythonPackageConfig,
  type SwiftTargetConfig,
  type WorkspacePackage,
} from './resolve.ts';
import {
  type Specifier,
  type SpecifierKind,
  scanExports,
  scanImports,
  scanSpecifiers,
} from './scan.ts';

export const MAX_OVERLAY_FILES = 64;
export const MAX_OVERLAY_FILE_BYTES = 512 * 1024;
const MAX_OVERLAY_MANIFESTS = 64;
const MAX_SPECIFIER = 512;
const MAX_EDGE_SYMBOLS = 128;
const POLYGLOT_SCRIPT = /\.(py|pyi|go|rs|swift)$/;
const TSCONFIG_FILE_RE = /^tsconfig(?:\.[A-Za-z0-9_-]+)?\.json$/;
const FILE_EDGE_SET = new Set<EdgeKind>(FILE_EDGE_KINDS);

export interface WorkingTreeOverlayOptions {
  worktreeRoot: string;
  mainRoot: string;
  candidatePaths: ReadonlyArray<string>;
  isOptedIn: (mainRoot: string) => boolean;
  isAllowedPath?: (relPath: string) => boolean;
  /** Told of every candidate whose text is not in the result: too large, a link, held back, one too many. */
  onNotRead?: (path: string) => void;
}

const dirOf = (p: string): string => {
  const d = posix.dirname(p);
  return d === '.' ? '' : d;
};

function nearest<T>(dir: string, owners: ReadonlyMap<string, T>): T | undefined {
  let current = dir;
  for (;;) {
    const owner = owners.get(current);
    if (owner !== undefined) return owner;
    if (current === '') return undefined;
    current = dirOf(current);
  }
}

const cleanName = (value: unknown): string | null =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= PROJECT_MAP_LIMITS.nameLength &&
  !hasUnprintable(value)
    ? value
    : null;

/**
 * Normalizes a candidate path relative to `worktreeRoot` and rejects traversal (`..`), `.`,
 * empty segments, leading `/`, null/control characters, backslashes, or sensitive paths.
 */
export function normalizeOverlayCandidatePath(
  rawPath: string,
  worktreeRoot: string,
): string | undefined {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\') || hasUnprintable(rawPath)) {
    return undefined;
  }

  const trimmedWorktree = worktreeRoot.replace(/\/+$/, '');
  let rel = rawPath;
  if (rawPath.startsWith('/')) {
    if (!trimmedWorktree || !rawPath.startsWith(`${trimmedWorktree}/`)) {
      return undefined;
    }
    rel = rawPath.slice(trimmedWorktree.length + 1);
  }

  if (!rel || rel.startsWith('/') || rel.length > PROJECT_MAP_LIMITS.pathLength) {
    return undefined;
  }

  const segments = rel.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return undefined;
  }

  if (isSensitivePath(rel) || isSensitivePath(`${trimmedWorktree}/${rel}`)) {
    return undefined;
  }

  return rel;
}

type SafeReadResult =
  | { status: 'ok'; buffer: Buffer; isExecutable: boolean }
  | { status: 'deleted' }
  | { status: 'rejected' };

function readSafeWorktreeFile(
  worktreeRoot: string,
  realWorktreeRoot: string,
  relPath: string,
): SafeReadResult {
  if (isSensitivePath(relPath) || isSensitivePath(join(worktreeRoot, relPath))) {
    return { status: 'rejected' };
  }

  const fullPath = join(worktreeRoot, relPath);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(fullPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'deleted' };
    }
    return { status: 'rejected' };
  }

  if (!st.isFile() || st.isSymbolicLink()) {
    return { status: 'rejected' };
  }
  if (st.size > MAX_OVERLAY_FILE_BYTES) {
    return { status: 'rejected' };
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (currentUid !== undefined && st.uid !== currentUid) {
    return { status: 'rejected' };
  }

  // Reject intermediate directory symlinks inside `worktreeRoot`.
  try {
    const realFull = realpathSync(fullPath);
    if (realFull !== join(realWorktreeRoot, relPath)) {
      return { status: 'rejected' };
    }
  } catch {
    return { status: 'rejected' };
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(fullPath, openFlags);
  } catch {
    return { status: 'rejected' };
  }

  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.isSymbolicLink() || fst.size > MAX_OVERLAY_FILE_BYTES) {
      return { status: 'rejected' };
    }
    if (fst.ino !== st.ino || fst.dev !== st.dev) {
      return { status: 'rejected' };
    }
    if (currentUid !== undefined && fst.uid !== currentUid) {
      return { status: 'rejected' };
    }
    const buffer = Buffer.alloc(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const bytesRead = readSync(fd, buffer, offset, fst.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return {
      status: 'ok',
      buffer: offset === fst.size ? buffer : buffer.subarray(0, offset),
      isExecutable: (fst.mode & 0o111) !== 0,
    };
  } catch {
    return { status: 'rejected' };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore close errors */
    }
  }
}

function mergeSymbols(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] | undefined {
  if (!existing && !incoming) return undefined;
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const s of [...(existing ?? []), ...(incoming ?? [])]) {
    if (!s || seen.has(s)) continue;
    seen.add(s);
    combined.push(s);
    if (combined.length >= MAX_EDGE_SYMBOLS) break;
  }
  return combined.length > 0 ? combined : undefined;
}

/**
 * Applies a safe, bounded working-tree lexical overlay onto a committed `ProjectMap` for dirty
 * uncommitted files in an opted-in repository. Never mutates `baseMap` and never weakens
 * `/project-map/v0/maps`.
 */
export function applyWorkingTreeOverlay(
  baseMap: ProjectMap,
  options: WorkingTreeOverlayOptions,
): ProjectMap {
  if (
    !options.mainRoot ||
    !options.worktreeRoot?.startsWith('/') ||
    hasUnprintable(options.mainRoot) ||
    hasUnprintable(options.worktreeRoot)
  ) {
    return baseMap;
  }

  // Security gate 1: refuse immediately before any filesystem read unless opted in.
  if (!options.isOptedIn(options.mainRoot)) {
    return baseMap;
  }

  if (options.candidatePaths.length === 0) {
    return baseMap;
  }

  const normalizedCandidates: string[] = [];
  const seenCandidates = new Set<string>();
  const notRead = (path: string) => options.onNotRead?.(path);
  for (const raw of options.candidatePaths) {
    const rel = normalizeOverlayCandidatePath(raw, options.worktreeRoot);
    if (rel && seenCandidates.has(rel)) continue;
    if (
      !rel ||
      normalizedCandidates.length >= MAX_OVERLAY_FILES ||
      options.isAllowedPath?.(rel) === false
    ) {
      notRead(raw);
      continue;
    }
    seenCandidates.add(rel);
    normalizedCandidates.push(rel);
  }

  if (normalizedCandidates.length === 0) {
    return baseMap;
  }

  let realWorktreeRoot: string;
  try {
    realWorktreeRoot = realpathSync(options.worktreeRoot);
    if (!lstatSync(realWorktreeRoot).isDirectory()) throw new Error('no folder');
  } catch {
    normalizedCandidates.forEach(notRead);
    return baseMap;
  }

  const deletedPaths = new Set<string>();
  const liveFiles = new Map<string, { buffer: Buffer; isExecutable: boolean }>();

  for (const relPath of normalizedCandidates) {
    const readRes = readSafeWorktreeFile(options.worktreeRoot, realWorktreeRoot, relPath);
    if (readRes.status === 'deleted') {
      deletedPaths.add(relPath);
    } else if (readRes.status === 'ok') {
      liveFiles.set(relPath, {
        buffer: readRes.buffer,
        isExecutable: readRes.isExecutable,
      });
    } else notRead(relPath);
  }

  if (deletedPaths.size === 0 && liveFiles.size === 0) {
    return baseMap;
  }

  const hashAlgorithm = baseMap.repository.commit.length === 64 ? 'sha256' : 'sha1';
  const gitBlobOid = (buf: Buffer): string =>
    createHash(hashAlgorithm).update(`blob ${buf.byteLength}\0`).update(buf).digest('hex');

  const nodeMap = new Map<string, MapNode>();
  const baseFiles = new Set<string>();
  const exportsByFile = new Map<string, readonly string[]>();

  // Reconstruct module ownership & fallback workspace metadata from `baseMap`.
  const npmOwners = new Map<string, ModuleNode>();
  const goOwners = new Map<string, ModuleNode>();
  const cargoOwners = new Map<string, ModuleNode>();
  const pythonOwners = new Map<string, ModuleNode>();
  const swiftOwners = new Map<string, ModuleNode>();
  const asmdefOwners = new Map<string, ModuleNode>();
  const manifestPathsToProbe = new Set<string>();

  for (const node of baseMap.nodes) {
    nodeMap.set(node.id, node);
    if (node.kind === 'file') {
      if (node.entry !== 'symlink') {
        baseFiles.add(node.path);
        if (
          TSCONFIG_FILE_RE.test(posix.basename(node.path)) ||
          posix.basename(node.path) === 'package.json'
        ) {
          manifestPathsToProbe.add(node.path);
        }
      }
      if (node.exports !== undefined) {
        exportsByFile.set(node.path, node.exports);
      }
    } else if (node.kind === 'module') {
      const mDir = dirOf(node.manifest);
      manifestPathsToProbe.add(node.manifest);
      switch (node.ecosystem) {
        case 'npm':
        case 'unity-package':
          npmOwners.set(mDir, node);
          break;
        case 'go':
          goOwners.set(mDir, node);
          break;
        case 'cargo':
          cargoOwners.set(mDir, node);
          break;
        case 'python':
          pythonOwners.set(mDir, node);
          break;
        case 'swift-pm': {
          // Per-target module ids look like `module:Package.swift:<dir>:<targetName>`.
          const parts = node.id.split(':');
          if (parts.length >= 4 && node.name) {
            const defaultTargetDir = posix.normalize(
              posix.join(mDir || '.', `Sources/${node.name}`),
            );
            swiftOwners.set(defaultTargetDir === '.' ? '' : defaultTargetDir, node);
          } else {
            swiftOwners.set(mDir, node);
          }
          break;
        }
        case 'unity-assembly':
          asmdefOwners.set(mDir, node);
          break;
      }
    }
  }

  for (const candidateRootCfg of ['tsconfig.json', 'tsconfig.base.json', 'package.json']) {
    manifestPathsToProbe.add(candidateRootCfg);
  }
  for (const relPath of liveFiles.keys()) {
    let d = dirOf(relPath);
    for (;;) {
      manifestPathsToProbe.add(d ? `${d}/tsconfig.json` : 'tsconfig.json');
      manifestPathsToProbe.add(d ? `${d}/package.json` : 'package.json');
      if (d === '') break;
      d = dirOf(d);
    }
  }

  const effectiveFiles = new Set<string>(baseFiles);
  for (const del of deletedPaths) {
    effectiveFiles.delete(del);
    exportsByFile.set(del, []);
  }
  const brandNewPaths = new Set<string>();
  for (const relPath of liveFiles.keys()) {
    if (!baseFiles.has(relPath)) brandNewPaths.add(relPath);
    effectiveFiles.add(relPath);
  }

  // Build resolver configuration from baseMap modules + safe reads of manifests in worktreeRoot.
  const tsconfigs = new Map<string, Record<string, unknown>>();
  const packageImportsByDir = new Map<string, PackageImportsOwner>();
  const workspace = new Map<string, WorkspacePackage>();
  const cargoCrates = new Map<string, CargoWorkspaceCrate>();
  const goModules: GoModuleConfig[] = [];
  const pythonPackages: PythonPackageConfig[] = [];
  const swiftTargets = new Map<string, SwiftTargetConfig>();

  // Seed fallbacks from `baseMap` ModuleNodes first (handles synthetic in-memory baseMaps).
  for (const node of baseMap.nodes) {
    if (node.kind !== 'module') continue;
    const mDir = dirOf(node.manifest);
    if ((node.ecosystem === 'npm' || node.ecosystem === 'unity-package') && node.name) {
      const srcIndex = mDir ? `${mDir}/src/index.ts` : 'src/index.ts';
      workspace.set(node.name, {
        name: node.name,
        dir: mDir,
        exports: effectiveFiles.has(srcIndex)
          ? { '.': './src/index.ts', './*': './src/*.ts' }
          : undefined,
        main: effectiveFiles.has(srcIndex) ? './src/index.ts' : undefined,
      });
    } else if (node.ecosystem === 'cargo' && node.name) {
      const ident = node.name.replaceAll('-', '_');
      const crate: CargoWorkspaceCrate = { name: node.name, crateIdent: ident, dir: mDir };
      cargoCrates.set(ident, crate);
      cargoCrates.set(node.name, crate);
    } else if (node.ecosystem === 'go' && node.name) {
      goModules.push({ dir: mDir, modulePath: node.name });
    } else if (node.ecosystem === 'python' && node.name) {
      pythonPackages.push({ dir: mDir, name: node.name });
    } else if (node.ecosystem === 'swift-pm' && node.name && node.id.split(':').length >= 4) {
      const tDir = posix.normalize(posix.join(mDir || '.', `Sources/${node.name}`));
      swiftTargets.set(node.name, {
        name: node.name,
        dir: tDir === '.' ? '' : tDir,
        isTest: /Tests$/.test(node.name),
      });
    }
  }

  let manifestsRead = 0;
  for (const manifestRel of manifestPathsToProbe) {
    if (manifestsRead >= MAX_OVERLAY_MANIFESTS) break;
    const normRel = normalizeOverlayCandidatePath(manifestRel, options.worktreeRoot);
    if (!normRel) continue;
    const liveLoaded = liveFiles.get(normRel);
    const readBuf =
      liveLoaded?.buffer ??
      (() => {
        const res = readSafeWorktreeFile(options.worktreeRoot, realWorktreeRoot, normRel);
        if (res.status === 'ok') {
          manifestsRead += 1;
          return res.buffer;
        }
        return undefined;
      })();
    if (!readBuf) continue;

    const text = readBuf.toString('utf8');
    const base = posix.basename(normRel);
    const dir = dirOf(normRel);

    if (TSCONFIG_FILE_RE.test(base)) {
      const parsed = parseJsonc(text);
      if (parsed) tsconfigs.set(normRel, parsed);
    } else if (base === 'package.json') {
      const parsed = parseJsonc(text);
      if (!parsed) continue;
      const pkgName = cleanName(parsed.name);
      if (parsed.imports && typeof parsed.imports === 'object' && !Array.isArray(parsed.imports)) {
        packageImportsByDir.set(dir, {
          dir,
          ...(pkgName ? { name: pkgName } : {}),
          imports: parsed.imports,
        });
      }
      if (pkgName) {
        workspace.set(pkgName, {
          name: pkgName,
          dir,
          exports: parsed.exports,
          imports: parsed.imports,
          main: typeof parsed.main === 'string' ? parsed.main : undefined,
        });
      }
    } else if (base === 'go.mod') {
      const parsed = parseGoMod(text);
      if (parsed.modulePath && !goModules.some((g) => g.dir === dir)) {
        goModules.push({ dir, modulePath: parsed.modulePath });
      }
    } else if (base === 'Cargo.toml') {
      const parsed = parseCargoToml(text);
      if (parsed.name) {
        const ident = (parsed.libName ?? parsed.name).replaceAll('-', '_');
        const entryFile = parsed.libPath
          ? posix.normalize(posix.join(dir || '.', parsed.libPath))
          : undefined;
        const crate: CargoWorkspaceCrate = {
          name: parsed.name,
          crateIdent: ident,
          dir,
          ...(entryFile && !entryFile.startsWith('..') ? { entryFile } : {}),
        };
        cargoCrates.set(ident, crate);
        cargoCrates.set(parsed.name, crate);
      }
    } else if (base === 'pyproject.toml') {
      const parsed = parsePyprojectToml(text);
      if (parsed.name && !pythonPackages.some((p) => p.dir === dir)) {
        pythonPackages.push({ dir, name: parsed.name });
      }
    } else if (base === 'Package.swift') {
      const parsed = parsePackageSwift(text, dir);
      for (const t of parsed.targets) {
        swiftTargets.set(t.name, { name: t.name, dir: t.dir, isTest: t.isTest });
      }
    }
  }

  // Scan live files for exports and import specifiers.
  const scannedLive = new Map<string, Specifier[]>();
  const newContainmentEdges: MapEdge[] = [];

  for (const delPath of deletedPaths) {
    const existing = nodeMap.get(fileNodeId(delPath));
    if (existing && existing.kind === 'file') {
      nodeMap.set(existing.id, {
        ...existing,
        exports: [],
        overlay: 'working-tree',
      });
    }
  }

  for (const [relPath, { buffer, isExecutable }] of liveFiles) {
    const id = fileNodeId(relPath);
    const blob = gitBlobOid(buffer);
    const isScannableScript = SCRIPT_FILE_RE.test(relPath) && !DECLARATION_FILE_RE.test(relPath);
    let fileExports: string[] | undefined;

    if (isScannableScript) {
      const source = buffer.toString('utf8');
      fileExports = scanExports(source, relPath);
      exportsByFile.set(relPath, fileExports);
      const specifiers = POLYGLOT_SCRIPT.test(relPath)
        ? scanImports(source, relPath).map((imp) => ({
            specifier: imp.specifier,
            kind: (imp.kind === 'static' ? 'import' : imp.kind) as SpecifierKind,
            line: imp.line,
            ...(imp.symbols ? { symbols: imp.symbols } : {}),
          }))
        : scanSpecifiers(source, relPath).specifiers;
      scannedLive.set(relPath, specifiers);
    }

    const existing = nodeMap.get(id);
    if (existing && existing.kind === 'file') {
      nodeMap.set(id, {
        ...existing,
        entry: isExecutable ? 'executable' : 'file',
        bytes: buffer.byteLength,
        blob,
        ...(fileExports !== undefined ? { exports: fileExports } : {}),
        overlay: 'working-tree',
      });
    } else if (nodeMap.size < PROJECT_MAP_LIMITS.nodes) {
      const newNode: FileNode = {
        id,
        kind: 'file',
        path: relPath,
        entry: isExecutable ? 'executable' : 'file',
        language: languageOfPath(relPath),
        bytes: buffer.byteLength,
        blob,
        role: inferTestRole(relPath),
        ...(fileExports !== undefined ? { exports: fileExports } : {}),
        overlay: 'working-tree',
      };
      nodeMap.set(id, newNode);

      // Assign brand-new file to its enclosing module from `baseMap`.
      const dir = dirOf(relPath);
      let owner: { mod: ModuleNode; rule: string } | undefined;
      if (relPath.endsWith('.cs')) {
        const m = nearest(dir, asmdefOwners);
        if (m) owner = { mod: m, rule: 'nearest .asmdef (Unity, working-tree)' };
      } else if (relPath.endsWith('.go')) {
        const m = nearest(dir, goOwners);
        if (m) owner = { mod: m, rule: 'nearest go.mod (working-tree)' };
      } else if (relPath.endsWith('.rs')) {
        const m = nearest(dir, cargoOwners);
        if (m) owner = { mod: m, rule: 'nearest Cargo.toml (working-tree)' };
      } else if (relPath.endsWith('.py') || relPath.endsWith('.pyi')) {
        const m = nearest(dir, pythonOwners);
        if (m) owner = { mod: m, rule: 'nearest pyproject.toml (working-tree)' };
      } else if (relPath.endsWith('.swift')) {
        const m = nearest(dir, swiftOwners);
        if (m) owner = { mod: m, rule: 'Package.swift target (working-tree)' };
      }
      if (!owner) {
        const m = nearest(dir, npmOwners);
        if (m) owner = { mod: m, rule: 'nearest package.json (working-tree)' };
      }
      if (owner) {
        const cId = edgeId(owner.mod.id, 'contains', id);
        newContainmentEdges.push({
          id: cId,
          from: owner.mod.id,
          to: id,
          kind: 'contains',
          provenance: 'inferred',
          rule: owner.rule,
          evidence: [{ path: owner.mod.manifest, line: null }],
          count: 1,
          overlay: 'working-tree',
        });
      }
    }
  }

  // Replace outgoing file edges of overlaid (modified or deleted) files.
  const overlaidFromIds = new Set<string>();
  for (const p of deletedPaths) overlaidFromIds.add(fileNodeId(p));
  for (const p of liveFiles.keys()) overlaidFromIds.add(fileNodeId(p));

  const edgeMap = new Map<string, MapEdge>();
  for (const edge of baseMap.edges) {
    if (overlaidFromIds.has(edge.from) && FILE_EDGE_SET.has(edge.kind)) {
      continue;
    }
    edgeMap.set(edge.id, edge);
  }

  const upsertOverlayEdge = (
    edge: Omit<MapEdge, 'id' | 'evidence' | 'count'>,
    evidence: MapEdge['evidence'][number],
  ) => {
    const id = edgeId(edge.from, edge.kind, edge.to);
    const existing = edgeMap.get(id);
    if (existing) {
      const cloned: MapEdge = {
        ...existing,
        evidence:
          existing.evidence.length < PROJECT_MAP_LIMITS.evidencePerEdge
            ? [...existing.evidence, evidence]
            : existing.evidence,
        count: existing.count + 1,
        overlay: 'working-tree',
      };
      const merged = mergeSymbols(existing.symbols, edge.symbols);
      if (merged) cloned.symbols = merged;
      edgeMap.set(id, cloned);
      return;
    }
    if (edgeMap.size >= PROJECT_MAP_LIMITS.edges) return;
    const initialSymbols = mergeSymbols(undefined, edge.symbols);
    edgeMap.set(id, {
      id,
      ...edge,
      ...(initialSymbols ? { symbols: initialSymbols } : {}),
      evidence: [evidence],
      count: 1,
      overlay: 'working-tree',
    });
  };

  for (const cEdge of newContainmentEdges) {
    if (!edgeMap.has(cEdge.id) && edgeMap.size < PROJECT_MAP_LIMITS.edges) {
      edgeMap.set(cEdge.id, cEdge);
    }
  }

  const resolve = createResolver(effectiveFiles, workspace, {
    tsconfigs,
    packageImportsByDir,
    cargoCrates,
    goModules,
    pythonPackages,
    swiftTargets,
    exportsByFile,
  });

  // What the changed files leave open now replaces what they left open at the commit.
  type Open = ProjectMap['coverage']['unresolved']['items'][number];
  const stillOpen: Open[] = [];
  const newlyOpen: Open[] = [];

  for (const [relPath, specifiers] of scannedLive) {
    const from = fileNodeId(relPath);
    if (!nodeMap.has(from)) continue;
    const isRustImporter = relPath.toLowerCase().endsWith('.rs');

    for (const found of specifiers) {
      if (found.specifier.length > MAX_SPECIFIER || hasUnprintable(found.specifier)) continue;
      const kind = edgeKindOfSpecifier(found.kind);
      const evidence = { path: relPath, line: found.line };
      const resolved = resolve(
        found.specifier,
        relPath,
        kind === 'requires' ? 'require' : 'import',
        found.symbols,
      );
      for (const open of openReferences(found.specifier, found.symbols, resolved))
        newlyOpen.push({
          from,
          line: found.line,
          reference: open.reference.slice(0, MAX_SPECIFIER),
          reason: open.reason,
          package: null,
          edgeTo: 'none',
        });

      if (resolved.class === 'file') {
        const targets = resolved.targets ?? [resolved.target];
        for (const targetFile of targets) {
          if (!nodeMap.has(fileNodeId(targetFile))) continue;
          let edgeSymbols = resolved.targetSymbols?.has(targetFile)
            ? [...(resolved.targetSymbols.get(targetFile) ?? [])]
            : found.symbols;
          if (isRustImporter && edgeSymbols && edgeSymbols.length === 1 && edgeSymbols[0] !== '*') {
            const sym = edgeSymbols[0];
            if (
              sym &&
              (targetFile === `${sym}.rs` ||
                targetFile.endsWith(`/${sym}.rs`) ||
                targetFile === `${sym}/mod.rs` ||
                targetFile.endsWith(`/${sym}/mod.rs`))
            ) {
              edgeSymbols = ['*'];
            }
          }
          upsertOverlayEdge(
            {
              from,
              to: fileNodeId(targetFile),
              kind,
              provenance: 'inferred',
              rule: `${resolved.rule} (working-tree)`.slice(0, PROJECT_MAP_LIMITS.ruleLength),
              ...(edgeSymbols ? { symbols: edgeSymbols } : {}),
              overlay: 'working-tree',
            },
            evidence,
          );
        }
      } else if (resolved.class === 'external' || resolved.class === 'builtin') {
        const pkgName = cleanName(resolved.package);
        if (!pkgName) continue;
        const builtin = resolved.class === 'builtin';
        const pkgId = `${builtin ? 'builtin' : 'package'}:${pkgName}`;
        if (!nodeMap.has(pkgId) && nodeMap.size < PROJECT_MAP_LIMITS.nodes) {
          nodeMap.set(pkgId, {
            id: pkgId,
            kind: builtin ? 'builtin' : 'external-package',
            name: pkgName,
          });
        }
        if (nodeMap.has(pkgId)) {
          upsertOverlayEdge(
            {
              from,
              to: pkgId,
              kind,
              provenance: 'inferred',
              rule: `${resolved.class} (working-tree)`,
              ...(found.symbols ? { symbols: found.symbols } : {}),
              overlay: 'working-tree',
            },
            evidence,
          );
        }
      }
    }
  }

  // Also resolve previously unresolved imports in untouched files that now point at brand-new overlay files.
  for (const item of baseMap.coverage.unresolved.items) {
    if (overlaidFromIds.has(item.from)) continue;
    stillOpen.push(item);
    if (brandNewPaths.size > 0) {
      if (!item.from.startsWith('file:')) continue;
      const importerPath = item.from.slice('file:'.length);
      if (!effectiveFiles.has(importerPath)) continue;
      const resolved = resolve(item.reference, importerPath, 'import');
      if (resolved.class !== 'file') continue;
      const targets = (resolved.targets ?? [resolved.target]).filter((t) => brandNewPaths.has(t));
      if (targets.length > 0) stillOpen.pop();
      for (const targetFile of targets) {
        if (!nodeMap.has(fileNodeId(targetFile))) continue;
        upsertOverlayEdge(
          {
            from: item.from,
            to: fileNodeId(targetFile),
            kind: 'imports',
            provenance: 'inferred',
            rule: `${resolved.rule} (working-tree)`.slice(0, PROJECT_MAP_LIMITS.ruleLength),
            symbols: ['*'],
            overlay: 'working-tree',
          },
          { path: importerPath, line: item.line },
        );
      }
    }
  }

  const unresolvedOf = (items: Open[]): ProjectMap['coverage']['unresolved'] => {
    const reasons = new Map<string, number>();
    for (const item of items) reasons.set(item.reason, (reasons.get(item.reason) ?? 0) + 1);
    const before = baseMap.coverage.unresolved;
    // Items the commit's list had no room for are still counted, though not by reason.
    const total = items.length + before.total - before.items.length;
    const kept = items.slice(0, PROJECT_MAP_LIMITS.unresolvedItems);
    return {
      total,
      byReason: [...reasons].map(([reason, count]) => ({ reason, count })),
      items: kept,
      truncated: total > kept.length,
    };
  };

  return {
    ...baseMap,
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
    coverage: { ...baseMap.coverage, unresolved: unresolvedOf([...stillOpen, ...newlyOpen]) },
  };
}

export const overlayWorkingTree = applyWorkingTreeOverlay;
