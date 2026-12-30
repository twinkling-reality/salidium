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
 * - `reach`: for each changed file by itself, whether a test stands behind it.
 *
 * Strictly read-only: never executes tests or shells out.
 */
import { extname, posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  inPrefixes,
  isTestLikePath,
  isTestPath,
  type Loc,
  langOf,
  overlaySensitiveEntry,
  safeRelPath,
} from '@salidium/views';
import { extractLinks } from '../links/extract.ts';
import type { Endpoint, SourceLinks } from '../links/types.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { isOverlaidSnapshot, notReadIn, type WorkingTreeOverlay } from '../repo/working-tree.ts';
import { mayHoldCode, type NotRead, notReadList } from '../review/notRead.ts';
import { snapshotChanges } from '../review/snapshotChanges.ts';
import { cutShort, SymbolIndex } from '../symbols/symbols.ts';
import { analyzeTransitiveImpact } from './impact.ts';
import { importersIn, type NotFollowed } from './importers.ts';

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

/** How tests reach one changed file, whatever they reach of the other changed files. */
export interface ChangedFileReach {
  readonly path: string;
  /**
   * `sure`: every step to a test is a resolved import or call. `by-name`: a step on each way, or the
   * name of the test alone, only points there. `own`: Rust, a test in a source file that loads it.
   */
  readonly by: 'sure' | 'by-name' | 'own' | 'none';
  /** The first of the tests, the sure ones when there are any, and how many there are. */
  readonly tests: readonly string[];
  readonly testCount: number;
}

export interface AffectedTestsSummary {
  readonly totalTestFiles: number;
  readonly selectedTestFiles: number;
  readonly provedCount: number;
  readonly heuristicCount: number;
  readonly uncoveredEntrypointsCount: number;
  /** The part of the tests that need not run. 0 when an edit that may hold code was not read. */
  readonly reductionRatio: number;
  readonly compilerBacked: boolean;
  readonly compilerBuildComplete: boolean | null;
  /** Whether no test can be missing from the list, as far as the code shows; `gaps` says why not. */
  readonly complete: boolean;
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
  readonly reach: readonly ChangedFileReach[];
  /** The edits that were not read. Tests that they affect are missing here. */
  readonly notRead: readonly NotRead[];
  readonly summary: AffectedTestsSummary;
  /** What was not followed, in sentences: a test can be missing from the list because of it. */
  readonly gaps: readonly string[];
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
  /** Time for the index of names, when it has to be made here. A gate gives `GATE_INDEX_MS`. */
  readonly indexMs?: number;
}

const DEFAULT_MAX_HOPS = 5;
const HARD_MAX_HOPS = 8;
const MAX_REACHED = 20_000;
/** Tests that are named for each changed file. */
const MAX_NAMED = 5;
const ENTRYPOINT_BASENAME_RE =
  /^(?:main|index|server|app|cli|router|routes|handler|handlers|lib)\.[a-z0-9]+$/i;
/** Files that no code loads. */
const NOT_CODE_RE =
  /\.(?:md|mdx|markdown|rst|txt|adoc|png|jpe?g|gif|svg|webp|ico|pdf|lock)$|(?:^|\/)(?:LICENSE|NOTICE|CODEOWNERS|\.gitignore)$/i;
/** Languages whose imports lead to all that uses a file. Java, for one, needs none inside a package. */
const FOLLOWED_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs)$/i;
const RUST_TEST_RE = /#\[(?:cfg\(test\)|(?:\w+::)*test)\]/;
/** Languages that hold tests and that `langOf` does not know. */
const OTHER_TEST_RE = /\.(?:vue|svelte|rb|php|exs?|scala|groovy|dart|lua|pl|t|sh|bats|ps1)$/i;

/** A test, or a helper beside the tests. Prose, data and examples are none. */
const isTestCode = (path: string): boolean =>
  isTestPath(path) && (langOf(path) !== null || OTHER_TEST_RE.test(path));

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

const listed = (items: readonly string[], max = 3): string =>
  items.slice(0, max).join(', ') + (items.length > max ? `, and ${items.length - max} more` : '');

