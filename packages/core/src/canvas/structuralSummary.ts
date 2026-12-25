/**
 * What `@salidium/engine` found in a `ChangeReviewReport`, bounded and scrubbed, for the brief and
 * for the page of the code map. Data types only: no Node or DOM APIs, safe in the daemon and the UI.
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
