/**
 * Deterministic minimal affected test selection.
 *
 * Uses transitive reverse impact (`impact.ts`), compiler-backed call/reference reachability
 * (`PreciseIndex`), deterministic resolved import/call chains (`SymbolIndex`), and contract/stem
 * fallback heuristics to partition affected tests into:
 * - `provedTests`: directly changed test files or test files reaching changed symbols/files via
 *   compiler-proved edges or statically resolved import/call chains.
 * - `heuristicTests`: test files linked via possible/ambiguous call sites, shared contract keys,
 *   or basename/sibling naming proximity.
 * - `uncoveredEntrypoints`: changed non-test entrypoints or exported boundary files with zero
 *   proved or heuristic test coverage.
 *
 * Strictly read-only: never executes tests or shells out.
 */
import { extname, posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  inPrefixes,
  isTestLikePath,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
} from '@salidium/views';
import { extractLinks } from '../links/extract.ts';
import type { Endpoint, SourceLinks } from '../links/types.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { isOverlaidSnapshot, type WorkingTreeOverlay } from '../repo/working-tree.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { analyzeTransitiveImpact } from './impact.ts';

export type AffectedTestTier = 'proved' | 'heuristic';

export interface AffectedTestEntry {
  readonly path: string;
  readonly subsystem: string;
  readonly tier: AffectedTestTier;
  readonly backend: 'direct' | 'compiler' | 'syntax' | 'links' | 'stem';
  readonly minHops: number;
  readonly reasons: readonly string[];
  readonly reachedFrom: readonly string[];
  readonly loc: Loc;
}

export interface UncoveredEntrypointEntry {
  readonly path: string;
  readonly subsystem: string;
  readonly kind: 'contract-provider' | 'entrypoint-file' | 'exported-boundary';
  readonly reason: string;
  readonly exposedSymbols: readonly string[];
  readonly exposedContracts: readonly string[];
  readonly loc: Loc;
}

export interface AffectedTestsSummary {
  readonly totalTestFiles: number;
  readonly selectedTestFiles: number;
  readonly provedCount: number;
  readonly heuristicCount: number;
  readonly uncoveredEntrypointsCount: number;
  readonly reductionRatio: number;
  readonly compilerBacked: boolean;
  readonly compilerBuildComplete: boolean | null;
}

export interface AffectedTestsReport {
  readonly sourceId: string;
  readonly baseCommit: string;
  readonly afterCommit: string;
  readonly diffKind: 'working-tree' | 'commit-range';
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly changedFiles: readonly string[];
  readonly changedNonTestFiles: readonly string[];
  readonly changedTestFiles: readonly string[];
  readonly provedTests: readonly AffectedTestEntry[];
  readonly heuristicTests: readonly AffectedTestEntry[];
  readonly uncoveredEntrypoints: readonly UncoveredEntrypointEntry[];
  readonly summary: AffectedTestsSummary;
  readonly suggestedCommand: string | null;
  readonly elapsedMs: number;
}

export interface SelectAffectedTestsInput {
  readonly sourceId: string;
  readonly baseSnapshot: OpenSnapshot;
  readonly workingTree?: WorkingTreeOverlay | null;
  readonly afterSnapshot?: OpenSnapshot | null;
  readonly afterSymbols?: SymbolIndex | null;
  readonly afterPrecise?: PreciseIndex | null;
  readonly afterLinks?: SourceLinks | null;
  /** Optional explicit list of changed repo-relative paths (overrides snapshot diffing). */
  readonly changedPaths?: readonly string[];
  readonly prefixes?: readonly string[];
  readonly maxHops?: number;
  readonly archDepth?: number;
  readonly baseRef?: string;
  readonly headRef?: string;
}

const DEFAULT_MAX_HOPS = 5;
const HARD_MAX_HOPS = 8;
const ENTRYPOINT_BASENAME_RE =
  /^(?:main|index|server|app|cli|router|routes|handler|handlers|lib)\.[a-z0-9]+$/i;