/** Every selected test in one line, with one command for each language. */
function buildSuggestedCommand(
  selectedPaths: readonly string[],
  snapshot: OpenSnapshot,
): string | null {
  const word = (path: string): string =>
    /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
  const byRunner = new Map<string, string[]>();
  for (const path of selectedPaths) {
    const ext = extname(path).toLowerCase();
    const runner = ['.py', '.go', '.rs'].includes(ext) ? ext : '';
    byRunner.set(runner, [...(byRunner.get(runner) ?? []), word(path)]);
  }
  const commands = [...byRunner].map(([runner, words]) => {
    if (runner === '.py') return `pytest ${words.join(' ')}`;
    if (runner === '.go') {
      const folders = selectedPaths.filter((p) => p.endsWith('.go')).map((p) => posix.dirname(p));
      return `go test ${[...new Set(folders.map((dir) => word(`./${dir}`)))].sort().join(' ')}`;
    }
    if (runner === '.rs') return 'cargo test';
    // Detect vitest vs node:test from root/workspace package.json.
    const vitest = snapshot.read('package.json')?.text.includes('vitest') ?? false;
    return `${vitest ? 'pnpm vitest run' : 'node --test'} ${words.join(' ')}`;
  });
  return commands.length > 0 ? commands.join(' && ') : null;
}

/**
 * Whether a test loads this file, itself or over others. Then `selectAffectedTests` finds a sure test for
 * it, so a caller that wants to know no more than that need not wait for the whole search.
 */
