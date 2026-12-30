/**
 * Typed loopback HTTP & authenticated SSE client for `/api/explorer/*` backed by `@salidium/daemon`.
 */
import type { SessionStructuralSummary } from '@salidium/core';
import type { ComparisonView, GuidedTourView, Loc } from '@salidium/views';

/** `unavailable`: this version has no compiler index, so there is nothing to build. */
export type ExplorerPreciseStatus = 'idle' | 'building' | 'ready' | 'failed' | 'unavailable';

/** What a repository is before it is added. */
export interface ZoneInForce {
  /** Null when nothing is known about it. */
  zone: string | null;
  /** The name of its client, or a free one to suggest. */
  client: string;
}

export interface ExplorerRepoSummary {
  repoId: string;
  displayName: string;
  commit: string;
  dirty: boolean;
  trustZone: string;
  ndaLock: boolean;
  /** The clients, when more than one claims it. */
  claimedBy?: string[];
  allowPersonalRecall: boolean;
  readOnly: boolean;
  preciseStatus?: ExplorerPreciseStatus;
  preciseNotes?: string[];
  compilerBacked?: boolean;
  compilerBuildComplete?: boolean | null;
  compilerOpenSites?: number | null;
  checkpointHit?: boolean;
}

export interface DualBoundLabelDto {
  displayLabel: string;
  engineeringIdentity: string;
  graphNodeId: string;
  evidenceRefs: Loc[];
  analog?: string;
}

export interface Depth0ConceptDto {
  id: string;
  label: string;
  role: string;
  summary: string;
  graphNodeIds: string[];
  evidenceRefs: Loc[];
}

