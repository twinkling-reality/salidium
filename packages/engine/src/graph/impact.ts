/**
 * Deterministic bounded multi-hop transitive blast-radius and shortest impact-path analyzer.
 *
 * Propagates reverse (callers/consumers) and/or forward (callees/implementations/providers)
 * impact from changed declarations, files, or contract boundaries to affected entrypoints and
 * subsystems, preserving per-hop compiler `complete: true | false` soundness honesty at every step.
 */
import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  isTestLikePath,
  isTestPath,
  type Lang,
  type Loc,
  langOf,
  overlaySensitiveEntry,
  safeRelPath,
} from '@salidium/views';
import { extractLinks } from '../links/extract.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { Endpoint, SourceLinks } from '../links/types.ts';
import { languageOf } from '../precise/coverage.ts';
import type { PreciseDecl } from '../precise/extract.ts';
import type { PreciseIndex, TierReason } from '../precise/index.ts';
import { firstNames } from '../precise/notes.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import type { Decl, How, Site, SymbolIndex } from '../symbols/symbols.ts';
import { importersIn } from './importers.ts';
import { buildPolyglotStructuralIndex, type PolyglotStructuralIndex } from './polyglot.ts';
import { useFinder } from './uses.ts';

export type ImpactDirection = 'reverse' | 'forward' | 'both';
/** `use`: named there in another way than by a call that the index follows. */
export type ImpactEdgeKind = 'seed' | 'call' | 'use' | 'implementation' | 'import' | 'contract';

export interface ImpactHop {
  step: number;
  nodeId: string;
  symbolName: string;
  path: string;
  line: number;
  endLine: number;
  subsystem: string;
  edgeKind: ImpactEdgeKind;
  backend: 'compiler' | 'syntax' | 'links';
  complete: boolean;
  openSites: number;
  reasons: TierReason[];
  loc: Loc;
}

export interface ImpactPath {
  direction: 'reverse' | 'forward';
  targetKind: 'entrypoint' | 'subsystem' | 'contract' | 'symbol';
  targetLabel: string;
  targetSubsystem: string;
  targetLoc: Loc;
  hopCount: number;
  pathComplete: boolean;
  totalOpenSites: number;
  reasons: TierReason[];
  hops: ImpactHop[];
}

export interface AffectedEntrypoint {
  kind: 'contract-provider' | 'exported-root' | 'entrypoint-file';
  label: string;
  path: string;
  subsystem: string;
  loc: Loc;
  minHops: number;
  /** Whether a way leads here on which every step is a resolved call or import. */
  sure: boolean;
  pathComplete: boolean;
  openSites: number;
  shortestPath: ImpactHop[];
}

export interface TransitiveImpactSeed {
  label: string;
  path: string;
  line: number;
  subsystem: string;
  loc: Loc;
}

export interface TransitiveImpactInput {
  sourceId: string;
  snapshot: OpenSnapshot;
  symbols: SymbolIndex;
  precise?: PreciseIndex | null;
  sourceLinks?: SourceLinks | null;
  workspaceLinks?: WorkspaceLinks | null;
  polyglot?: PolyglotStructuralIndex | null;
  /**
   * Seed targets: one or more symbols, file paths, explicit locations, or contract keys. `symbol`
   * together with `path` means the declarations of that name in that file, and nothing else in it.
   */
  symbol?: string;
  symbolsList?: readonly string[];
  /** The names above mean the declarations in these files only, not every one of the same name. */
  symbolPaths?: readonly string[];
  path?: string;
  paths?: readonly string[];
  line?: number;
  contractKey?: string;
  direction?: ImpactDirection;
  /** Leaves out the uses that are no calls. */
  onlyCalls?: boolean;
  maxHops?: number;
  maxVisited?: number;
  maxPaths?: number;
  archDepth?: number;
  prefixes?: readonly string[];
  /** Told of each step from a file to one that uses it, also where another way was there first. */
  onStep?: (from: string, to: string, sure: boolean) => void;
}

/** A limit at which the walk stopped, and how much it knows to be behind it. */
export interface ImpactCut {
  what: 'steps' | 'places' | 'starts';
  limit: number;
  leftOut: number;
}

export interface TransitiveImpactResult {
  sourceId: string;
  commit: string;
  direction: ImpactDirection;
  seeds: TransitiveImpactSeed[];
  maxDepthReached: number;
  affectedFiles: string[];
  /**
   * Files that use a place on the way and are not followed, because their path is that of a test, an
   * example or documentation. They are not in `affectedFiles`. Tests stand last.
   */
  testLikeFiles: string[];
  affectedSubsystems: string[];
  /** The ones among them that calls and imports reach. To the others, a name alone points on the way. */
  sureFiles: string[];
  affectedEntrypoints: AffectedEntrypoint[];
  /** How many there are, also when `affectedEntrypoints` names only the first of them. */
  affectedEntrypointCount: number;
  sureEntrypointCount: number;
  /** Empty when the walk went to its end. */
  cut: ImpactCut[];
  /** What a person has to know about this list: where it was cut, and what is not in it. */
  notes: string[];
  shortestPaths: ImpactPath[];
  soundness: {
    backend: 'compiler' | 'syntax';
    complete: boolean;
    buildComplete: boolean;
    openSites: number;
    reasons: TierReason[];
  };
  elapsedMs: number;
}

const DEFAULT_MAX_HOPS = 5;
const HARD_MAX_HOPS = 8;
const DEFAULT_MAX_VISITED = 2_000;
const HARD_MAX_VISITED = 4_000;
const MAX_STARTS = 500;
const DEFAULT_MAX_PATHS = 16;
const HARD_MAX_PATHS = 40;
const ENTRYPOINT_BASENAME_RE =
  /^(?:main|index|server|app|cli|router|routes|handler|handlers|lib)\.[a-z0-9]+$/i;

