/**
 * Deterministic `UnderstandingGraph` IR (Depth 0..3) and stateless `ComprehensionLens` projection.
 *
 * Built strictly from verified engine structures (`OpenSnapshot`, `analytics.ts`, `SymbolIndex`,
 * `PreciseIndex`, and `LinkIndexes`) with ZERO LLM calls:
 * - Depth 0: High-level concept/role model with mandatory Structural Claim Binding (`evidenceRefs: Loc[]` + `graphNodeIds[]`).
 * - Depth 1: Zoomable subsystem/boundary DAG with `< 15 ms` click-to-expand subgraph drill-down.
 * - Depth 2: Multi-hop local + cross-service execution traces preserving `complete: true | false` compiler soundness.
 * - Depth 3: Exact code slices via reusable `context.pack`.
 * - Stateless `ComprehensionLens`: audience/reference/plain framing with mandatory 1:1 dual-label binding.
 */

import { performance } from 'node:perf_hooks';
import {
  type ArchitectureView,
  excludeReason,
  inPrefixes,
  isTestLikePath,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
  type ViewProfile,
} from '@salidium/views';
import {
  type ArchMapData,
  computeArchMap,
  computeRepoStats,
  inferLanguage,
  type RepoStatsSummary,
} from '../analytics/analytics.ts';
import { extractLinks } from '../links/extract.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { Endpoint, Evidence, LinkKind, SourceLinks } from '../links/types.ts';
import { unreadEdits, unreadIn } from '../precise/coverage.ts';
import type { PreciseDecl } from '../precise/extract-types.ts';
import type { PreciseIndex, TierReason } from '../precise/index.ts';
import { firstNames, unreadNames } from '../precise/notes.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { isOverlaidSnapshot } from '../repo/working-tree.ts';
import type { Decl, SymbolIndex } from '../symbols/symbols.ts';
import { counted } from '../util/counted.ts';
import {
  analyzeTransitiveImpact,
  type ImpactDirection,
  type TransitiveImpactResult,
} from './impact.ts';
import { buildPolyglotStructuralIndex, type PolyglotStructuralIndex } from './polyglot.ts';

export type ComprehensionDepth = 0 | 1 | 2 | 3;

export type LensAudience =
  | 'engineer'
  | 'architect'
  | 'onboarding'
  | 'product'
  | 'security'
  | 'plain';

export type LensReference =
  | { kind: 'known-tech'; tech: string }
  | { kind: 'known-repo'; catalogId: string; displayName?: string }
  | { kind: 'plain-framing'; domain?: string };

export interface ComprehensionLens {
  depth: ComprehensionDepth;
  audience: LensAudience;
  reference?: LensReference;
  focusNodeId?: string;
}

export interface DualBoundLabel {
  /** Lens-adapted plain or comparative label. */
  displayLabel: string;
  /** Mandatory 1:1 verified engineering identity (subsystem path, symbol, or protocol). */
  engineeringIdentity: string;
  /** Verified graph node ID in UnderstandingGraph. */
  graphNodeId: string;
  /** Mandatory non-empty verified snapshot locations anchored to this claim. */
  evidenceRefs: Loc[];
  /** Optional comparative note when a reference lens (`known-tech`, `known-repo`, or `plain-framing`) is active. */
  comparisonNote?: string;
}

export interface Depth0ConceptNode {
  id: string;
  label: string;
  role: string;
  summary: string;
  /** Mandatory Structural Claim Binding to Depth-1 subsystem IDs. */
  graphNodeIds: string[];
  /** Mandatory Structural Claim Binding to verified snapshot `Loc[]`. */
  evidenceRefs: Loc[];
}

export interface GraphSubsystemNode {
  id: string;
  label: string;
  conceptId: string;
  role: string;
  fileCount: number;
  lineCount: number;
  topLanguage: string;
  primaryLoc: Loc;
  evidenceRefs: Loc[];
  invariants: string[];
  filePaths: string[];
  metrics: {
    fanIn: number;
    fanOut: number;
    exportedSymbols: number;
    openSoundnessSites: number;
  };
}

export interface GraphFileNode {
  id: string;
  path: string;
  subsystemId: string;
  language: string;
  lines: number;
  isTest: boolean;
  loc: Loc;
  declarations: {
    id: number;
    name: string;
    qualified: string;
    kind: string;
    exported: boolean;
    loc: Loc;
    fanIn: number;
    complete: boolean;
    openSites: number;
  }[];
  endpoints: { kind: LinkKind; role: Endpoint['role']; key: string; loc: Loc }[];
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'import' | LinkKind;
  evidence: Evidence | 'syntax';
  label: string;
  weight: number;
  sampleLocs: Loc[];
}

/** Files of the repository that no number of an overview counts. */
export interface LeftOut {
  /** How many of them may hold code. */
  codeFiles: number;
  /** Pictures, settings, keys and the like. */
  otherFiles: number;
  text: string;
}

export interface UnderstandingGraph {
  readonly sourceId: string;
  readonly commit: string;
  readonly builtMs: number;
  readonly stats: RepoStatsSummary;
  readonly archMap: ArchMapData;
  readonly concepts: readonly Depth0ConceptNode[];
  readonly subsystems: readonly GraphSubsystemNode[];
  readonly edges: readonly GraphEdge[];
  readonly conceptById: ReadonlyMap<string, Depth0ConceptNode>;
  readonly subsystemById: ReadonlyMap<string, GraphSubsystemNode>;
  readonly fileById: ReadonlyMap<string, GraphFileNode>;
  readonly fileByPath: ReadonlyMap<string, GraphFileNode>;
  readonly symbols: SymbolIndex;
  readonly precise: PreciseIndex | null;
  readonly sourceLinks: SourceLinks;
  readonly workspaceLinks: WorkspaceLinks | null;
  readonly polyglot: PolyglotStructuralIndex;
  readonly snapshot: OpenSnapshot;
  readonly leftOut?: LeftOut;
}

export interface BuildUnderstandingGraphInput {
  sourceId: string;
  snapshot: OpenSnapshot;
  symbols: SymbolIndex;
  precise?: PreciseIndex | null;
  sourceLinks?: SourceLinks | null;
  workspaceLinks?: WorkspaceLinks | null;
  depth?: number;
  prefixes?: readonly string[];
}

export interface GraphOverviewResult {
  sourceId: string;
  commit: string;
  depth: 0 | 1;
  concepts: readonly Depth0ConceptNode[];
  subsystems: readonly GraphSubsystemNode[];
  edges: readonly GraphEdge[];
  projected?: DualBoundLabel[];
  architectureView?: ArchitectureView;
  /** So many smaller parts of the repository are not among `subsystems`. */
  moreSubsystems?: number;
  leftOut?: LeftOut;
  elapsedMs: number;
}

export interface GraphExpandResult {
  nodeId: string;
  kind: 'concept' | 'subsystem' | 'file';
  label: string;
  engineeringIdentity: string;
  evidenceRefs: Loc[];
  childSubsystems?: GraphSubsystemNode[];
  childFiles?: GraphFileNode[];
  totalChildFiles?: number;
  declarations?: GraphFileNode['declarations'];
  inboundEdges: GraphEdge[];
  outboundEdges: GraphEdge[];
  endpoints: { kind: LinkKind; role: Endpoint['role']; key: string; loc: Loc }[];
  soundness: {
    backend: 'compiler' | 'syntax';
    buildComplete: boolean;
    openSites: number;
  };
  projected?: DualBoundLabel[];
  contextPackHints: { locs: Loc[]; symbolNames: string[] };
  elapsedMs: number;
}

export interface GraphTraceQuery {
  symbol?: string;
  path?: string;
  line?: number;
  contractKey?: string;
  nodeId?: string;
  maxHops?: number;
  includeCrossService?: boolean;
}

export interface TraceHop {
  step: number;
  kind: 'declaration' | 'call' | 'implementation' | 'cross-service';
  label: string;
  symbolName: string;
  loc: Loc;
  backend: 'compiler' | 'syntax' | 'links';
  complete: boolean;
  openSites: number;
  reasons: TierReason[];
  link?: { kind: LinkKind; evidence: Evidence; key: string; targetSourceId?: string };
}

export interface TraceBranchPoint {
  atStep: number;
  label: string;
  loc: Loc;
  /** The first of them, each one once. */
  alternatives: { label: string; loc: Loc }[];
  /** How many more there are. */
  notNamed?: number;
}