export interface GraphSubsystemDto {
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

export interface GraphEdgeDto {
  from: string;
  to: string;
  kind: string;
  weight: number;
  label?: string;
}

export interface GraphOverviewDto {
  sourceId: string;
  commit: string;
  depth: 0 | 1;
  concepts: Depth0ConceptDto[];
  subsystems: GraphSubsystemDto[];
  edges: GraphEdgeDto[];
  projected?: DualBoundLabelDto[];
  /** Files that no number of the overview counts. */
  leftOut?: { codeFiles: number; otherFiles: number; text: string };
  elapsedMs: number;
}

export interface GraphDeclDto {
  id: number;
  name: string;
  qualified: string;
  kind: string;
  exported: boolean;
  loc: Loc;
}

export interface GraphFileNodeDto {
  id: string;
  path: string;
  subsystemId: string;
  language: string;
  lines: number;
  declarations: GraphDeclDto[];
}

export interface GraphExpandDto {
  nodeId: string;
  kind: 'concept' | 'subsystem' | 'file';
  label: string;
  engineeringIdentity: string;
  evidenceRefs: Loc[];
  childSubsystems?: GraphSubsystemDto[];
  childFiles?: GraphFileNodeDto[];
  totalChildFiles?: number;
  declarations?: GraphDeclDto[];
  inboundEdges: GraphEdgeDto[];
  outboundEdges: GraphEdgeDto[];
  endpoints: { kind: string; role: string; key: string; loc: Loc }[];
  soundness: {
    backend: 'compiler' | 'syntax';
    buildComplete: boolean;
    openSites: number;
  };
  projected?: DualBoundLabelDto[];
  contextPackHints: { locs: Loc[]; symbolNames: string[] };
  elapsedMs: number;
}

export interface TraceHopDto {
  step: number;
  kind: string;
  label: string;
  symbolName: string;
  loc: Loc;
  backend: 'compiler' | 'syntax' | 'links';
  complete: boolean;
  openSites: number;
}

export interface GraphTraceDto {
  sourceId: string;
  commit: string;
  entry: { label: string; loc: Loc } | null;
  hops: TraceHopDto[];
  branches: { atStep: number; reason: string; alternatives: string[] }[];
  notes?: string[];
  soundness: {
    backend: 'compiler' | 'syntax';
    complete: boolean;
    buildComplete: boolean;
    openSites: number;
  };
  elapsedMs: number;
}

export interface ImpactHopDto {
  step: number;
  nodeId: string;
  symbolName: string;
  path: string;
  line: number;
  subsystem: string;
  edgeKind: string;
  backend: 'compiler' | 'syntax' | 'links';
  complete: boolean;
  openSites: number;
  loc: Loc;
}

export interface ImpactPathDto {
  direction: 'reverse' | 'forward';
  targetKind: string;
  targetLabel: string;
  targetSubsystem: string;
  targetLoc: Loc;
  hopCount: number;
  pathComplete: boolean;
  totalOpenSites: number;
  hops: ImpactHopDto[];
}

export interface TransitiveImpactDto {
  sourceId: string;
  commit: string;
  direction: 'reverse' | 'forward' | 'both';
  maxDepthReached: number;
  affectedFiles: string[];
  affectedSubsystems: string[];
  affectedEntrypoints: {
    kind: string;
    label: string;
    path: string;
    subsystem: string;
    loc: Loc;
    minHops: number;
    pathComplete: boolean;
    openSites: number;
    shortestPath: ImpactHopDto[];
  }[];
  shortestPaths: ImpactPathDto[];
  notes?: string[];
  soundness: {
    backend: 'compiler' | 'syntax';
    complete: boolean;
    buildComplete: boolean;
    openSites: number;
  };
  elapsedMs: number;
}

export interface ContextPackDto {
  commit: string;
  sourceId?: string;
  tokens: number;
  budgetTokens: number;
  ranges: { path: string; startLine: number; endLine: number; why: string }[];
  locs: Loc[];
  text: string;
  truncated: boolean;
  dedupedLines: number;
}

export interface InvariantViolationDto {
  ruleId: string;
  kind: string;
  severity: 'must' | 'should';
  message: string;
  evidence: Loc[];
}

export interface ChangeReviewDto {
  sourceId: string;
  baseCommit: string;
  afterCommit: string;
  diffKind?: 'working-tree' | 'commit-range';
  baseRef?: string;
  headRef?: string;
  dirty: boolean;
  /** Edits that git shows and that are not in this review. Without a path nobody knows which. */
  notRead?: { path: string | null; reason: string }[];
  elapsedMs: number;
  summary: {
    changedFiles: number;
    addedFiles: number;
    modifiedFiles: number;
    deletedFiles: number;
    totalAddedLines: number;
    totalRemovedLines: number;
    affectedSubsystems: number;
    impactedFilesCount: number;
    affectedEntrypointsCount: number;
    blastRadiusScore: number;
    riskLevel: 'low' | 'medium' | 'high';
    soundnessRegressionsCount: number;
    contractDiffsCount: number;
    highFanInCount?: number;
    highFanInImpactsCount?: number;
    testGapsCount?: number;
    boundaryTestGapsCount?: number;
    invariantViolationsCount: number;
    /** All of them; `dataflowFindings` holds the first ones. */
    dataflowFindingsCount?: number;
    dataflowScope?: string;
  };
  changedFiles: {
    path: string;
    status: string;
    subsystem: string;
    addedLines: number;
    removedLines: number;
    loc: Loc;
    hunks: {
      beforeStart: number;
      beforeCount: number;
      afterStart: number;
      afterCount: number;
    }[];
  }[];
  blastRadius: {
    touchedSubsystems: string[];
    impactedSubsystems: string[];
    impactedFiles: string[];
    /** Deleted files and names that are gone, with the places that still use them. */
    stillUsed?: { name: string; path: string; uses: Loc[] }[];
    maxImpactDepth: number;
    affectedEntrypoints: {
      kind: string;
      label: string;
      path: string;
      subsystem: string;
      loc: Loc;
      minHops: number;
      pathComplete: boolean;
      openSites: number;
      shortestPath: ImpactHopDto[];
    }[];
    notes?: string[];
    transitiveImpactPaths?: ImpactPathDto[];
    transitiveSoundness?: {
      backend: 'compiler' | 'syntax';
      complete: boolean;
      buildComplete: boolean;
      openSites: number;
    };
  };
  soundnessDeltas: {
    kind: string;
    name: string;
    path: string;
    beforeComplete: boolean | null;
    afterComplete: boolean | null;
    beforeOpen: number;
    afterOpen: number;
    loc: Loc;
  }[];
  contractDiffs: {
    change: string;
    kind: string;
    role: string;
    key: string;
    text: string;
    beforeLoc?: Loc;
    afterLoc?: Loc;
    impactedCrossRepoTargets?: {
      sourceId: string;
      path: string;
      line: number;
      evidence: string;
    }[];
  }[];
  highFanInImpacts: {
    name: string;
    qualified: string;
    kind: string;
    path: string;
    loc: Loc;
    fanIn: number;
    distinctCallerFiles: number;
    complete: boolean;
    openSites: number;
  }[];
  boundaryTestGaps: {
    path: string;
    subsystem: string;
    reason: string;
    loc: Loc;
    suggestedTestScope: string;
  }[];
  dataflowFindings?: DataflowFindingDto[];
  invariantReport?: {
    totalRules: number;
    passed: number;
    failed: number;
    unverified: number;
    violations: InvariantViolationDto[];
  };
}

export interface DataflowTraceStepDto {
  role: 'source' | 'assign' | 'call' | 'sink';
  symbol: string;
  detail: string;
  loc: Loc;
}

export interface DataflowFindingDto {
  id: string;
  sourceKind: 'http' | 'ipc' | 'cli';
  sinkKind: 'sql' | 'shell' | 'fs-path' | 'raw-html' | 'ssrf' | 'dynamic-exec' | 'open-redirect';
  severity: 'high' | 'medium';
  backend: 'compiler' | 'syntax';
  confidence: 'high' | 'medium';
  title: string;
  detail: string;
  path: string;
  subsystem: string;
  sourceLoc: Loc;
  sinkLoc: Loc;
  hopCount: number;
  trace: DataflowTraceStepDto[];
}

export interface BoundaryDataflowDto {
  sourceId: string;
  commit: string;
  summary: {
    filesAnalyzed: number;
    filesNotRead: number;
    /** All of them; `findings` holds the first ones, the serious ones before the rest. */
    totalFindings: number;
    sanitizedFlowsRecognized: number;
    bySink: Record<string, number>;
    bySource: Record<string, number>;
    compilerBacked: boolean;
    /** What the search knows: nothing found is no proof. */
    scope?: string;
  };
  findings: DataflowFindingDto[];
  elapsedMs: number;
}

export interface AffectedTestEntryDto {
  path: string;
  subsystem: string;
  confidence: 'proved' | 'heuristic';
  minHops: number;
  reason: string;
  matchedTargets: string[];
  loc: Loc;
}

export interface UncoveredEntrypointDto {
  path: string;
  subsystem: string;
  reason: string;
  loc: Loc;
  exposedContracts?: string[];
  exposedSymbols?: string[];
}

export interface AffectedTestsDto {
  sourceId: string;
  baseCommit: string;
  afterCommit: string;
  changedFiles: string[];
  provedTests: AffectedTestEntryDto[];
  heuristicTests: AffectedTestEntryDto[];
  uncoveredEntrypoints: UncoveredEntrypointDto[];
  summary: {
    totalTestFiles: number;
    selectedTestFiles: number;
    provedCount: number;
    heuristicCount: number;
    uncoveredEntrypointsCount: number;
    reductionRatio: number;
    compilerBacked: boolean;
    compilerBuildComplete: boolean | null;
    complete?: boolean;
  };
  /** What was not followed: with any, a test can be missing from the list. */
  gaps?: string[];
  suggestedCommand: string | null;
  elapsedMs: number;
}

export type ExplorerSearchKind = 'subsystem' | 'symbol' | 'file' | 'contract' | 'diagnostic';

export interface ExplorerSearchHitDto {
  kind: ExplorerSearchKind;
  id: string;
  label: string;
  subtitle: string;
  path?: string;
  subsystem?: string;
  nodeId?: string;
  category?: string;
  severity?: string;
  loc?: Loc;
}

export interface ExplorerSearchResponseDto {
  repoId: string;
  trustZone: string;
  ndaLock: boolean;
  query: string;
  totalIndexed: number;
  elapsedMs: number;
  hits: ExplorerSearchHitDto[];
}

export interface ReviewExportResponseDto {
  format: 'sarif' | 'markdown';
  filename: string;
  content: string;
}

export interface ExportedConstraintsDto {
  sourceId: string;
  baseCommit: string;
  afterCommit: string;
  constraints: {
    id: string;
    severity: 'must' | 'should' | 'info';
    category: string;
    rule: string;
    evidence: Loc[];
  }[];
  promptText: string;
}

export interface DiagnosticItemDto {
  id: string;
  category: string;
  severity: 'high' | 'medium' | 'info';
  title: string;
  detail: string;
  subsystem: string;
  path: string;
  locs: Loc[];
  blastRadius: {
    fanIn: number;
    callerFiles: number;
    complete: boolean;
    openSites: number;
    transitiveCallers?: number;
    affectedEntrypoints?: number;
  };
}

export interface UnreferencedExportItemDto {
  name: string;
  qualified: string;
  kind: string;
  path: string;
  loc: Loc;
  status: 'proved-unused' | 'unproved';
  confidence: 'compiler-proved' | 'unproved';
  reasons: string[];
  openSites: number;
  buildComplete: boolean;
}

export interface RepoDiagnosticsDto {
  sourceId: string;
  commit: string;
  elapsedMs: number;
  summary: {
    /** All of them, as in the two counts below; `findings` holds the first ones of each category. */
    totalFindings: number;
    notShown: number;
    byCategory: Record<string, number>;
    bySeverity: Record<string, number>;
  };
  findings: DiagnosticItemDto[];
  unreferencedExports?: {
    compilerBacked: boolean;
    compilerBuildComplete: boolean;
    provedUnusedCount: number;
    unprovedCount: number;
    items: UnreferencedExportItemDto[];
  };
}

/** These say what the code is like. They are no fault, however many there are. */
const DESCRIBES_CODE = ['complexity-churn-hub', 'unreferenced-export', 'extension-point'];

/** How many findings a person should look at: all but those that only describe the code. */
export function findingsToLookAt({ summary }: Pick<RepoDiagnosticsDto, 'summary'>): number {
  return DESCRIBES_CODE.reduce(
    (left, category) => left - (summary.byCategory[category] ?? 0),
    summary.totalFindings,
  );
}

export interface DriftSnapshotDto {
  id: number;
  trustZone: string;
  workspaceId: string;
  sourceId: string;
  commit: string;
  sessionId?: string;
  recordedAt: number;
  filesCount: number;
  subsystemsCount: number;
  edgesCount: number;
  cyclesCount: number;
  openSoundnessSites: number | null;
  compilerBuildComplete: boolean | null;
  contractCount: number;
  unmatchedContracts: number;
  maxFanIn: number;
  avgCoupling: number;
  invariantFailures: number;
  topHotspots: Array<{ path: string; score: number }>;
  contractKeys: string[];
}

export interface DriftDeltaDto {
  fromCommit: string;
  toCommit: string;
  fromRecordedAt: number;
  toRecordedAt: number;
  filesDelta: number;
  subsystemsDelta: number;
  edgesDelta: number;
  avgCouplingDelta: number;
  cyclesDelta: number;
  openSoundnessDelta: number | null;
  soundnessTrend: 'improving' | 'stable' | 'regressing' | 'unknown';
  contractsAdded: string[];
  contractsRemoved: string[];
  unmatchedContractsDelta: number;
  maxFanInDelta: number;
  invariantFailuresDelta: number;
  hotspotShifts: Array<{ path: string; beforeScore: number; afterScore: number; delta: number }>;
}

export interface DriftReportDto {
  trustZone: string;
  workspaceId: string;
  sourceId: string;
  snapshotsCount: number;
  latest: DriftSnapshotDto | null;
  previous: DriftSnapshotDto | null;
  latestDelta: DriftDeltaDto | null;
  windowDelta: DriftDeltaDto | null;
  driftSeverity: 'none' | 'watch' | 'regressing';
  highlights: string[];
  elapsedMs: number;
}

export interface TurnStructuralBadgeDto {
  turnIndex: number;
  seq?: number;
  label: string;
  touchedFiles: string[];
  couplingDelta: number;
  soundnessDelta: number;
  invariantViolations: number;
  contractDiffs: number;
  dataflowFindings: number;
}

export interface SessionAttributionDto {
  id: number;
  trustZone: string;
  workspaceId: string;
  sourceId: string;
  sessionId: string;
  provider: string;
  title: string;
  commit: string;
  recordedAt: number;
  couplingDelta: number;
  edgesDelta: number;
  cyclesDelta: number;
  soundnessDelta: number | null;
  soundnessRegressions: number;
  invariantViolations: number;
  contractDiffs: number;
  dataflowFindings: number;
  riskLevel: 'low' | 'medium' | 'high';
  changedFiles: string[];
  turnBadges: TurnStructuralBadgeDto[];
  verificationStatus?: 'passed' | 'failed' | 'unverified' | 'skipped' | null;
  testsPassed?: number | null;
  testsFailed?: number | null;
  verifiedAt?: number | null;
}

export interface SessionAttributionResponseDto {
  available: boolean;
  reason?: string;
  repoId?: string;
  displayName?: string;
  attribution?: SessionAttributionDto;
  summary?: SessionStructuralSummary;
}

export interface DriftResponseDto {
  repo: ExplorerRepoSummary;
  drift: DriftReportDto;
  snapshots: DriftSnapshotDto[];
  sessionAttributions?: SessionAttributionDto[];
}

export interface CatalogRepoDto {
  catalogId: string;
  displayName: string;
  trustZone: string;
  headCommit: string | null;
  languages: Record<string, number>;
  capabilities: string[];
}

export interface CuratedOssDto {
  id: string;
  name: string;
  domain: string;
  language: string;
  summary: string;
  trustZone: string;
  readOnly: boolean;
}

export interface CompareResponseDto {
  active: ExplorerRepoSummary;
  reference: {
    catalogId: string;
    displayName: string;
    commit: string;
    trustZone: string;
    role: 'reference';
    readOnly: true;
  };
  view: ComparisonView;
}

export interface TourResponseDto {
  sourceId: string;
  displayName: string;
  commit: string;
  trustZone: string;
  readOnly: true;
  valid: boolean;
  view: GuidedTourView;
}

export interface ExplorerSseHandlers {
  onConnected?: (payload: {
    repo: ExplorerRepoSummary;
    watching: boolean;
    overlayRevision: number;
  }) => void;
  onWorkingTreeChanged?: (payload: {
    repoId: string;
    /** The commit that is checked out now. */
    commit?: string;
    overlayRevision: number;
    dirty: boolean;
    changedFilesCount: number;
    changedPaths: string[];
  }) => void;
  onPreciseUpgraded?: (payload: {
    repoId: string;
    commit: string;
    overlayRevision: number;
    buildComplete: boolean | null;
    openSites: number | null;
    checkpointHit: boolean;
    notes?: string[];
    elapsedMs: number;
  }) => void;
  onPreciseStatus?: (payload: {
    repoId: string;
    preciseStatus: ExplorerPreciseStatus;
    notes: string[];
  }) => void;
  onError?: (err: Error) => void;
}

export type ExplorerApiErrorCode = 'explorer-unavailable' | 'invalid-response' | 'http-error';

const EXPLORER_UNAVAILABLE_MESSAGE =
  'Explorer is not available on the running Salidium daemon. Restart Salidium from this build, then try again.';

export class ExplorerApiError extends Error {
  readonly status: number;
  readonly code: ExplorerApiErrorCode;
  constructor(message: string, status: number, code: ExplorerApiErrorCode = 'http-error') {
    super(message);
    this.name = 'ExplorerApiError';
    this.status = status;
    this.code = code;
  }
}

export class ExplorerClient {
  private readonly token: string;
  constructor(token: string) {
    this.token = token;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await fetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await res.text();
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const looksLikeHtml =
      contentType.includes('text/html') || /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(text);
    if (looksLikeHtml) {
      throw new ExplorerApiError(EXPLORER_UNAVAILABLE_MESSAGE, res.status, 'explorer-unavailable');
    }
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const errMsg =
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof parsed.error === 'string'
          ? parsed.error
          : `Request failed (${res.status})`;
      if (
        res.status === 404 &&
        (path === '/api/explorer/repos' || errMsg.toLowerCase() === 'not found')
      ) {
        throw new ExplorerApiError(
          EXPLORER_UNAVAILABLE_MESSAGE,
          res.status,
          'explorer-unavailable',
        );
      }
      throw new ExplorerApiError(errMsg, res.status, 'http-error');
    }
    if (parsed === null || typeof parsed !== 'object') {
      throw new ExplorerApiError(
        'Salidium returned an unexpected response for Explorer.',
        res.status,
        'invalid-response',
      );
    }
    return parsed as T;
  }

