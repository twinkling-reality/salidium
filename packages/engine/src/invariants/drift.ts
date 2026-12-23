/**
 * Longitudinal `ArchitectureDrift` tracker backed by bounded WAL SQLite (`drift.db`, `0600`
 * inside `0700` `dataDir`), strictly partitioned by `TrustZone` and `workspaceId`.
 *
 * Tracks commit-to-commit and session-to-session structural deltas:
 * - coupling growth (inter-subsystem edges, average coupling, dependency cycles)
 * - soundness regression trends (compiler open sites & buildComplete transitions)
 * - contract churn (added/removed endpoints and unmatched contract counts)
 * - complexity/churn concentration and invariant violation deltas
 */
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { isTestPath } from '@salidium/views';
import { computeArchMap } from '../analytics/analytics.ts';
import type { RepoDiagnosticsReport } from '../diagnostics/repo-diagnostics.ts';
import type { SourceLinks } from '../links/types.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { isTrustZone, type TrustZone } from '../trust-zones.ts';
import { ensurePrivateDir } from '../util/private-fs.ts';
import type { InvariantCheckReport } from './registry.ts';

export const DRIFT_DB_FILENAME = 'drift.db';
export const MAX_DRIFT_SNAPSHOTS_PER_SOURCE = 200;

export interface StructuralSnapshotMetrics {
  commit: string;
  sessionId?: string;
  recordedAt?: number;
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

export interface StoredDriftSnapshot extends StructuralSnapshotMetrics {
  id: number;
  trustZone: TrustZone;
  workspaceId: string;
  sourceId: string;
  recordedAt: number;
}

export interface DriftDeltaSummary {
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

export interface TurnStructuralBadge {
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

export type SessionVerificationStatus = 'passed' | 'failed' | 'unverified' | 'skipped';

export interface VerifiedTestRunRecord {
  readonly path: string;
  readonly runner: string;
  readonly status: 'passed' | 'failed' | 'timeout' | 'skipped' | 'unavailable';
  readonly durationMs: number;
}

export interface SessionStructuralAttributionInput {
  sessionId: string;
  provider: string;
  title?: string;
  commit: string;
  recordedAt?: number;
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
  turnBadges: TurnStructuralBadge[];
  verificationStatus?: SessionVerificationStatus | null;
  testsPassed?: number | null;
  testsFailed?: number | null;
  testsExecuted?: VerifiedTestRunRecord[];
  verifiedAt?: number | null;
}

export interface StoredSessionAttribution extends SessionStructuralAttributionInput {
  id: number;
  trustZone: TrustZone;
  workspaceId: string;
  sourceId: string;
  title: string;
  recordedAt: number;
  verificationStatus: SessionVerificationStatus | null;
  testsPassed: number | null;
  testsFailed: number | null;
  testsExecuted: VerifiedTestRunRecord[];
  verifiedAt: number | null;
}

export interface RecordVerificationOutcomeInput {
  sessionId: string;
  provider?: string;
  title?: string;
  commit: string;
  verificationStatus: SessionVerificationStatus;
  testsPassed: number;
  testsFailed: number;
  testsExecuted?: readonly VerifiedTestRunRecord[];
  verifiedAt?: number;
  riskLevel?: 'low' | 'medium' | 'high';
  invariantViolations?: number;
  dataflowFindings?: number;
  changedFiles?: readonly string[];
}

export interface ArchitectureDriftReport {
  trustZone: TrustZone;
  workspaceId: string;
  sourceId: string;
  snapshotsCount: number;
  latest: StoredDriftSnapshot | null;
  previous: StoredDriftSnapshot | null;
  latestDelta: DriftDeltaSummary | null;
  windowDelta: DriftDeltaSummary | null;
  driftSeverity: 'none' | 'watch' | 'regressing';
  highlights: string[];
  elapsedMs: number;
}

export class DriftStoreError extends Error {
  readonly code: 'invalid_zone' | 'invalid_key' | 'forbidden' | 'closed';
  constructor(code: 'invalid_zone' | 'invalid_key' | 'forbidden' | 'closed', message: string) {
    super(message);
    this.name = 'DriftStoreError';
    this.code = code;
  }
}

interface DriftRow {
  id: number;
  trust_zone: string;
  workspace_id: string;
  source_id: string;
  commit_sha: string;
  session_id: string | null;
  recorded_at: number;
  files_count: number;
  subsystems_count: number;
  edges_count: number;
  cycles_count: number;
  open_soundness_sites: number | null;
  compiler_build_complete: number | null;
  contract_count: number;
  unmatched_contracts: number;
  max_fan_in: number;
  avg_coupling: number;
  invariant_failures: number;
  top_hotspots_json: string;
  contracts_json: string;
}

const SAFE_SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_COMMIT_RE = /^[0-9a-fA-F]{7,64}$/;

function enforcePrivateMode(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (!st.isSymbolicLink() && st.isFile()) chmodSync(filePath, 0o600);
  } catch {
    // Sidecar files may not exist yet.
  }
}

function safeJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function detectCyclesCount(edges: ReadonlyArray<{ from: string; to: string }>): number {
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    nodes.add(e.from);
    nodes.add(e.to);
    const list = adj.get(e.from);
    if (list) list.push(e.to);
    else adj.set(e.from, [e.to]);
  }
  const seen = new Set<string>();
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const dfs = (u: string): void => {
    if (seen.size >= 32) return;
    state.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) ?? []) {
      const st = state.get(v) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(v);
        if (idx >= 0) {
          const cyc = stack.slice(idx);
          const minN = [...cyc].sort()[0] ?? '';
          const rot = cyc.indexOf(minN);
          const canon = rot > 0 ? [...cyc.slice(rot), ...cyc.slice(0, rot)] : cyc;
          seen.add(canon.join('->'));
        }
      } else if (st === 0) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, 2);
  };
  for (const n of [...nodes].sort()) {
    if ((state.get(n) ?? 0) === 0) dfs(n);
  }
  return seen.size;
}