export interface GraphTraceResult {
  sourceId: string;
  commit: string;
  entry: { label: string; loc: Loc } | null;
  hops: TraceHop[];
  branches: TraceBranchPoint[];
  /** What a person has to know about this trace: what is beside it and what is behind it. */
  notes: string[];
  soundness: {
    backend: 'compiler' | 'syntax';
    complete: boolean;
    buildComplete: boolean;
    openSites: number;
    reasons: TierReason[];
  };
  elapsedMs: number;
}

const VALID_AUDIENCES = new Set<LensAudience>([
  'engineer',
  'architect',
  'onboarding',
  'product',
  'security',
  'plain',
]);
const SAFE_LENS_TEXT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,63}$/;
const CATALOG_ID_RE = /^[0-9a-f]{16}$/;

const KNOWN_TECH_ANALOGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  express: {
    transport: 'Comparable to Express routers and middleware dispatch.',
    engine: 'Domain service handlers invoked behind the Express route layer.',
    storage: 'Data access layer beneath Express request handlers.',
    security: 'Comparable to Express auth/CORS guard middleware.',
    ui: 'Client frontend calling the Express HTTP endpoints.',
  },
  sqlite: {
    storage: 'Direct WAL SQLite storage engine and indexed query layer.',
    engine: 'Query planner and structured index pipeline over stored pages.',
    transport: 'Client/daemon boundary serializing read/write operations.',
    security: 'File-mode isolation and parameterized query enforcement.',
    ui: 'Interactive inspection surface reading structured query results.',
  },
  react: {
    ui: 'Component tree, state hooks, and view projection layer.',
    transport: 'Client API bridge and streaming event parser feeding React state.',
    engine: 'Headless backend data engine supplying typed views to React.',
    storage: 'Persistent backend store behind API responses.',
    security: 'Boundary validation before untrusted payloads reach React props.',
  },
  tauri: {
    ui: 'WebView frontend communicating via typed Tauri IPC commands.',
    transport: 'Native Tauri command bridge and loopback daemon HTTP transport.',
    security: 'Process confinement, Keychain access, and path containment checks.',
    engine: 'Local indexing and analysis engine invoked behind the IPC/HTTP seam.',
    storage: 'Private user-only local data files and WAL SQLite caches.',
  },
};

const PLAIN_ROLE_LABELS: Readonly<Record<string, { plain: string; summary: string }>> = {
  transport: {
    plain: 'Request Entry and Transport',
    summary: 'Receives validated requests, enforces authentication, and streams typed responses.',
  },
  engine: {
    plain: 'Analysis and Indexing Core',
    summary: 'Builds deterministic indexes, symbol graphs, traces, and bounded context slices.',
  },
  storage: {
    plain: 'Snapshots and Local Persistence',
    summary: 'Reads immutable redacted snapshots, working-tree overlays, and local SQLite state.',
  },
  ui: {
    plain: 'User Interface and Controls',
    summary: 'Renders verified views and dispatches user actions across the client boundary.',
  },
  security: {
    plain: 'Verification and Boundary Checks',
    summary: 'Redacts sensitive data, enforces path confinement, and verifies output claims.',
  },
  shared: {
    plain: 'Shared Modules and Utilities',
    summary: 'Provides shared types, helpers, and cross-cutting repository modules.',
  },
};

function isAllowedPath(path: string, prefixes?: readonly string[]): boolean {
  if (safeRelPath(path) !== path || excludeReason(path) !== null || overlaySensitiveEntry(path))
    return false;
  if (!prefixes || prefixes.length === 0) return true;
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

function classifySubsystemRole(
  name: string,
  endpoints: readonly Endpoint[],
): { bucket: string; role: string } {
  const low = name.toLowerCase();
  if (/(auth|security|redact|trust|validate|check|guard|verify|policy)/.test(low)) {
    return { bucket: 'security', role: 'Verification and boundary enforcement' };
  }
  if (/(server|http|api|route|live|ipc|tauri|bridge|sse|ws|grpc|transport|client)/.test(low)) {
    return { bucket: 'transport', role: 'Transport, routing, and protocol boundary' };
  }
  if (/(store|db|sqlite|repo|snapshot|catalog|cache|persist|storage|data|session)/.test(low)) {
    return { bucket: 'storage', role: 'Snapshot, catalog, and local state persistence' };
  }
  if (/(ui|app|component|view|panel|web|frontend|composer|style|hook)/.test(low)) {
    return { bucket: 'ui', role: 'Interactive UI and view rendering' };
  }
  if (
    /(engine|core|index|precise|symbol|look|graph|review|diagnostic|pack|slice|parse|scan|model)/.test(
      low,
    )
  ) {
    return { bucket: 'engine', role: 'Deterministic indexing and structural analysis' };
  }
  if (endpoints.some((e) => e.kind === 'http' || e.kind === 'bridge')) {
    return { bucket: 'transport', role: 'Protocol and boundary handlers' };
  }
  return { bucket: 'shared', role: 'Supporting application module' };
}

function moduleIdOfPath(path: string, depth: number): string {
  const parts = path.split('/');
  if (parts.length <= 1) return '(root)';
  const take = Math.min(depth, parts.length - 1);
  return parts.slice(0, take).join('/');
}

function makeLoc(
  sourceId: string,
  commit: string,
  path: string,
  startLine: number,
  endLine: number,
  maxLines: number,
): Loc {
  const s = Math.max(1, Math.min(maxLines, startLine));
  const e = Math.max(s, Math.min(maxLines, Math.min(s + 24, endLine)));
  return { path, startLine: s, endLine: e, sourceId, commit };
}

/** Validates a `ComprehensionLens` input fail-closed, returning null when malformed. */
export function parseComprehensionLens(raw: unknown): ComprehensionLens | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.depth !== 0 && o.depth !== 1 && o.depth !== 2 && o.depth !== 3) return null;
  if (typeof o.audience !== 'string' || !VALID_AUDIENCES.has(o.audience as LensAudience))
    return null;
  let focusNodeId: string | undefined;
  if (o.focusNodeId !== undefined) {
    if (typeof o.focusNodeId !== 'string' || !SAFE_LENS_TEXT_RE.test(o.focusNodeId)) return null;
    focusNodeId = o.focusNodeId;
  }
  let reference: LensReference | undefined;
  if (o.reference !== undefined) {
    if (!o.reference || typeof o.reference !== 'object' || Array.isArray(o.reference)) return null;
    const r = o.reference as Record<string, unknown>;
    if (r.kind === 'known-tech') {
      if (typeof r.tech !== 'string' || !SAFE_LENS_TEXT_RE.test(r.tech.trim())) return null;
      reference = { kind: 'known-tech', tech: r.tech.trim() };
    } else if (r.kind === 'known-repo') {
      if (typeof r.catalogId !== 'string' || !CATALOG_ID_RE.test(r.catalogId)) return null;
      const dn =
        r.displayName === undefined
          ? undefined
          : typeof r.displayName === 'string' && SAFE_LENS_TEXT_RE.test(r.displayName.trim())
            ? r.displayName.trim()
            : null;
      if (dn === null) return null;
      reference = {
        kind: 'known-repo',
        catalogId: r.catalogId,
        ...(dn ? { displayName: dn } : {}),
      };
    } else if (r.kind === 'plain-framing') {
      const dom =
        r.domain === undefined
          ? undefined
          : typeof r.domain === 'string' && SAFE_LENS_TEXT_RE.test(r.domain.trim())
            ? r.domain.trim()
            : null;
      if (dom === null) return null;
      reference = { kind: 'plain-framing', ...(dom ? { domain: dom } : {}) };
    } else {
      return null;
    }
  }
  return {
    depth: o.depth,
    audience: o.audience as LensAudience,
    ...(reference ? { reference } : {}),
    ...(focusNodeId ? { focusNodeId } : {}),
  };
}