const RESOLVE_EXTS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
];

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

function isAllowedPath(path: string, prefixes?: readonly string[]): boolean {
  if (safeRelPath(path) !== path || excludeReason(path) !== null || overlaySensitiveEntry(path)) {
    return false;
  }
  if (!prefixes || prefixes.length === 0) return true;
  return inPrefixes(path, prefixes);
}

function stemOfPath(path: string): string {
  const base = path.split('/').pop() ?? '';
  return base
    .replace(/\.(?:test|spec)\.[^.]+$/i, '')
    .replace(/_test\.[^.]+$/i, '')
    .replace(/^test_/i, '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase();
}

function resolveImportToFile(
  fromPath: string,
  spec: string,
  allPaths: ReadonlySet<string>,
): string | null {
  if (!spec || spec.includes('\0')) return null;
  if (spec.startsWith('.')) {
    const dir = posix.dirname(fromPath);
    const joined = posix.normalize(dir === '.' ? spec : `${dir}/${spec}`);
    const strippedJs = joined.replace(/\.(?:[cm]?js|jsx)$/, '');
    const candidates = [joined, strippedJs];
    for (const base of candidates) {
      for (const ext of RESOLVE_EXTS) {
        const c = `${base}${ext}`;
        if (allPaths.has(c)) return c;
      }
      for (const idxExt of ['.ts', '.tsx', '.js', '.jsx', '.py']) {
        const idx = `${base}/index${idxExt}`;
        if (allPaths.has(idx)) return idx;
      }
    }
  }
  // Python dotted module or Rust `crate::mod` resolution (best-effort suffix lookup).
  if (spec.startsWith('crate::')) {
    const segs = spec.slice(7).split('::').filter(Boolean);
    if (segs.length > 0) {
      const modRel = segs.slice(0, Math.min(2, segs.length)).join('/');
      for (const p of allPaths) {
        if (
          p.endsWith(`/${modRel}.rs`) ||
          p === `${modRel}.rs` ||
          p.endsWith(`/${modRel}/mod.rs`)
        ) {
          return p;
        }
      }
    }
  }
  return null;
}

function buildSuggestedCommand(
  selectedPaths: readonly string[],
  snapshot: OpenSnapshot,
): string | null {
  if (selectedPaths.length === 0) return null;
  const bounded = selectedPaths.slice(0, 12);
  const firstExt = extname(bounded[0] ?? '').toLowerCase();
  if (firstExt === '.py') {
    return `pytest ${bounded.join(' ')}`;
  }
  if (firstExt === '.go') {
    const pkgs = [...new Set(bounded.map((p) => `./${posix.dirname(p)}`))].sort();
    return `go test ${pkgs.join(' ')}`;
  }
  if (firstExt === '.rs') {
    return 'cargo test';
  }
  // Detect vitest vs node:test from root/workspace package.json.
  const pkgRead = snapshot.read('package.json');
  const pkgText = pkgRead?.text ?? '';
  if (pkgText.includes('vitest')) {
    return `pnpm vitest run ${bounded.join(' ')}`;
  }
  return `node --test ${bounded.join(' ')}`;
}

/**
 * Selects minimal affected tests for a working-tree overlay or commit-range diff,
 * distinguishing proved-affected tests, heuristic-affected tests, and uncovered entrypoints.
 */
export function selectAffectedTests(input: SelectAffectedTestsInput): AffectedTestsReport {
  const started = performance.now();
  const maxHops = Math.max(
    1,
    Math.min(HARD_MAX_HOPS, Math.floor(input.maxHops ?? DEFAULT_MAX_HOPS)),
  );
  const archDepth = Math.max(1, Math.min(4, Math.floor(input.archDepth ?? 2)));

  let baseSnapshot = input.baseSnapshot;
  let workingTree = input.workingTree ?? null;
  if (isOverlaidSnapshot(baseSnapshot)) {
    workingTree = workingTree ?? baseSnapshot.workingTree;
    baseSnapshot = baseSnapshot.baseSnapshot;
  }

  let afterSnapshot: OpenSnapshot;
  let diffKind: 'working-tree' | 'commit-range';
  if (input.afterSnapshot) {
    afterSnapshot = input.afterSnapshot;
    diffKind = 'commit-range';
  } else if (workingTree) {
    afterSnapshot = workingTree.wrapSnapshot(baseSnapshot);
    diffKind = 'working-tree';
  } else {
    afterSnapshot = baseSnapshot;
    diffKind = 'working-tree';
  }

  const symbols = input.afterSymbols ?? SymbolIndex.build(afterSnapshot);
  const precise = input.afterPrecise ?? null;
  const sourceLinks =
    input.afterLinks ?? extractLinks(input.sourceId, afterSnapshot, { deadlineMs: 1_500 });

  const allPaths = new Set<string>();
  const lineCounts = new Map<string, number>();
  const allTestPaths: string[] = [];
  for (const mf of afterSnapshot.manifest.files) {
    if (!isAllowedPath(mf.path, input.prefixes)) continue;
    allPaths.add(mf.path);
    lineCounts.set(mf.path, Math.max(1, mf.lines));
    if (isTestLikePath(mf.path)) allTestPaths.push(mf.path);
  }
  allTestPaths.sort();
  const testPathSet = new Set(allTestPaths);

  // Determine changed paths.
  const changedSet = new Set<string>();
  if (input.changedPaths && input.changedPaths.length > 0) {
    for (const p of input.changedPaths) {
      const clean = safeRelPath(p);
      if (clean && isAllowedPath(clean, input.prefixes)) changedSet.add(clean);
    }
  } else if (diffKind === 'working-tree' && workingTree) {
    for (const entry of workingTree.summary().files) {
      if (isAllowedPath(entry.path, input.prefixes)) changedSet.add(entry.path);
    }
  } else if (afterSnapshot !== baseSnapshot) {
    const baseSha = new Map<string, string>();
    for (const mf of baseSnapshot.manifest.files) baseSha.set(mf.path, mf.sha256);
    const afterSha = new Map<string, string>();
    for (const mf of afterSnapshot.manifest.files) {
      afterSha.set(mf.path, mf.sha256);
      if (baseSha.get(mf.path) !== mf.sha256 && isAllowedPath(mf.path, input.prefixes)) {
        changedSet.add(mf.path);
      }
    }
    for (const mf of baseSnapshot.manifest.files) {
      if (!afterSha.has(mf.path) && isAllowedPath(mf.path, input.prefixes)) {
        changedSet.add(mf.path);
      }
    }
  }

  const changedFiles = [...changedSet].sort();
  const changedTestFiles = changedFiles.filter((p) => testPathSet.has(p));
  const changedNonTestFiles = changedFiles.filter((p) => !testPathSet.has(p));

  interface AccTest {
    tier: AffectedTestTier;
    backend: AffectedTestEntry['backend'];
    minHops: number;
    reasons: Set<string>;
    reachedFrom: Set<string>;
  }
  const testAcc = new Map<string, AccTest>();

  const recordTest = (
    testPath: string,
    tier: AffectedTestTier,
    backend: AffectedTestEntry['backend'],
    hops: number,
    reason: string,
    origin: string,
  ): void => {
    if (!testPathSet.has(testPath)) return;
    const prev = testAcc.get(testPath);
    if (!prev) {
      testAcc.set(testPath, {
        tier,
        backend,
        minHops: hops,
        reasons: new Set([reason]),
        reachedFrom: new Set([origin]),
      });
      return;
    }
    if (tier === 'proved' && prev.tier === 'heuristic') {
      prev.tier = 'proved';
      prev.backend = backend;
      prev.minHops = hops;
    } else if (tier === prev.tier) {
      if (hops < prev.minHops) prev.minHops = hops;
      if (backend === 'direct' || (backend === 'compiler' && prev.backend !== 'direct')) {
        prev.backend = backend;
      }
    }
    prev.reasons.add(reason);
    prev.reachedFrom.add(origin);
  };

  // 1. Directly modified test files are always proved (0 hops).
  for (const tp of changedTestFiles) {
    recordTest(tp, 'proved', 'direct', 0, 'directly-modified-test', tp);
  }

  // 2. Transitive reverse production impact from changed non-test files.
  const prodHop = new Map<string, { hops: number; origin: string }>();
  for (const p of changedNonTestFiles) {
    prodHop.set(p, { hops: 0, origin: p });
  }

  if (changedNonTestFiles.length > 0) {
    const impact = analyzeTransitiveImpact({
      sourceId: input.sourceId,
      snapshot: afterSnapshot,
      symbols,
      precise,
      sourceLinks,
      paths: changedNonTestFiles,
      direction: 'reverse',
      maxHops,
      archDepth,
      prefixes: input.prefixes,
    });
    for (const p of impact.affectedFiles) {
      if (!prodHop.has(p)) {
        prodHop.set(p, { hops: 1, origin: changedNonTestFiles[0] ?? p });
      }
    }
    for (const pathObj of impact.shortestPaths) {
      for (const hop of pathObj.hops) {
        const existing = prodHop.get(hop.path);
        const seedOrigin = pathObj.hops[0]?.path ?? hop.path;
        if (!existing || hop.step < existing.hops) {
          prodHop.set(hop.path, { hops: hop.step, origin: seedOrigin });
        }
      }
    }
  }

  // 3. Build reverse static import graph across ALL files (including test files and test helpers).
  const importersOf = new Map<string, string[]>();
  for (const sf of symbols.files) {
    if (!allPaths.has(sf.path)) continue;
    for (const imp of sf.imports) {
      const target = resolveImportToFile(sf.path, imp.from, allPaths);
      if (!target || target === sf.path) continue;
      const list = importersOf.get(target);
      if (list) {
        if (!list.includes(sf.path)) list.push(sf.path);
      } else {
        importersOf.set(target, [sf.path]);
      }
    }
  }

  // Reverse BFS from changed non-test files through resolved import edges to test files.
  if (changedNonTestFiles.length > 0) {
    const queue: Array<{ path: string; hops: number; origin: string }> = [];
    const seen = new Map<string, number>();
    for (const [p, info] of prodHop.entries()) {
      queue.push({ path: p, hops: info.hops, origin: info.origin });
      seen.set(p, info.hops);
    }
    let qi = 0;
    while (qi < queue.length && qi < 4_000) {
      const cur = queue[qi++] as { path: string; hops: number; origin: string };
      if (cur.hops >= maxHops) continue;
      const importers = importersOf.get(cur.path) ?? [];
      for (const impPath of importers) {
        const nextHops = cur.hops + 1;
        if (testPathSet.has(impPath)) {
          recordTest(impPath, 'proved', 'syntax', nextHops, `imports:${cur.path}`, cur.origin);
        }
        const prevHops = seen.get(impPath);
        if (prevHops === undefined || nextHops < prevHops) {
          seen.set(impPath, nextHops);
          queue.push({ path: impPath, hops: nextHops, origin: cur.origin });
        }
      }
    }
  }

  // 4. Compiler-proved (`PreciseIndex`) & syntax-resolved (`SymbolIndex`) test callers / references.
  const impactedProdPaths = [...prodHop.keys()];
  const possibleCallerFiles = new Map<string, Array<{ sym: string; origin: string }>>();

  for (const prodPath of impactedProdPaths) {
    const info = prodHop.get(prodPath) as { hops: number; origin: string };
    if (precise) {
      for (const pd of precise.declsInFile(prodPath)) {
        if (pd.overload) continue;
        const { sites } = precise.callers(pd.id);
        for (const s of sites) {
          if (testPathSet.has(s.path)) {
            recordTest(
              s.path,
              'proved',
              'compiler',
              info.hops + 1,
              `compiler-call:${pd.name}`,
              info.origin,
            );
          }
        }
        for (const r of precise.references(pd.id)) {
          if (testPathSet.has(r.path)) {
            recordTest(
              r.path,
              'proved',
              'compiler',
              info.hops + 1,
              `compiler-ref:${pd.name}`,
              info.origin,
            );
          }
        }
      }
    }

    for (const d of symbols.declsInFile(prodPath)) {
      if (d.local) continue;
      const callers = symbols.callers(d.id);
      for (const c of callers.resolved) {
        if (testPathSet.has(c.path)) {
          recordTest(
            c.path,
            'proved',
            'syntax',
            info.hops + 1,
            `resolved-call:${d.name}`,
            info.origin,
          );
        }
      }
      for (const c of callers.possible) {
        if (testPathSet.has(c.path)) {
          const list = possibleCallerFiles.get(c.path);
          if (list) list.push({ sym: d.name, origin: info.origin });
          else possibleCallerFiles.set(c.path, [{ sym: d.name, origin: info.origin }]);
        }
      }
    }
  }

  // 5. Heuristic matches: ambiguous/possible calls, contract consumers, and stem proximity.
  for (const [tp, hits] of possibleCallerFiles.entries()) {
    for (const h of hits.slice(0, 4)) {
      recordTest(tp, 'heuristic', 'syntax', 2, `possible-call:${h.sym}`, h.origin);
    }
  }

  // Contract endpoints provided by impacted prod files -> test files using same contract key.
  const providedKeysByOrigin = new Map<string, string>();
  for (const ep of sourceLinks.endpoints) {
    if (ep.role === 'provide' && prodHop.has(ep.path)) {
      const origin = prodHop.get(ep.path)?.origin ?? ep.path;
      providedKeysByOrigin.set(ep.key, origin);
    }
  }
  if (providedKeysByOrigin.size > 0) {
    for (const ep of sourceLinks.endpoints) {
      if (ep.role === 'use' && testPathSet.has(ep.path)) {
        const origin = providedKeysByOrigin.get(ep.key);
        if (origin) {
          recordTest(ep.path, 'heuristic', 'links', 2, `contract-consumer:${ep.key}`, origin);
        }
      }
    }
  }

  // Basename stem match (only when a changed non-test file has a distinctive >= 3 char stem).
  for (const changedPath of changedNonTestFiles) {
    const stem = stemOfPath(changedPath);
    if (
      stem.length < 3 ||
      stem === 'index' ||
      stem === 'main' ||
      stem === 'mod' ||
      stem === 'lib'
    ) {
      continue;
    }
    for (const tp of allTestPaths) {
      if (testAcc.get(tp)?.tier === 'proved') continue;
      if (stemOfPath(tp) === stem) {
        recordTest(tp, 'heuristic', 'stem', 1, `stem-match:${changedPath}`, changedPath);
      }
    }
  }

  const provedTests: AffectedTestEntry[] = [];
  const heuristicTests: AffectedTestEntry[] = [];
  for (const [tp, acc] of [...testAcc.entries()].sort(
    (a, b) => a[1].minHops - b[1].minHops || a[0].localeCompare(b[0]),
  )) {
    const entry: AffectedTestEntry = {
      path: tp,
      subsystem: subsystemOfPath(tp, archDepth),
      tier: acc.tier,
      backend: acc.backend,
      minHops: acc.minHops,
      reasons: [...acc.reasons].sort().slice(0, 6),
      reachedFrom: [...acc.reachedFrom].sort().slice(0, 8),
      loc: makeLoc(input.sourceId, afterSnapshot.commit, tp, 1, 1, lineCounts.get(tp) ?? 1),
    };
    if (acc.tier === 'proved') provedTests.push(entry);
    else heuristicTests.push(entry);
  }

  // 6. Identify changed non-test entrypoints with 0 proved or heuristic test coverage.
  const coveredOrigins = new Set<string>();
  for (const t of [...provedTests, ...heuristicTests]) {
    for (const o of t.reachedFrom) coveredOrigins.add(o);
  }
  const providersByPath = new Map<string, Endpoint[]>();
  for (const ep of sourceLinks.endpoints) {
    if (ep.role !== 'provide') continue;
    const list = providersByPath.get(ep.path);
    if (list) list.push(ep);
    else providersByPath.set(ep.path, [ep]);
  }

  const uncoveredEntrypoints: UncoveredEntrypointEntry[] = [];
  for (const p of changedNonTestFiles) {
    if (!allPaths.has(p)) continue; // deleted file
    if (coveredOrigins.has(p)) continue;
    const eps = providersByPath.get(p) ?? [];
    const exportedDecls = symbols.declsInFile(p).filter((d) => !d.local && d.exported);
    const base = p.split('/').pop() ?? '';
    const isEntry = ENTRYPOINT_BASENAME_RE.test(base);
    if (eps.length === 0 && !isEntry && exportedDecls.length === 0) continue;

    const kind: UncoveredEntrypointEntry['kind'] =
      eps.length > 0 ? 'contract-provider' : isEntry ? 'entrypoint-file' : 'exported-boundary';
    const reason =
      kind === 'contract-provider'
        ? `Changed contract provider (${eps.length} endpoint(s)) has 0 affected tests covering it.`
        : kind === 'entrypoint-file'
          ? `Changed entrypoint file has 0 affected tests covering it.`
          : `Changed exported module (${exportedDecls.length} export(s)) has 0 affected tests covering it.`;
    const firstLine = eps[0]?.line ?? exportedDecls[0]?.line ?? 1;
    uncoveredEntrypoints.push({
      path: p,
      subsystem: subsystemOfPath(p, archDepth),
      kind,
      reason,
      exposedSymbols: exportedDecls.slice(0, 6).map((d) => d.name),
      exposedContracts: eps.slice(0, 6).map((e) => e.key),
      loc: makeLoc(
        input.sourceId,
        afterSnapshot.commit,
        p,
        firstLine,
        firstLine,
        lineCounts.get(p) ?? 1,
      ),
    });
  }

  const selectedCount = provedTests.length + heuristicTests.length;
  const totalTestFiles = allTestPaths.length;
  const reductionRatio =
    totalTestFiles > 0
      ? Math.round(((totalTestFiles - selectedCount) / totalTestFiles) * 1000) / 1000
      : 0;

  const orderedSelected = [...provedTests.map((t) => t.path), ...heuristicTests.map((t) => t.path)];

  return {
    sourceId: input.sourceId,
    baseCommit: baseSnapshot.commit,
    afterCommit: afterSnapshot.commit,
    diffKind,
    ...(input.baseRef ? { baseRef: input.baseRef } : {}),
    ...(input.headRef ? { headRef: input.headRef } : {}),
    changedFiles,
    changedNonTestFiles,
    changedTestFiles,
    provedTests,
    heuristicTests,
    uncoveredEntrypoints,
    summary: {
      totalTestFiles,
      selectedTestFiles: selectedCount,
      provedCount: provedTests.length,
      heuristicCount: heuristicTests.length,
      uncoveredEntrypointsCount: uncoveredEntrypoints.length,
      reductionRatio,
      compilerBacked: precise !== null,
      compilerBuildComplete: precise ? precise.buildComplete : null,
    },
    suggestedCommand: buildSuggestedCommand(orderedSelected, afterSnapshot),
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