/**
 * Deterministically extracts compact structural metrics for longitudinal drift tracking.
 */
export function computeStructuralMetrics(input: {
  snapshot: OpenSnapshot;
  sourceLinks: SourceLinks;
  precise?: PreciseIndex | null;
  diagnostics?: RepoDiagnosticsReport | null;
  invariants?: InvariantCheckReport | null;
  sessionId?: string;
  archDepth?: number;
  prefixes?: readonly string[];
}): StructuralSnapshotMetrics {
  const depth = Math.max(1, Math.min(4, input.archDepth ?? 2));
  const arch = computeArchMap(input.snapshot, '', depth, input.prefixes);
  const cyclesCount = detectCyclesCount(arch.edges);
  const avgCoupling =
    arch.modules.length > 0
      ? Math.round((arch.edges.length / arch.modules.length) * 1000) / 1000
      : 0;

  let openSoundnessSites: number | null = null;
  let compilerBuildComplete: boolean | null = null;
  if (input.precise) {
    compilerBuildComplete = input.precise.buildComplete;
    let totalOpen = 0;
    for (const d of input.precise.decls) {
      if (d.overload || isTestPath(d.path)) continue;
      totalOpen += input.precise.callers(d.id).tier.open;
    }
    openSoundnessSites = totalOpen;
  }

  const contractSet = new Set<string>();
  for (const ep of input.sourceLinks.endpoints) {
    if (ep.kind === 'package' || isTestPath(ep.path)) continue;
    contractSet.add(`${ep.kind}:${ep.role}:${ep.key}`);
  }
  const contractKeys = [...contractSet].sort().slice(0, 200);

  const unmatchedContracts = input.diagnostics?.summary.byCategory['unmatched-contract'] ?? 0;
  let maxFanIn = 0;
  const topHotspots: Array<{ path: string; score: number }> = [];
  if (input.diagnostics) {
    for (const f of input.diagnostics.findings) {
      if (f.blastRadius.fanIn > maxFanIn) maxFanIn = f.blastRadius.fanIn;
      if (f.category === 'complexity-churn-hub' && topHotspots.length < 10) {
        topHotspots.push({ path: f.path, score: Number(f.metrics.score ?? 0) });
      }
    }
  }

  return {
    commit: input.snapshot.commit,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    recordedAt: Date.now(),
    filesCount: arch.totalFiles,
    subsystemsCount: arch.modules.length,
    edgesCount: arch.edges.length,
    cyclesCount,
    openSoundnessSites,
    compilerBuildComplete,
    contractCount: contractKeys.length,
    unmatchedContracts,
    maxFanIn,
    avgCoupling,
    invariantFailures: input.invariants?.failed ?? 0,
    topHotspots,
    contractKeys,
  };
}

