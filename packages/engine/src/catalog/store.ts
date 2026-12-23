/**
 * Tier-2 Opt-In Local WAL SQLite Portfolio Catalog (`catalog.db`, 0600 inside 0700 `dataDir`).
 *
 * Security & performance invariants:
 * - Zero background FSEvents watchers: scanning runs only on explicit opt-in root addition or rescan.
 * - Opaque IDs (`rootId`, `catalogId`) only on all public DTOs: raw filesystem paths NEVER leave this module.
 * - Fail-closed TrustZone isolation enforced at the SQL `WHERE trust_zone IN (?, ...)` predicate
 *   BEFORE any FTS5/BM25 scoring, ranking, or row materialization.
 * - Warm rescans short-circuit unchanged repos via `stat_fingerprint` in < 3 ms/repo with zero git calls.
 */
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { displayName } from '@salidium/views';
import {
  isTrustZone,
  parseTrustZone,
  type RecallPolicyDecision,
  type RecallPolicyInput,
  resolveAllowedRecallZones,
  type TrustZone,
} from '../trust-zones.ts';
import { ensurePrivateDir } from '../util/private-fs.ts';
import {
  CatalogRootError,
  checkCatalogRootPath,
  computeFastStatSignature,
  type DiscoveryOptions,
  discoverGitReposUnderRoot,
  fingerprintRepo,
  type OriginKind,
  type WarmArtifacts,
} from './fingerprint.ts';

export const CATALOG_DB_FILENAME = 'catalog.db';
export const MAX_CATALOG_ROOTS = 32;
export const MAX_SEARCH_LIMIT = 50;
export const DEFAULT_RECALL_LIMIT = 4;

export interface CatalogRootSummary {
  rootId: string;
  label: string;
  trustZone: TrustZone;
  repoCount: number;
  createdAt: number;
  lastScannedAt: number | null;
}

export interface CatalogRepoSummary {
  catalogId: string;
  rootId: string;
  displayName: string;
  trustZone: TrustZone;
  originKind: OriginKind;
  headCommit: string | null;
  branch: string | null;
  lastCommitAt: number;
  lastTouchedAt: number;
  languages: Record<string, number>;
  capabilities: string[];
  topModules: string[];
  readmeHeadings: string[];
  warmArtifacts: WarmArtifacts;
}

export interface CatalogScanReport {
  rootId: string;
  label: string;
  trustZone: TrustZone;
  discovered: number;
  scanned: number;
  reused: number;
  removed: number;
  skippedSymlinks: number;
  skippedUnsafe: number;
  scanMs: number;
}

export interface CatalogSearchMatch extends CatalogRepoSummary {
  score: number;
  matchedTags: string[];
}

export interface CatalogRecallInput {
  query: string;
  activeCapabilities?: readonly string[];
  activeModules?: readonly string[];
  excludeCatalogIds?: readonly string[];
  limit?: number;
}

export interface CatalogRecallResult {
  policy: RecallPolicyDecision;
  elapsedMs: number;
  candidates: CatalogSearchMatch[];
  view: {
    kind: 'candidates';
    ask: string;
    candidates: { label: string; why: string }[];
  } | null;
}

export interface PortfolioCatalogOptions {
  dataDir: string;
  home: string;
  snapshotsRoot?: string;
  storeDir?: string;
  discovery?: DiscoveryOptions;
}