  listRepos(): Promise<{ repos: ExplorerRepoSummary[] }> {
    return this.request('GET', '/api/explorer/repos');
  }

  zoneOf(path: string): Promise<ZoneInForce> {
    return this.request('POST', '/api/explorer/repos/zone', { path });
  }

  registerRepo(input: {
    path: string;
    trustZone?: string;
    /** The name of its client, instead of a zone. */
    client?: string;
    ndaLock?: boolean;
    label?: string;
    /** The person confirmed that this opens a repository that is there already. */
    widen?: boolean;
  }): Promise<{ repo: ExplorerRepoSummary; notes?: string[] }> {
    return this.request('POST', '/api/explorer/repos/register', input);
  }

  upgradePrecise(input: {
    repoId: string;
    wait?: boolean;
    force?: boolean;
  }): Promise<{ repo: ExplorerRepoSummary }> {
    return this.request('POST', '/api/explorer/precise/upgrade', input);
  }

  graphOverview(input: {
    repoId: string;
    depth: 0 | 1;
    lens?: { audience: string; referenceTech?: string };
    workspaceRepoIds?: string[];
  }): Promise<{
    repo: ExplorerRepoSummary;
    attachedRepos?: ExplorerRepoSummary[];
    overview: GraphOverviewDto;
  }> {
    return this.request('POST', '/api/explorer/graph/overview', input);
  }