function isAllowed(path: string, prefixes?: readonly string[]): boolean {
  if (safeRelPath(path) !== path || excludeReason(path) !== null || overlaySensitiveEntry(path))
    return false;
  if (!prefixes || prefixes.length === 0) return true;
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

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
  const e = Math.max(s, Math.min(safeMax, Math.min(s + 24, Math.floor(endLine))));
  return { sourceId, commit, path, startLine: s, endLine: e };
}

interface GraphNodeRef {
  key: string;
  symbolName: string;
  path: string;
  line: number;
  endLine: number;
  exported: boolean;
  preciseId: number | null;
  symbolId: number | null;
  /** Null for code outside every declaration, which nothing calls. */
  callable: boolean | null;
}

/** What is known about the uses of one declaration. */
interface NodeCertainty {
  backend: 'compiler' | 'syntax';
  complete: boolean;
  openSites: number;
  reasons: TierReason[];
}

interface NeighborStep {
  node: GraphNodeRef;
  edgeKind: ImpactEdgeKind;
  backend: 'compiler' | 'syntax' | 'links';
  complete: boolean;
  openSites: number;
  reasons: TierReason[];
  /** The step follows a resolved call or import, and not only a name. */
  sure: boolean;
}

/** How a call was resolved when more than its name says where it goes. */
const RESOLVED = new Set<How>(['scope', 'import', 'this', 'namespace', 'static']);

/** Whether one file loads another, itself or through one file between them. */
export function loadsIn(snapshot: OpenSnapshot): (from: string, to: string) => boolean {
  const out = (path: string): readonly string[] => importersIn(snapshot).out.get(path) ?? [];
  return (from, to) =>
    from === to || out(from).includes(to) || out(from).some((between) => out(between).includes(to));
}

/** Whether a call surely goes to a declaration in the file `to`, and not only to one of that name. */
export function sureCall(site: Site, to: string, loads: ReturnType<typeof loadsIn>): boolean {
  if (RESOLVED.has(site.how)) return true;
  // The only one of its name counts where the file has it at hand.
  if (site.how !== 'unique') return false;
  // In these languages a file needs no import for what stands in its own folder.
  const near = /\.(?:go|java|kts?)$/.test(to) && posix.dirname(site.path) === posix.dirname(to);
  return near || loads(site.path, to);
}

const inEnglish = (n: number): string => n.toLocaleString('en-US');

/** Here a bare `need(x)` can mean a method of a parent class or of a static import. */
const BARE_CALL_OF_A_METHOD: ReadonlySet<Lang> = new Set([
  'java',
  'kotlin',
  'csharp',
  'swift',
  'c',
]);

function impactNotes(
  cut: ImpactCut[],
  otherwiseUsed: string[],
  foundByName: string[],
  outside: string[],
  unassigned: ReadonlyMap<string, string>,
): string[] {
  const notes = cut.map(({ what, limit, leftOut }) => {
    const more = `${inEnglish(leftOut)} more ${leftOut === 1 ? 'place is' : 'places are'}`;
    if (what === 'steps')
      return `Salidium followed ${limit} ${limit === 1 ? 'step' : 'steps'} and stopped. At least ${more} affected behind them.`;
    if (what === 'places')
      return `Salidium stopped at ${inEnglish(limit)} places. At least ${more} affected.`;
    return `Salidium started from the first ${inEnglish(limit)} declarations. ${inEnglish(leftOut)} more were left out.`;
  });
  if (otherwiseUsed.length > 0)
    notes.push(
      `Salidium follows calls. A place that uses ${firstNames(otherwiseUsed)} in another way, for example as a type or as a value, is not in this list.`,
    );
  if (foundByName.length > 0)
    notes.push(
      `Salidium looked by name for the places that use ${firstNames(foundByName)} without a call, for example as a type or as a value. One can be missing.`,
    );
  if (outside.length > 0)
    notes.push(
      `The same name stands in ${firstNames(outside)}. Salidium does not follow calls there.`,
    );
  if (unassigned.size > 0) {
    const paths = [...unassigned.keys()].sort();
    const names = [...new Set(unassigned.values())].sort();
    const one = paths.length === 1;
    notes.push(
      `${firstNames(paths)} ${one ? 'calls' : 'call'} something of the same name (${firstNames(names)}), and Salidium could not tell what. ${one ? 'It is' : 'They are'} not in this list.`,
    );
  }
  return notes;
}

function isEntrypointFile(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  return ENTRYPOINT_BASENAME_RE.test(base);
}

/**
 * Computes deterministic bounded multi-hop transitive blast radius and shortest impact paths
 * from changed declarations, files, or contract boundaries to affected entrypoints and subsystems.
 */
const POLYGLOT_CACHE = new WeakMap<SymbolIndex, Map<string, PolyglotStructuralIndex>>();

function getCachedPolyglot(
  sourceId: string,
  snapshot: OpenSnapshot,
  symbols: SymbolIndex,
  prefixes?: readonly string[],
): PolyglotStructuralIndex {
  const key = prefixes && prefixes.length > 0 ? prefixes.join('\u0001') : '*';
  let byPrefix = POLYGLOT_CACHE.get(symbols);
  const hit = byPrefix?.get(key);
  if (hit) return hit;
  const built = buildPolyglotStructuralIndex({ sourceId, snapshot, symbols, prefixes });
  if (!byPrefix) {
    byPrefix = new Map();
    POLYGLOT_CACHE.set(symbols, byPrefix);
  }
  byPrefix.set(key, built);
  return built;
}