export function isLoadedByTest(
  snapshot: OpenSnapshot,
  path: string,
  { maxHops = DEFAULT_MAX_HOPS, prefixes }: { maxHops?: number; prefixes?: readonly string[] } = {},
): boolean {
  const { into } = importersIn(snapshot);
  const seen = new Set([path]);
  let step = [path];
  for (let hop = 0; hop < Math.min(HARD_MAX_HOPS, maxHops) && step.length > 0; hop++) {
    const next: string[] = [];
    for (const { path: user } of step.flatMap((p) => into.get(p) ?? [])) {
      if (seen.has(user) || !isAllowedPath(user, prefixes)) continue;
      if (isTestCode(user)) return true;
      seen.add(user);
      next.push(user);
    }
    step = next;
  }
  return false;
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

  const symbols =
    input.afterSymbols ??
    SymbolIndex.build(
      afterSnapshot,
      input.indexMs === undefined ? {} : { deadlineMs: input.indexMs },
    );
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
    if (isTestCode(mf.path)) allTestPaths.push(mf.path);
  }
  allTestPaths.sort();
  const testPathSet = new Set(allTestPaths);

  let notRead: readonly NotRead[] = [];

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
    notRead = notReadIn(workingTree, input.prefixes);
  } else if (afterSnapshot !== baseSnapshot) {
    const pair = snapshotChanges(baseSnapshot, afterSnapshot, (p) =>
      isAllowedPath(p, input.prefixes),
    );
    for (const path of pair.paths) changedSet.add(path);
    notRead = pair.notRead;
  }
  notRead = notReadList([...notRead, ...cutShort(symbols)]);

  const changedFiles = [...changedSet].sort();
  const changedTestFiles = changedFiles.filter((p) => testPathSet.has(p));
  const changedNonTestFiles = changedFiles.filter((p) => !testPathSet.has(p));

  interface AccTest {
    tier: AffectedTestTier;
    backend: AffectedTestEntry['backend'];
    minHops: number;
    reasons: Set<string>;
    /** The files that the test uses itself, and whether that is sure. */
    uses: Map<string, boolean>;
  }
  const testAcc = new Map<string, AccTest>();

  const recordTest = (
    testPath: string,
    tier: AffectedTestTier,
    backend: AffectedTestEntry['backend'],
    hops: number,
    reason: string,
    used: string,
  ): void => {
    if (!testPathSet.has(testPath)) return;
    const prev = testAcc.get(testPath);
    if (!prev) {
      testAcc.set(testPath, {
        tier,
        backend,
        minHops: hops,
        reasons: new Set([reason]),
        uses: new Map([[used, tier === 'proved']]),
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
    if (tier === 'proved' || !prev.uses.has(used)) prev.uses.set(used, tier === 'proved');
  };

  /** A test that is in the list already, and what a name in it points to besides. */
  const pointsTo = (testPath: string, used: string): void => {
    const known = testAcc.get(testPath);
    if (known && !known.uses.has(used)) known.uses.set(used, false);
  };

  /** From each file to the ones that use it, and whether that is sure. */
  const usedBy = new Map<string, Map<string, boolean>>();
  const step = (from: string, to: string, sure: boolean): void => {
    if (from === to) return;
    const known = usedBy.get(from);
    if (!known) usedBy.set(from, new Map([[to, sure]]));
    else if (sure || !known.has(to)) known.set(to, sure);
  };

  // 1. Directly modified test files are always proved (0 hops).
  for (const tp of changedTestFiles) {
    recordTest(tp, 'proved', 'direct', 0, 'directly-modified-test', tp);
  }

  // 2. Transitive reverse production impact from changed non-test files.
  const prodHop = new Map<string, number>();
  for (const p of changedNonTestFiles) prodHop.set(p, 0);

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
      onStep: step,
    });
    for (const p of impact.affectedFiles) if (!prodHop.has(p)) prodHop.set(p, 1);
    for (const { hops } of impact.shortestPaths)
      for (const hop of hops)
        if (hop.step < (prodHop.get(hop.path) ?? Number.POSITIVE_INFINITY))
          prodHop.set(hop.path, hop.step);
  }

  // 3. Every file that loads a changed file, also one that is gone, up to the tests.
  const gone = changedFiles.filter((p) => !allPaths.has(p));
  const importers = importersIn(afterSnapshot, gone);
  const reached = new Set(changedFiles);
  /** Rust files with tests inside that load a changed file or are one. */
  const rustTests = new Set<string>();
  let stoppedEarly = false;
  if (changedFiles.length > 0) {
    const queue: Array<{ path: string; hops: number }> = [];
    const seen = new Map<string, number>();
    for (const [path, hops] of [
      ...prodHop.entries(),
      ...changedTestFiles.map((p) => [p, 0] as const),
    ]) {
      queue.push({ path, hops });
      seen.set(path, hops);
      reached.add(path);
    }
    let qi = 0;
    while (qi < queue.length) {
      if (qi >= MAX_REACHED) {
        stoppedEarly = true;
        break;
      }
      const cur = queue[qi++] as { path: string; hops: number };
      if (
        cur.path.endsWith('.rs') &&
        !testPathSet.has(cur.path) &&
        RUST_TEST_RE.test(afterSnapshot.read(cur.path)?.text ?? '')
      ) {
        rustTests.add(cur.path);
      }
      const loadedBy = (importers.into.get(cur.path) ?? []).filter((u) => allPaths.has(u.path));
      if (cur.hops >= maxHops) {
        if (loadedBy.some((u) => !seen.has(u.path))) stoppedEarly = true;
        continue;
      }
      for (const { path: impPath } of loadedBy) {
        const nextHops = cur.hops + 1;
        step(cur.path, impPath, true);
        if (testPathSet.has(impPath)) {
          recordTest(impPath, 'proved', 'syntax', nextHops, `imports:${cur.path}`, cur.path);
        }
        const prevHops = seen.get(impPath);
        if (prevHops === undefined || nextHops < prevHops) {
          seen.set(impPath, nextHops);
          reached.add(impPath);
          queue.push({ path: impPath, hops: nextHops });
        }
      }
    }
  }

  // 4. Compiler-proved (`PreciseIndex`) & syntax-resolved (`SymbolIndex`) test callers / references.
  const possibleCallerFiles = new Map<string, Array<{ sym: string; used: string }>>();

  for (const [prodPath, hops] of prodHop) {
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
              hops + 1,
              `compiler-call:${pd.name}`,
              prodPath,
            );
          }
        }
        for (const r of precise.references(pd.id)) {
          if (testPathSet.has(r.path)) {
            recordTest(r.path, 'proved', 'compiler', hops + 1, `compiler-ref:${pd.name}`, prodPath);
          }
        }
      }
    }

    for (const d of symbols.declsInFile(prodPath)) {
      if (d.local) continue;
      const callers = symbols.callers(d.id);
      for (const c of callers.resolved) {
        if (testPathSet.has(c.path)) {
          recordTest(c.path, 'proved', 'syntax', hops + 1, `resolved-call:${d.name}`, prodPath);
        }
      }
      for (const c of callers.possible) {
        if (testPathSet.has(c.path)) {
          const list = possibleCallerFiles.get(c.path);
          if (list) list.push({ sym: d.name, used: prodPath });
          else possibleCallerFiles.set(c.path, [{ sym: d.name, used: prodPath }]);
        }
      }
    }
  }

  // 5. Heuristic matches: ambiguous/possible calls, contract consumers, and stem proximity.
  for (const [tp, hits] of possibleCallerFiles.entries()) {
    for (const h of hits.slice(0, 4)) {
      recordTest(tp, 'heuristic', 'syntax', 2, `possible-call:${h.sym}`, h.used);
    }
    for (const h of hits.slice(4)) pointsTo(tp, h.used);
  }

  // Contract endpoints provided by impacted prod files -> test files using same contract key.
  const providersOf = new Map<string, Set<string>>();
  for (const ep of sourceLinks.endpoints) {
    if (ep.role === 'provide' && prodHop.has(ep.path))
      providersOf.set(ep.key, (providersOf.get(ep.key) ?? new Set()).add(ep.path));
  }
  if (providersOf.size > 0) {
    for (const ep of sourceLinks.endpoints) {
      if (ep.role === 'use' && testPathSet.has(ep.path)) {
        for (const provider of providersOf.get(ep.key) ?? [])
          recordTest(ep.path, 'heuristic', 'links', 2, `contract-consumer:${ep.key}`, provider);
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
      if (stemOfPath(tp) !== stem) continue;
      if (testAcc.get(tp)?.tier === 'proved') pointsTo(tp, changedPath);
      else {
        recordTest(tp, 'heuristic', 'stem', 1, `stem-match:${changedPath}`, changedPath);
      }
    }
  }

  // Which changed files stand before each file on the way, and so before each test. One bit for each
  // of them, for the ways of many files come together after a step or two.
  const changedBefore = (onlySure: boolean): Map<string, bigint> => {
    const before = new Map(changedFiles.map((p, i) => [p, 1n << BigInt(i)]));
    const queue = new Set(changedFiles);
    for (const path of queue) {
      queue.delete(path);
      const mine = before.get(path) ?? 0n;
      for (const [to, sure] of usedBy.get(path) ?? []) {
        if (onlySure && !sure) continue;
        const had = before.get(to) ?? 0n;
        if ((had | mine) === had) continue;
        before.set(to, had | mine);
        queue.add(to);
      }
    }
    return before;
  };
  const before = { sure: changedBefore(true), any: changedBefore(false) };
  const changedOf = (uses: Iterable<string>, way: Map<string, bigint>): string[] => {
    let bits = 0n;
    for (const path of uses) bits |= way.get(path) ?? 0n;
    return bits === 0n ? [] : changedFiles.filter((_, i) => (bits >> BigInt(i)) & 1n);
  };
  const testsOf = { sure: new Map<string, string[]>(), any: new Map<string, string[]>() };

  const provedTests: AffectedTestEntry[] = [];
  const heuristicTests: AffectedTestEntry[] = [];
  for (const [tp, acc] of [...testAcc.entries()].sort(
    (a, b) => a[1].minHops - b[1].minHops || a[0].localeCompare(b[0]),
  )) {
    const surely = [...acc.uses].filter(([, sure]) => sure).map(([path]) => path);
    const from = changedOf(acc.uses.keys(), before.any);
    for (const [to, changed] of [
      [testsOf.sure, changedOf(surely, before.sure)],
      [testsOf.any, from],
    ] as const)
      for (const path of changed) {
        const tests = to.get(path);
        if (tests) tests.push(tp);
        else to.set(path, [tp]);
      }
    const entry: AffectedTestEntry = {
      path: tp,
      subsystem: subsystemOfPath(tp, archDepth),
      tier: acc.tier,
      backend: acc.backend,
      minHops: acc.minHops,
      reasons: [...acc.reasons].sort().slice(0, 6),
      reachedFrom: from.slice(0, 8),
      loc: makeLoc(input.sourceId, afterSnapshot.commit, tp, 1, 1, lineCounts.get(tp) ?? 1),
    };
    if (acc.tier === 'proved') provedTests.push(entry);
    else heuristicTests.push(entry);
  }

  // 6. What can hide a test: imports that lead nowhere in the tests and in all they load, and files
  //    whose users the code does not show.
  const gaps: string[] = [];
  if (changedFiles.length > 0) {
    const loaded = new Set(allTestPaths);
    const lost: NotFollowed[] = [];
    for (const p of loaded) {
      for (const to of importers.out.get(p) ?? []) loaded.add(to);
      lost.push(...(importers.notFollowed.get(p) ?? []));
    }
    const nowhere = lost.filter((l) => l.spec !== null);
    const runtime = lost.filter((l) => l.spec === null);
    if (nowhere.length > 0)
      gaps.push(
        `Imports in tests, or in code that tests load, that lead to no file: ${listed(nowhere.map((l) => `${l.path}:${l.line} (${l.spec})`))}.`,
      );
    if (runtime.length > 0)
      gaps.push(
        `Tests, or code that tests load, take a file by a name made at run time: ${listed(runtime.map((l) => `${l.path}:${l.line}`))}.`,
      );
    const unread = allTestPaths.filter((p) => !FOLLOWED_RE.test(p));
    if (unread.length > 0) gaps.push(`Tests whose imports are not followed: ${listed(unread)}.`);
    const usersUnknown = changedNonTestFiles.filter(
      (p) =>
        !isTestLikePath(p) &&
        !NOT_CODE_RE.test(p) &&
        // Python runs the `__init__.py` of a package for every module in it.
        (!FOLLOWED_RE.test(p) || p.endsWith('/__init__.py')),
    );
    if (usersUnknown.length > 0)
      gaps.push(`Changed files whose users the imports do not show: ${listed(usersUnknown)}.`);
    const fixtures = [...reached].filter((p) => /(?:^|\/)conftest\.py$/.test(p)).sort();
    if (fixtures.length > 0)
      gaps.push(`pytest gives fixtures to tests that do not import them: ${listed(fixtures)}.`);
    if (rustTests.size > 0)
      gaps.push(
        `Tests that stand in a source file are not listed: ${listed([...rustTests].sort())}.`,
      );
    if (stoppedEarly)
      gaps.push(
        `Files that load the change were followed for ${maxHops} steps and there are more.`,
      );
    if (importers.notRead > 0)
      gaps.push(`The time was used up before the imports of ${importers.notRead} files were read.`);
  }

  // 7. Identify changed non-test entrypoints with 0 proved or heuristic test coverage.
  const own = new Set(changedOf(rustTests, before.any));
  const reach = changedNonTestFiles
    .filter((path) => allPaths.has(path))
    .map((path): ChangedFileReach => {
      const sure = testsOf.sure.get(path);
      const tests = sure ?? testsOf.any.get(path) ?? [];
      const by = sure ? 'sure' : own.has(path) ? 'own' : tests.length > 0 ? 'by-name' : 'none';
      return { path, by, tests: tests.slice(0, MAX_NAMED), testCount: tests.length };
    });
  const uncovered = new Set(reach.filter((r) => r.by === 'none').map((r) => r.path));
  const providersByPath = new Map<string, Endpoint[]>();
  for (const ep of sourceLinks.endpoints) {
    if (ep.role !== 'provide') continue;
    const list = providersByPath.get(ep.path);
    if (list) list.push(ep);
    else providersByPath.set(ep.path, [ep]);
  }

  const uncoveredEntrypoints: UncoveredEntrypointEntry[] = [];
  for (const p of changedNonTestFiles) {
    if (!uncovered.has(p) || isTestLikePath(p)) continue;
    const eps = providersByPath.get(p) ?? [];
    const exportedDecls = symbols.declsInFile(p).filter((d) => !d.local && d.exported);
    const base = p.split('/').pop() ?? '';
    const isEntry = ENTRYPOINT_BASENAME_RE.test(base);
    if (eps.length === 0 && !isEntry && exportedDecls.length === 0) continue;

    const kind: UncoveredEntrypointEntry['kind'] =
      eps.length > 0 ? 'contract-provider' : isEntry ? 'entrypoint-file' : 'exported-boundary';
    const what =
      kind === 'contract-provider'
        ? `contract provider (${eps.length} endpoint(s))`
        : kind === 'entrypoint-file'
          ? `entrypoint file`
          : `exported module (${exportedDecls.length} export(s))`;
    const reason =
      gaps.length === 0
        ? `Changed ${what} has 0 affected tests covering it.`
        : `No affected test was found for this changed ${what}. One can be missing: not everything could be followed.`;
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
    totalTestFiles > 0 && !notRead.some(mayHoldCode)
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
    reach,
    notRead,
    summary: {
      totalTestFiles,
      selectedTestFiles: selectedCount,
      provedCount: provedTests.length,
      heuristicCount: heuristicTests.length,
      uncoveredEntrypointsCount: uncoveredEntrypoints.length,
      reductionRatio,
      compilerBacked: precise !== null,
      compilerBuildComplete: precise ? precise.buildComplete : null,
      complete: gaps.length === 0,
    },
    gaps,
    suggestedCommand: buildSuggestedCommand(orderedSelected, afterSnapshot),
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