  graphExpand(input: {
    repoId: string;
    nodeId: string;
    lens?: { audience: string; referenceTech?: string };
  }): Promise<{ expanded: GraphExpandDto }> {
    return this.request('POST', '/api/explorer/graph/expand', input);
  }

  graphTrace(input: {
    repoId: string;
    symbol?: string;
    file?: string;
    line?: number;
    maxHops?: number;
    workspaceRepoIds?: string[];
  }): Promise<{ trace: GraphTraceDto }> {
    return this.request('POST', '/api/explorer/graph/trace', input);
  }

  graphImpact(input: {
    repoId: string;
    symbol?: string;
    file?: string;
    direction?: 'reverse' | 'forward' | 'both';
    maxHops?: number;
    workspaceRepoIds?: string[];
  }): Promise<{ impact: TransitiveImpactDto }> {
    return this.request('POST', '/api/explorer/graph/impact', input);
  }

  contextPack(input: {
    repoId: string;
    query?: string;
    symbolNames?: string[];
    locs?: Loc[];
    alreadyShown?: Loc[];
    budgetTokens?: number;
  }): Promise<{ pack: ContextPackDto }> {
    return this.request('POST', '/api/explorer/context/pack', input);
  }

  changeReview(input: { repoId: string; workspaceRepoIds?: string[] }): Promise<{
    repo: ExplorerRepoSummary;
    attachedRepos?: ExplorerRepoSummary[];
    review: ChangeReviewDto;
    affectedTests?: AffectedTestsDto;
    constraints: ExportedConstraintsDto;
  }> {
    return this.request('POST', '/api/explorer/review/change', input);
  }