export function analyzeTransitiveImpact(input: TransitiveImpactInput): TransitiveImpactResult {
  const started = performance.now();
  const direction: ImpactDirection = input.direction ?? 'reverse';
  const maxHops = Math.max(
    1,
    Math.min(HARD_MAX_HOPS, Math.floor(input.maxHops ?? DEFAULT_MAX_HOPS)),
  );
  const maxVisited = Math.max(
    8,
    Math.min(HARD_MAX_VISITED, Math.floor(input.maxVisited ?? DEFAULT_MAX_VISITED)),
  );
  const maxPaths = Math.max(
    1,
    Math.min(HARD_MAX_PATHS, Math.floor(input.maxPaths ?? DEFAULT_MAX_PATHS)),
  );
  const archDepth = Math.max(1, Math.min(4, Math.floor(input.archDepth ?? 2)));

  const { sourceId, snapshot, symbols } = input;
  const precise = input.precise ?? null;
  const sourceLinks = input.sourceLinks ?? extractLinks(sourceId, snapshot, { deadlineMs: 1_500 });
  const polyglot = input.polyglot ?? getCachedPolyglot(sourceId, snapshot, symbols, input.prefixes);

  const lineCounts = new Map<string, number>();
  const allowedNonTestPaths = new Set<string>();
  for (const mf of snapshot.manifest.files) {
    if (isAllowed(mf.path, input.prefixes)) {
      lineCounts.set(mf.path, Math.max(1, mf.lines));
      if (!isTestLikePath(mf.path)) allowedNonTestPaths.add(mf.path);
    }
  }

  const maxLinesOf = (p: string): number => lineCounts.get(p) ?? 1;
  const isAllowedProd = (p: string): boolean => allowedNonTestPaths.has(p);
  const testLikeFiles = new Set<string>();
  const askedOpen = new Set<string>();
  const unassigned = new Map<string, string>();
  const isFollowed = (p: string): boolean => {
    if (!isAllowedProd(p) && lineCounts.has(p)) testLikeFiles.add(p);
    return isAllowedProd(p);
  };

  // Group protocol providers and consumers by path and key.
  const providersByPath = new Map<string, Endpoint[]>();
  const usesByPath = new Map<string, Endpoint[]>();
  const usesByKey = new Map<string, Endpoint[]>();
  const providesByKey = new Map<string, Endpoint[]>();
  for (const ep of sourceLinks.endpoints) {
    if (!isAllowed(ep.path, input.prefixes) || isTestLikePath(ep.path)) continue;
    if (ep.role === 'provide') {
      const byPath = providersByPath.get(ep.path);
      if (byPath) byPath.push(ep);
      else providersByPath.set(ep.path, [ep]);
      const byKey = providesByKey.get(ep.key);
      if (byKey) byKey.push(ep);
      else providesByKey.set(ep.key, [ep]);
    } else if (ep.role === 'use') {
      const byPath = usesByPath.get(ep.path);
      if (byPath) byPath.push(ep);
      else usesByPath.set(ep.path, [ep]);
      const byKey = usesByKey.get(ep.key);
      if (byKey) byKey.push(ep);
      else usesByKey.set(ep.key, [ep]);
    }
  }

  // Helpers to map between PreciseDecl and SymbolIndex Decl.
  const matchPreciseDecl = (path: string, name: string, line: number): PreciseDecl | null => {
    if (!precise) return null;
    const near = precise
      .declsInFile(path)
      .filter((pd) => !pd.overload && pd.name === name && Math.abs(pd.line - line) <= 3);
    return near.sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))[0] ?? null;
  };
  /** A constant or a function inside a function belongs to that function. */
  const outerDecl = (decl: Decl | null | undefined): Decl | null => {
    let d = decl ?? null;
    while (d?.local) d = d.container === null ? null : (symbols.decls[d.container] ?? null);
    return d;
  };

  const matchSymbolDecl = (path: string, name: string, line: number): Decl | null => {
    const fileDecls = symbols.declsOfFile(path);
    return (
      fileDecls.find((d) => !d.local && d.name === name && Math.abs(d.line - line) <= 3) ?? null
    );
  };

  const nodeFromPrecise = (pd: PreciseDecl): GraphNodeRef => {
    const sd = matchSymbolDecl(pd.path, pd.name, pd.line);
    return {
      key: `p:${pd.id}`,
      symbolName: sd ? sd.qualified : pd.name,
      path: pd.path,
      line: pd.line,
      endLine: pd.endLine,
      exported: sd ? sd.exported : true,
      preciseId: pd.id,
      symbolId: sd ? sd.id : null,
      callable: sd
        ? sd.callable
        : pd.kind === 'function' || pd.kind === 'method' || pd.kind === 'constructor',
    };
  };

  const nodeFromSymbol = (sd: Decl): GraphNodeRef => {
    const path = symbols.pathOf(sd);
    const pd = matchPreciseDecl(path, sd.name, sd.line);
    return {
      key: pd ? `p:${pd.id}` : `s:${sd.id}`,
      symbolName: sd.qualified,
      path,
      line: pd ? pd.line : sd.line,
      endLine: pd ? pd.endLine : sd.endLine,
      exported: sd.exported,
      preciseId: pd ? pd.id : null,
      symbolId: sd.id,
      callable: sd.callable,
    };
  };

  const lines = new Map<string, GraphNodeRef | null>();
  /** The declaration around a line. Kept, since many uses stand on the same lines. */
  const declaredAt = (path: string, line: number): GraphNodeRef | null => {
    const key = `${path}\0${line}`;
    let node = lines.get(key);
    if (node === undefined) {
      const pd = precise?.declAt(path, line);
      const around = pd ? precise?.outer(pd.id) : undefined;
      const sd = outerDecl(symbols.declAt(path, line));
      node = around && !around.overload ? nodeFromPrecise(around) : sd ? nodeFromSymbol(sd) : null;
      lines.set(key, node);
    }
    return node;
  };

  const nodeFromFileLine = (path: string, line: number, label?: string): GraphNodeRef => {
    const declared = declaredAt(path, line);
    if (declared) return declared;
    return {
      key: `f:${path}:${line}`,
      symbolName: label ?? path.split('/').pop() ?? path,
      path,
      line,
      endLine: line,
      exported: true,
      preciseId: null,
      symbolId: null,
      callable: null,
    };
  };

  /** A name that the compiler or the SCIP index cannot give, since it did not look at the file. */
  const onlyByName = (path: string): boolean =>
    precise !== null && !precise.covers(path) && coveredLanguages.has(languageOf(path));
  const coveredLanguages = new Set(precise?.meta.files.map((f) => languageOf(f.path)) ?? []);
  const anyOnlyByName = precise !== null && symbols.filesNow.some((f) => onlyByName(f.path));

  const finder = input.onlyCalls ? null : useFinder(snapshot, symbols);
  const loads = input.onlyCalls ? () => false : loadsIn(snapshot);

  // Collect seeds deterministically.
  const seedNodes: GraphNodeRef[] = [];
  const seenSeedKey = new Set<string>();
  const addSeed = (n: GraphNodeRef): void => {
    if (seenSeedKey.has(n.key) || !isAllowed(n.path, input.prefixes) || isTestLikePath(n.path))
      return;
    seenSeedKey.add(n.key);
    seedNodes.push(n);
  };

  const symbolNames: string[] = [];
  // A file and a line are the place itself, whatever name comes with them.
  const symbol = input.path && input.line !== undefined ? undefined : input.symbol?.trim();
  if (symbol) symbolNames.push(symbol);
  for (const s of input.symbolsList ?? []) {
    if (s.trim().length > 0) symbolNames.push(s.trim());
  }

  const inFile = symbol ? input.path : undefined;
  const only = input.symbolPaths ?? (inFile ? [inFile] : null);
  const inPaths = only ? new Set(only) : null;
  for (const name of symbolNames) {
    const inIndex = new Set<string>();
    for (const pd of precise?.defs(name) ?? []) {
      if (pd.overload || precise?.outer(pd.id)?.id !== pd.id) continue;
      if (inPaths && !inPaths.has(pd.path)) continue;
      addSeed(nodeFromPrecise(pd));
      inIndex.add(pd.path);
    }
    for (const sd of symbols.defs(name)) {
      const p = symbols.pathOf(sd);
      if (inPaths && !inPaths.has(p)) continue;
      if (!sd.local && !inIndex.has(p)) addSeed(nodeFromSymbol(sd));
    }
  }

  const targetPaths: string[] = [];
  if (input.path && !inFile && isAllowed(input.path, input.prefixes)) targetPaths.push(input.path);
  for (const p of input.paths ?? []) {
    if (isAllowed(p, input.prefixes) && !targetPaths.includes(p)) targetPaths.push(p);
  }

  const tops = new Map<number, Decl>();
  for (const p of targetPaths) {
    if (!lineCounts.has(p)) continue;
    if (input.line !== undefined && p === input.path) {
      addSeed(nodeFromFileLine(p, input.line));
      continue;
    }
    const fileDecls = symbols.declsOfFile(p).filter((d) => !d.local);
    // A method is reached through a value of its class, so its callers never name the class.
    const topOf = (d: Decl): Decl => {
      let top = tops.get(d.id);
      if (top) return top;
      const way = [d];
      top = d;
      while (top.member && top.container !== null && !tops.has(top.id)) {
        top = symbols.decls[top.container] as Decl;
        way.push(top);
      }
      top = tops.get(top.id) ?? top;
      for (const w of way) tops.set(w.id, top);
      return top;
    };
    // What another file takes by its name goes out, whatever way: `save.load = load`, a loop, a getter.
    const kept = new Set(fileDecls.filter((d) => !topOf(d).exported).map((d) => topOf(d).name));
    const taken =
      finder && kept.size > 0 && kept.size < fileDecls.length ? finder.taken(p, kept) : null;
    const chosen = fileDecls.filter((d) => topOf(d).exported || taken?.has(topOf(d).name));
    const list = chosen.length > 0 ? chosen : fileDecls;
    for (const d of list) addSeed(nodeFromSymbol(d));
    if (list.length === 0) addSeed(nodeFromFileLine(p, 1));
  }

  if (input.contractKey && input.contractKey.trim().length > 0) {
    const ck = input.contractKey.trim();
    for (const ep of [...(providesByKey.get(ck) ?? []), ...(usesByKey.get(ck) ?? [])]) {
      addSeed(nodeFromFileLine(ep.path, ep.line, `${ep.kind}:${ep.key}`));
    }
  }

  seedNodes.sort(
    (a, b) =>
      a.path.localeCompare(b.path) || a.line - b.line || a.symbolName.localeCompare(b.symbolName),
  );

  const cutAt = new Map<ImpactCut['what'], ImpactCut>();
  if (seedNodes.length > MAX_STARTS) {
    const leftOut = seedNodes.length - MAX_STARTS;
    cutAt.set('starts', { what: 'starts', limit: MAX_STARTS, leftOut });
    seedNodes.length = MAX_STARTS;
  }

  /** Where each name is imported, and under which name. Made when it is needed. */
  let importers: Map<string, { path: string; local: string }[]> | null = null;
  const importersOf = (name: string): { path: string; local: string }[] => {
    if (!importers) {
      importers = new Map();
      for (const f of symbols.filesNow) {
        for (const { imported, local } of f.imports) {
          if (!imported || imported === '*' || !local) continue;
          const list = importers.get(imported);
          if (list) list.push({ path: f.path, local });
          else importers.set(imported, [{ path: f.path, local }]);
        }
      }
    }
    return importers.get(name) ?? [];
  };

  /**
   * Places that name a function and do not call it, such as `typeof price`. The compiler index counts
   * calls and values only, so these are looked for by name, in its own file and where it is imported.
   */
  const otherUses = (node: GraphNodeRef, callerFiles: ReadonlySet<string>): number => {
    const sd = node.symbolId === null ? undefined : symbols.decls[node.symbolId];
    if (!sd || sd.member) return 0;
    let n = symbols
      .refs(sd.name)
      .filter(
        (r) => r.path === node.path && !r.member && (r.line < sd.line || r.line > sd.endLine),
      ).length;
    for (const { path, local } of importersOf(sd.name)) {
      if (path === node.path || symbols.bindingOf(path, local) !== sd.id) continue;
      if (!callerFiles.has(path) || symbols.refs(local).some((r) => r.path === path && !r.member))
        n++;
    }
    return n;
  };

  const certaintyOf = (node: GraphNodeRef, dir: 'reverse' | 'forward'): NodeCertainty => {
    if (!precise || node.preciseId === null) {
      // Code outside every declaration has no callers that could be missing.
      if (precise?.covers(node.path) && node.callable === null)
        return { backend: 'compiler', complete: precise.buildComplete, openSites: 0, reasons: [] };
      return { backend: 'syntax', complete: false, openSites: 0, reasons: ['build-partial'] };
    }
    const { sites, tier } = precise.callers(node.preciseId);
    const reasons = [...tier.reasons];
    let openSites = tier.open;
    if (node.callable === false) reasons.push('not-only-called');
    else if (tier.complete && dir === 'reverse') {
      const uses = otherUses(node, new Set(sites.map((site) => site.path)));
      if (uses > 0) reasons.push('not-only-called');
      openSites += uses;
    }
    if (dir === 'forward') {
      const open = precise
        .callsWithin(node.preciseId)
        .filter((call) => call.how === 'unresolved' || call.how === 'local').length;
      if (open > 0) reasons.push('unresolved-same-name');
      openSites += open;
    }
    return {
      backend: 'compiler',
      complete: reasons.length === 0 && precise.buildComplete,
      openSites,
      reasons,
    };
  };

  // Reverse polyglot file import map for non-decl fallback.
  const reversePolyglotImports = new Map<
    string,
    Array<{ fromPath: string; line: number; spec: string }>
  >();
  for (const e of polyglot.importEdges) {
    const list = reversePolyglotImports.get(e.toPath);
    if (list) list.push({ fromPath: e.fromPath, line: e.line, spec: e.specifier });
    else
      reversePolyglotImports.set(e.toPath, [
        { fromPath: e.fromPath, line: e.line, spec: e.specifier },
      ]);
  }

  const declOf = (node: GraphNodeRef): Decl | null =>
    node.symbolId === null ? null : (symbols.decls[node.symbolId] ?? null);

  const getReverseNeighbors = (cur: GraphNodeRef): NeighborStep[] => {
    const steps: NeighborStep[] = [];
    const seen = new Map<string, NeighborStep>();
    const pushStep = (s: NeighborStep): void => {
      const known = seen.get(s.node.key);
      if (known && s.sure) known.sure = true;
      if (s.node.key === cur.key || known) return;
      if (!isAllowedProd(s.node.path)) return;
      seen.set(s.node.key, s);
      steps.push(s);
    };

    if (precise && cur.preciseId !== null) {
      const { sites, tier } = precise.callers(cur.preciseId);
      for (const site of sites) {
        if (!isFollowed(site.path)) continue;
        const callerDecl = site.caller !== null ? precise.outer(site.caller) : null;
        const targetNode =
          callerDecl && !callerDecl.overload
            ? nodeFromPrecise(callerDecl)
            : nodeFromFileLine(site.path, site.line);
        pushStep({
          node: targetNode,
          edgeKind: site.via !== undefined ? 'implementation' : 'call',
          backend: 'compiler',
          complete: tier.complete && precise.buildComplete,
          openSites: tier.open,
          reasons: [...tier.reasons],
          sure: true,
        });
      }
    }
    if (cur.symbolId !== null && (cur.preciseId === null || anyOnlyByName)) {
      const symCallers = symbols.callers(cur.symbolId);
      for (const site of [...symCallers.resolved, ...symCallers.possible]) {
        if (!site.path || !isFollowed(site.path)) continue;
        if (cur.preciseId !== null && !onlyByName(site.path)) continue;
        const callerDecl = outerDecl(site.caller !== null ? symbols.decls[site.caller] : null);
        const targetNode = callerDecl
          ? nodeFromSymbol(callerDecl)
          : nodeFromFileLine(site.path, site.line);
        pushStep({
          node: targetNode,
          edgeKind: site.via !== undefined ? 'implementation' : 'call',
          backend: 'syntax',
          complete: false,
          openSites:
            site.how === 'ambiguous' || site.how === 'dynamic' ? Math.max(1, site.candidates) : 0,
          reasons: ['build-partial'],
          sure: sureCall(site, cur.path, loads),
        });
      }
    }
    const method = cur.symbolId === null ? undefined : symbols.decls[cur.symbolId];
    if (method?.member && !askedOpen.has(method.name)) {
      askedOpen.add(method.name);
      for (const site of symbols.openSitesNamed(method.name)) {
        if (site.how !== 'none' || site.qual !== 'none' || !isAllowedProd(site.path)) continue;
        const lang = langOf(site.path);
        if (lang && BARE_CALL_OF_A_METHOD.has(lang) && !precise?.covers(site.path))
          unassigned.set(site.path, site.name);
      }
    }
    const used = declOf(cur);
    for (const use of used && finder ? finder.usesOf(used) : []) {
      if (!isFollowed(use.path)) continue;
      pushStep({
        node: nodeFromFileLine(use.path, use.line),
        edgeKind: 'use',
        backend: 'syntax',
        complete: false,
        openSites: 0,
        reasons: ['build-partial'],
        sure: true,
      });
    }
    if (cur.symbolId !== null && cur.preciseId === null) {
      // Polyglot interface propagation: if `cur` implements a Rust trait / Python Protocol / Go interface,
      // callers of that interface can reach `cur`.
      const ifaceIds = polyglot.interfacesByImplId.get(cur.symbolId) ?? [];
      for (const ifaceId of ifaceIds) {
        const iface = symbols.decls[ifaceId];
        if (!iface) continue;
        pushStep({
          node: nodeFromSymbol(iface),
          edgeKind: 'implementation',
          backend: 'syntax',
          complete: false,
          openSites: 0,
          reasons: ['build-partial'],
          sure: false,
        });
      }
    }

    // Intra-source protocol contract propagation: if current file provides endpoint K, step to consumer files calling K.
    const providedHere = providersByPath.get(cur.path) ?? [];
    for (const prov of providedHere) {
      for (const consumer of usesByKey.get(prov.key) ?? []) {
        if (consumer.path === cur.path) continue;
        pushStep({
          node: nodeFromFileLine(consumer.path, consumer.line, `${consumer.kind}:${consumer.key}`),
          edgeKind: 'contract',
          backend: 'links',
          complete: (providesByKey.get(prov.key)?.length ?? 0) === 1,
          openSites:
            (providesByKey.get(prov.key)?.length ?? 0) === 1
              ? 0
              : (providesByKey.get(prov.key)?.length ?? 1),
          reasons: [],
          sure: false,
        });
      }
    }

    // Polyglot file-level reverse imports when no symbol callers were found in non-TS files.
    if (steps.length === 0) {
      for (const imp of reversePolyglotImports.get(cur.path) ?? []) {
        pushStep({
          node: nodeFromFileLine(imp.fromPath, imp.line),
          edgeKind: 'import',
          backend: 'syntax',
          complete: false,
          openSites: 0,
          reasons: ['build-partial'],
          sure: true,
        });
      }
    }

    steps.sort(
      (a, b) =>
        a.node.path.localeCompare(b.node.path) ||
        a.node.line - b.node.line ||
        a.node.symbolName.localeCompare(b.node.symbolName),
    );
    return steps;
  };

  const getForwardNeighbors = (cur: GraphNodeRef): NeighborStep[] => {
    const steps: NeighborStep[] = [];
    const seen = new Set<string>();
    const pushStep = (s: NeighborStep): void => {
      if (s.node.key === cur.key || seen.has(s.node.key)) return;
      if (!isAllowed(s.node.path, input.prefixes) || isTestLikePath(s.node.path)) return;
      seen.add(s.node.key);
      steps.push(s);
    };

    if (precise && cur.preciseId !== null) {
      const { tier } = precise.callers(cur.preciseId);
      for (const call of precise.callsWithin(cur.preciseId)) {
        for (const tid of call.targets) {
          const td = precise.outer(tid);
          if (!td || td.overload || isTestLikePath(td.path) || !isAllowed(td.path, input.prefixes))
            continue;
          const targetTier = precise.callers(td.id).tier;
          pushStep({
            node: nodeFromPrecise(td),
            edgeKind: 'call',
            backend: 'compiler',
            complete: targetTier.complete && precise.buildComplete,
            openSites: targetTier.open,
            reasons: [...targetTier.reasons],
            sure: true,
          });
        }
      }
      for (const impl of precise.implementations(cur.preciseId)) {
        if (impl.overload || isTestLikePath(impl.path) || !isAllowed(impl.path, input.prefixes))
          continue;
        pushStep({
          node: nodeFromPrecise(impl),
          edgeKind: 'implementation',
          backend: 'compiler',
          complete: tier.complete && precise.buildComplete,
          openSites: tier.open,
          reasons: [...tier.reasons],
          sure: true,
        });
      }
    }
    if (cur.symbolId !== null && (cur.preciseId === null || anyOnlyByName)) {
      const curDecl = symbols.decls[cur.symbolId];
      if (curDecl) {
        for (const site of symbols.sitesIn(cur.path, curDecl.line, curDecl.endLine)) {
          if (site.target === null) continue;
          const td = symbols.decls[site.target];
          if (!td || td.local) continue;
          if (cur.preciseId !== null && !onlyByName(symbols.pathOf(td))) continue;
          pushStep({
            node: nodeFromSymbol(td),
            edgeKind: 'call',
            backend: 'syntax',
            complete: false,
            openSites: 0,
            reasons: ['build-partial'],
            sure: sureCall(site, symbols.pathOf(td), loads),
          });
        }
        // Polyglot trait/protocol/interface implementations.
        for (const impl of cur.preciseId === null
          ? (polyglot.implementationsByInterfaceId.get(cur.symbolId) ?? [])
          : []) {
          const idDecl = symbols.decls[impl.declId];
          if (idDecl) {
            pushStep({
              node: nodeFromSymbol(idDecl),
              edgeKind: 'implementation',
              backend: 'syntax',
              complete: false,
              openSites: 0,
              reasons: ['build-partial'],
              sure: false,
            });
          }
        }
      }
    }

    // Protocol consumer -> provider forward hop.
    for (const ep of usesByPath.get(cur.path) ?? []) {
      const provs = providesByKey.get(ep.key) ?? [];
      for (const prov of provs) {
        if (prov.path === cur.path) continue;
        pushStep({
          node: nodeFromFileLine(prov.path, prov.line, `${prov.kind}:${prov.key}`),
          edgeKind: 'contract',
          backend: 'links',
          complete: provs.length === 1,
          openSites: provs.length === 1 ? 0 : provs.length,
          reasons: [],
          sure: false,
        });
      }
    }

    steps.sort(
      (a, b) =>
        a.node.path.localeCompare(b.node.path) ||
        a.node.line - b.node.line ||
        a.node.symbolName.localeCompare(b.node.symbolName),
    );
    return steps;
  };

  const affectedFiles = new Set<string>();
  const affectedSubsystems = new Set<string>();
  const sureFiles = new Set<string>();
  const entrypointsMap = new Map<string, AffectedEntrypoint>();
  const shortestPaths: ImpactPath[] = [];
  const seenPathTarget = new Set<string>();
  const allReasons = new Set<TierReason>();
  let totalOpenSites = 0;
  let usedCompiler = false;
  let allHopsComplete = Boolean(precise && precise.buildComplete);
  let maxDepthReached = 0;
  const otherwiseUsed = new Set<string>();
  const foundByName = new Set<string>();
  const outside = new Set<string>();

  const seedSubsystems = new Set<string>(seedNodes.map((s) => subsystemOfPath(s.path, archDepth)));

  const toHop = (
    step: number,
    node: GraphNodeRef,
    edgeKind: ImpactEdgeKind,
    backend: 'compiler' | 'syntax' | 'links',
    complete: boolean,
    openSites: number,
    reasons: TierReason[],
  ): ImpactHop => ({
    step,
    nodeId: node.key,
    symbolName: node.symbolName,
    path: node.path,
    line: node.line,
    endLine: node.endLine,
    subsystem: subsystemOfPath(node.path, archDepth),
    edgeKind,
    backend,
    complete,
    openSites,
    reasons,
    loc: makeLoc(
      sourceId,
      snapshot.commit,
      node.path,
      node.line,
      node.endLine,
      maxLinesOf(node.path),
    ),
  });

  const runBfs = (dir: 'reverse' | 'forward'): void => {
    interface QueueItem {
      node: GraphNodeRef;
      depth: number;
      path: ImpactHop[];
    }

    const visited = new Set<string>();
    const queue: QueueItem[] = [];
    /** The sure steps of each place, for the shortest way to a place may be one that only a name shows. */
    const sureSteps = new Map<string, string[]>();
    const entryAt = new Map<string, string>();
    const behind = { steps: new Set<string>(), places: new Set<string>() };

    for (const seed of seedNodes) {
      const { backend, complete, openSites, reasons } = certaintyOf(seed, dir);
      const firstHop = toHop(0, seed, 'seed', backend, complete, openSites, reasons);
      visited.add(seed.key);
      queue.push({ node: seed, depth: 0, path: [firstHop] });
    }

    for (let next = 0; next < queue.length; next++) {
      const current = queue[next] as QueueItem;
      if (current.depth > maxDepthReached) maxDepthReached = current.depth;
      // Every place that is looked at counts, also one that nothing was found behind.
      const certainty = certaintyOf(current.node, dir);
      if (certainty.backend === 'compiler') usedCompiler = true;
      if (!certainty.complete) allHopsComplete = false;
      totalOpenSites += certainty.openSites;
      for (const r of certainty.reasons) allReasons.add(r);
      if (certainty.reasons.includes('not-only-called') || current.node.callable === false) {
        const decl = declOf(current.node);
        const followed = dir === 'reverse' && decl !== null && finder?.knows(decl);
        (followed ? foundByName : otherwiseUsed).add(current.node.symbolName);
      }
      if (current.node.preciseId !== null)
        for (const path of precise?.namedOutside(current.node.preciseId) ?? []) outside.add(path);

      const curSub = subsystemOfPath(current.node.path, archDepth);
      if (current.depth > 0) {
        affectedFiles.add(current.node.path);
        affectedSubsystems.add(curSub);
      }

      const neighbors =
        dir === 'reverse' ? getReverseNeighbors(current.node) : getForwardNeighbors(current.node);

      // Classify whether current node is an affected entrypoint or cross-subsystem boundary target.
      const providedContracts = providersByPath.get(current.node.path) ?? [];
      const isContractProvider = providedContracts.length > 0;
      const isFileEntry = isEntrypointFile(current.node.path);
      const isRootLeaf =
        dir === 'reverse' && current.depth > 0 && neighbors.length === 0 && current.node.exported;

      const pathComplete =
        Boolean(precise && precise.buildComplete) &&
        current.path.every((h) => h.backend === 'compiler' && h.complete && h.openSites === 0);
      const pathOpen = current.path.reduce((sum, h) => sum + h.openSites, 0);
      const pathReasons = [...new Set(current.path.flatMap((h) => h.reasons))];

      if (
        dir === 'reverse' &&
        current.depth > 0 &&
        (isContractProvider || isFileEntry || isRootLeaf)
      ) {
        const epKind: AffectedEntrypoint['kind'] = isContractProvider
          ? 'contract-provider'
          : isFileEntry
            ? 'entrypoint-file'
            : 'exported-root';
        const epLabel = isContractProvider
          ? `${providedContracts[0]!.kind}:${providedContracts[0]!.key} (${current.node.symbolName})`
          : `${current.node.symbolName} (${current.node.path})`;
        const epKey = `${epKind}\u0000${current.node.path}\u0000${current.node.symbolName}`;
        entryAt.set(current.node.key, epKey);
        const existing = entrypointsMap.get(epKey);
        if (!existing || current.depth < existing.minHops) {
          entrypointsMap.set(epKey, {
            kind: epKind,
            label: epLabel,
            path: current.node.path,
            subsystem: curSub,
            loc: current.path[current.path.length - 1]!.loc,
            minHops: current.depth,
            sure: false,
            pathComplete,
            openSites: pathOpen,
            shortestPath: current.path,
          });
        }

        if (shortestPaths.length < maxPaths && !seenPathTarget.has(`${dir}:ep:${epKey}`)) {
          seenPathTarget.add(`${dir}:ep:${epKey}`);
          shortestPaths.push({
            direction: dir,
            targetKind: isContractProvider ? 'contract' : 'entrypoint',
            targetLabel: epLabel,
            targetSubsystem: curSub,
            targetLoc: current.path[current.path.length - 1]!.loc,
            hopCount: current.depth,
            pathComplete,
            totalOpenSites: pathOpen,
            reasons: pathReasons,
            hops: current.path,
          });
        }
      } else if (
        current.depth > 0 &&
        !seedSubsystems.has(curSub) &&
        shortestPaths.length < maxPaths &&
        !seenPathTarget.has(`${dir}:sub:${curSub}`)
      ) {
        seenPathTarget.add(`${dir}:sub:${curSub}`);
        shortestPaths.push({
          direction: dir,
          targetKind: 'subsystem',
          targetLabel: `${curSub} (${current.node.symbolName})`,
          targetSubsystem: curSub,
          targetLoc: current.path[current.path.length - 1]!.loc,
          hopCount: current.depth,
          pathComplete,
          totalOpenSites: pathOpen,
          reasons: pathReasons,
          hops: current.path,
        });
      }

      const surely = neighbors.filter((step) => step.sure).map((step) => step.node.key);
      if (surely.length > 0) sureSteps.set(current.node.key, surely);
      for (const next of neighbors) {
        input.onStep?.(current.node.path, next.node.path, next.sure);
        if (visited.has(next.node.key)) continue;
        if (current.depth >= maxHops) {
          behind.steps.add(next.node.key);
          continue;
        }
        if (visited.size >= maxVisited) {
          behind.places.add(next.node.key);
          continue;
        }
        visited.add(next.node.key);
        if (next.backend === 'links') {
          if (!next.complete) allHopsComplete = false;
          totalOpenSites += next.openSites;
        }
        const hop = toHop(
          current.depth + 1,
          next.node,
          next.edgeKind,
          next.backend,
          next.complete,
          next.openSites,
          next.reasons,
        );
        queue.push({
          node: next.node,
          depth: current.depth + 1,
          path: [...current.path, hop],
        });
      }
    }
    const sure = new Set(seedNodes.map((seed) => seed.key));
    for (const key of sure) for (const next of sureSteps.get(key) ?? []) sure.add(next);
    for (const { node, depth } of queue)
      if (depth > 0 && sure.has(node.key)) {
        sureFiles.add(node.path);
        const entry = entrypointsMap.get(entryAt.get(node.key) ?? '');
        if (entry) entry.sure = true;
      }
    for (const what of ['steps', 'places'] as const) {
      const leftOut = [...behind[what]].filter((key) => !visited.has(key)).length;
      if (leftOut === 0) continue;
      const before = cutAt.get(what)?.leftOut ?? 0;
      const limit = what === 'steps' ? maxHops : maxVisited;
      cutAt.set(what, { what, limit, leftOut: before + leftOut });
    }
  };

  if (direction === 'reverse' || direction === 'both') runBfs('reverse');
  if (direction === 'forward' || direction === 'both') runBfs('forward');

  const affectedEntrypoints = [...entrypointsMap.values()].sort(
    (a, b) =>
      a.minHops - b.minHops || a.path.localeCompare(b.path) || a.label.localeCompare(b.label),
  );
  shortestPaths.sort(
    (a, b) =>
      a.hopCount - b.hopCount ||
      a.targetSubsystem.localeCompare(b.targetSubsystem) ||
      a.targetLabel.localeCompare(b.targetLabel),
  );

  const cut = [...cutAt.values()];
  if (cut.length > 0) allReasons.add('cut');

  // Nothing found, though something of that name is called behind a dot: a module that is loaded at run
  // time, for example. When something was found, such a call is most likely another `map` or `get`.
  if (affectedFiles.size === 0 && direction !== 'forward' && precise === null) {
    for (const { symbolId } of seedNodes) {
      const d = symbolId === null ? undefined : symbols.decls[symbolId];
      if (!d || d.member || !d.callable) continue;
      for (const site of symbols.openSitesNamed(d.name)) {
        if (site.how === 'none' && site.qual !== 'none' && isAllowedProd(site.path))
          unassigned.set(site.path, d.name);
      }
    }
  }

  return {
    sourceId,
    commit: snapshot.commit,
    direction,
    seeds: seedNodes.map((s) => ({
      label: s.symbolName,
      path: s.path,
      line: s.line,
      subsystem: subsystemOfPath(s.path, archDepth),
      loc: makeLoc(sourceId, snapshot.commit, s.path, s.line, s.endLine, maxLinesOf(s.path)),
    })),
    maxDepthReached,
    affectedFiles: [...affectedFiles].sort(),
    testLikeFiles: [...testLikeFiles].sort(
      (a, b) => Number(isTestPath(a)) - Number(isTestPath(b)) || a.localeCompare(b),
    ),
    affectedSubsystems: [...affectedSubsystems].sort(),
    sureFiles: [...sureFiles].sort(),
    affectedEntrypoints: affectedEntrypoints.slice(0, maxPaths),
    affectedEntrypointCount: affectedEntrypoints.length,
    sureEntrypointCount: affectedEntrypoints.filter((e) => e.sure).length,
    cut,
    notes: impactNotes(cut, [...otherwiseUsed], [...foundByName], [...outside].sort(), unassigned),
    shortestPaths: shortestPaths.slice(0, maxPaths),
    soundness: {
      backend: usedCompiler ? 'compiler' : 'syntax',
      complete:
        usedCompiler &&
        !symbols.stats.partial &&
        cut.length === 0 &&
        allHopsComplete &&
        totalOpenSites === 0 &&
        Boolean(precise?.buildComplete),
      buildComplete: precise?.buildComplete ?? false,
      openSites: totalOpenSites,
      reasons: [...allReasons].sort(),
    },
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
