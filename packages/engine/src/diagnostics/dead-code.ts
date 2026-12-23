/**
 * Soundness-honest dead-code and unreferenced-export diagnostics.
 *
 * Hard soundness invariant:
 * - A symbol is ONLY labeled `proved-unused` when ALL of the following hold simultaneously:
 *   1. `PreciseIndex` is available AND `precise.buildComplete === true`.
 *   2. `precise.callers(declId)` reports `tier.complete === true`, `tier.open === 0`,
 *      `tier.found === 0`, zero value uses (`jsx/argument/other`), and zero `tier.reasons`.
 *   3. `precise.references(declId).length === 0`, `precise.renders(declId).length === 0`,
 *      and zero interface/base override chains (`ancestors` / `implementations`).
 *   4. Zero `SymbolIndex` non-self references or imports across the snapshot.
 *   5. Zero `SourceLinks` / `WorkspaceLinks` protocol, bridge, or package-export consumers,
 *      and the symbol is not re-exported from a public (non-private) package entrypoint.
 *   6. Declaration is a runtime-callable/value declaration (not a type-only interface/type alias).
 * - Any symbol with zero resolved callers that fails ANY proof condition above is explicitly
 *   labeled `unproved` with exact `unprovedReasons[]` and is NEVER falsely flagged dead.
 */

import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';

import { inPrefixes, isTestPath, type Loc } from '@salidium/views';
import { extractLinks } from '../links/extract.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { SourceLinks } from '../links/types.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';

export type UnusedExportStatus = 'proved-unused' | 'unproved';

export interface UnreferencedExportItem {
  id: string;
  name: string;
  qualified: string;
  kind: string;
  exported: boolean;
  path: string;
  subsystem: string;
  loc: Loc;
  status: UnusedExportStatus;
  confidence: 'compiler-proved' | 'unproved';
  reasons: string[];
  openSites: number;
  buildComplete: boolean;
}

export interface UnreferencedExportsReport {
  sourceId: string;
  commit: string;
  compilerBacked: boolean;
  compilerBuildComplete: boolean;
  provedUnusedCount: number;
  unprovedCount: number;
  items: UnreferencedExportItem[];
  elapsedMs: number;
}

export interface AnalyzeUnreferencedExportsInput {
  sourceId: string;
  snapshot: OpenSnapshot;
  symbols?: SymbolIndex | null;
  precise?: PreciseIndex | null;
  sourceLinks?: SourceLinks | null;
  workspaceLinks?: WorkspaceLinks | null;
  prefixes?: readonly string[];
  archDepth?: number;
  /** Include non-exported top-level declarations as well as exported ones (default false). */
  includeInternal?: boolean;
  maxItems?: number;
}

const RUNTIME_PROVABLE_KINDS = new Set(['function', 'method', 'class', 'constructor', 'variable']);
const RUNTIME_ENTRYPOINT_NAMES = new Set([
  'main',
  'default',
  'handler',
  'fetch',
  'activate',
  'deactivate',
]);
const DEFAULT_MAX_ITEMS = 60;
const HARD_MAX_ITEMS = 200;

function subsystemOfPath(path: string, depth: number): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  const dirs = parts.slice(0, -1);
  return dirs.slice(0, Math.min(depth, dirs.length)).join('/');
}

function makeLoc(
  sourceId: string,
  commit: string,
  path: string,
  startLine: number,
  endLine: number,
  maxLines: number,
): Loc {
  const safeMax = Math.max(1, maxLines);
  const s = Math.max(1, Math.min(safeMax, Math.floor(startLine)));
  const e = Math.max(s, Math.min(safeMax, Math.floor(endLine)));
  return { sourceId, commit, path, startLine: s, endLine: e };
}

interface PackageEntryInfo {
  publicEntryFiles: Set<string>;
  packageExportFiles: Set<string>;
  packageNamesByDir: Map<string, string>;
}