  exportChangeReview(input: {
    repoId: string;
    format: 'sarif' | 'markdown';
  }): Promise<ReviewExportResponseDto> {
    return this.request('POST', '/api/explorer/review/export', input);
  }

  search(input: {
    repoId: string;
    query: string;
    kinds?: ExplorerSearchKind[];
    limit?: number;
  }): Promise<ExplorerSearchResponseDto> {
    return this.request('POST', '/api/explorer/search', input);
  }

  diagnostics(input: {
    repoId: string;
    categories?: string[];
    maxPerCategory?: number;
    workspaceRepoIds?: string[];
  }): Promise<{
    repo: ExplorerRepoSummary;
    attachedRepos?: ExplorerRepoSummary[];
    diagnostics: RepoDiagnosticsDto;
    dataflow?: BoundaryDataflowDto;
  }> {
    return this.request('POST', '/api/explorer/diagnostics/repo', input);
  }

  getDrift(params: { repoId: string; limit?: number }): Promise<DriftResponseDto> {
    const qs = new URLSearchParams({ repoId: params.repoId });
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    return this.request('GET', `/api/explorer/drift?${qs.toString()}`);
  }

  recordDrift(input: { repoId: string; record: boolean }): Promise<DriftResponseDto> {
    return this.request('POST', '/api/explorer/drift', input);
  }

