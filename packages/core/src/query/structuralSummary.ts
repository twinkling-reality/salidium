/**
 * Bounded, scrubbed structural attribution summary projected from `@salidium/engine`
 * `ChangeReviewReport` for consumption by Session Q&A, Counterfactual Steering,
 * Copy-for-Agent prompts, and Session -> Explorer deep links.
 *
 * Pure data types and URL builders only: no Node/DOM APIs, safe across daemon and UI.
 */

export interface StructuralInvariantItem {
  ruleId: string;
  severity: 'must' | 'should';
  message: string;
  path?: string;
  line?: number;
}

export interface StructuralContractItem {
  change: 'added' | 'removed' | 'moved';
  kind: string;
  role: string;
  key: string;
  path?: string;
  line?: number;
  crossRepoCount?: number;
}

export interface StructuralSoundnessItem {
  kind: 'regression' | 'open-increase' | 'new-unsound';
  name: string;
  path: string;
  line?: number;
  beforeOpen: number;
  afterOpen: number;
}

export interface StructuralDataflowItem {
  id: string;
  severity: 'high' | 'medium' | 'low';
  sourceKind: string;
  sinkKind: string;
  detail: string;
  path: string;
  line?: number;
  sourcePath?: string;
  sourceLine?: number;
}

export interface StructuralAffectedTestItem {
  path: string;
  confidence: 'proved' | 'inferred';
  reason?: string;
}

export interface SessionStructuralSummary {
  repoId: string;
  displayName?: string;
  riskLevel: 'low' | 'medium' | 'high';
  couplingDelta: number;
  edgesDelta: number;
  cyclesDelta: number;
  soundnessDelta: number | null;
  soundnessRegressions: number;
  invariantViolationsCount: number;
  contractDiffsCount: number;
  dataflowFindingsCount: number;
  invariants: StructuralInvariantItem[];
  contracts: StructuralContractItem[];
  soundness: StructuralSoundnessItem[];
  dataflow: StructuralDataflowItem[];
  newCycles: string[][];
  affectedTests?: StructuralAffectedTestItem[];
}

const VALID_REPO_ID_RE = /^[0-9a-f]{16}$/;

/**
 * Returns true when structural attribution contains concrete architectural, contract,
 * soundness, security dataflow, or cycle findings worth surfacing in supervision loops.
 */
export function hasStructuralFindings(summary?: SessionStructuralSummary | null): boolean {
  if (!summary) return false;
  return (
    summary.invariantViolationsCount > 0 ||
    summary.contractDiffsCount > 0 ||
    summary.soundnessRegressions > 0 ||
    summary.dataflowFindingsCount > 0 ||
    summary.cyclesDelta > 0 ||
    summary.invariants.length > 0 ||
    summary.contracts.length > 0 ||
    summary.soundness.length > 0 ||
    summary.dataflow.length > 0 ||
    summary.newCycles.length > 0
  );
}

/**
 * Returns true when structural attribution has high-priority blockers that warrant a fix prompt
 * or urgent supervision attention (broken invariants, removed contracts, soundness regressions,
 * new cycles, or boundary dataflow findings).
 */
export function hasBlockingStructuralFindings(summary?: SessionStructuralSummary | null): boolean {
  if (!summary) return false;
  return (
    summary.invariantViolationsCount > 0 ||
    summary.soundnessRegressions > 0 ||
    summary.dataflowFindingsCount > 0 ||
    summary.cyclesDelta > 0 ||
    summary.contracts.some((c) => c.change === 'removed') ||
    summary.invariants.length > 0 ||
    summary.soundness.length > 0 ||
    summary.dataflow.length > 0 ||
    summary.newCycles.length > 0
  );
}

/**
 * Builds a validated hash deep link into the interactive Explorer (`#/explore?...`).
 * Rejects non-hex repo IDs, absolute paths, and `..` traversal segments so untrusted strings
 * can never inject malformed navigation params.
 */
export function buildExplorerDeepLink(
  repoId: string | undefined,
  options: {
    tab?: 'edits' | 'health' | 'drift';
    path?: string;
    line?: number;
  } = {},
): string {
  const params = new URLSearchParams();
  if (repoId && VALID_REPO_ID_RE.test(repoId)) {
    params.set('repoId', repoId);
  }
  if (options.tab) {
    params.set('tab', options.tab);
  }
  const rawPath = options.path?.trim();
  if (
    rawPath &&
    rawPath.length <= 1024 &&
    !rawPath.startsWith('/') &&
    !rawPath.startsWith('\\') &&
    !rawPath.split(/[\\/]/).includes('..') &&
    !/[\r\n\0]/.test(rawPath)
  ) {
    params.set('path', rawPath.replace(/\\/g, '/'));
  }
  if (
    typeof options.line === 'number' &&
    Number.isInteger(options.line) &&
    options.line >= 1 &&
    options.line <= 10_000_000
  ) {
    params.set('line', String(options.line));
  }
  const qs = params.toString();
  return qs ? `#/explore?${qs}` : '#/explore';
}