/** What was not read of the folders asked for, so that nobody takes a total for the whole. */
function leftOutOf(
  snapshot: OpenSnapshot,
  prefixes: readonly string[] | undefined,
): LeftOut | undefined {
  const { files, dropped } = snapshot.manifest;
  const read = new Set(files.map((f) => f.path));
  const asked = (path: string): boolean => !prefixes?.length || inPrefixes(path, prefixes);
  const gone = dropped.filter(({ path }) => !read.has(path) && asked(path));
  const known = new Set(gone.map((d) => d.path));
  const edits = isOverlaidSnapshot(snapshot)
    ? snapshot.workingTree
        .summary()
        .notRead.filter((e) => e.path === null || (!known.has(e.path) && asked(e.path)))
    : [];
  const code = [...unreadIn({ files: [], dropped: gone }), ...unreadEdits(edits)];
  const otherFiles = gone.length + edits.length - code.length;
  if (code.length + otherFiles === 0) return undefined;
  const parts = [
    ...(code.length > 0
      ? [`${counted(code.length, 'file')} that may hold code (${unreadNames(code)})`]
      : []),
    ...(otherFiles > 0
      ? [`${counted(otherFiles, 'other file')}, such as pictures and settings`]
      : []),
  ];
  return {
    codeFiles: code.length,
    otherFiles,
    text: `Not read, and in none of these numbers: ${parts.join(' and ')}.`,
  };
}

/**
 * Builds the commit-pinned, zero-LLM `UnderstandingGraph` IR from verified engine structures.
 * Pre-indexes every concept, subsystem, file, and edge in O(1) lookup maps for `< 15 ms` expand/trace.
 */