function computePairDelta(
  before: StoredDriftSnapshot,
  after: StoredDriftSnapshot,
): DriftDeltaSummary {
  const beforeContracts = new Set(before.contractKeys);
  const afterContracts = new Set(after.contractKeys);
  const contractsAdded = [...afterContracts]
    .filter((k) => !beforeContracts.has(k))
    .sort()
    .slice(0, 40);
  const contractsRemoved = [...beforeContracts]
    .filter((k) => !afterContracts.has(k))
    .sort()
    .slice(0, 40);

  let openSoundnessDelta: number | null = null;
  let soundnessTrend: DriftDeltaSummary['soundnessTrend'] = 'unknown';
  if (before.openSoundnessSites !== null && after.openSoundnessSites !== null) {
    openSoundnessDelta = after.openSoundnessSites - before.openSoundnessSites;
    if (
      openSoundnessDelta > 0 ||
      (before.compilerBuildComplete === true && after.compilerBuildComplete === false)
    ) {
      soundnessTrend = 'regressing';
    } else if (
      openSoundnessDelta < 0 ||
      (before.compilerBuildComplete === false && after.compilerBuildComplete === true)
    ) {
      soundnessTrend = 'improving';
    } else {
      soundnessTrend = 'stable';
    }
  }

  const beforeHotspots = new Map(before.topHotspots.map((h) => [h.path, h.score]));
  const afterHotspots = new Map(after.topHotspots.map((h) => [h.path, h.score]));
  const allHotPaths = new Set([...beforeHotspots.keys(), ...afterHotspots.keys()]);
  const hotspotShifts: DriftDeltaSummary['hotspotShifts'] = [];
  for (const p of allHotPaths) {
    const b = beforeHotspots.get(p) ?? 0;
    const a = afterHotspots.get(p) ?? 0;
    if (a !== b) hotspotShifts.push({ path: p, beforeScore: b, afterScore: a, delta: a - b });
  }
  hotspotShifts.sort(
    (a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.path.localeCompare(b.path),
  );

  return {
    fromCommit: before.commit,
    toCommit: after.commit,
    fromRecordedAt: before.recordedAt,
    toRecordedAt: after.recordedAt,
    filesDelta: after.filesCount - before.filesCount,
    subsystemsDelta: after.subsystemsCount - before.subsystemsCount,
    edgesDelta: after.edgesCount - before.edgesCount,
    avgCouplingDelta: Math.round((after.avgCoupling - before.avgCoupling) * 1000) / 1000,
    cyclesDelta: after.cyclesCount - before.cyclesCount,
    openSoundnessDelta,
    soundnessTrend,
    contractsAdded,
    contractsRemoved,
    unmatchedContractsDelta: after.unmatchedContracts - before.unmatchedContracts,
    maxFanInDelta: after.maxFanIn - before.maxFanIn,
    invariantFailuresDelta: after.invariantFailures - before.invariantFailures,
    hotspotShifts: hotspotShifts.slice(0, 10),
  };
}

function rowToSnapshot(row: DriftRow): StoredDriftSnapshot {
  return {
    id: row.id,
    trustZone: (isTrustZone(row.trust_zone) ? row.trust_zone : 'oss-reference') as TrustZone,
    workspaceId: row.workspace_id,
    sourceId: row.source_id,
    commit: row.commit_sha,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    recordedAt: row.recorded_at,
    filesCount: row.files_count,
    subsystemsCount: row.subsystems_count,
    edgesCount: row.edges_count,
    cyclesCount: row.cycles_count,
    openSoundnessSites: row.open_soundness_sites,
    compilerBuildComplete:
      row.compiler_build_complete === null ? null : row.compiler_build_complete === 1,
    contractCount: row.contract_count,
    unmatchedContracts: row.unmatched_contracts,
    maxFanIn: row.max_fan_in,
    avgCoupling: row.avg_coupling,
    invariantFailures: row.invariant_failures,
    topHotspots: safeJson<Array<{ path: string; score: number }>>(row.top_hotspots_json, []),
    contractKeys: safeJson<string[]>(row.contracts_json, []),
  };
}

interface SessionAttributionRow {
  id: number;
  trust_zone: string;
  workspace_id: string;
  source_id: string;
  session_id: string;
  provider: string;
  title: string;
  commit_sha: string;
  recorded_at: number;
  coupling_delta: number;
  edges_delta: number;
  cycles_delta: number;
  soundness_delta: number | null;
  soundness_regressions: number;
  invariant_violations: number;
  contract_diffs: number;
  dataflow_findings: number;
  risk_level: string;
  changed_files_json: string;
  turn_badges_json: string;
  verification_status?: string | null;
  tests_passed?: number | null;
  tests_failed?: number | null;
  tests_executed_json?: string | null;
  verified_at?: number | null;
}

function normalizeVerificationStatus(raw: unknown): SessionVerificationStatus | null {
  if (raw === 'passed' || raw === 'failed' || raw === 'unverified' || raw === 'skipped') {
    return raw;
  }
  return null;
}

function rowToSessionAttribution(row: SessionAttributionRow): StoredSessionAttribution {
  const risk = row.risk_level === 'high' || row.risk_level === 'medium' ? row.risk_level : 'low';
  return {
    id: row.id,
    trustZone: (isTrustZone(row.trust_zone) ? row.trust_zone : 'oss-reference') as TrustZone,
    workspaceId: row.workspace_id,
    sourceId: row.source_id,
    sessionId: row.session_id,
    provider: row.provider,
    title: row.title,
    commit: row.commit_sha,
    recordedAt: row.recorded_at,
    couplingDelta: row.coupling_delta,
    edgesDelta: row.edges_delta,
    cyclesDelta: row.cycles_delta,
    soundnessDelta: row.soundness_delta,
    soundnessRegressions: row.soundness_regressions,
    invariantViolations: row.invariant_violations,
    contractDiffs: row.contract_diffs,
    dataflowFindings: row.dataflow_findings,
    riskLevel: risk,
    changedFiles: safeJson<string[]>(row.changed_files_json, []),
    turnBadges: safeJson<TurnStructuralBadge[]>(row.turn_badges_json, []),
    verificationStatus: normalizeVerificationStatus(row.verification_status),
    testsPassed: typeof row.tests_passed === 'number' ? row.tests_passed : null,
    testsFailed: typeof row.tests_failed === 'number' ? row.tests_failed : null,
    testsExecuted: row.tests_executed_json
      ? safeJson<VerifiedTestRunRecord[]>(row.tests_executed_json, [])
      : [],
    verifiedAt: typeof row.verified_at === 'number' ? row.verified_at : null,
  };
}

/**
 * Bounded WAL SQLite store for longitudinal architectural drift, strictly partitioned by
 * `(trustZone, workspaceId, sourceId)` with `0600` file permissions.
 */
export class ArchitectureDriftStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  private constructor(dataDir: string) {
    ensurePrivateDir(dataDir);
    this.dbPath = join(dataDir, DRIFT_DB_FILENAME);
    if (existsSync(this.dbPath)) {
      const st = lstatSync(this.dbPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new DriftStoreError('forbidden', 'drift database path is not a regular file');
      }
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS drift_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trust_zone TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        session_id TEXT,
        recorded_at INTEGER NOT NULL,
        files_count INTEGER NOT NULL,
        subsystems_count INTEGER NOT NULL,
        edges_count INTEGER NOT NULL,
        cycles_count INTEGER NOT NULL,
        open_soundness_sites INTEGER,
        compiler_build_complete INTEGER,
        contract_count INTEGER NOT NULL,
        unmatched_contracts INTEGER NOT NULL,
        max_fan_in INTEGER NOT NULL,
        avg_coupling REAL NOT NULL,
        invariant_failures INTEGER NOT NULL,
        top_hotspots_json TEXT NOT NULL,
        contracts_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_drift_partition_time
        ON drift_snapshots(trust_zone, workspace_id, source_id, recorded_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS session_attributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trust_zone TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        title TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        coupling_delta REAL NOT NULL,
        edges_delta INTEGER NOT NULL,
        cycles_delta INTEGER NOT NULL,
        soundness_delta INTEGER,
        soundness_regressions INTEGER NOT NULL,
        invariant_violations INTEGER NOT NULL,
        contract_diffs INTEGER NOT NULL,
        dataflow_findings INTEGER NOT NULL,
        risk_level TEXT NOT NULL,
        changed_files_json TEXT NOT NULL,
        turn_badges_json TEXT NOT NULL,
        verification_status TEXT,
        tests_passed INTEGER,
        tests_failed INTEGER,
        tests_executed_json TEXT,
        verified_at INTEGER,
        UNIQUE(trust_zone, workspace_id, source_id, session_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_attr_partition_time
        ON session_attributions(trust_zone, workspace_id, source_id, recorded_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS idx_session_attr_session
        ON session_attributions(session_id, recorded_at DESC);
    `);
    this.migrateSessionAttributionColumns();
    this.enforcePermissions();
  }

  private migrateSessionAttributionColumns(): void {
    const cols = new Set(
      (
        this.db.prepare('PRAGMA table_info(session_attributions)').all() as unknown as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    const additions: Array<[string, string]> = [
      ['verification_status', 'TEXT'],
      ['tests_passed', 'INTEGER'],
      ['tests_failed', 'INTEGER'],
      ['tests_executed_json', 'TEXT'],
      ['verified_at', 'INTEGER'],
    ];
    for (const [col, type] of additions) {
      if (!cols.has(col)) {
        this.db.exec(`ALTER TABLE session_attributions ADD COLUMN ${col} ${type}`);
      }
    }
  }

  static open(dataDir: string): ArchitectureDriftStore {
    return new ArchitectureDriftStore(dataDir);
  }

  private enforcePermissions(): void {
    enforcePrivateMode(this.dbPath);
    enforcePrivateMode(`${this.dbPath}-wal`);
    enforcePrivateMode(`${this.dbPath}-shm`);
  }

  private assertOpen(): void {
    if (this.closed) throw new DriftStoreError('closed', 'drift store is closed');
  }

  private validatePartition(trustZone: unknown, workspaceId: string, sourceId: string): TrustZone {
    if (!isTrustZone(trustZone)) {
      throw new DriftStoreError(
        'invalid_zone',
        'trustZone must be personal, oss-reference, or client:<id>',
      );
    }
    if (!SAFE_SCOPE_ID_RE.test(workspaceId) || !SAFE_SCOPE_ID_RE.test(sourceId)) {
      throw new DriftStoreError(
        'invalid_key',
        'workspaceId and sourceId must be safe opaque identifiers',
      );
    }
    return trustZone;
  }

  /** Records a structural snapshot strictly inside `(trustZone, workspaceId, sourceId)` and bounds retention. */
  recordSnapshot(
    partition: { trustZone: TrustZone; workspaceId: string; sourceId: string },
    metrics: StructuralSnapshotMetrics,
  ): StoredDriftSnapshot {
    this.assertOpen();
    const zone = this.validatePartition(
      partition.trustZone,
      partition.workspaceId,
      partition.sourceId,
    );
    const commit = SAFE_COMMIT_RE.test(metrics.commit) ? metrics.commit : '0000000';
    const sessionId =
      typeof metrics.sessionId === 'string' && SAFE_SCOPE_ID_RE.test(metrics.sessionId)
        ? metrics.sessionId
        : null;
    const recordedAt =
      typeof metrics.recordedAt === 'number' && Number.isFinite(metrics.recordedAt)
        ? Math.floor(metrics.recordedAt)
        : Date.now();

    const insert = this.db.prepare(`
      INSERT INTO drift_snapshots (
        trust_zone, workspace_id, source_id, commit_sha, session_id, recorded_at,
        files_count, subsystems_count, edges_count, cycles_count,
        open_soundness_sites, compiler_build_complete,
        contract_count, unmatched_contracts, max_fan_in, avg_coupling,
        invariant_failures, top_hotspots_json, contracts_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const info = insert.run(
      zone,
      partition.workspaceId,
      partition.sourceId,
      commit,
      sessionId,
      recordedAt,
      Math.max(0, Math.floor(metrics.filesCount)),
      Math.max(0, Math.floor(metrics.subsystemsCount)),
      Math.max(0, Math.floor(metrics.edgesCount)),
      Math.max(0, Math.floor(metrics.cyclesCount)),
      metrics.openSoundnessSites === null
        ? null
        : Math.max(0, Math.floor(metrics.openSoundnessSites)),
      metrics.compilerBuildComplete === null ? null : metrics.compilerBuildComplete ? 1 : 0,
      Math.max(0, Math.floor(metrics.contractCount)),
      Math.max(0, Math.floor(metrics.unmatchedContracts)),
      Math.max(0, Math.floor(metrics.maxFanIn)),
      Number.isFinite(metrics.avgCoupling) ? metrics.avgCoupling : 0,
      Math.max(0, Math.floor(metrics.invariantFailures)),
      JSON.stringify(metrics.topHotspots.slice(0, 12)),
      JSON.stringify(metrics.contractKeys.slice(0, 200)),
    );

    // Enforce bounded per-partition retention.
    this.db
      .prepare(`
        DELETE FROM drift_snapshots
        WHERE trust_zone = ? AND workspace_id = ? AND source_id = ?
          AND id NOT IN (
            SELECT id FROM drift_snapshots
            WHERE trust_zone = ? AND workspace_id = ? AND source_id = ?
            ORDER BY recorded_at DESC, id DESC
            LIMIT ?
          )
      `)
      .run(
        zone,
        partition.workspaceId,
        partition.sourceId,
        zone,
        partition.workspaceId,
        partition.sourceId,
        MAX_DRIFT_SNAPSHOTS_PER_SOURCE,
      );

    this.enforcePermissions();
    const row = this.db
      .prepare('SELECT * FROM drift_snapshots WHERE id = ?')
      .get(Number(info.lastInsertRowid)) as unknown as DriftRow;
    return rowToSnapshot(row);
  }

  /** Lists snapshots strictly within one `(trustZone, workspaceId, sourceId)` partition (newest first). */
  listSnapshots(
    partition: { trustZone: TrustZone; workspaceId: string; sourceId: string },
    limit = 20,
  ): StoredDriftSnapshot[] {
    this.assertOpen();
    const zone = this.validatePartition(
      partition.trustZone,
      partition.workspaceId,
      partition.sourceId,
    );
    const boundedLimit = Math.max(1, Math.min(MAX_DRIFT_SNAPSHOTS_PER_SOURCE, Math.floor(limit)));
    const rows = this.db
      .prepare(`
        SELECT * FROM drift_snapshots
        WHERE trust_zone = ? AND workspace_id = ? AND source_id = ?
        ORDER BY recorded_at DESC, id DESC
        LIMIT ?
      `)
      .all(zone, partition.workspaceId, partition.sourceId, boundedLimit) as unknown as DriftRow[];
    return rows.map(rowToSnapshot);
  }

  /** Computes longitudinal drift across recent snapshots strictly within the requested TrustZone partition. */
  analyzeDrift(
    partition: { trustZone: TrustZone; workspaceId: string; sourceId: string },
    options: { windowSize?: number } = {},
  ): ArchitectureDriftReport {
    this.assertOpen();
    const started = performance.now();
    const zone = this.validatePartition(
      partition.trustZone,
      partition.workspaceId,
      partition.sourceId,
    );
    const windowSize = Math.max(2, Math.min(50, Math.floor(options.windowSize ?? 10)));

    const snapshots = this.listSnapshots(
      { trustZone: zone, workspaceId: partition.workspaceId, sourceId: partition.sourceId },
      windowSize,
    );
    const latest = snapshots[0] ?? null;
    const previous = snapshots[1] ?? null;
    const earliest = snapshots.length >= 2 ? (snapshots[snapshots.length - 1] ?? null) : null;

    const latestDelta = latest && previous ? computePairDelta(previous, latest) : null;
    const windowDelta =
      latest && earliest && earliest.id !== previous?.id
        ? computePairDelta(earliest, latest)
        : latestDelta;

    const highlights: string[] = [];
    let driftSeverity: ArchitectureDriftReport['driftSeverity'] = 'none';

    if (latestDelta) {
      if (latestDelta.cyclesDelta > 0) {
        driftSeverity = 'regressing';
        highlights.push(`Dependency cycles increased by +${latestDelta.cyclesDelta}.`);
      }
      if (latestDelta.invariantFailuresDelta > 0) {
        driftSeverity = 'regressing';
        highlights.push(
          `Architectural invariant failures increased by +${latestDelta.invariantFailuresDelta}.`,
        );
      }
      if (latestDelta.soundnessTrend === 'regressing') {
        driftSeverity = 'regressing';
        highlights.push(
          `Compiler open soundness sites regressed by +${latestDelta.openSoundnessDelta ?? 0}.`,
        );
      }
      if (latestDelta.contractsRemoved.length > 0) {
        if (driftSeverity === 'none') driftSeverity = 'watch';
        highlights.push(
          `${latestDelta.contractsRemoved.length} boundary contract(s) removed since prior snapshot.`,
        );
      }
      if (latestDelta.edgesDelta > 0 || latestDelta.avgCouplingDelta > 0.15) {
        if (driftSeverity === 'none') driftSeverity = 'watch';
        highlights.push(
          `Inter-subsystem coupling grew by +${latestDelta.edgesDelta} edges (avg coupling delta ${latestDelta.avgCouplingDelta >= 0 ? '+' : ''}${latestDelta.avgCouplingDelta}).`,
        );
      }
      if (latestDelta.unmatchedContractsDelta > 0) {
        if (driftSeverity === 'none') driftSeverity = 'watch';
        highlights.push(
          `Unmatched contracts increased by +${latestDelta.unmatchedContractsDelta}.`,
        );
      }
      if (highlights.length === 0) {
        highlights.push('Structural metrics remain stable relative to the previous snapshot.');
      }
    }

    return {
      trustZone: zone,
      workspaceId: partition.workspaceId,
      sourceId: partition.sourceId,
      snapshotsCount: snapshots.length,
      latest,
      previous,
      latestDelta,
      windowDelta,
      driftSeverity,
      highlights,
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  /** Upserts deterministic structural delta badges attributed to a coding-agent session and its turns. */
  recordSessionAttribution(
    partition: { trustZone: TrustZone; workspaceId: string; sourceId: string },
    input: SessionStructuralAttributionInput,
  ): StoredSessionAttribution {
    this.assertOpen();
    const zone = this.validatePartition(
      partition.trustZone,
      partition.workspaceId,
      partition.sourceId,
    );
    const sessionId = input.sessionId.trim();
    if (!SAFE_SCOPE_ID_RE.test(sessionId)) {
      throw new DriftStoreError('invalid_key', 'sessionId must be a safe opaque identifier');
    }
    const provider = String(input.provider || 'unknown').slice(0, 48);
    const title = String(input.title || sessionId)
      .replace(/[\u2014\u2013]/g, '-')
      .slice(0, 200);
    const commit = SAFE_COMMIT_RE.test(input.commit) ? input.commit : '0000000';
    const recordedAt =
      typeof input.recordedAt === 'number' && Number.isFinite(input.recordedAt)
        ? Math.floor(input.recordedAt)
        : Date.now();
    const riskLevel =
      input.riskLevel === 'high' || input.riskLevel === 'medium' ? input.riskLevel : 'low';
    const boundedFiles = input.changedFiles.slice(0, 120);
    const boundedTurns = input.turnBadges.slice(0, 32).map((tb) => ({
      ...tb,
      label: tb.label.replace(/[\u2014\u2013]/g, '-').slice(0, 120),
      touchedFiles: tb.touchedFiles.slice(0, 32),
    }));

    const verificationStatus = normalizeVerificationStatus(input.verificationStatus);
    const testsPassed =
      typeof input.testsPassed === 'number' && Number.isFinite(input.testsPassed)
        ? Math.max(0, Math.floor(input.testsPassed))
        : null;
    const testsFailed =
      typeof input.testsFailed === 'number' && Number.isFinite(input.testsFailed)
        ? Math.max(0, Math.floor(input.testsFailed))
        : null;
    const testsExecuted = Array.isArray(input.testsExecuted)
      ? input.testsExecuted.slice(0, 16)
      : null;
    const verifiedAt =
      typeof input.verifiedAt === 'number' && Number.isFinite(input.verifiedAt)
        ? Math.floor(input.verifiedAt)
        : null;

    this.db
      .prepare(`
        INSERT INTO session_attributions (
          trust_zone, workspace_id, source_id, session_id, provider, title, commit_sha, recorded_at,
          coupling_delta, edges_delta, cycles_delta, soundness_delta, soundness_regressions,
          invariant_violations, contract_diffs, dataflow_findings, risk_level,
          changed_files_json, turn_badges_json,
          verification_status, tests_passed, tests_failed, tests_executed_json, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(trust_zone, workspace_id, source_id, session_id) DO UPDATE SET
          provider = excluded.provider,
          title = excluded.title,
          commit_sha = excluded.commit_sha,
          recorded_at = excluded.recorded_at,
          coupling_delta = excluded.coupling_delta,
          edges_delta = excluded.edges_delta,
          cycles_delta = excluded.cycles_delta,
          soundness_delta = excluded.soundness_delta,
          soundness_regressions = excluded.soundness_regressions,
          invariant_violations = excluded.invariant_violations,
          contract_diffs = excluded.contract_diffs,
          dataflow_findings = excluded.dataflow_findings,
          risk_level = excluded.risk_level,
          changed_files_json = excluded.changed_files_json,
          turn_badges_json = excluded.turn_badges_json,
          verification_status = COALESCE(excluded.verification_status, session_attributions.verification_status),
          tests_passed = COALESCE(excluded.tests_passed, session_attributions.tests_passed),
          tests_failed = COALESCE(excluded.tests_failed, session_attributions.tests_failed),
          tests_executed_json = COALESCE(excluded.tests_executed_json, session_attributions.tests_executed_json),
          verified_at = COALESCE(excluded.verified_at, session_attributions.verified_at)
      `)
      .run(
        zone,
        partition.workspaceId,
        partition.sourceId,
        sessionId,
        provider,
        title,
        commit,
        recordedAt,
        Number.isFinite(input.couplingDelta) ? input.couplingDelta : 0,
        Math.trunc(input.edgesDelta || 0),
        Math.trunc(input.cyclesDelta || 0),
        input.soundnessDelta === null || !Number.isFinite(input.soundnessDelta)
          ? null
          : Math.trunc(input.soundnessDelta),
        Math.max(0, Math.floor(input.soundnessRegressions || 0)),
        Math.max(0, Math.floor(input.invariantViolations || 0)),
        Math.max(0, Math.floor(input.contractDiffs || 0)),
        Math.max(0, Math.floor(input.dataflowFindings || 0)),
        riskLevel,
        JSON.stringify(boundedFiles),
        JSON.stringify(boundedTurns),
        verificationStatus,
        testsPassed,
        testsFailed,
        testsExecuted ? JSON.stringify(testsExecuted) : null,
        verifiedAt,
      );

    // Bounded per-partition retention.
    this.db
      .prepare(`
        DELETE FROM session_attributions
        WHERE trust_zone = ? AND workspace_id = ? AND source_id = ?
          AND id NOT IN (
            SELECT id FROM session_attributions
            WHERE trust_zone = ? AND workspace_id = ? AND source_id = ?
            ORDER BY recorded_at DESC, id DESC
            LIMIT ?
          )
      `)
      .run(
        zone,
        partition.workspaceId,
        partition.sourceId,
        zone,
        partition.workspaceId,
        partition.sourceId,
        MAX_DRIFT_SNAPSHOTS_PER_SOURCE,
      );

    this.enforcePermissions();
    const row = this.db
      .prepare(`
        SELECT * FROM session_attributions
        WHERE trust_zone = ? AND workspace_id = ? AND source_id = ? AND session_id = ?
      `)
      .get(
        zone,
        partition.workspaceId,
        partition.sourceId,
        sessionId,
      ) as unknown as SessionAttributionRow;
    return rowToSessionAttribution(row);
  }

  /**
   * Records a verified pass/fail test & check outcome onto an active or new `session_attributions`
   * record inside one TrustZone partition.
   */
  recordVerificationOutcome(
    partition: { trustZone: TrustZone; workspaceId: string; sourceId: string },
    input: RecordVerificationOutcomeInput,
  ): StoredSessionAttribution {
    this.assertOpen();
    const zone = this.validatePartition(
      partition.trustZone,
      partition.workspaceId,
      partition.sourceId,
    );
    const sessionId = input.sessionId.trim();
    if (!SAFE_SCOPE_ID_RE.test(sessionId)) {
      throw new DriftStoreError('invalid_key', 'sessionId must be a safe opaque identifier');
    }
    const existing = this.getSessionAttribution(sessionId, {
      trustZone: zone,
      workspaceId: partition.workspaceId,
      sourceId: partition.sourceId,
    });
    const verifiedAt =
      typeof input.verifiedAt === 'number' && Number.isFinite(input.verifiedAt)
        ? Math.floor(input.verifiedAt)
        : Date.now();
    const boundedTests: VerifiedTestRunRecord[] = (input.testsExecuted ?? [])
      .slice(0, 16)
      .map((t) => ({
        path: String(t.path).slice(0, 260),
        runner: String(t.runner).slice(0, 40),
        status: t.status,
        durationMs: Math.max(0, Math.round(Number(t.durationMs) || 0)),
      }));

    if (existing) {
      this.db
        .prepare(`
          UPDATE session_attributions
          SET
            verification_status = ?,
            tests_passed = ?,
            tests_failed = ?,
            tests_executed_json = ?,
            verified_at = ?,
            invariant_violations = COALESCE(?, invariant_violations),
            dataflow_findings = COALESCE(?, dataflow_findings),
            risk_level = COALESCE(?, risk_level)
          WHERE trust_zone = ? AND workspace_id = ? AND source_id = ? AND session_id = ?
        `)
        .run(
          input.verificationStatus,
          Math.max(0, Math.floor(input.testsPassed || 0)),
          Math.max(0, Math.floor(input.testsFailed || 0)),
          JSON.stringify(boundedTests),
          verifiedAt,
          typeof input.invariantViolations === 'number'
            ? Math.max(0, Math.floor(input.invariantViolations))
            : null,
          typeof input.dataflowFindings === 'number'
            ? Math.max(0, Math.floor(input.dataflowFindings))
            : null,
          input.riskLevel ?? null,
          zone,
          partition.workspaceId,
          partition.sourceId,
          sessionId,
        );
      this.enforcePermissions();
      return this.getSessionAttribution(sessionId, {
        trustZone: zone,
        workspaceId: partition.workspaceId,
        sourceId: partition.sourceId,
      })!;
    }

    return this.recordSessionAttribution(partition, {
      sessionId,
      provider: input.provider ?? 'verify',
      title: input.title ?? `Verification ${sessionId}`,
      commit: input.commit,
      recordedAt: verifiedAt,
      couplingDelta: 0,
      edgesDelta: 0,
      cyclesDelta: 0,
      soundnessDelta: null,
      soundnessRegressions: 0,
      invariantViolations: Math.max(0, Math.floor(input.invariantViolations ?? 0)),
      contractDiffs: 0,
      dataflowFindings: Math.max(0, Math.floor(input.dataflowFindings ?? 0)),
      riskLevel: input.riskLevel ?? 'low',
      changedFiles: [...(input.changedFiles ?? [])].slice(0, 120),
      turnBadges: [],
      verificationStatus: input.verificationStatus,
      testsPassed: Math.max(0, Math.floor(input.testsPassed || 0)),
      testsFailed: Math.max(0, Math.floor(input.testsFailed || 0)),
      testsExecuted: boundedTests,
      verifiedAt,
    });
  }

  /** Lists recorded session structural attributions inside one TrustZone partition (newest first). */
  listSessionAttributions(
    partition: { trustZone: TrustZone; workspaceId: string; sourceId: string },
    limit = 20,
  ): StoredSessionAttribution[] {
    this.assertOpen();
    const zone = this.validatePartition(
      partition.trustZone,
      partition.workspaceId,
      partition.sourceId,
    );
    const boundedLimit = Math.max(1, Math.min(MAX_DRIFT_SNAPSHOTS_PER_SOURCE, Math.floor(limit)));
    const rows = this.db
      .prepare(`
        SELECT * FROM session_attributions
        WHERE trust_zone = ? AND workspace_id = ? AND source_id = ?
        ORDER BY recorded_at DESC, id DESC
        LIMIT ?
      `)
      .all(
        zone,
        partition.workspaceId,
        partition.sourceId,
        boundedLimit,
      ) as unknown as SessionAttributionRow[];
    return rows.map(rowToSessionAttribution);
  }

  /** Returns the latest structural attribution recorded for `sessionId` (optionally scoped to a partition). */
  getSessionAttribution(
    sessionId: string,
    partition?: { trustZone: TrustZone; workspaceId: string; sourceId: string },
  ): StoredSessionAttribution | null {
    this.assertOpen();
    const cleanId = sessionId.trim();
    if (!SAFE_SCOPE_ID_RE.test(cleanId)) return null;
    if (partition) {
      const zone = this.validatePartition(
        partition.trustZone,
        partition.workspaceId,
        partition.sourceId,
      );
      const row = this.db
        .prepare(`
          SELECT * FROM session_attributions
          WHERE trust_zone = ? AND workspace_id = ? AND source_id = ? AND session_id = ?
        `)
        .get(zone, partition.workspaceId, partition.sourceId, cleanId) as unknown as
        | SessionAttributionRow
        | undefined;
      return row ? rowToSessionAttribution(row) : null;
    }
    const row = this.db
      .prepare(`
        SELECT * FROM session_attributions
        WHERE session_id = ?
        ORDER BY recorded_at DESC, id DESC
        LIMIT 1
      `)
      .get(cleanId) as unknown as SessionAttributionRow | undefined;
    return row ? rowToSessionAttribution(row) : null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