function collectPackageEntryInfo(snapshot: OpenSnapshot, symbols: SymbolIndex): PackageEntryInfo {
  const publicEntryFiles = new Set<string>();
  const packageExportFiles = new Set<string>();
  const packageNamesByDir = new Map<string, string>();

  const collectStrings = (val: unknown, out: string[]): void => {
    if (typeof val === 'string') {
      out.push(val);
      return;
    }
    if (val && typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) {
        collectStrings(v, out);
      }
    }
  };

  for (const mf of snapshot.manifest.files) {
    const base = mf.path.split('/').pop();
    if (base !== 'package.json' || mf.size > 200_000) continue;
    const read = snapshot.read(mf.path);
    if (!read) continue;
    try {
      const pkg = JSON.parse(read.text) as Record<string, unknown>;
      const dir = posix.dirname(mf.path) === '.' ? '' : posix.dirname(mf.path);
      const isPrivate = pkg.private === true;
      if (typeof pkg.name === 'string') packageNamesByDir.set(dir, pkg.name);

      const rawTargets: string[] = [];
      for (const field of ['main', 'module', 'types', 'exports', 'bin']) {
        if (pkg[field] !== undefined) collectStrings(pkg[field], rawTargets);
      }
      const entry = symbols.entryOf(dir);
      if (entry) {
        packageExportFiles.add(entry);
        if (!isPrivate) publicEntryFiles.add(entry);
      }
      for (const raw of rawTargets) {
        const clean = raw.replace(/^\.\//, '');
        const joined = dir ? posix.normalize(`${dir}/${clean}`) : posix.normalize(clean);
        const mappedSrc = joined
          .replace(/(^|\/)(?:dist|build|out)\//, '$1src/')
          .replace(/\.(?:js|mjs|cjs|d\.ts)$/, '.ts');
        for (const cand of [joined, mappedSrc]) {
          packageExportFiles.add(cand);
          if (!isPrivate) publicEntryFiles.add(cand);
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  return { publicEntryFiles, packageExportFiles, packageNamesByDir };
}

/**
 * Analyzes exported (and optionally internal) declarations for unreferenced/dead symbols
 * with strict compiler-soundness honesty.
 */
export function analyzeUnreferencedExports(
  input: AnalyzeUnreferencedExportsInput,
): UnreferencedExportsReport {
  const started = performance.now();
  const depth = Math.max(1, Math.min(4, input.archDepth ?? 2));
  const maxItems = Math.max(1, Math.min(HARD_MAX_ITEMS, input.maxItems ?? DEFAULT_MAX_ITEMS));
  const includeInternal = input.includeInternal === true;

  const { sourceId, snapshot } = input;
  const symbols = input.symbols ?? SymbolIndex.build(snapshot);
  const precise = input.precise ?? null;
  const sourceLinks = input.sourceLinks ?? extractLinks(sourceId, snapshot, { deadlineMs: 1_500 });
  const workspaceLinks = input.workspaceLinks ?? null;

  const lineCounts = new Map<string, number>();
  for (const mf of snapshot.manifest.files) {
    lineCounts.set(mf.path, Math.max(1, mf.lines));
  }

  const pkgInfo = collectPackageEntryInfo(snapshot, symbols);

  // Collect package names consumed by other repos in WorkspaceLinks.
  const crossRepoConsumedPackages = new Set<string>();
  const crossRepoTargetPaths = new Set<string>();
  if (workspaceLinks) {
    for (const l of workspaceLinks.links) {
      if (l.kind === 'package') crossRepoConsumedPackages.add(l.key);
      for (const t of l.to) {
        if (t.sourceId === sourceId) crossRepoTargetPaths.add(`${t.path}:${t.line}`);
      }
    }
  }

  // Group SourceLinks endpoints by path so protocol/bridge/package providers are never falsely flagged dead.
  const endpointsByPath = new Map<string, Array<{ line: number; kind: string; key: string }>>();
  for (const ep of sourceLinks.endpoints) {
    const list = endpointsByPath.get(ep.path);
    const rec = { line: ep.line, kind: ep.kind, key: ep.key };
    if (list) list.push(rec);
    else endpointsByPath.set(ep.path, [rec]);
  }

  // Track which files/names are re-exported or imported in any file via SymbolIndex.
  const importedNames = new Set<string>();
  for (const f of symbols.files) {
    for (const imp of f.imports) {
      if (imp.imported && imp.imported !== '*') importedNames.add(imp.imported);
      if (imp.local && imp.local !== '*') importedNames.add(imp.local);
    }
    for (const re of f.reexports) {
      if (re.names) {
        for (const [k, v] of re.names) {
          importedNames.add(k);
          importedNames.add(v);
        }
      }
    }
  }

  const items: UnreferencedExportItem[] = [];
  let seq = 1;
  const seenKey = new Set<string>();

  for (const d of symbols.decls) {
    if (d.local) continue;
    if (!includeInternal && !d.exported) continue;
    if (d.member && !d.exported) continue;
    const path = symbols.pathOf(d);
    if (isTestPath(path)) continue;
    if (input.prefixes && input.prefixes.length > 0 && !inPrefixes(path, input.prefixes)) continue;

    const dedup = `${path}\u0000${d.qualified}\u0000${d.line}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);

    // Check if the declaration is already clearly used via SymbolIndex callers or non-self refs.
    const symCallers = symbols.callers(d.id);
    if (symCallers.resolved.length > 0) continue;

    const pMatch = precise
      ? precise
          .declsInFile(path)
          .find((pd) => !pd.overload && pd.name === d.name && Math.abs(pd.line - d.line) <= 2)
      : undefined;

    if (pMatch && precise) {
      const { tier } = precise.callers(pMatch.id);
      // Already has compiler-resolved callers -> live symbol, skip.
      if (tier.found > 0) continue;
      const refs = precise.references(pMatch.id);
      if (refs.length > 0) continue;
      if (precise.renders(pMatch.id).length > 0) continue;
    }

    // Check if a LinkIndexes endpoint lives inside this declaration span (HTTP route, Tauri command, gRPC, etc.).
    const fileEps = endpointsByPath.get(path) ?? [];
    const providesContract = fileEps.some(
      (ep) =>
        ep.kind !== 'package' && ep.line >= Math.max(1, d.line - 2) && ep.line <= d.endLine + 1,
    );
    if (providesContract) continue;

    // Now determine whether this zero-caller symbol is strictly `proved-unused` or must stay `unproved`.
    const unprovedReasons: string[] = [];
    let openSites = 0;

    if (!precise) {
      unprovedReasons.push('no-compiler-index');
    } else if (!precise.buildComplete) {
      unprovedReasons.push('build-partial');
    }

    if (!RUNTIME_PROVABLE_KINDS.has(d.kind)) {
      unprovedReasons.push('type-only-declaration');
    }

    if (RUNTIME_ENTRYPOINT_NAMES.has(d.name)) {
      unprovedReasons.push('runtime-entrypoint-name');
    }

    if (pkgInfo.publicEntryFiles.has(path)) {
      unprovedReasons.push('public-package-entrypoint');
    }

    const pkgDir = symbols.manifestOf(path);
    if (pkgDir !== null) {
      const pkgName = pkgInfo.packageNamesByDir.get(pkgDir);
      if (
        pkgName &&
        crossRepoConsumedPackages.has(pkgName) &&
        pkgInfo.packageExportFiles.has(path)
      ) {
        unprovedReasons.push('cross-service-package-consumer');
      }
    }

    for (let ln = d.line; ln <= Math.min(d.endLine, d.line + 5); ln++) {
      if (crossRepoTargetPaths.has(`${path}:${ln}`)) {
        unprovedReasons.push('cross-service-link-target');
        break;
      }
    }

    if (pMatch && precise) {
      const { tier } = precise.callers(pMatch.id);
      openSites = tier.open;
      if (!tier.complete) {
        for (const r of tier.reasons) {
          if (!unprovedReasons.includes(r)) unprovedReasons.push(r);
        }
        if (tier.reasons.length === 0) unprovedReasons.push('compiler-incomplete');
      }
      if (tier.open > 0 && !unprovedReasons.includes('open-compiler-sites')) {
        unprovedReasons.push('open-compiler-sites');
      }
      if (
        precise.ancestors(pMatch.id).length > 0 ||
        precise.implementations(pMatch.id).length > 0
      ) {
        unprovedReasons.push('interface-or-override-chain');
      }
    } else if (precise) {
      unprovedReasons.push('symbol-not-in-compiler-index');
    }

    // Check SymbolIndex non-self textual/symbol references outside this declaration's own line range.
    const externalRefs = symbols
      .refs(d.name)
      .filter((r) => r.path !== path || r.line < d.line || r.line > d.endLine);
    if (externalRefs.length > 0) {
      if (precise && pMatch && unprovedReasons.length === 0) {
        // Compiler saw 0 calls/refs, yet another file mentions the identifier (e.g., type annotation or dynamic key).
        unprovedReasons.push('external-identifier-reference');
      } else if (!precise) {
        continue;
      }
    }

    if (symCallers.possible.length > 0) {
      if (!unprovedReasons.includes('possible-dynamic-caller'))
        unprovedReasons.push('possible-dynamic-caller');
    }

    if (importedNames.has(d.name) && unprovedReasons.length === 0) {
      // Imported or re-exported by name in another file -> conservative unproved unless compiler proves zero uses & zero re-export escapes.
      const importedByOtherFile = symbols.files.some(
        (f) => f.path !== path && f.imports.some((im) => im.imported === d.name),
      );
      if (importedByOtherFile) unprovedReasons.push('imported-by-another-file');
    }

    const provedUnused =
      Boolean(precise && precise.buildComplete && pMatch) &&
      openSites === 0 &&
      unprovedReasons.length === 0;

    items.push({
      id: `UNU-${String(seq++).padStart(3, '0')}`,
      name: d.name,
      qualified: d.qualified,
      kind: d.kind,
      exported: d.exported,
      path,
      subsystem: subsystemOfPath(path, depth),
      loc: makeLoc(sourceId, snapshot.commit, path, d.line, d.endLine, lineCounts.get(path) ?? 1),
      status: provedUnused ? 'proved-unused' : 'unproved',
      confidence: provedUnused ? 'compiler-proved' : 'unproved',
      reasons: provedUnused ? ['compiler-complete-zero-callers-zero-consumers'] : unprovedReasons,
      openSites,
      buildComplete: precise?.buildComplete ?? false,
    });
  }

  // Sort proved-unused first, then deterministic by path and line.
  items.sort(
    (a, b) =>
      (a.status === 'proved-unused' ? 0 : 1) - (b.status === 'proved-unused' ? 0 : 1) ||
      a.path.localeCompare(b.path) ||
      a.loc.startLine - b.loc.startLine ||
      a.qualified.localeCompare(b.qualified),
  );

  const bounded = items.slice(0, maxItems);
  const provedUnusedCount = bounded.filter((i) => i.status === 'proved-unused').length;
  const unprovedCount = bounded.length - provedUnusedCount;

  return {
    sourceId,
    commit: snapshot.commit,
    compilerBacked: precise !== null,
    compilerBuildComplete: precise?.buildComplete ?? false,
    provedUnusedCount,
    unprovedCount,
    items: bounded,
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