export function buildUnderstandingGraph(input: BuildUnderstandingGraphInput): UnderstandingGraph {
  const started = performance.now();
  const depth = Math.max(1, Math.min(3, input.depth ?? 2));
  const stats = computeRepoStats(input.snapshot, {
    ...(input.prefixes ? { prefixes: input.prefixes } : {}),
  });
  const archMap = computeArchMap(input.snapshot, '', depth, input.prefixes);
  const sourceLinks =
    input.sourceLinks ?? extractLinks(input.sourceId, input.snapshot, { deadlineMs: 2_000 });
  const precise = input.precise ?? null;
  const leftOut = leftOutOf(input.snapshot, input.prefixes);
  const polyglot = buildPolyglotStructuralIndex({
    sourceId: input.sourceId,
    snapshot: input.snapshot,
    symbols: input.symbols,
    prefixes: input.prefixes,
  });

  // Group endpoints by path for fast O(1) attachment.
  const endpointsByPath = new Map<string, Endpoint[]>();
  for (const ep of sourceLinks.endpoints) {
    if (!isAllowedPath(ep.path, input.prefixes)) continue;
    const list = endpointsByPath.get(ep.path);
    if (list) list.push(ep);
    else endpointsByPath.set(ep.path, [ep]);
  }

  // Group declarations by path from SymbolIndex + compiler soundness from PreciseIndex when warm.
  const declsByPath = new Map<string, Decl[]>();
  for (const d of input.symbols.decls) {
    if (d.local || input.symbols.isOutdated(d)) continue;
    const p = input.symbols.pathOf(d);
    if (!isAllowedPath(p, input.prefixes)) continue;
    const list = declsByPath.get(p);
    if (list) list.push(d);
    else declsByPath.set(p, [d]);
  }

  const fileById = new Map<string, GraphFileNode>();
  const fileByPath = new Map<string, GraphFileNode>();
  const filesBySubsystem = new Map<string, GraphFileNode[]>();

  for (const mf of input.snapshot.manifest.files) {
    if (!isAllowedPath(mf.path, input.prefixes)) continue;
    const subName = moduleIdOfPath(mf.path, depth);
    const subId = `sub:${subName}`;
    const maxLines = Math.max(1, mf.lines);
    const fileDecls = (declsByPath.get(mf.path) ?? []).slice(0, MAX_FILE_DECLARATIONS).map((d) => {
      const symCallers = input.symbols.callers(d.id);
      let fanIn = symCallers.resolved.length + symCallers.possible.length;
      let complete = false;
      let openSites = 0;
      if (precise) {
        const pMatch = precise
          .declsInFile(mf.path)
          .find((pd) => pd.name === d.name && Math.abs(pd.line - d.line) <= 2);
        if (pMatch) {
          const { tier } = precise.callers(pMatch.id);
          fanIn = tier.found;
          complete = tier.complete;
          openSites = tier.open;
        }
      }
      return {
        id: d.id,
        name: d.name,
        qualified: d.qualified,
        kind: d.kind,
        exported: d.exported,
        loc: makeLoc(input.sourceId, input.snapshot.commit, mf.path, d.line, d.endLine, maxLines),
        fanIn,
        complete,
        openSites,
      };
    });
    const fileEps = (endpointsByPath.get(mf.path) ?? []).slice(0, 32).map((ep) => ({
      kind: ep.kind,
      role: ep.role,
      key: ep.key,
      loc: makeLoc(input.sourceId, input.snapshot.commit, ep.path, ep.line, ep.line, maxLines),
    }));
    const node: GraphFileNode = {
      id: `file:${mf.path}`,
      path: mf.path,
      subsystemId: subId,
      language: inferLanguage(mf.path),
      lines: mf.lines,
      isTest: isTestLikePath(mf.path),
      loc: makeLoc(
        input.sourceId,
        input.snapshot.commit,
        mf.path,
        1,
        Math.min(maxLines, 20),
        maxLines,
      ),
      declarations: fileDecls,
      endpoints: fileEps,
    };
    fileById.set(node.id, node);
    fileByPath.set(node.path, node);
    const bucket = filesBySubsystem.get(subId);
    if (bucket) bucket.push(node);
    else filesBySubsystem.set(subId, [node]);
  }

  // Build Depth-1 subsystem nodes and Depth-0 concept groupings.
  const subsystems: GraphSubsystemNode[] = [];
  const subsystemById = new Map<string, GraphSubsystemNode>();
  const conceptBuckets = new Map<string, GraphSubsystemNode[]>();
  const edges: GraphEdge[] = [];
  const fanInBySub = new Map<string, number>();
  const fanOutBySub = new Map<string, number>();

  for (let i = 0; i < archMap.edges.length; i++) {
    const ae = archMap.edges[i]!;
    const fromId = `sub:${ae.from}`;
    const toId = `sub:${ae.to}`;
    fanOutBySub.set(fromId, (fanOutBySub.get(fromId) ?? 0) + ae.count);
    fanInBySub.set(toId, (fanInBySub.get(toId) ?? 0) + ae.count);
    const fromNode = fileByPath.get(ae.example.fromFile);
    const toNode = fileByPath.get(ae.example.toFile);
    const sampleLocs: Loc[] = [];
    if (fromNode) {
      sampleLocs.push(
        makeLoc(
          input.sourceId,
          input.snapshot.commit,
          fromNode.path,
          ae.example.line,
          ae.example.line,
          Math.max(1, fromNode.lines),
        ),
      );
    }
    if (toNode) {
      sampleLocs.push(
        makeLoc(
          input.sourceId,
          input.snapshot.commit,
          toNode.path,
          1,
          Math.min(10, Math.max(1, toNode.lines)),
          Math.max(1, toNode.lines),
        ),
      );
    }
    edges.push({
      id: `edge:import:${i}`,
      from: fromId,
      to: toId,
      kind: 'import',
      evidence: 'syntax',
      label: `${ae.lang ? `${ae.lang} ` : ''}imports (${ae.count})`,
      weight: ae.count,
      sampleLocs,
    });
  }

  // Merge polyglot Rust/Python/Go inter-subsystem module import edges not already captured by computeArchMap.
  const seenImportSubPairs = new Set<string>(edges.map((e) => `${e.from}\0${e.to}`));
  const polyPairCounts = new Map<
    string,
    { from: string; to: string; lang: string; count: number; sampleLocs: Loc[] }
  >();
  for (const pe of polyglot.importEdges) {
    const fromSub = `sub:${moduleIdOfPath(pe.fromPath, depth)}`;
    const toSub = `sub:${moduleIdOfPath(pe.toPath, depth)}`;
    if (fromSub === toSub) continue;
    const pk = `${fromSub}\0${toSub}`;
    if (seenImportSubPairs.has(pk)) continue;
    const fromFile = fileByPath.get(pe.fromPath);
    const toFile = fileByPath.get(pe.toPath);
    let rec = polyPairCounts.get(pk);
    if (!rec) {
      const sampleLocs: Loc[] = [];
      if (fromFile)
        sampleLocs.push(
          makeLoc(
            input.sourceId,
            input.snapshot.commit,
            pe.fromPath,
            pe.line,
            pe.line,
            Math.max(1, fromFile.lines),
          ),
        );
      if (toFile)
        sampleLocs.push(
          makeLoc(
            input.sourceId,
            input.snapshot.commit,
            pe.toPath,
            1,
            Math.min(10, Math.max(1, toFile.lines)),
            Math.max(1, toFile.lines),
          ),
        );
      rec = { from: fromSub, to: toSub, lang: pe.lang, count: 0, sampleLocs };
      polyPairCounts.set(pk, rec);
    }
    rec.count++;
  }
  let polyEdgeIdx = 0;
  for (const [pk, rec] of [...polyPairCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    seenImportSubPairs.add(pk);
    edges.push({
      id: `edge:poly:${polyEdgeIdx++}`,
      from: rec.from,
      to: rec.to,
      kind: 'import',
      evidence: 'syntax',
      label: `${rec.lang} imports (${rec.count})`,
      weight: rec.count,
      sampleLocs: rec.sampleLocs,
    });
    fanOutBySub.set(rec.from, (fanOutBySub.get(rec.from) ?? 0) + rec.count);
    fanInBySub.set(rec.to, (fanInBySub.get(rec.to) ?? 0) + rec.count);
  }

  // Add deterministic intra-source protocol edges (e.g., UI fetch -> server route, or Tauri invoke -> command)
  const providesByKey = new Map<string, Endpoint[]>();
  for (const ep of sourceLinks.endpoints) {
    if (ep.role !== 'provide' || !isAllowedPath(ep.path, input.prefixes)) continue;
    const list = providesByKey.get(ep.key);
    if (list) list.push(ep);
    else providesByKey.set(ep.key, [ep]);
  }
  const seenProtoEdges = new Set<string>();
  let protoEdgeIdx = 0;
  for (const ep of sourceLinks.endpoints) {
    if (ep.role !== 'use' || !isAllowedPath(ep.path, input.prefixes)) continue;
    const providers = providesByKey.get(ep.key);
    if (!providers || providers.length === 0) continue;
    const fromSub = `sub:${moduleIdOfPath(ep.path, depth)}`;
    for (const prov of providers.slice(0, 3)) {
      const toSub = `sub:${moduleIdOfPath(prov.path, depth)}`;
      if (fromSub === toSub) continue;
      const edgeKey = `${fromSub}\0${toSub}\0${ep.kind}\0${ep.key}`;
      if (seenProtoEdges.has(edgeKey)) continue;
      seenProtoEdges.add(edgeKey);
      const fromFile = fileByPath.get(ep.path);
      const toFile = fileByPath.get(prov.path);
      const sampleLocs: Loc[] = [];
      if (fromFile)
        sampleLocs.push(
          makeLoc(
            input.sourceId,
            input.snapshot.commit,
            ep.path,
            ep.line,
            ep.line,
            Math.max(1, fromFile.lines),
          ),
        );
      if (toFile)
        sampleLocs.push(
          makeLoc(
            input.sourceId,
            input.snapshot.commit,
            prov.path,
            prov.line,
            prov.line,
            Math.max(1, toFile.lines),
          ),
        );
      edges.push({
        id: `edge:proto:${protoEdgeIdx++}`,
        from: fromSub,
        to: toSub,
        kind: ep.kind,
        evidence: providers.length === 1 ? 'matched' : 'candidate',
        label: `${ep.kind}: ${ep.key}`.slice(0, 80),
        weight: 1,
        sampleLocs,
      });
      fanOutBySub.set(fromSub, (fanOutBySub.get(fromSub) ?? 0) + 1);
      fanInBySub.set(toSub, (fanInBySub.get(toSub) ?? 0) + 1);
    }
  }

  for (const mod of archMap.modules) {
    const subId = `sub:${mod.name}`;
    const subFiles = (filesBySubsystem.get(subId) ?? []).sort(
      (a, b) => Number(a.isTest) - Number(b.isTest) || b.lines - a.lines,
    );
    const subEndpoints = subFiles.flatMap((f) => endpointsByPath.get(f.path) ?? []);
    const { bucket, role } = classifySubsystemRole(mod.name, subEndpoints);
    const conceptId = `concept:${bucket}`;

    const epPath = mod.entrypoints[0]?.path ?? subFiles[0]?.path;
    const epFile = epPath ? fileByPath.get(epPath) : subFiles[0];
    if (!epFile) continue;

    const evidenceRefs: Loc[] = [];
    const seenPaths = new Set<string>();
    for (const candidate of [...mod.entrypoints.map((e) => fileByPath.get(e.path)), ...subFiles]) {
      if (!candidate || seenPaths.has(candidate.path)) continue;
      seenPaths.add(candidate.path);
      evidenceRefs.push(candidate.loc);
      if (evidenceRefs.length >= 4) break;
    }

    let exportedSymbols = 0;
    let openSoundnessSites = 0;
    for (const f of subFiles) {
      for (const d of f.declarations) {
        if (d.exported) exportedSymbols++;
        openSoundnessSites += d.openSites;
      }
    }

    const invariants: string[] = [];
    if (subEndpoints.length > 0) {
      const kinds = [...new Set(subEndpoints.map((e) => e.kind))].sort();
      invariants.push(`Exposes ${subEndpoints.length} boundary endpoint(s) (${kinds.join(', ')})`);
    }
    if (precise) {
      invariants.push(
        openSoundnessSites === 0 &&
          precise.buildComplete &&
          subFiles.every((f) => f.declarations.length === 0 || precise.covers(f.path))
          ? 'Compiler call-graph complete for indexed declarations'
          : `${openSoundnessSites} open compiler site(s) requiring attention`,
      );
    } else {
      invariants.push(`${exportedSymbols} exported symbol(s) across ${mod.files} file(s)`);
    }

    const subNode: GraphSubsystemNode = {
      id: subId,
      label: mod.name,
      conceptId,
      role,
      fileCount: mod.files,
      lineCount: mod.lines,
      topLanguage: mod.topLanguage,
      primaryLoc: epFile.loc,
      evidenceRefs,
      invariants,
      filePaths: subFiles.map((f) => f.path),
      metrics: {
        fanIn: fanInBySub.get(subId) ?? 0,
        fanOut: fanOutBySub.get(subId) ?? 0,
        exportedSymbols,
        openSoundnessSites,
      },
    };
    subsystems.push(subNode);
    subsystemById.set(subId, subNode);
    const list = conceptBuckets.get(bucket);
    if (list) list.push(subNode);
    else conceptBuckets.set(bucket, [subNode]);
  }

  // Filter edges so every edge references existing Depth-1 subsystem nodes.
  const validEdges = edges.filter((e) => subsystemById.has(e.from) && subsystemById.has(e.to));

  // Build Depth-0 concept nodes with mandatory Structural Claim Binding (`graphNodeIds[]` + `evidenceRefs: Loc[]`).
  const conceptOrder = ['transport', 'ui', 'engine', 'storage', 'security', 'shared'];
  const concepts: Depth0ConceptNode[] = [];
  const conceptById = new Map<string, Depth0ConceptNode>();

  for (const bucket of conceptOrder) {
    const members = conceptBuckets.get(bucket);
    if (!members || members.length === 0) continue;
    const meta = PLAIN_ROLE_LABELS[bucket] ?? PLAIN_ROLE_LABELS.shared!;
    const conceptId = `concept:${bucket}`;
    const evidenceRefs: Loc[] = [];
    const seen = new Set<string>();
    for (const m of members) {
      for (const ref of m.evidenceRefs) {
        const k = `${ref.path}:${ref.startLine}`;
        if (seen.has(k)) continue;
        seen.add(k);
        evidenceRefs.push(ref);
        if (evidenceRefs.length >= 6) break;
      }
      if (evidenceRefs.length >= 6) break;
    }
    const concept: Depth0ConceptNode = {
      id: conceptId,
      label: meta.plain,
      role: bucket,
      summary: meta.summary,
      graphNodeIds: members.map((m) => m.id),
      evidenceRefs,
    };
    concepts.push(concept);
    conceptById.set(conceptId, concept);
  }

  return {
    sourceId: input.sourceId,
    commit: input.snapshot.commit,
    builtMs: Math.round((performance.now() - started) * 100) / 100,
    stats,
    archMap,
    concepts,
    subsystems,
    edges: validEdges,
    conceptById,
    subsystemById,
    fileById,
    fileByPath,
    symbols: input.symbols,
    precise,
    sourceLinks,
    workspaceLinks: input.workspaceLinks ?? null,
    polyglot,
    snapshot: input.snapshot,
    ...(leftOut ? { leftOut } : {}),
  };
}

/**
 * Stateless projection of an `UnderstandingGraph` through a `ComprehensionLens`.
 * Enforces the Dual-Label rule: every simplified or comparative label stays bound 1:1 to its
 * verified `engineeringIdentity`, `graphNodeId`, and non-empty `evidenceRefs: Loc[]`.
 */
export function projectWithLens(
  graph: UnderstandingGraph,
  lens: ComprehensionLens,
): DualBoundLabel[] {
  const out: DualBoundLabel[] = [];
  const techMap =
    lens.reference?.kind === 'known-tech'
      ? KNOWN_TECH_ANALOGS[lens.reference.tech.toLowerCase()]
      : undefined;

  const comparisonNoteFor = (bucket: string, engineeringId: string): string | undefined => {
    if (!lens.reference) return undefined;
    if (lens.reference.kind === 'known-tech') {
      return (
        techMap?.[bucket] ??
        `Compare ${engineeringId} responsibilities against the ${lens.reference.tech} equivalent in the ${bucket} layer.`
      );
    }
    if (lens.reference.kind === 'known-repo') {
      const refName = lens.reference.displayName ?? lens.reference.catalogId;
      return `Compare ${engineeringId} with reference repository ${refName} (catalog ${lens.reference.catalogId}).`;
    }
    const dom = lens.reference.domain ? ` (${lens.reference.domain})` : '';
    return `Plain framing${dom}: ${PLAIN_ROLE_LABELS[bucket]?.summary ?? 'Verified structural component.'}`;
  };

  if (lens.depth === 0) {
    for (const c of graph.concepts) {
      if (
        lens.focusNodeId &&
        lens.focusNodeId !== c.id &&
        !c.graphNodeIds.includes(lens.focusNodeId)
      )
        continue;
      const note = comparisonNoteFor(c.role, c.graphNodeIds.join(', '));
      out.push({
        displayLabel:
          lens.audience === 'plain' || lens.audience === 'product'
            ? c.label
            : `${c.label} (${c.graphNodeIds.length} subsystems)`,
        engineeringIdentity: c.graphNodeIds.map((id) => id.replace(/^sub:/, '')).join(', '),
        graphNodeId: c.id,
        evidenceRefs: c.evidenceRefs,
        ...(note ? { comparisonNote: note } : {}),
      });
    }
    return out;
  }

  for (const sub of graph.subsystems) {
    if (lens.focusNodeId && lens.focusNodeId !== sub.id && lens.focusNodeId !== sub.conceptId)
      continue;
    const concept = graph.conceptById.get(sub.conceptId);
    const bucket = concept?.role ?? 'shared';
    const note = comparisonNoteFor(bucket, sub.label);
    const displayLabel =
      lens.audience === 'plain' || lens.audience === 'product'
        ? `${sub.role}: ${sub.label}`
        : lens.audience === 'security'
          ? `${sub.label} [open sites: ${sub.metrics.openSoundnessSites}]`
          : sub.label;
    out.push({
      displayLabel,
      engineeringIdentity: sub.label,
      graphNodeId: sub.id,
      evidenceRefs: sub.evidenceRefs,
      ...(note ? { comparisonNote: note } : {}),
    });
  }
  return out;
}

/** Deterministic zero-LLM `graph.overview` API (Depth 0 or Depth 1, plus optional `ComprehensionLens`). */
export function graphOverview(
  graph: UnderstandingGraph,
  options: { depth?: 0 | 1; lens?: ComprehensionLens; profile?: ViewProfile } = {},
): GraphOverviewResult {
  const started = performance.now();
  const depth = options.depth ?? 1;
  const projected = options.lens ? projectWithLens(graph, options.lens) : undefined;

  // Build an optional canonical ArchitectureView representation bounded by profile.
  const maxLayers = options.profile === 'overlay' ? 4 : 8;
  const maxNodesPerLayer = options.profile === 'overlay' ? 6 : 16;
  const layers = graph.concepts
    .slice(0, maxLayers)
    .map((c) => ({
      id: c.id.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40),
      label: c.label.slice(0, 80),
      nodes: c.graphNodeIds
        .map((sid) => graph.subsystemById.get(sid))
        .filter((s): s is GraphSubsystemNode => s !== undefined)
        .slice(0, maxNodesPerLayer)
        .map((s) => ({
          id: s.id.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40),
          label: s.label.slice(0, 80),
          role: s.role.slice(0, 120),
          loc: s.primaryLoc,
        })),
    }))
    .filter((l) => l.nodes.length > 0);

  const includedNodeIds = new Set(layers.flatMap((l) => l.nodes.map((n) => n.id)));
  const maxEdges = options.profile === 'overlay' ? 20 : 120;
  const archEdges = graph.edges
    .map((e) => ({
      from: e.from.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40),
      to: e.to.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40),
      label: e.label.slice(0, 80),
    }))
    .filter((e) => e.from !== e.to && includedNodeIds.has(e.from) && includedNodeIds.has(e.to))
    .slice(0, maxEdges);

  const totalNodes = includedNodeIds.size;
  const architectureView: ArchitectureView | undefined =
    totalNodes >= 2
      ? {
          kind: 'architecture',
          title: `Architecture Overview (${graph.commit.slice(0, 8)})`,
          layers,
          edges: archEdges,
        }
      : undefined;

  const more = graph.archMap.totalModules - graph.archMap.modules.length;
  return {
    sourceId: graph.sourceId,
    commit: graph.commit,
    depth,
    concepts: graph.concepts,
    subsystems: graph.subsystems,
    edges: graph.edges,
    ...(projected ? { projected } : {}),
    ...(architectureView ? { architectureView } : {}),
    ...(more > 0 ? { moreSubsystems: more } : {}),
    ...(graph.leftOut ? { leftOut: graph.leftOut } : {}),
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

/** Most declarations kept for one file in the graph. */
const MAX_FILE_DECLARATIONS = 64;

function filesOf(graph: UnderstandingGraph, sub: GraphSubsystemNode): GraphFileNode[] {
  return sub.filePaths
    .map((p) => graph.fileByPath.get(p))
    .filter((f): f is GraphFileNode => f !== undefined);
}

/**
 * What the compiler index says about these files together. It says nothing about a file in another
 * language, and a node holds only the first declarations of a long file.
 */
function soundnessOfFiles(
  graph: UnderstandingGraph,
  files: readonly GraphFileNode[],
  openSites: number,
): GraphExpandResult['soundness'] {
  const precise = graph.precise;
  const withNames = files.filter((f) => f.declarations.length > 0);
  const covered = withNames.filter((f) => precise?.covers(f.path));
  return {
    backend: precise && (covered.length > 0 || withNames.length === 0) ? 'compiler' : 'syntax',
    buildComplete:
      (precise?.buildComplete ?? false) &&
      covered.length === withNames.length &&
      withNames.every((f) => f.declarations.length < MAX_FILE_DECLARATIONS),
    openSites,
  };
}

/**
 * Click-to-expand subgraph drill-down (`graph.expand`, `< 15 ms`, zero LLM calls).
 * Supports expanding Depth-0 concepts -> Depth-1 subsystems -> Depth-2 files -> declarations.
 */
export function graphExpand(
  graph: UnderstandingGraph,
  nodeId: string,
  options: { lens?: ComprehensionLens } = {},
): GraphExpandResult | null {
  const started = performance.now();
  const concept = graph.conceptById.get(nodeId);
  if (concept) {
    const childSubsystems = concept.graphNodeIds
      .map((id) => graph.subsystemById.get(id))
      .filter((s): s is GraphSubsystemNode => s !== undefined);
    const memberSet = new Set(concept.graphNodeIds);
    const inboundEdges = graph.edges.filter((e) => memberSet.has(e.to) && !memberSet.has(e.from));
    const outboundEdges = graph.edges.filter((e) => memberSet.has(e.from) && !memberSet.has(e.to));
    const openSites = childSubsystems.reduce((sum, s) => sum + s.metrics.openSoundnessSites, 0);
    const projected = options.lens
      ? projectWithLens(graph, { ...options.lens, depth: 1, focusNodeId: concept.id })
      : undefined;
    return {
      nodeId: concept.id,
      kind: 'concept',
      label: concept.label,
      engineeringIdentity: concept.graphNodeIds.map((id) => id.replace(/^sub:/, '')).join(', '),
      evidenceRefs: concept.evidenceRefs,
      childSubsystems,
      inboundEdges,
      outboundEdges,
      endpoints: [],
      soundness: soundnessOfFiles(
        graph,
        childSubsystems.flatMap((s) => filesOf(graph, s)),
        openSites,
      ),
      ...(projected ? { projected } : {}),
      contextPackHints: {
        locs: concept.evidenceRefs,
        symbolNames: [],
      },
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  const sub = graph.subsystemById.get(nodeId);
  if (sub) {
    const allChildFiles = filesOf(graph, sub);
    const totalChildFiles = allChildFiles.length;
    const childFiles =
      totalChildFiles <= 64
        ? allChildFiles
        : [...allChildFiles]
            .sort(
              (a, b) =>
                b.declarations.length - a.declarations.length ||
                b.lines - a.lines ||
                a.path.localeCompare(b.path),
            )
            .slice(0, 64);
    const inboundEdges = graph.edges.filter((e) => e.to === sub.id).slice(0, 48);
    const outboundEdges = graph.edges.filter((e) => e.from === sub.id).slice(0, 48);
    const endpoints: { kind: LinkKind; role: Endpoint['role']; key: string; loc: Loc }[] = [];
    for (const f of allChildFiles) {
      for (const ep of f.endpoints) {
        endpoints.push(ep);
        if (endpoints.length >= 32) break;
      }
      if (endpoints.length >= 32) break;
    }
    const exportedCandidates: Array<{ name: string; fanIn: number }> = [];
    for (const f of childFiles) {
      for (const d of f.declarations) {
        if (d.exported) exportedCandidates.push({ name: d.name, fanIn: d.fanIn });
      }
    }
    const topSymbols = exportedCandidates
      .sort((a, b) => b.fanIn - a.fanIn)
      .slice(0, 8)
      .map((d) => d.name);
    const projected = options.lens
      ? projectWithLens(graph, { ...options.lens, depth: 1, focusNodeId: sub.id })
      : undefined;
    return {
      nodeId: sub.id,
      kind: 'subsystem',
      label: sub.label,
      engineeringIdentity: sub.label,
      evidenceRefs: sub.evidenceRefs,
      childFiles,
      totalChildFiles,
      inboundEdges,
      outboundEdges,
      endpoints,
      soundness: soundnessOfFiles(graph, allChildFiles, sub.metrics.openSoundnessSites),
      ...(projected ? { projected } : {}),
      contextPackHints: {
        locs: sub.evidenceRefs,
        symbolNames: topSymbols,
      },
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  const file = graph.fileById.get(nodeId) ?? graph.fileByPath.get(nodeId);
  if (file) {
    const inboundEdges = graph.edges.filter((e) => e.to === file.subsystemId);
    const outboundEdges = graph.edges.filter((e) => e.from === file.subsystemId);
    const openSites = file.declarations.reduce((sum, d) => sum + d.openSites, 0);
    return {
      nodeId: file.id,
      kind: 'file',
      label: file.path,
      engineeringIdentity: file.path,
      evidenceRefs: [file.loc, ...file.declarations.slice(0, 4).map((d) => d.loc)],
      declarations: file.declarations,
      inboundEdges,
      outboundEdges,
      endpoints: file.endpoints,
      soundness: soundnessOfFiles(graph, [file], openSites),
      contextPackHints: {
        locs: [file.loc],
        symbolNames: file.declarations.slice(0, 8).map((d) => d.name),
      },
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  return null;
}

const isConstructor = (d: Decl): boolean =>
  d.member && ['constructor', '__init__', 'initialize'].includes(d.name);

/**
 * The calls that a declaration makes when it runs. A call whose result is kept in a constant belongs to
 * that constant in the index. What stands in a function or class inside runs only when that is called.
 */
function callsMade<C extends { caller: number | null; targets: readonly number[] }>(
  from: number,
  calls: readonly C[],
  about: (id: number) => { container: number | null; runsLater: boolean } | null,
): Set<C> {
  const running = new Set([from]);
  const runs = (caller: number | null): boolean => {
    for (let at = caller, up = 0; at !== null && up < 64; up++) {
      if (running.has(at)) return true;
      const d = about(at);
      if (!d || d.runsLater) return false;
      at = d.container;
    }
    return false;
  };
  const made = new Set<C>();
  // A call that starts a function inside can stand below the calls that this function makes.
  for (let before = -1; before < running.size; ) {
    before = running.size;
    for (const c of calls) {
      if (made.has(c) || !runs(c.caller)) continue;
      made.add(c);
      for (const target of c.targets) running.add(target);
    }
  }
  return made;
}

/** How many targets a branch names. The first one is the way that is shown. */
const MAX_ALTERNATIVES = 6;

/**
 * Deterministic multi-hop local + cross-service execution trace (`graph.trace`).
 * Preserves explicit compiler soundness (`complete: true | false`, `buildComplete`, `openSites`, `reasons`).
 */
export function graphTrace(graph: UnderstandingGraph, query: GraphTraceQuery): GraphTraceResult {
  const started = performance.now();
  const maxHops = Math.max(1, Math.min(16, Math.floor(query.maxHops ?? 6)));
  const includeCrossService = query.includeCrossService !== false;
  const hops: TraceHop[] = [];
  const branches: TraceBranchPoint[] = [];
  const reasonSet = new Set<TierReason>();
  let totalOpen = 0;
  let allComplete = Boolean(graph.precise && graph.precise.buildComplete);
  let usedCompiler = false;

  const precise = graph.precise;
  /** Calls beside the way that is shown, and calls behind its last step. */
  const besides = new Set<string>();
  const holdsFunction = (path: string, name: string, line: number): boolean =>
    graph.symbols.declsOfFile(path).some((d) => d.name === name && d.line === line && d.callable);
  const behind = new Set<string>();
  const fileMaxLines = (p: string): number => Math.max(1, graph.fileByPath.get(p)?.lines ?? 1000);
  const left = (targets: number): { notNamed?: number } =>
    targets > MAX_ALTERNATIVES ? { notNamed: targets - MAX_ALTERNATIVES } : {};

  // Resolve starting symbol/location from query.
  let startPath: string | undefined = query.path;
  let startLine: number | undefined = query.line;
  const asked = query.symbol?.trim();
  // A name with its place starts there. The name then tells what else could have been meant.
  const startSymbol = startPath && startLine !== undefined ? undefined : asked;
  if (!startSymbol && !startPath && query.contractKey) {
    const ends = graph.sourceLinks.endpoints.filter((ep) => ep.key === query.contractKey);
    const start = ends.find((ep) => ep.role === 'provide') ?? ends[0];
    startPath = start?.path;
    startLine = start?.line;
  }
  if (startPath && startLine === undefined)
    startLine = graph.fileByPath.get(startPath)?.declarations[0]?.loc.startLine ?? 1;

  if (!startSymbol && !startPath && query.nodeId) {
    const sub = graph.subsystemById.get(query.nodeId);
    const file = graph.fileById.get(query.nodeId) ?? graph.fileByPath.get(query.nodeId);
    if (sub) {
      startPath = sub.primaryLoc.path;
      startLine = sub.primaryLoc.startLine;
    } else if (file) {
      startPath = file.path;
      startLine = file.declarations[0]?.loc.startLine ?? 1;
    }
  }

  // 1. Compiler-backed tracing via PreciseIndex when available.
  if (precise) {
    const outer = (d: PreciseDecl | null | undefined) => (d ? precise.outer(d.id) : undefined);
    const named = startSymbol
      ? precise.defs(startSymbol).filter((d) => !d.overload && outer(d)?.id === d.id)
      : [];
    const startDecl = startSymbol
      ? (named.find((d) => !isTestLikePath(d.path)) ?? named[0])
      : startPath && startLine
        ? outer(precise.declAt(startPath, startLine) ?? precise.declsInFile(startPath)[0])
        : undefined;

    if (startDecl) {
      usedCompiler = true;
      const visited = new Set<number>();
      let current = startDecl;

      for (let step = 0; step < maxHops && current; step++) {
        visited.add(current.id);
        const { tier } = precise.callers(current.id);
        const calls = precise.callsWithin(current.id);
        const unknownCalls = calls.filter((c) => c.how === 'unresolved' || c.how === 'local');
        // An interface or a type runs nothing. What it stands for is not told by the calls in it.
        const runs = current.kind !== 'interface' && current.kind !== 'class';
        const complete = tier.complete && unknownCalls.length === 0 && runs;
        const openSites = tier.open + unknownCalls.length;
        const reasons: TierReason[] = [...tier.reasons];
        if (unknownCalls.length > 0 && !reasons.includes('unresolved-same-name'))
          reasons.push('unresolved-same-name');
        if (!runs) reasons.push('not-only-called');
        if (!complete) allComplete = false;
        totalOpen += openSites;
        for (const r of reasons) reasonSet.add(r);
        const loc = makeLoc(
          graph.sourceId,
          graph.commit,
          current.path,
          current.line,
          current.endLine,
          fileMaxLines(current.path),
        );
        hops.push({
          step,
          kind: step === 0 ? 'declaration' : 'call',
          label: `${current.kind} ${current.name}`,
          symbolName: current.name,
          loc,
          backend: 'compiler',
          complete,
          openSites,
          reasons,
        });

        // Follow compiler-resolved callees that the current declaration calls.
        const made = callsMade(current.id, calls, (id) => {
          const d = precise.decl(id);
          if (!d) return null;
          const runsLater =
            d.kind === 'variable' || d.kind === 'property'
              ? holdsFunction(d.path, d.name, d.line)
              : d.kind !== 'constructor';
          return { container: d.container, runsLater };
        });
        for (const c of calls)
          if (!made.has(c) && current.kind !== 'class')
            for (const tid of c.targets) besides.add(precise.outer(tid)?.name ?? c.name);
        const callees = [...made]
          .flatMap((c) => c.targets.map((tid) => precise.outer(tid)))
          .filter((d): d is NonNullable<typeof d> =>
            Boolean(d && !visited.has(d.id) && !isTestLikePath(d.path)),
          );

        const impls = precise
          .implementations(current.id)
          .filter((d) => !visited.has(d.id) && !isTestLikePath(d.path));

        const nextCandidates = [
          ...new Map([...callees, ...impls].map((d) => [d.id, d] as const)).values(),
        ];
        if (nextCandidates.length > 1) {
          branches.push({
            atStep: step,
            label: `${current.name} branches to ${nextCandidates.length} targets`,
            loc,
            alternatives: nextCandidates.slice(0, MAX_ALTERNATIVES).map((d) => ({
              label: `${d.kind} ${d.name}`,
              loc: makeLoc(
                graph.sourceId,
                graph.commit,
                d.path,
                d.line,
                d.endLine,
                fileMaxLines(d.path),
              ),
            })),
            ...left(nextCandidates.length),
          });
        }
        const next = nextCandidates[0];
        if (!next) break;
        for (const d of nextCandidates.slice(1)) besides.add(d.name);
        if (step + 1 >= maxHops) behind.add(next.name);
        current = next;
      }
    }
  }

  // 2. Fallback or non-TS tracing via SymbolIndex (explicitly `backend: 'syntax', complete: false`).
  if (hops.length === 0) {
    allComplete = false;
    /** On its first line, the innermost declaration of a function is its parameter. */
    const outerAt = (path: string, line: number): Decl | null => {
      let d = graph.symbols.declAt(path, line);
      while (d?.local && d.container !== null) d = graph.symbols.decls[d.container] ?? null;
      return d;
    };
    const startDecl: Decl | null | undefined = startSymbol
      ? (graph.symbols.defs(startSymbol).find((d) => !d.local && !graph.symbols.isTestDecl(d)) ??
        graph.symbols.defs(startSymbol)[0])
      : startPath && startLine
        ? (outerAt(startPath, startLine) ??
          graph.symbols.decls.find(
            (d) =>
              graph.symbols.pathOf(d) === startPath && !d.local && !graph.symbols.isOutdated(d),
          ))
        : undefined;

    if (startDecl) {
      const visited = new Set<number>();
      let current: Decl | undefined = startDecl;
      for (let step = 0; step < maxHops && current; step++) {
        visited.add(current.id);
        const curPath = graph.symbols.pathOf(current);
        const loc = makeLoc(
          graph.sourceId,
          graph.commit,
          curPath,
          current.line,
          current.endLine,
          fileMaxLines(curPath),
        );
        hops.push({
          step,
          kind: step === 0 ? 'declaration' : 'call',
          label: `${current.kind} ${current.qualified}`,
          symbolName: current.name,
          loc,
          backend: 'syntax',
          complete: false,
          openSites: 0,
          reasons: ['build-partial'],
        });

        const sites = graph.symbols
          .sitesIn(curPath, current.line, current.endLine)
          .map((s) => ({ caller: s.caller, targets: s.target === null ? [] : [s.target] }));
        const made = callsMade(current.id, sites, (id) => {
          const d = graph.symbols.decls[id];
          const isClass = d?.kind === 'class' || d?.kind === 'interface';
          return d
            ? { container: d.container, runsLater: isClass || (d.callable && !isConstructor(d)) }
            : null;
        });
        const calledAt: Array<{ decl: Decl; hopKind: 'call' | 'implementation' }> = [];
        for (const s of sites) {
          const target = graph.symbols.decls[s.targets[0] ?? -1];
          if (!target || visited.has(target.id) || graph.symbols.isTestDecl(target)) continue;
          if (made.has(s)) calledAt.push({ decl: target, hopKind: 'call' });
          else if (current.kind !== 'class') besides.add(target.name);
        }
        // Follow polyglot Rust trait / Python Protocol/ABC / Go interface concrete implementations.
        for (const impl of graph.polyglot.implementationsByInterfaceId.get(current.id) ?? []) {
          if (visited.has(impl.declId)) continue;
          const implDecl = graph.symbols.decls[impl.declId];
          if (implDecl && !graph.symbols.isTestDecl(implDecl)) {
            calledAt.push({ decl: implDecl, hopKind: 'implementation' });
          }
        }
        // The same function is often called from several lines.
        const targets = calledAt.filter(
          (t, i) => calledAt.findIndex((other) => other.decl.id === t.decl.id) === i,
        );
        if (targets.length > 1) {
          branches.push({
            atStep: step,
            label: `${current.qualified} branches to ${targets.length} resolved targets`,
            loc,
            alternatives: targets.slice(0, MAX_ALTERNATIVES).map((t) => ({
              label: `${t.decl.kind} ${t.decl.qualified}`,
              loc: makeLoc(
                graph.sourceId,
                graph.commit,
                graph.symbols.pathOf(t.decl),
                t.decl.line,
                t.decl.endLine,
                fileMaxLines(graph.symbols.pathOf(t.decl)),
              ),
            })),
            ...left(targets.length),
          });
        }
        const picked = targets[0];
        if (!picked) break;
        for (const t of targets.slice(1))
          if (t.decl.id !== picked.decl.id) besides.add(t.decl.name);
        if (step + 1 >= maxHops) behind.add(picked.decl.name);
        if (picked.hopKind === 'implementation' && step + 1 < maxHops) {
          visited.add(picked.decl.id);
          const implPath = graph.symbols.pathOf(picked.decl);
          hops.push({
            step: step + 1,
            kind: 'implementation',
            label: `${picked.decl.kind} ${picked.decl.qualified}`,
            symbolName: picked.decl.name,
            loc: makeLoc(
              graph.sourceId,
              graph.commit,
              implPath,
              picked.decl.line,
              picked.decl.endLine,
              fileMaxLines(implPath),
            ),
            backend: 'syntax',
            complete: false,
            openSites: 0,
            reasons: ['build-partial'],
          });
          break;
        }
        current = picked.decl;
      }
    }
  }

  // 3. Cross-service boundary stepping via WorkspaceLinks or intra-source LinkIndexes endpoints.
  if (includeCrossService && hops.length > 0 && hops.length < maxHops) {
    const touchedPaths = new Set(hops.map((h) => h.loc.path));
    if (graph.workspaceLinks) {
      for (const link of graph.workspaceLinks.links) {
        if (hops.length >= maxHops) break;
        if (link.from.sourceId !== graph.sourceId || !touchedPaths.has(link.from.path)) continue;
        const target = link.to[0];
        if (!target) continue;
        const linkComplete = link.evidence === 'resolved' || link.evidence === 'matched';
        if (!linkComplete) allComplete = false;
        hops.push({
          step: hops.length,
          kind: 'cross-service',
          label: `${link.kind} ${link.key} -> ${target.path}`,
          symbolName: link.key,
          loc: {
            path: target.path,
            startLine: target.line,
            endLine: target.line,
            sourceId: target.sourceId,
            commit: target.commit,
          },
          backend: 'links',
          complete: linkComplete,
          openSites: linkComplete ? 0 : Math.max(1, link.targets),
          reasons: [],
          link: {
            kind: link.kind,
            evidence: link.evidence,
            key: link.key,
            targetSourceId: target.sourceId,
          },
        });
      }
    } else {
      // Intra-source protocol hop (e.g., client fetch -> local server route in a monorepo).
      const provides = new Map<string, Endpoint[]>();
      for (const ep of graph.sourceLinks.endpoints) {
        if (ep.role === 'provide') {
          const list = provides.get(ep.key);
          if (list) list.push(ep);
          else provides.set(ep.key, [ep]);
        }
      }
      for (const ep of graph.sourceLinks.endpoints) {
        if (hops.length >= maxHops) break;
        if (ep.role !== 'use' || !touchedPaths.has(ep.path)) continue;
        const providers = provides.get(ep.key);
        if (!providers || providers.length === 0) continue;
        const prov = providers[0]!;
        if (touchedPaths.has(prov.path)) continue;
        const evidence: Evidence = providers.length === 1 ? 'matched' : 'candidate';
        if (evidence !== 'matched') allComplete = false;
        hops.push({
          step: hops.length,
          kind: 'cross-service',
          label: `${ep.kind} ${ep.key} -> ${prov.path}`,
          symbolName: ep.key,
          loc: makeLoc(
            graph.sourceId,
            graph.commit,
            prov.path,
            prov.line,
            prov.line,
            fileMaxLines(prov.path),
          ),
          backend: 'links',
          complete: evidence === 'matched',
          openSites: evidence === 'matched' ? 0 : providers.length,
          reasons: [],
          link: { kind: ep.kind, evidence, key: ep.key, targetSourceId: graph.sourceId },
        });
        touchedPaths.add(prov.path);
      }
    }
  }

  const entry = hops[0] ? { label: hops[0].label, loc: hops[0].loc } : null;
  for (const hop of hops) besides.delete(hop.symbolName);
  const notes: string[] = [];
  if (behind.size > 0)
    notes.push(`Salidium followed ${maxHops} steps and stopped before ${firstNames([...behind])}.`);
  if (besides.size > 0)
    notes.push(
      `This is one way through the code. The calls to ${firstNames([...besides])} beside it are not followed.`,
    );
  if (notes.length > 0) {
    allComplete = false;
    reasonSet.add('cut');
  }
  // No cut: all of what was asked for is here, only it may not be the one that was meant.
  const start = hops[0]?.loc;
  const others = asked
    ? graph.symbols
        .defs(asked)
        .filter((d) => !d.local && !graph.symbols.isTestDecl(d))
        .map((d) => ({ path: graph.symbols.pathOf(d), line: d.line }))
        .filter((at) => !query.path || at.path === query.path)
        .filter((at) => at.path !== start?.path || at.line !== start.startLine)
        .map((at) => `${at.path}:${at.line}`)
    : [];
  if (start && others.length > 0)
    notes.unshift(
      `${asked} is declared in ${others.length + 1} places. This starts from ${start.path}:${start.startLine}, not from ${firstNames(others)}. Name the file, and the line if need be, to start from another one.`,
    );
  return {
    sourceId: graph.sourceId,
    commit: graph.commit,
    entry,
    hops,
    branches,
    notes,
    soundness: {
      backend: usedCompiler ? 'compiler' : 'syntax',
      complete: usedCompiler && !graph.symbols.stats.partial && allComplete && totalOpen === 0,
      buildComplete: precise?.buildComplete ?? false,
      openSites: totalOpen,
      reasons: [...reasonSet],
    },
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

export interface GraphImpactQuery {
  symbol?: string;
  path?: string;
  line?: number;
  contractKey?: string;
  direction?: ImpactDirection;
  maxHops?: number;
  maxPaths?: number;
}

/**
 * Bounded multi-hop transitive blast-radius and shortest impact-path query over `UnderstandingGraph`.
 * Preserves per-hop compiler `complete: true | false` soundness honesty at every step.
 */
export function graphImpact(
  graph: UnderstandingGraph,
  query: GraphImpactQuery,
): TransitiveImpactResult {
  return analyzeTransitiveImpact({
    sourceId: graph.sourceId,
    snapshot: graph.snapshot,
    symbols: graph.symbols,
    precise: graph.precise,
    sourceLinks: graph.sourceLinks,
    workspaceLinks: graph.workspaceLinks,
    polyglot: graph.polyglot,
    ...(query.symbol ? { symbol: query.symbol } : {}),
    ...(query.path ? { path: query.path } : {}),
    ...(query.line !== undefined ? { line: query.line } : {}),
    ...(query.contractKey ? { contractKey: query.contractKey } : {}),
    ...(query.direction ? { direction: query.direction } : {}),
    ...(query.maxHops !== undefined ? { maxHops: query.maxHops } : {}),
    ...(query.maxPaths !== undefined ? { maxPaths: query.maxPaths } : {}),
  });
}

/** At most five names that a person may have meant, the closest first. */
function closeNames(wanted: string, names: Iterable<string>): string[] {
  const want = wanted.toLowerCase();
  const allowed = Math.max(1, Math.floor(want.length / 3));
  const found = new Map<string, number>();
  for (const name of names) {
    if (found.has(name)) continue;
    const have = name.toLowerCase();
    const [short, long] = want.length < have.length ? [want, have] : [have, want];
    if (short.length >= 3 && short.length * 2 >= long.length && long.includes(short)) {
      found.set(name, Math.abs(have.length - want.length) / 100);
      continue;
    }
    if (Math.abs(have.length - want.length) > allowed) continue;
    let row = Array.from({ length: have.length + 1 }, (_, i) => i);
    for (let i = 1; i <= want.length; i++) {
      const next = [i];
      for (let j = 1; j <= have.length; j++)
        next.push(
          Math.min(
            (row[j] as number) + 1,
            (next[j - 1] as number) + 1,
            (row[j - 1] as number) + (want[i - 1] === have[j - 1] ? 0 : 1),
          ),
        );
      row = next;
    }
    const distance = row[have.length] as number;
    if (distance <= allowed) found.set(name, distance);
  }
  return [...found]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([name]) => name);
}

/** Why a trace or an impact list has no start, and what may have been meant. */
export function noStartText(
  graph: UnderstandingGraph,
  query: Partial<Record<'symbol' | 'path' | 'contractKey', string | undefined>>,
): string {
  const did = (close: string[]): string =>
    close.length > 0 ? ` Close to it: ${close.join(', ')}.` : '';
  const { symbol, path, contractKey } = query;
  if (symbol) {
    const known = graph.symbols.defs(symbol).filter((d) => !d.local);
    if (known.length > 0)
      return `${symbol} is only in files that are left out here, such as tests (${graph.symbols.pathOf(known[0] as Decl)}).`;
    const names = graph.symbols.decls
      .filter((d) => !d.local && !graph.symbols.isOutdated(d))
      .map((d) => (symbol.includes('.') ? d.qualified : d.name));
    return `Salidium knows no ${symbol} in this repository.${did(closeNames(symbol, names))}`;
  }
  if (path) {
    const files = graph.snapshot.manifest.files.map((f) => f.path);
    if (files.includes(path)) return `${path} is left out here, as tests are.`;
    const dropped = graph.snapshot.manifest.dropped.find((d) => d.path === path);
    if (dropped) return `Salidium did not read ${path} (${dropped.reason.replaceAll('-', ' ')}).`;
    const base = path.split('/').pop() ?? path;
    const same = files.filter((f) => f === base || f.endsWith(`/${base}`)).slice(0, 5);
    return `Salidium knows no file ${path} in this repository.${did(same.length > 0 ? same : closeNames(path, files))}`;
  }
  const keys = graph.sourceLinks.endpoints.map((ep) => ep.key);
  return `Salidium knows no contract ${contractKey ?? ''} in this repository.${did(closeNames(contractKey ?? '', keys))}`;
}