export class CatalogError extends Error {
  readonly code:
    | 'invalid_zone'
    | 'invalid_root'
    | 'unknown_root'
    | 'too_many_roots'
    | 'bad_request'
    | 'forbidden';
  constructor(
    code:
      | 'invalid_zone'
      | 'invalid_root'
      | 'unknown_root'
      | 'too_many_roots'
      | 'bad_request'
      | 'forbidden',
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

interface RepoRow {
  catalog_id: string;
  root_id: string;
  display_name: string;
  trust_zone: string;
  origin_kind: string;
  head_commit: string | null;
  branch: string | null;
  last_commit_at: number;
  last_touched_at: number;
  stat_fingerprint: string;
  languages_json: string;
  capabilities_json: string;
  top_modules_json: string;
  readme_headings_json: string;
  warm_snapshot: number;
  warm_store: number;
  warm_checkpoint: number;
  bm25_score?: number;
}

const ROOT_ID_RE = /^[0-9a-f]{16}$/;
const TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_-]{1,47}/g;

function enforcePrivateFileMode(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (!st.isSymbolicLink() && st.isFile()) {
      chmodSync(filePath, 0o600);
    }
  } catch {
    // Ignore absent sidecar files (-wal/-shm).
  }
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSummary(row: RepoRow): CatalogRepoSummary {
  return {
    catalogId: row.catalog_id,
    rootId: row.root_id,
    displayName: row.display_name,
    trustZone: (isTrustZone(row.trust_zone) ? row.trust_zone : 'oss-reference') as TrustZone,
    originKind: (row.origin_kind === 'local' ||
    row.origin_kind === 'private-remote' ||
    row.origin_kind === 'public-oss'
      ? row.origin_kind
      : 'local') as OriginKind,
    headCommit: row.head_commit,
    branch: row.branch,
    lastCommitAt: row.last_commit_at,
    lastTouchedAt: row.last_touched_at,
    languages: safeJsonParse<Record<string, number>>(row.languages_json, {}),
    capabilities: safeJsonParse<string[]>(row.capabilities_json, []),
    topModules: safeJsonParse<string[]>(row.top_modules_json, []),
    readmeHeadings: safeJsonParse<string[]>(row.readme_headings_json, []),
    warmArtifacts: {
      snapshot: row.warm_snapshot === 1,
      store: row.warm_store === 1,
      checkpoint: row.warm_checkpoint === 1,
    },
  };
}

/**
 * Extracts bounded alphanumeric query terms and builds a safe FTS5 MATCH expression where every
 * token is double-quoted as a literal prefix term (prevents FTS5 operator or column injection).
 */
export function buildSafeFtsQuery(rawQuery: string): { ftsExpr: string | null; terms: string[] } {
  if (typeof rawQuery !== 'string') return { ftsExpr: null, terms: [] };
  const clipped = rawQuery.slice(0, 512);
  const terms: string[] = [];
  const seen = new Set<string>();
  TOKEN_RE.lastIndex = 0;
  for (let m = TOKEN_RE.exec(clipped); m !== null; m = TOKEN_RE.exec(clipped)) {
    const raw = m[0];
    // Split camelCase and snake_case tokens into normalized search terms as well.
    const parts = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[\s_-]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 2);
    for (const part of parts) {
      if (!seen.has(part)) {
        seen.add(part);
        terms.push(part);
        if (terms.length >= 16) break;
      }
    }
    if (terms.length >= 16) break;
  }
  if (terms.length === 0) return { ftsExpr: null, terms: [] };
  // Quote every token cleanly for FTS5 OR matching with prefix support.
  const ftsExpr = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
  return { ftsExpr, terms };
}

function zonePlaceholders(zones: readonly TrustZone[]): string {
  return zones.map(() => '?').join(', ');
}

export class PortfolioCatalog {
  readonly dbPath: string;
  private readonly home: string;
  private readonly snapshotsRoot: string | undefined;
  private readonly storeDir: string | undefined;
  private readonly discovery: DiscoveryOptions;
  private readonly db: DatabaseSync;
  private closed = false;

