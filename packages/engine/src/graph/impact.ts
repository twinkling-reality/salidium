/**
 * Deterministic bounded multi-hop transitive blast-radius and shortest impact-path analyzer.
 *
 * Propagates reverse (callers/consumers) and/or forward (callees/implementations/providers)
 * impact from changed declarations, files, or contract boundaries to affected entrypoints and
 * subsystems, preserving per-hop compiler `complete: true | false` soundness honesty at every step.
 */
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  isTestLikePath,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
} from '@salidium/views';
import { extractLinks } from '../links/extract.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { Endpoint, SourceLinks } from '../links/types.ts';
import type { PreciseDecl } from '../precise/extract.ts';
import type { PreciseIndex, TierReason } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import type { Decl, SymbolIndex } from '../symbols/symbols.ts';
import { buildPolyglotStructuralIndex, type PolyglotStructuralIndex } from './polyglot.ts';

export type ImpactDirection = 'reverse' | 'forward' | 'both';
export type ImpactEdgeKind = 'seed' | 'call' | 'implementation' | 'import' | 'contract';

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
  /** Seed targets: one or more symbols, file paths, explicit locations, or contract keys. */
  symbol?: string;
  symbolsList?: readonly string[];
  path?: string;
  paths?: readonly string[];
  line?: number;
  contractKey?: string;
  direction?: ImpactDirection;
  maxHops?: number;
  maxVisited?: number;
  maxPaths?: number;
  archDepth?: number;
  prefixes?: readonly string[];
}

export interface TransitiveImpactResult {
  sourceId: string;
  commit: string;
  direction: ImpactDirection;
  seeds: TransitiveImpactSeed[];
  maxDepthReached: number;
  affectedFiles: string[];
  affectedSubsystems: string[];
  affectedEntrypoints: AffectedEntrypoint[];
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
const DEFAULT_MAX_VISITED = 256;
const HARD_MAX_VISITED = 512;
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
}