  listCatalogRepos(params: {
    /** The repository that asks: its zone and its lock decide what is listed. */
    repoId: string;
    allowPersonal?: boolean;
    ndaLock?: boolean;
  }): Promise<{ repos: CatalogRepoDto[]; policy: { allowed: boolean; allowedZones: string[] } }> {
    const qs = new URLSearchParams({ repoId: params.repoId });
    if (params.allowPersonal) qs.set('allowPersonal', 'true');
    if (params.ndaLock) qs.set('ndaLock', 'true');
    return this.request('GET', `/api/explorer/catalog/repos?${qs.toString()}`);
  }

  compareRepos(input: {
    repoId: string;
    referenceCatalogId: string;
    topic?: string;
    allowPersonal?: boolean;
    ndaLock?: boolean;
  }): Promise<CompareResponseDto> {
    return this.request('POST', '/api/explorer/catalog/compare', input);
  }

  listCuratedOss(): Promise<{ curated: CuratedOssDto[] }> {
    return this.request('GET', '/api/explorer/remote/catalog');
  }

  buildTour(input: {
    repoId?: string;
    curatedId?: string;
    url?: string;
    maxSteps?: number;
  }): Promise<TourResponseDto> {
    return this.request('POST', '/api/explorer/remote/tour', input);
  }