  private constructor(opts: PortfolioCatalogOptions) {
    ensurePrivateDir(opts.dataDir);
    this.dbPath = join(opts.dataDir, CATALOG_DB_FILENAME);
    this.home = opts.home;
    this.snapshotsRoot = opts.snapshotsRoot;
    this.storeDir = opts.storeDir;
    this.discovery = opts.discovery ?? {};

    // Refuse opening through a symlinked catalog.db file.
    if (existsSync(this.dbPath)) {
      const st = lstatSync(this.dbPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new CatalogError('forbidden', 'catalog database path is not a regular file');
      }
    }

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS catalog_roots (
        root_id TEXT PRIMARY KEY,
        real_path TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        trust_zone TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_scanned_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS catalog_repos (
        catalog_id TEXT PRIMARY KEY,
        root_id TEXT NOT NULL REFERENCES catalog_roots(root_id) ON DELETE CASCADE,
        real_root TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        trust_zone TEXT NOT NULL,
        origin_kind TEXT NOT NULL,
        head_commit TEXT,
        branch TEXT,
        last_commit_at INTEGER NOT NULL,
        last_touched_at INTEGER NOT NULL,
        stat_fingerprint TEXT NOT NULL,
        languages_json TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        top_modules_json TEXT NOT NULL,
        readme_headings_json TEXT NOT NULL,
        warm_snapshot INTEGER NOT NULL,
        warm_store INTEGER NOT NULL,
        warm_checkpoint INTEGER NOT NULL,
        scanned_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_catalog_repos_zone_touched
        ON catalog_repos(trust_zone, last_touched_at DESC);

      CREATE INDEX IF NOT EXISTS idx_catalog_repos_root
        ON catalog_repos(root_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS catalog_fts USING fts5(
        catalog_id UNINDEXED,
        trust_zone UNINDEXED,
        display_name,
        capabilities,
        top_modules,
        readme_headings,
        tokenize='porter unicode61'
      );
    `);

    this.enforcePrivatePermissions();
  }

  static open(opts: PortfolioCatalogOptions): PortfolioCatalog {
    return new PortfolioCatalog(opts);
  }

  private enforcePrivatePermissions(): void {
    enforcePrivateFileMode(this.dbPath);
    enforcePrivateFileMode(`${this.dbPath}-wal`);
    enforcePrivateFileMode(`${this.dbPath}-shm`);
  }

  private assertOpen(): void {
    if (this.closed) throw new CatalogError('bad_request', 'portfolio catalog is closed');
  }

  /** Lists all explicitly opted-in parent roots (opaque `rootId` only, never raw paths). */
  listRoots(): CatalogRootSummary[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT r.root_id, r.label, r.trust_zone, r.created_at, r.last_scanned_at,
                (SELECT COUNT(*) FROM catalog_repos cr WHERE cr.root_id = r.root_id) AS repo_count
         FROM catalog_roots r
         ORDER BY r.created_at ASC`,
      )
      .all() as {
      root_id: string;
      label: string;
      trust_zone: string;
      created_at: number;
      last_scanned_at: number | null;
      repo_count: number;
    }[];
    return rows.map((r) => ({
      rootId: r.root_id,
      label: r.label,
      trustZone: (isTrustZone(r.trust_zone) ? r.trust_zone : 'oss-reference') as TrustZone,
      repoCount: Number(r.repo_count) || 0,
      createdAt: r.created_at,
      lastScannedAt: r.last_scanned_at,
    }));
  }

  /**
   * Explicitly opts in a parent root directory under a validated `TrustZone` and runs an initial
   * bounded, symlink-free scan. Never returns raw filesystem paths.
   */
  addRoot(input: { path: unknown; trustZone: unknown; label?: unknown }): CatalogScanReport {
    this.assertOpen();
    const zone = parseTrustZone(input.trustZone);
    if (!zone) {
      throw new CatalogError(
        'invalid_zone',
        'trustZone must be personal, oss-reference, or client:<id>',
      );
    }
    let checked: { realPath: string; rootId: string };
    try {
      checked = checkCatalogRootPath(input.path, this.home);
    } catch (err) {
      if (err instanceof CatalogRootError) {
        throw new CatalogError('invalid_root', err.message);
      }
      throw err;
    }

    const existing = this.db
      .prepare('SELECT root_id FROM catalog_roots WHERE root_id = ?')
      .get(checked.rootId) as { root_id: string } | undefined;

    if (!existing) {
      const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM catalog_roots').get() as {
        n: number;
      };
      if ((Number(countRow?.n) || 0) >= MAX_CATALOG_ROOTS) {
        throw new CatalogError(
          'too_many_roots',
          `at most ${MAX_CATALOG_ROOTS} catalog roots are allowed`,
        );
      }
    }

    const label =
      typeof input.label === 'string' && input.label.trim().length > 0
        ? displayName(input.label, 'Catalog Root')
        : displayName(basename(checked.realPath), 'Catalog Root');

    const now = Date.now();
    if (!existing) {
      this.db
        .prepare(
          'INSERT INTO catalog_roots (root_id, real_path, label, trust_zone, created_at, last_scanned_at) VALUES (?, ?, ?, ?, ?, NULL)',
        )
        .run(checked.rootId, checked.realPath, label, zone, now);
    } else {
      // Updating an existing root's trustZone updates its repos and FTS index atomically on rescan.
      this.db
        .prepare('UPDATE catalog_roots SET label = ?, trust_zone = ? WHERE root_id = ?')
        .run(label, zone, checked.rootId);
      this.db
        .prepare('UPDATE catalog_repos SET trust_zone = ? WHERE root_id = ?')
        .run(zone, checked.rootId);
      this.db
        .prepare(
          'UPDATE catalog_fts SET trust_zone = ? WHERE catalog_id IN (SELECT catalog_id FROM catalog_repos WHERE root_id = ?)',
        )
        .run(zone, checked.rootId);
    }

    const report = this.rescanRoot(checked.rootId);
    this.enforcePrivatePermissions();
    return report;
  }

  /** Removes an opted-in catalog root and deletes all its cataloged repo metadata and FTS rows. */
  removeRoot(rootId: string): boolean {
    this.assertOpen();
    if (!ROOT_ID_RE.test(rootId)) return false;
    const exists = this.db
      .prepare('SELECT root_id FROM catalog_roots WHERE root_id = ?')
      .get(rootId);
    if (!exists) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'DELETE FROM catalog_fts WHERE catalog_id IN (SELECT catalog_id FROM catalog_repos WHERE root_id = ?)',
        )
        .run(rootId);
      this.db.prepare('DELETE FROM catalog_repos WHERE root_id = ?').run(rootId);
      this.db.prepare('DELETE FROM catalog_roots WHERE root_id = ?').run(rootId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.enforcePrivatePermissions();
    return true;
  }

  /**
   * Rescans a single opted-in catalog root using symlink-free traversal and fast mtime/stat
   * short-circuiting (< 3 ms/repo warm rescan).
   */
  rescanRoot(rootId: string): CatalogScanReport {
    this.assertOpen();
    if (!ROOT_ID_RE.test(rootId)) {
      throw new CatalogError('unknown_root', 'no such catalog root');
    }
    const rootRow = this.db
      .prepare('SELECT root_id, real_path, label, trust_zone FROM catalog_roots WHERE root_id = ?')
      .get(rootId) as
      | { root_id: string; real_path: string; label: string; trust_zone: string }
      | undefined;
    if (!rootRow) {
      throw new CatalogError('unknown_root', 'no such catalog root');
    }

    const started = performance.now();
    const trustZone = (
      isTrustZone(rootRow.trust_zone) ? rootRow.trust_zone : 'oss-reference'
    ) as TrustZone;

    // Preload existing rows for this root for O(1) warm stat short-circuit before traversal.
    const existingRows = this.db
      .prepare(
        'SELECT catalog_id, real_root, stat_fingerprint, trust_zone FROM catalog_repos WHERE root_id = ?',
      )
      .all(rootId) as {
      catalog_id: string;
      real_root: string;
      stat_fingerprint: string;
      trust_zone: string;
    }[];
    const existingByRealRoot = new Map(existingRows.map((r) => [r.real_root, r]));
    const knownGoodStat = new Map(existingRows.map((r) => [r.real_root, r.stat_fingerprint]));
    const discovered = discoverGitReposUnderRoot(rootRow.real_path, {
      ...this.discovery,
      knownGoodStat,
    });
    const seenRoots = new Set<string>();

    let scanned = 0;
    let reused = 0;
    const now = Date.now();

    const upsertRepo = this.db.prepare(`
      INSERT INTO catalog_repos (
        catalog_id, root_id, real_root, display_name, trust_zone, origin_kind,
        head_commit, branch, last_commit_at, last_touched_at, stat_fingerprint,
        languages_json, capabilities_json, top_modules_json, readme_headings_json,
        warm_snapshot, warm_store, warm_checkpoint, scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(catalog_id) DO UPDATE SET
        root_id = excluded.root_id,
        real_root = excluded.real_root,
        display_name = excluded.display_name,
        trust_zone = excluded.trust_zone,
        origin_kind = excluded.origin_kind,
        head_commit = excluded.head_commit,
        branch = excluded.branch,
        last_commit_at = excluded.last_commit_at,
        last_touched_at = excluded.last_touched_at,
        stat_fingerprint = excluded.stat_fingerprint,
        languages_json = excluded.languages_json,
        capabilities_json = excluded.capabilities_json,
        top_modules_json = excluded.top_modules_json,
        readme_headings_json = excluded.readme_headings_json,
        warm_snapshot = excluded.warm_snapshot,
        warm_store = excluded.warm_store,
        warm_checkpoint = excluded.warm_checkpoint,
        scanned_at = excluded.scanned_at
    `);
    const deleteFts = this.db.prepare('DELETE FROM catalog_fts WHERE catalog_id = ?');
    const insertFts = this.db.prepare(
      'INSERT INTO catalog_fts (catalog_id, trust_zone, display_name, capabilities, top_modules, readme_headings) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const touchScanned = this.db.prepare(
      'UPDATE catalog_repos SET scanned_at = ? WHERE catalog_id = ?',
    );

    const toUpsert: { realRoot: string; fp: NonNullable<ReturnType<typeof fingerprintRepo>> }[] =
      [];
    const toTouch: string[] = [];

    for (const repoRoot of discovered.repos) {
      seenRoots.add(repoRoot);
      const prev = existingByRealRoot.get(repoRoot);
      if (prev && prev.trust_zone === trustZone) {
        const sig = computeFastStatSignature(repoRoot);
        if (sig && sig.signature === prev.stat_fingerprint) {
          reused++;
          toTouch.push(prev.catalog_id);
          continue;
        }
      }
      const fp = fingerprintRepo(repoRoot, {
        ...(this.snapshotsRoot ? { snapshotsRoot: this.snapshotsRoot } : {}),
        ...(this.storeDir ? { storeDir: this.storeDir } : {}),
        scrubRoots: [this.home, rootRow.real_path],
      });
      if (!fp) continue;
      scanned++;
      toUpsert.push({ realRoot: repoRoot, fp });
    }

    const removedIds: string[] = [];
    for (const prev of existingRows) {
      if (!seenRoots.has(prev.real_root)) removedIds.push(prev.catalog_id);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { realRoot, fp } of toUpsert) {
        upsertRepo.run(
          fp.catalogId,
          rootId,
          realRoot,
          fp.displayName,
          trustZone,
          fp.originKind,
          fp.headCommit,
          fp.branch,
          fp.lastCommitAt,
          fp.lastTouchedAt,
          fp.statFingerprint,
          JSON.stringify(fp.languages),
          JSON.stringify(fp.capabilities),
          JSON.stringify(fp.topModules),
          JSON.stringify(fp.readmeHeadings),
          fp.warmArtifacts.snapshot ? 1 : 0,
          fp.warmArtifacts.store ? 1 : 0,
          fp.warmArtifacts.checkpoint ? 1 : 0,
          now,
        );
        deleteFts.run(fp.catalogId);
        insertFts.run(
          fp.catalogId,
          trustZone,
          fp.displayName,
          fp.capabilities.join(' '),
          fp.topModules.join(' '),
          fp.readmeHeadings.join(' '),
        );
      }
      for (const cid of toTouch) {
        touchScanned.run(now, cid);
      }
      for (const cid of removedIds) {
        deleteFts.run(cid);
        this.db.prepare('DELETE FROM catalog_repos WHERE catalog_id = ?').run(cid);
      }
      this.db
        .prepare('UPDATE catalog_roots SET last_scanned_at = ? WHERE root_id = ?')
        .run(now, rootId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.enforcePrivatePermissions();
    return {
      rootId,
      label: rootRow.label,
      trustZone,
      discovered: discovered.repos.length,
      scanned,
      reused,
      removed: removedIds.length,
      skippedSymlinks: discovered.skippedSymlinks,
      skippedUnsafe: discovered.skippedUnsafe,
      scanMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  /** Rescans all opted-in roots with mtime short-circuiting. */
  rescanAll(): CatalogScanReport[] {
    this.assertOpen();
    return this.listRoots().map((r) => this.rescanRoot(r.rootId));
  }

  /**
   * Fast recency picker (`GET /catalog/repos`): enforces fail-closed TrustZone SQL predicate
   * before sorting/limiting and returns opaque `catalogId` entries only (never raw paths).
   */
  listRepos(
    policy: RecallPolicyInput,
    options: { limit?: number } = {},
  ): {
    policy: RecallPolicyDecision;
    repos: CatalogRepoSummary[];
  } {
    this.assertOpen();
    const decision = resolveAllowedRecallZones(policy);
    if (!decision.allowed || decision.allowedZones.length === 0) {
      return { policy: decision, repos: [] };
    }
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const placeholders = zonePlaceholders(decision.allowedZones);
    const sql = `
      SELECT catalog_id, root_id, display_name, trust_zone, origin_kind, head_commit, branch,
             last_commit_at, last_touched_at, stat_fingerprint, languages_json, capabilities_json,
             top_modules_json, readme_headings_json, warm_snapshot, warm_store, warm_checkpoint
      FROM catalog_repos
      WHERE trust_zone IN (${placeholders})
      ORDER BY last_touched_at DESC, display_name ASC
      LIMIT ?
    `;
    const rows = this.db
      .prepare(sql)
      .all(...(decision.allowedZones as SQLInputValue[]), limit) as unknown as RepoRow[];
    return { policy: decision, repos: rows.map(rowToSummary) };
  }

  /**
   * Fail-closed FTS5/BM25 catalog search (`POST /catalog/search`): enforces `WHERE trust_zone IN (...)`
   * at the SQL layer BEFORE scoring, ranking, or returning candidates.
   */
  search(
    query: string,
    policy: RecallPolicyInput,
    options: { limit?: number; excludeCatalogIds?: readonly string[] } = {},
  ): { policy: RecallPolicyDecision; elapsedMs: number; results: CatalogSearchMatch[] } {
    this.assertOpen();
    const started = performance.now();
    const decision = resolveAllowedRecallZones(policy);
    if (!decision.allowed || decision.allowedZones.length === 0) {
      return {
        policy: decision,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        results: [],
      };
    }
    const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(options.limit ?? 12)));
    const { ftsExpr, terms } = buildSafeFtsQuery(query);
    const excluded = new Set((options.excludeCatalogIds ?? []).filter((id) => ROOT_ID_RE.test(id)));
    const placeholders = zonePlaceholders(decision.allowedZones);

    if (!ftsExpr) {
      const listed = this.listRepos(policy, { limit: limit + excluded.size });
      const results = listed.repos
        .filter((r) => !excluded.has(r.catalogId))
        .slice(0, limit)
        .map((r) => ({ ...r, score: 0, matchedTags: [] }));
      return {
        policy: decision,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        results,
      };
    }

    // Strict SQL-level TrustZone filtering BEFORE FTS5 BM25 ranking and LIMIT.
    const sql = `
      SELECT r.catalog_id, r.root_id, r.display_name, r.trust_zone, r.origin_kind, r.head_commit, r.branch,
             r.last_commit_at, r.last_touched_at, r.stat_fingerprint, r.languages_json, r.capabilities_json,
             r.top_modules_json, r.readme_headings_json, r.warm_snapshot, r.warm_store, r.warm_checkpoint,
             bm25(catalog_fts, 4.0, 3.0, 2.0, 1.5) AS bm25_score
      FROM catalog_fts f
      JOIN catalog_repos r ON r.catalog_id = f.catalog_id
      WHERE catalog_fts MATCH ?
        AND r.trust_zone IN (${placeholders})
        AND f.trust_zone IN (${placeholders})
      ORDER BY bm25_score ASC, r.last_touched_at DESC
      LIMIT ?
    `;

    const params: SQLInputValue[] = [
      ftsExpr,
      ...(decision.allowedZones as SQLInputValue[]),
      ...(decision.allowedZones as SQLInputValue[]),
      limit + excluded.size,
    ];
    const rows = this.db.prepare(sql).all(...params) as unknown as RepoRow[];
    const results: CatalogSearchMatch[] = [];
    for (const row of rows) {
      if (excluded.has(row.catalog_id)) continue;
      const summary = rowToSummary(row);
      const matchedTags = summary.capabilities.filter((cap) =>
        terms.some((t) => cap.toLowerCase().includes(t) || t.includes(cap.toLowerCase())),
      );
      const rawScore =
        typeof row.bm25_score === 'number' && Number.isFinite(row.bm25_score) ? -row.bm25_score : 0;
      results.push({
        ...summary,
        score: Math.round(rawScore * 1000) / 1000,
        matchedTags,
      });
      if (results.length >= limit) break;
    }

    return {
      policy: decision,
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      results,
    };
  }

  /**
   * Architectural recall (`POST /catalog/recall`): matches query + active repo capabilities/modules
   * against SQL-zone-filtered `catalog.db`, returning 2-4 ranked candidates with warmth flags (< 15 ms).
   */
  recall(input: CatalogRecallInput, policy: RecallPolicyInput): CatalogRecallResult {
    this.assertOpen();
    const started = performance.now();
    const decision = resolveAllowedRecallZones(policy);
    if (!decision.allowed || decision.allowedZones.length === 0) {
      return {
        policy: decision,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        candidates: [],
        view: null,
      };
    }

    const limit = Math.max(1, Math.min(8, Math.floor(input.limit ?? DEFAULT_RECALL_LIMIT)));
    const activeCaps = new Set((input.activeCapabilities ?? []).map((c) => c.toLowerCase()));
    const activeMods = new Set((input.activeModules ?? []).map((m) => m.toLowerCase()));
    const combinedQuery = [input.query, ...(input.activeCapabilities ?? []).slice(0, 6)].join(' ');

    // First pass: SQL-filtered FTS5 search over allowed zones ONLY.
    const searched = this.search(combinedQuery, policy, {
      limit: Math.max(limit * 3, 12),
      ...(input.excludeCatalogIds ? { excludeCatalogIds: input.excludeCatalogIds } : {}),
    });

    const excluded = new Set((input.excludeCatalogIds ?? []).filter((id) => ROOT_ID_RE.test(id)));
    const pool = [...searched.results];

    // If FTS returned fewer than `limit` and we have active capabilities, augment from zone-filtered recent repos.
    if (pool.length < limit) {
      const seen = new Set(pool.map((p) => p.catalogId));
      const recent = this.listRepos(policy, { limit: 24 }).repos;
      for (const r of recent) {
        if (seen.has(r.catalogId) || excluded.has(r.catalogId)) continue;
        const overlap = r.capabilities.filter((c) => activeCaps.has(c.toLowerCase()));
        if (overlap.length > 0 || input.query.trim().length === 0) {
          pool.push({ ...r, score: 0, matchedTags: overlap });
          seen.add(r.catalogId);
        }
      }
    }

    const now = Date.now();
    const ranked = pool
      .map((item) => {
        const capOverlap = item.capabilities.filter((c) => activeCaps.has(c.toLowerCase()));
        const modOverlap = item.topModules.filter((m) => activeMods.has(m.toLowerCase()));
        const matchedTags = [...new Set([...item.matchedTags, ...capOverlap])].slice(0, 8);
        const ageDays = Math.max(0, (now - item.lastTouchedAt) / 86_400_000);
        const recencyBoost = 1 / (1 + ageDays / 30);
        const warmthBoost =
          (item.warmArtifacts.snapshot ? 0.25 : 0) + (item.warmArtifacts.checkpoint ? 0.25 : 0);
        const combinedScore =
          item.score +
          capOverlap.length * 0.75 +
          modOverlap.length * 0.4 +
          recencyBoost * 0.5 +
          warmthBoost;
        return {
          ...item,
          matchedTags,
          score: Math.round(combinedScore * 1000) / 1000,
        };
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.lastTouchedAt - a.lastTouchedAt ||
          (a.displayName < b.displayName ? -1 : 1),
      )
      .slice(0, limit);

    const view =
      ranked.length >= 2
        ? {
            kind: 'candidates' as const,
            ask: 'Select a reference repository to compare against the active workspace:',
            candidates: ranked.map((c) => {
              const tags =
                c.matchedTags.length > 0
                  ? c.matchedTags.slice(0, 4).join(', ')
                  : c.capabilities.slice(0, 4).join(', ');
              const warm = c.warmArtifacts.checkpoint
                ? 'warm checkpoint'
                : c.warmArtifacts.snapshot
                  ? 'warm snapshot'
                  : 'cold';
              const why = `${c.trustZone} (${warm})${tags ? `; tags: ${tags}` : ''}`.slice(0, 120);
              return { label: c.displayName.slice(0, 120), why };
            }),
          }
        : null;

    return {
      policy: decision,
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      candidates: ranked,
      view,
    };
  }

  /**
   * Internal server/hydrator-only resolution of a catalog entry's on-disk real root.
   * Re-enforces fail-closed TrustZone filtering in SQL so a caller can never bypass zone isolation
   * by guessing or reusing another client's `catalogId`.
   */
  resolveRepoRootForHydration(
    catalogId: string,
    policy: RecallPolicyInput,
  ): {
    catalogId: string;
    displayName: string;
    trustZone: TrustZone;
    realRoot: string;
    headCommit: string | null;
  } | null {
    this.assertOpen();
    if (!ROOT_ID_RE.test(catalogId)) return null;
    const decision = resolveAllowedRecallZones(policy);
    if (!decision.allowed || decision.allowedZones.length === 0) return null;
    const placeholders = zonePlaceholders(decision.allowedZones);
    const row = this.db
      .prepare(
        `SELECT catalog_id, display_name, trust_zone, real_root, head_commit
         FROM catalog_repos
         WHERE catalog_id = ? AND trust_zone IN (${placeholders})`,
      )
      .get(catalogId, ...(decision.allowedZones as SQLInputValue[])) as
      | {
          catalog_id: string;
          display_name: string;
          trust_zone: string;
          real_root: string;
          head_commit: string | null;
        }
      | undefined;
    if (!row || !isTrustZone(row.trust_zone)) return null;
    return {
      catalogId: row.catalog_id,
      displayName: row.display_name,
      trustZone: row.trust_zone,
      realRoot: row.real_root,
      headCommit: row.head_commit,
    };
  }

  /** Returns a single public summary by `catalogId` ONLY if permitted by `policy` (fail-closed SQL). */
  getRepo(catalogId: string, policy: RecallPolicyInput): CatalogRepoSummary | null {
    this.assertOpen();
    if (!ROOT_ID_RE.test(catalogId)) return null;
    const decision = resolveAllowedRecallZones(policy);
    if (!decision.allowed || decision.allowedZones.length === 0) return null;
    const placeholders = zonePlaceholders(decision.allowedZones);
    const row = this.db
      .prepare(
        `SELECT catalog_id, root_id, display_name, trust_zone, origin_kind, head_commit, branch,
                last_commit_at, last_touched_at, stat_fingerprint, languages_json, capabilities_json,
                top_modules_json, readme_headings_json, warm_snapshot, warm_store, warm_checkpoint
         FROM catalog_repos
         WHERE catalog_id = ? AND trust_zone IN (${placeholders})`,
      )
      .get(catalogId, ...(decision.allowedZones as SQLInputValue[])) as unknown as
      | RepoRow
      | undefined;
    return row ? rowToSummary(row) : null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore close errors.
    }
  }
}