interface NeighborStep {
  node: GraphNodeRef;
  edgeKind: ImpactEdgeKind;
  backend: 'compiler' | 'syntax' | 'links';
  complete: boolean;
  openSites: number;
  reasons: TierReason[];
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
    return (
      precise
        .declsInFile(path)
        .find((pd) => !pd.overload && pd.name === name && Math.abs(pd.line - line) <= 3) ?? null
    );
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
    };
  };

  const nodeFromFileLine = (path: string, line: number, label?: string): GraphNodeRef => {
    if (precise) {
      const pd = precise.declAt(path, line);
      if (pd && !pd.overload) return nodeFromPrecise(pd);
    }
    const sd = symbols.declAt(path, line);
    if (sd && !sd.local) return nodeFromSymbol(sd);
    return {
      key: `f:${path}:${line}`,
      symbolName: label ?? path.split('/').pop() ?? path,
      path,
      line,
      endLine: line,
      exported: true,
      preciseId: null,
      symbolId: null,
    };
  };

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
  if (input.symbol && input.symbol.trim().length > 0) symbolNames.push(input.symbol.trim());
  for (const s of input.symbolsList ?? []) {
    if (s.trim().length > 0) symbolNames.push(s.trim());
  }

  for (const name of symbolNames.slice(0, 24)) {
    let foundAny = false;
    if (precise) {
      for (const pd of precise.defs(name)) {
        if (pd.overload || isTestLikePath(pd.path) || !isAllowed(pd.path, input.prefixes)) continue;
        addSeed(nodeFromPrecise(pd));
        foundAny = true;
        if (seedNodes.length >= 24) break;
      }
    }
    if (!foundAny) {
      for (const sd of symbols.defs(name)) {
        const p = symbols.pathOf(sd);
        if (sd.local || isTestLikePath(p) || !isAllowed(p, input.prefixes)) continue;
        addSeed(nodeFromSymbol(sd));
        if (seedNodes.length >= 24) break;
      }
    }
  }

  const targetPaths: string[] = [];
  if (input.path && isAllowed(input.path, input.prefixes)) targetPaths.push(input.path);
  for (const p of input.paths ?? []) {
    if (isAllowed(p, input.prefixes) && !targetPaths.includes(p)) targetPaths.push(p);
  }

  for (const p of targetPaths.slice(0, 24)) {
    if (input.line !== undefined && p === input.path) {
      addSeed(nodeFromFileLine(p, input.line));
      continue;
    }
    const fileDecls = symbols.declsOfFile(p).filter((d) => !d.local && !d.member);
    const chosen = fileDecls.filter((d) => d.exported);
    const list = chosen.length > 0 ? chosen : fileDecls;
    if (list.length > 0) {
      for (const d of list.slice(0, 8)) addSeed(nodeFromSymbol(d));
    } else {
      addSeed(nodeFromFileLine(p, 1));
    }
  }

  if (input.contractKey && input.contractKey.trim().length > 0) {
    const ck = input.contractKey.trim();
    for (const ep of [...(providesByKey.get(ck) ?? []), ...(usesByKey.get(ck) ?? [])].slice(
      0,
      12,
    )) {
      addSeed(nodeFromFileLine(ep.path, ep.line, `${ep.kind}:${ep.key}`));
    }
  }

  seedNodes.sort(
    (a, b) =>
      a.path.localeCompare(b.path) || a.line - b.line || a.symbolName.localeCompare(b.symbolName),
  );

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

  const getReverseNeighbors = (cur: GraphNodeRef): NeighborStep[] => {
    const steps: NeighborStep[] = [];
    const seen = new Set<string>();
    const pushStep = (s: NeighborStep): void => {
      if (s.node.key === cur.key || seen.has(s.node.key)) return;
      if (!isAllowedProd(s.node.path)) return;
      seen.add(s.node.key);
      steps.push(s);
    };

    if (precise && cur.preciseId !== null) {
      const { sites, tier } = precise.callers(cur.preciseId);
      for (const site of sites) {
        if (!isAllowedProd(site.path)) continue;
        const callerDecl = site.caller !== null ? precise.decl(site.caller) : null;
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
        });
      }
    } else if (cur.symbolId !== null) {
      const symCallers = symbols.callers(cur.symbolId);
      for (const site of [...symCallers.resolved, ...symCallers.possible]) {
        if (!site.path || !isAllowedProd(site.path)) continue;
        const callerDecl = site.caller !== null ? symbols.decls[site.caller] : null;
        const targetNode =
          callerDecl && !callerDecl.local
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
        });
      }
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
        });
      }
    }

    // Intra-source protocol contract propagation: if current file provides endpoint K, step to consumer files calling K.
    const providedHere = providersByPath.get(cur.path) ?? [];
    for (const prov of providedHere) {
      for (const consumer of (usesByKey.get(prov.key) ?? []).slice(0, 6)) {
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
        });
      }
    }

    // Polyglot file-level reverse imports when no symbol callers were found in non-TS files.
    if (steps.length === 0) {
      for (const imp of (reversePolyglotImports.get(cur.path) ?? []).slice(0, 8)) {
        pushStep({
          node: nodeFromFileLine(imp.fromPath, imp.line),
          edgeKind: 'import',
          backend: 'syntax',
          complete: false,
          openSites: 0,
          reasons: ['build-partial'],
        });
      }
    }

    steps.sort(
      (a, b) =>
        a.node.path.localeCompare(b.node.path) ||
        a.node.line - b.node.line ||
        a.node.symbolName.localeCompare(b.node.symbolName),
    );
    return steps.slice(0, 24);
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
      for (const call of precise.callees(cur.preciseId)) {
        for (const tid of call.targets) {
          const td = precise.decl(tid);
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
        });
      }
    } else if (cur.symbolId !== null) {
      const curDecl = symbols.decls[cur.symbolId];
      if (curDecl) {
        for (const site of symbols.sitesIn(cur.path, curDecl.line, curDecl.endLine)) {
          if (site.target === null) continue;
          const td = symbols.decls[site.target];
          if (!td || td.local) continue;
          pushStep({
            node: nodeFromSymbol(td),
            edgeKind: 'call',
            backend: 'syntax',
            complete: false,
            openSites: 0,
            reasons: ['build-partial'],
          });
        }
        // Polyglot trait/protocol/interface implementations.
        for (const impl of polyglot.implementationsByInterfaceId.get(cur.symbolId) ?? []) {
          const idDecl = symbols.decls[impl.declId];
          if (idDecl) {
            pushStep({
              node: nodeFromSymbol(idDecl),
              edgeKind: 'implementation',
              backend: 'syntax',
              complete: false,
              openSites: 0,
              reasons: ['build-partial'],
            });
          }
        }
      }
    }

    // Protocol consumer -> provider forward hop.
    for (const ep of usesByPath.get(cur.path) ?? []) {
      const provs = providesByKey.get(ep.key) ?? [];
      for (const prov of provs.slice(0, 3)) {
        if (prov.path === cur.path) continue;
        pushStep({
          node: nodeFromFileLine(prov.path, prov.line, `${prov.kind}:${prov.key}`),
          edgeKind: 'contract',
          backend: 'links',
          complete: provs.length === 1,
          openSites: provs.length === 1 ? 0 : provs.length,
          reasons: [],
        });
      }
    }

    steps.sort(
      (a, b) =>
        a.node.path.localeCompare(b.node.path) ||
        a.node.line - b.node.line ||
        a.node.symbolName.localeCompare(b.node.symbolName),
    );
    return steps.slice(0, 24);
  };

  const affectedFiles = new Set<string>();
  const affectedSubsystems = new Set<string>();
  const entrypointsMap = new Map<string, AffectedEntrypoint>();
  const shortestPaths: ImpactPath[] = [];
  const seenPathTarget = new Set<string>();
  const allReasons = new Set<TierReason>();
  let totalOpenSites = 0;
  let usedCompiler = false;
  let allHopsComplete = Boolean(precise && precise.buildComplete);
  let maxDepthReached = 0;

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

    for (const seed of seedNodes) {
      let seedBackend: 'compiler' | 'syntax' = 'syntax';
      let seedComplete = false;
      let seedOpen = 0;
      let seedReasons: TierReason[] = ['build-partial'];
      if (precise && seed.preciseId !== null) {
        const { tier } = precise.callers(seed.preciseId);
        usedCompiler = true;
        seedBackend = 'compiler';
        seedComplete = tier.complete && precise.buildComplete;
        seedOpen = tier.open;
        seedReasons = [...tier.reasons];
      }
      if (!seedComplete) allHopsComplete = false;
      totalOpenSites += seedOpen;
      for (const r of seedReasons) allReasons.add(r);

      const firstHop = toHop(0, seed, 'seed', seedBackend, seedComplete, seedOpen, seedReasons);
      visited.add(seed.key);
      queue.push({ node: seed, depth: 0, path: [firstHop] });
    }

    while (queue.length > 0 && visited.size <= maxVisited) {
      const current = queue.shift() as QueueItem;
      if (current.depth > maxDepthReached) maxDepthReached = current.depth;

      const curSub = subsystemOfPath(current.node.path, archDepth);
      if (current.depth > 0) {
        affectedFiles.add(current.node.path);
        affectedSubsystems.add(curSub);
      }

      const neighbors =
        current.depth < maxHops
          ? dir === 'reverse'
            ? getReverseNeighbors(current.node)
            : getForwardNeighbors(current.node)
          : [];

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
        const existing = entrypointsMap.get(epKey);
        if (!existing || current.depth < existing.minHops) {
          entrypointsMap.set(epKey, {
            kind: epKind,
            label: epLabel,
            path: current.node.path,
            subsystem: curSub,
            loc: current.path[current.path.length - 1]!.loc,
            minHops: current.depth,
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

      for (const next of neighbors) {
        if (visited.size >= maxVisited) break;
        if (visited.has(next.node.key)) continue;
        visited.add(next.node.key);
        if (next.backend === 'compiler') usedCompiler = true;
        if (!next.complete) allHopsComplete = false;
        totalOpenSites += next.openSites;
        for (const r of next.reasons) allReasons.add(r);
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
    affectedSubsystems: [...affectedSubsystems].sort(),
    affectedEntrypoints: affectedEntrypoints.slice(0, maxPaths),
    shortestPaths: shortestPaths.slice(0, maxPaths),
    soundness: {
      backend: usedCompiler ? 'compiler' : 'syntax',
      complete:
        usedCompiler && allHopsComplete && totalOpenSites === 0 && Boolean(precise?.buildComplete),
      buildComplete: precise?.buildComplete ?? false,
      openSites: totalOpenSites,
      reasons: [...allReasons].sort(),
    },
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