  getSessionAttribution(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionAttributionResponseDto> {
    return this.request(
      'GET',
      `/api/explorer/sessions/${encodeURIComponent(sessionId)}/attribution`,
      undefined,
      signal,
    );
  }

  /**
   * Opens an authenticated SSE stream using `fetch` + Bearer header (never puts tokens in URLs).
   * Returns a cleanup function that aborts the stream deterministically.
   */
  subscribeEvents(
    repoId: string,
    handlers: ExplorerSseHandlers,
    options?: { watch?: boolean },
  ): () => void {
    const controller = new AbortController();
    const qs = new URLSearchParams({ repoId });
    if (options?.watch === false) qs.set('watch', 'false');

    const run = async () => {
      try {
        // Past the cache, as `ApiClient.stream`: else a second window waits for the first one's end.
        const res = await fetch(`/api/explorer/events?${qs.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'text/event-stream',
          },
          signal: controller.signal,
        });
        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        if (!res.ok || !res.body || contentType.includes('text/html')) {
          const unavailable = contentType.includes('text/html') || res.status === 404;
          handlers.onError?.(
            new ExplorerApiError(
              unavailable ? EXPLORER_UNAVAILABLE_MESSAGE : `SSE stream failed (${res.status})`,
              res.status,
              unavailable ? 'explorer-unavailable' : 'http-error',
            ),
          );
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sepIdx = buffer.indexOf('\n\n');
          while (sepIdx >= 0) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of rawBlock.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              try {
                const payload = JSON.parse(dataLines.join('\n')) as unknown;
                if (eventName === 'connected') {
                  handlers.onConnected?.(
                    payload as Parameters<NonNullable<ExplorerSseHandlers['onConnected']>>[0],
                  );
                } else if (eventName === 'working-tree-changed') {
                  handlers.onWorkingTreeChanged?.(
                    payload as Parameters<
                      NonNullable<ExplorerSseHandlers['onWorkingTreeChanged']>
                    >[0],
                  );
                } else if (eventName === 'precise-upgraded') {
                  handlers.onPreciseUpgraded?.(
                    payload as Parameters<NonNullable<ExplorerSseHandlers['onPreciseUpgraded']>>[0],
                  );
                } else if (eventName === 'precise-status') {
                  handlers.onPreciseStatus?.(
                    payload as Parameters<NonNullable<ExplorerSseHandlers['onPreciseStatus']>>[0],
                  );
                }
              } catch {
                // Ignore malformed keepalive or partial frames.
              }
            }
            sepIdx = buffer.indexOf('\n\n');
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    };
    void run();

    return () => {
      controller.abort();
    };
  }
}

export function formatLocShort(loc: Loc): string {
  return loc.startLine === loc.endLine
    ? `${loc.path}:${loc.startLine}`
    : `${loc.path}:${loc.startLine}-${loc.endLine}`;
}
