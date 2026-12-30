/**
 * Tier-2 Opt-In Local WAL SQLite Portfolio Catalog (`catalog.db`, 0600 inside 0700 `dataDir`).
 *
 * Security & performance invariants:
 * - Zero background FSEvents watchers: scanning runs only on explicit opt-in root addition or rescan.
 * - Opaque IDs (`rootId`, `catalogId`) only on all public DTOs: raw filesystem paths NEVER leave this module.
 * - Fail-closed TrustZone isolation: who may see a repository is worked out first (`standing.ts`), and
 *   the SQL predicate lets in only those ids BEFORE any FTS5/BM25 scoring, ranking, or row materialization.
 * - Warm rescans short-circuit unchanged repos via `stat_fingerprint` in < 3 ms/repo with zero git calls.
 */
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { displayName } from '@salidium/views';
import { workingTreeTop } from '../repo/git.ts';
import { folderId } from '../repo/registry.ts';
import { notRemoved } from '../repo/removeTree.ts';
import { removeSnapshots } from '../repo/snapshot.ts';
import {
  isClientTrustZone,
  isTrustZone,
  parseTrustZone,
  type RecallPolicyDecision,
  type RecallPolicyInput,
  resolveAllowedRecallZones,
  type TrustZone,
  UNNAMED_CLIENT,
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
import { commitsIn, identifyRepo, type RepoIdentity, readIdentity } from './identity.ts';
import { readRegisteredRepos, registeredReposPath, writeRegisteredRepos } from './registered.ts';
import {
  type CommitAnswers,
  CopyFinder,
  clientsOf,
  type Folder,
  holdingFolders,
  level,
  ownStanding,
  type Standing,
  type Subject,
  zoneLabel,
} from './standing.ts';

export const CATALOG_DB_FILENAME = 'catalog.db';
export const MAX_CATALOG_ROOTS = 32;
export const MAX_SEARCH_LIMIT = 50;
export const DEFAULT_RECALL_LIMIT = 4;

export interface CatalogRootSummary {
  rootId: string;
  label: string;
  trustZone: TrustZone;
  ndaLock: boolean;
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
  ndaLock: boolean;
  /** What the person should know about the zones and locks, in plain sentences. */
  notes: string[];
}

export interface CatalogRemoval {
  rootId: string;
  label: string;
  /** The repositories that left the catalog with it. */
  repositories: number;
  /** Of how many of these copies of the code were deleted. */
  copies: number;
  notes: string[];
  /** What could not be deleted, each with the reason. */
  leftBehind?: string[];
}

/** What a repository may see and be seen by, for somebody who works in it. */
export interface RepoStanding {
  /** Null when nobody chose one, and when two clients claim it. */
  trustZone: TrustZone | null;
  ndaLock: boolean;
  /** The person ticked in the Explorer that it may see personal repositories. */
  allowPersonalRecall: boolean;
  /** Each of these has to be allowed for somebody who wants to see it. */
  zones: readonly TrustZone[];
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
  /** See `CatalogRepoList`. */
  heldBack?: number;
  elapsedMs: number;
  candidates: CatalogSearchMatch[];
  view: {
    kind: 'candidates';
    ask: string;
    candidates: { label: string; why: string }[];
  } | null;
}

export interface CatalogRepoList {
  policy: RecallPolicyDecision;
  repos: CatalogRepoSummary[];
  /**
   * Repositories that the zone of their folder would show, kept out by a lock, a narrower zone or because
   * git did not say yet what they are. For the person, never for an agent.
   */
  heldBack?: number;
}

export interface PortfolioCatalogOptions {
  /** The Explorer's list of repositories lies beside this folder, and its locks and zones count here. */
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

interface KnownRow {
  source_id: string;
  real_root: string;
  state: string | null;
  identity_json: string | null;
  kept_json: string | null;
  opened_json: string | null;
  nda_lock: number;
  gone: number;
}

/** One that is listed has a name. */
interface Placed {
  subject: Subject;
  own: Standing;
  standing: Standing;
  name: string | null;
}

/** A row and what is known about it, read once for a request. */
interface Visible {
  /** JSON list of the ids a request may see. */
  ids: string;
  zones: ReadonlyMap<string, TrustZone>;
  heldBack: number;
}

const ROOT_ID_RE = /^[0-9a-f]{16}$/;
/** How long one request may ask git what repositories are. The next one goes on from there. */
const IDENTIFY_MS = 2_000;
/** 1: every row has the zone of its own folder. 2: deleted text is gone from the file. */
const CATALOG_VERSION = 2;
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

/** A stored zone that is not one opens nothing. */
function zoneOf(raw: string): TrustZone {
  return isTrustZone(raw) ? raw : 'personal';
}

const zonesOf = (json: string | null): TrustZone[] =>
  json === null ? [] : safeJsonParse<unknown[]>(json, []).filter(isTrustZone);

const isInside = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder + sep);

/** `a, b, c and 4 more` */
function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 5).join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

const describeZones = (zones: ReadonlySet<TrustZone>): string =>
  zones.size > 1 ? [...zones].join(' and ') : zoneLabel(zones);

/** Why a repository has another zone than its folder. */
const BECAUSE: Record<Standing['source'], string> = {
  folder: 'the folder around it has that zone',
  'removed-folder': 'it had that zone before its folder was removed from the catalog',
  copy: 'it is a clone or a worktree of a repository with that zone, or was moved from there',
  explorer: 'the Explorer has it in that zone',
};

const twoClientsBecauseOfExplorer = (repositories: readonly string[]): string => {
  const one = repositories.length === 1;
  return `Claimed by two clients, so neither sees ${one ? 'it' : 'them'}: ${nameList(repositories)}. To give ${one ? 'it' : 'them'} back, add ${one ? 'it' : 'each'} again in the Explorer with the name of its client.`;
};

function rowToSummary(row: RepoRow, zone?: TrustZone): CatalogRepoSummary {
  return {
    catalogId: row.catalog_id,
    rootId: row.root_id,
    displayName: row.display_name,
    trustZone: zone ?? zoneOf(row.trust_zone),
    // Salidium 0.10.0 stored `public-oss` for the same addresses.
    originKind:
      row.origin_kind === 'public-oss' || row.origin_kind === 'public-host'
        ? 'public-host'
        : row.origin_kind === 'private-remote'
          ? 'private-remote'
          : 'local',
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

export class PortfolioCatalog {
  readonly dbPath: string;
  private readonly home: string;
  private readonly snapshotsRoot: string | undefined;
  private readonly storeDir: string | undefined;
  private readonly discovery: DiscoveryOptions;
  private readonly registeredPath: string;
  private readonly db: DatabaseSync;
  private readonly answers: CommitAnswers = new Map();
  private closed = false;

  private constructor(opts: PortfolioCatalogOptions) {
    ensurePrivateDir(opts.dataDir);
    this.dbPath = join(opts.dataDir, CATALOG_DB_FILENAME);
    this.home = opts.home;
    this.snapshotsRoot = opts.snapshotsRoot;
    this.storeDir = opts.storeDir;
    this.discovery = opts.discovery ?? {};
    this.registeredPath = registeredReposPath(dirname(opts.dataDir));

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
      PRAGMA secure_delete = ON;

      CREATE TABLE IF NOT EXISTS catalog_roots (
        root_id TEXT PRIMARY KEY,
        real_path TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        trust_zone TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_scanned_at INTEGER,
        nda_lock INTEGER NOT NULL DEFAULT 0
      );

      -- What tells a repository from others, and what was said about it alone. One that is gone from its
      -- folder stays here, so that its zone is known when it turns up in another.
      CREATE TABLE IF NOT EXISTS catalog_known (
        source_id TEXT PRIMARY KEY,
        real_root TEXT NOT NULL,
        state TEXT,
        identity_json TEXT,
        kept_json TEXT,
        opened_json TEXT,
        nda_lock INTEGER NOT NULL DEFAULT 0,
        gone INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS catalog_notice (text TEXT NOT NULL);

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

    try {
      this.upgrade();
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.enforcePrivatePermissions();
  }

  /** Brings a file of an earlier version up to date, once. */
  private upgrade(): void {
    const version = () =>
      Number(
        (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
    if (version() >= CATALOG_VERSION) return;
    this.transaction(() => {
      if (version() >= 1) return;
      const columns = this.db.prepare('PRAGMA table_info(catalog_roots)').all();
      if (!(columns as { name: string }[]).some((column) => column.name === 'nda_lock')) {
        this.db.exec('ALTER TABLE catalog_roots ADD COLUMN nda_lock INTEGER NOT NULL DEFAULT 0');
      }
      this.repairZones();
      this.db.exec('PRAGMA user_version = 1');
    });
    try {
      // The search index keeps deleted words of its own accord. The rebuild and VACUUM take out the old ones.
      this.db.exec(`
        INSERT INTO catalog_fts(catalog_fts, rank) VALUES('secure-delete', 1);
        INSERT INTO catalog_fts(catalog_fts) VALUES('rebuild');
        VACUUM;
        PRAGMA user_version = ${CATALOG_VERSION};
      `);
      this.truncateLog();
    } catch {
      // Another program has it open, or the disk is full: the next start tries again.
    }
  }

  /**
   * Up to 0.10.0 a repository had the zone of the folder that was read last, so a wider folder took it
   * from its client. The folders are all still here, and say what it is. Nothing gets wider by this.
   */
  private repairZones(): void {
    const folders = this.folders();
    const rows = this.db
      .prepare('SELECT catalog_id, real_root, display_name, trust_zone FROM catalog_repos')
      .all() as {
      catalog_id: string;
      real_root: string;
      display_name: string;
      trust_zone: string;
    }[];
    const entries = readRegisteredRepos(this.registeredPath);
    const repaired: string[] = [];
    const claimed: string[] = [];
    for (const row of rows) {
      const before = new Set([zoneOf(row.trust_zone)]);
      const subject = this.subjectOf({ id: row.catalog_id, realRoot: row.real_root });
      const own = ownStanding(subject, folders, undefined);
      const { zones, locked } = ownStanding(subject, folders, entries.get(row.catalog_id));
      if (!locked && clientsOf(own.zones).length === 1 && clientsOf(zones).length > 1) {
        claimed.push(`${row.display_name} (${describeZones(zones)})`);
      }
      if (level({ ...own, zones: before }) > level(own)) {
        this.remember(row.catalog_id, row.real_root, { kept: before });
      } else if (!own.zones.has(zoneOf(row.trust_zone))) {
        repaired.push(
          `${row.display_name} (now ${describeZones(own.zones)}, was ${row.trust_zone})`,
        );
      }
    }
    const notice = this.db.prepare('INSERT INTO catalog_notice (text) VALUES (?)');
    if (claimed.length > 0) notice.run(twoClientsBecauseOfExplorer(claimed));
    const unnamed = [...entries.values()].filter(
      (entry) => entry.trustZone === UNNAMED_CLIENT && !entry.ndaLock,
    );
    if (unnamed.length > 1) {
      notice.run(
        `${nameList(unnamed.map((entry) => entry.displayName))} can see each other, because the choice "Client" in the Explorer gave every repository the same zone, ${UNNAMED_CLIENT}: to separate them, add each of them again in the Explorer with the name of its client.`,
      );
    }
    if (folders.length === 0) return;
    const count = repaired.length;
    notice.run(
      [
        ...(count > 0
          ? [
              `Until now a repository of the catalog lost its trust zone when a wider folder was added later. ${count === 1 ? 'One repository is' : `${count} repositories are`} back in the zone of ${count === 1 ? 'its' : 'their'} own folder: ${nameList(repaired)}.`,
            ]
          : []),
        'Please look at your catalog folders once with: npx salidium catalog roots. A folder that was added a second time without --trust-zone may have become personal, and an NDA lock was never stored: --nda-lock had no effect on catalog add. Add such a folder again with --trust-zone=client:<id> or --nda-lock.',
      ].join('\n'),
    );
  }

  /** What the person should be told after an update, until it was shown once. */
  updateNotice(): string | null {
    this.assertOpen();
    const rows = this.db.prepare('SELECT text FROM catalog_notice').all() as { text: string }[];
    return rows.length > 0 ? rows.map((row) => row.text).join('\n') : null;
  }

  dismissUpdateNotice(): void {
    this.assertOpen();
    this.db.exec('DELETE FROM catalog_notice');
    this.truncateLog();
  }

  /** All or nothing. Inside another one it is part of that. */
  private transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      // A full disk ends the transaction by itself. Its own error is the one to report.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** The log holds copies of pages from before a deletion. */
  private truncateLog(): void {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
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
        `SELECT r.root_id, r.label, r.trust_zone, r.nda_lock, r.created_at, r.last_scanned_at,
                (SELECT COUNT(*) FROM catalog_repos cr WHERE cr.root_id = r.root_id) AS repo_count
         FROM catalog_roots r
         ORDER BY r.created_at ASC`,
      )
      .all() as {
      root_id: string;
      label: string;
      trust_zone: string;
      nda_lock: number;
      created_at: number;
      last_scanned_at: number | null;
      repo_count: number;
    }[];
    return rows.map((r) => ({
      rootId: r.root_id,
      label: r.label,
      trustZone: zoneOf(r.trust_zone),
      ndaLock: r.nda_lock === 1,
      repoCount: Number(r.repo_count) || 0,
      createdAt: r.created_at,
      lastScannedAt: r.last_scanned_at,
    }));
  }

  /**
   * Explicitly opts in a parent root directory under a validated `TrustZone` and runs an initial
   * bounded, symlink-free scan. Never returns raw filesystem paths.
   *
   * What is left out stays as it is. A new folder without a zone gets the one of the client whose folder
   * is around it, or `personal`. A repository keeps a narrower zone that another folder, a copy or the
   * Explorer gave it, unless `widen` says that those do not count for the ones in this folder now.
   */
  addRoot(input: {
    path: unknown;
    trustZone?: unknown;
    label?: unknown;
    ndaLock?: boolean;
    widen?: boolean;
  }): CatalogScanReport {
    this.assertOpen();
    const zone = input.trustZone === undefined ? undefined : parseTrustZone(input.trustZone);
    if (zone === null) {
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
    const { rootId, realPath } = checked;
    const folders = this.folders();
    const existing = folders.find((f) => f.rootId === rootId);
    if (!existing && folders.length >= MAX_CATALOG_ROOTS) {
      throw new CatalogError(
        'too_many_roots',
        `at most ${MAX_CATALOG_ROOTS} catalog roots are allowed`,
      );
    }
    const label =
      typeof input.label === 'string' && input.label.trim().length > 0
        ? displayName(input.label, 'Catalog Root')
        : null;

    const before = this.place();
    if (existing) {
      this.db
        .prepare(
          'UPDATE catalog_roots SET label = COALESCE(?, label), trust_zone = ?, nda_lock = ? WHERE root_id = ?',
        )
        .run(label, zone ?? existing.zone, (input.ndaLock ?? existing.locked) ? 1 : 0, rootId);
    } else {
      const around = holdingFolders(realPath, folders).find((f) => isClientTrustZone(f.zone));
      this.db
        .prepare(
          'INSERT INTO catalog_roots (root_id, real_path, label, trust_zone, created_at, last_scanned_at, nda_lock) VALUES (?, ?, ?, ?, ?, NULL, ?)',
        )
        .run(
          rootId,
          realPath,
          label ?? displayName(basename(realPath), 'Catalog Root'),
          zone ?? around?.zone ?? 'personal',
          Date.now(),
          input.ndaLock === true ? 1 : 0,
        );
    }
    if (input.ndaLock === false) this.unlockKnown(realPath);
    const report = this.scan(rootId);
    if (input.widen === true) this.open(rootId);
    report.notes = this.explain(before, this.place(), realPath);
    const top = report.discovered === 0 ? workingTreeTop(realPath) : null;
    if (top !== null && top !== realPath) {
      report.notes.push(
        `This folder is a part of the repository ${displayName(basename(top), 'around it')}, so its zone and its lock protect nothing. Add the folder of that repository.`,
      );
    }
    this.enforcePrivatePermissions();
    return report;
  }

  /** Takes the locks off that repositories kept when a locked folder was removed. */
  private unlockKnown(folder: string): void {
    for (const row of this.known().values()) {
      if (row.nda_lock === 1 && isInside(row.real_root, folder)) {
        this.db
          .prepare('UPDATE catalog_known SET nda_lock = 0 WHERE source_id = ?')
          .run(row.source_id);
      }
    }
  }

  /** Gives the repositories of a folder its zone, whatever another folder or a copy says. */
  private open(rootId: string): void {
    this.transaction(() => {
      const zone = this.folders().find((f) => f.rootId === rootId)?.zone;
      const inIt = (
        this.db.prepare('SELECT catalog_id FROM catalog_repos WHERE root_id = ?').all(rootId) as {
          catalog_id: string;
        }[]
      ).map((row) => row.catalog_id);
      const all = this.place();
      for (const id of inIt) {
        const subject = all.get(id)?.subject;
        if (subject) this.remember(id, subject.realRoot, { kept: new Set(), opened: new Set() });
      }
      // Under one zone that no longer counts there can be the next.
      for (let more = true; more; ) {
        more = false;
        const now = this.place();
        for (const id of inIt) {
          const { subject, standing } = now.get(id) ?? {};
          const others = [...(standing?.zones ?? [])].filter((z) => z !== zone);
          if (!subject || others.length === 0 || standing?.source === 'explorer') continue;
          this.remember(id, subject.realRoot, { opened: new Set([...subject.opened, ...others]) });
          more = true;
        }
      }
    });
  }

  private folders(): Folder[] {
    const rows = this.db
      .prepare('SELECT root_id, real_path, trust_zone, nda_lock FROM catalog_roots')
      .all() as { root_id: string; real_path: string; trust_zone: string; nda_lock: number }[];
    return rows.map((r) => ({
      rootId: r.root_id,
      path: r.real_path,
      zone: zoneOf(r.trust_zone),
      locked: r.nda_lock === 1,
    }));
  }

  private known(): Map<string, KnownRow> {
    const rows = this.db.prepare('SELECT * FROM catalog_known').all() as unknown as KnownRow[];
    return new Map(rows.map((row) => [row.source_id, row]));
  }

  private subjectOf(at: { id: string; realRoot: string }, known?: KnownRow): Subject {
    return {
      ...at,
      state: known?.state ?? null,
      identity: known?.identity_json ? readIdentity(known.identity_json) : undefined,
      kept: zonesOf(known?.kept_json ?? null),
      keptLock: known?.nda_lock === 1,
      opened: zonesOf(known?.opened_json ?? null),
    };
  }

  private remember(
    id: string,
    realRoot: string,
    what: {
      kept?: ReadonlySet<TrustZone>;
      opened?: ReadonlySet<TrustZone>;
      locked?: true;
      gone?: boolean;
      identity?: { state: string | null; value: RepoIdentity | null };
    },
  ): void {
    this.db
      .prepare(
        'INSERT INTO catalog_known (source_id, real_root) VALUES (?, ?) ON CONFLICT(source_id) DO NOTHING',
      )
      .run(id, realRoot);
    const set = (column: string, value: string | number | null) =>
      this.db.prepare(`UPDATE catalog_known SET ${column} = ? WHERE source_id = ?`).run(value, id);
    const list = (zones: ReadonlySet<TrustZone>) =>
      zones.size > 0 ? JSON.stringify([...zones]) : null;
    if (what.kept) set('kept_json', list(what.kept));
    if (what.opened) set('opened_json', list(what.opened));
    if (what.locked) set('nda_lock', 1);
    if (what.gone !== undefined) set('gone', what.gone ? 1 : 0);
    if (what.identity) {
      set('state', what.identity.state);
      set('identity_json', JSON.stringify(what.identity.value));
    }
  }

  /**
   * The standing of every repository that the catalog lists, or knows from before, and of `asked`.
   * `until` is when git is not asked any more. Who was not identified by then is held back.
   */
  private place(
    until = Number.POSITIVE_INFINITY,
    asked: readonly string[] = [],
  ): Map<string, Placed> {
    const folders = this.folders();
    const entries = readRegisteredRepos(this.registeredPath);
    const known = this.known();
    const names = new Map<string, string>();
    const subjects = new Map<string, Subject>();
    const add = (id: string, realRoot: string) =>
      subjects.set(id, this.subjectOf({ id, realRoot }, known.get(id)));
    for (const row of this.db
      .prepare('SELECT catalog_id, real_root, display_name FROM catalog_repos')
      .all() as { catalog_id: string; real_root: string; display_name: string }[]) {
      names.set(row.catalog_id, row.display_name);
      add(row.catalog_id, row.real_root);
    }
    for (const row of known.values()) {
      if (row.gone === 1 && !subjects.has(row.source_id)) add(row.source_id, row.real_root);
    }
    const wanted = new Set(subjects.keys());
    for (const entry of entries.values()) {
      if (!subjects.has(entry.repoId)) add(entry.repoId, entry.realRoot);
    }
    for (const realRoot of asked) {
      const id = folderId(realRoot);
      wanted.add(id);
      if (!subjects.has(id)) add(id, realRoot);
    }

    const own = new Map(
      [...subjects].map(([id, s]) => [id, ownStanding(s, folders, entries.get(id))]),
    );
    const levelOf = (id: string) => level(own.get(id) as Standing);
    const levels = [...subjects.keys()].map(levelOf);
    const highest = Math.max(0, ...levels);
    const lowest = Math.min(3, ...[...wanted].map(levelOf));
    // Git is asked only about those that can narrow another one, or be narrowed, and about the one that asks.
    const inPlay = [...subjects.values()]
      .filter(
        (s) =>
          levelOf(s.id) > lowest ||
          (wanted.has(s.id) && levelOf(s.id) < highest) ||
          asked.includes(s.realRoot),
      )
      .sort((a, b) => levelOf(b.id) - levelOf(a.id));
    for (const subject of inPlay) {
      // A row, or one that is gone, is what it was at its last scan. The others are looked at now.
      const asScanned = names.has(subject.id) || known.get(subject.id)?.gone === 1;
      // One that only asks leaves nothing in the file.
      const stays = asScanned || known.has(subject.id) || entries.has(subject.id);
      this.identify(subject, until, { asScanned, stays });
    }
    const claims = [...subjects.values()]
      .map((subject) => ({ subject, own: own.get(subject.id) as Standing }))
      .filter((claim) => level(claim.own) > lowest);
    const copies = new CopyFinder(claims, this.answers, until);
    return new Map(
      [...wanted].map((id) => {
        const subject = subjects.get(id) as Subject;
        const mine = own.get(id) as Standing;
        return [
          id,
          {
            subject,
            own: mine,
            standing: copies.settle(subject, mine),
            name: names.get(id) ?? null,
          },
        ];
      }),
    );
  }

  /** Asks git what a repository is, unless that is known. One whose folder is gone stays what it was. */
  private identify(
    subject: Subject,
    until: number,
    { asScanned, stays }: { asScanned: boolean; stays: boolean },
  ): void {
    if (subject.identity !== undefined && asScanned) return;
    const state = computeFastStatSignature(subject.realRoot)?.signature ?? null;
    if (subject.identity !== undefined && (state === null || state === subject.state)) return;
    if (performance.now() > until) return;
    const identity = identifyRepo(subject.realRoot, subject.identity);
    if (identity === null && subject.identity) return;
    subject.identity = identity;
    subject.state = state;
    if (stays)
      this.remember(subject.id, subject.realRoot, { identity: { state, value: identity } });
  }

  /** Gives every row the folder it belongs to and the zone of it, and drops those that no folder holds. */
  private settle(): string[] {
    const folders = this.folders();
    const entries = readRegisteredRepos(this.registeredPath);
    const known = this.known();
    const rows = this.db
      .prepare('SELECT catalog_id, real_root, root_id, trust_zone FROM catalog_repos')
      .all() as { catalog_id: string; real_root: string; root_id: string; trust_zone: string }[];
    const dropped: string[] = [];
    const listed = new Set<string>();
    for (const row of rows) {
      const id = row.catalog_id;
      const owner = holdingFolders(row.real_root, folders)[0];
      if (!owner) {
        dropped.push(id);
        continue;
      }
      listed.add(id);
      const subject = this.subjectOf({ id, realRoot: row.real_root }, known.get(id));
      const zone = zoneLabel(ownStanding(subject, folders, entries.get(id)).zones);
      if (owner.rootId === row.root_id && zone === row.trust_zone) continue;
      this.db
        .prepare('UPDATE catalog_repos SET root_id = ?, trust_zone = ? WHERE catalog_id = ?')
        .run(owner.rootId, zone, id);
      this.db.prepare('UPDATE catalog_fts SET trust_zone = ? WHERE catalog_id = ?').run(zone, id);
    }
    this.dropRows(dropped);
    const forget = this.db.prepare('DELETE FROM catalog_known WHERE source_id = ?');
    for (const row of known.values()) {
      const held = row.gone === 1 && holdingFolders(row.real_root, folders).length > 0;
      if (!listed.has(row.source_id) && !held && !entries.has(row.source_id)) {
        forget.run(row.source_id);
      }
    }
    return dropped;
  }

  private dropRows(catalogIds: readonly string[]): void {
    const fts = this.db.prepare('DELETE FROM catalog_fts WHERE catalog_id = ?');
    const row = this.db.prepare('DELETE FROM catalog_repos WHERE catalog_id = ?');
    for (const id of catalogIds) {
      fts.run(id);
      row.run(id);
    }
  }

  /** What repositories that left the catalog had on disk: their text in the log, and copies of their code. */
  private afterDrop(catalogIds: readonly string[]): { copies: number; left: Map<string, string> } {
    this.truncateLog();
    const root = this.snapshotsRoot;
    const left = new Map<string, string>();
    if (!root) return { copies: 0, left };
    let copies = 0;
    for (const id of catalogIds) {
      const had = existsSync(join(root, id));
      try {
        removeSnapshots(root, id);
        if (had) copies += 1;
      } catch (error) {
        left.set(id, notRemoved('copies of its source code', error));
      }
    }
    return { copies, left };
  }

  /**
   * Does something that takes a zone or a lock away, and leaves it on the repositories that had it from
   * there: a removal opens nothing. Gives back how all stood before, and who kept something.
   */
  private keepingZones(work: () => void): { before: Map<string, Placed>; kept: Placed[] } {
    return this.transaction(() => {
      const before = this.place();
      work();
      this.settle();
      const after = this.place();
      const kept: Placed[] = [];
      for (const [id, was] of before) {
        const now = after.get(id);
        if (!now) continue;
        const { zones } = was.standing;
        const lost = [...zones].some((zone) => !now.standing.zones.has(zone));
        // Of two clients that claimed it, the one that is left may have it.
        const keep = lost && zoneLabel(zones) !== 'oss-reference' && clientsOf(zones).length < 2;
        const unlocked = was.standing.locked && !now.standing.locked;
        if (!keep && !unlocked) continue;
        this.remember(id, now.subject.realRoot, {
          ...(keep ? { kept: zones } : {}),
          ...(unlocked ? { locked: true } : {}),
        });
        if (was.name !== null) kept.push(was);
      }
      this.settle();
      return { before, kept };
    });
  }

  /** Removes an opted-in catalog root, and every repository that no other folder holds, from the file too. */
  removeRoot(rootId: string): CatalogRemoval | null {
    this.assertOpen();
    const folder = this.folders().find((f) => f.rootId === rootId);
    if (!folder) return null;
    const label = this.listRoots().find((r) => r.rootId === rootId)?.label ?? '';
    const entries = readRegisteredRepos(this.registeredPath);
    const { before, kept } = this.keepingZones(() => {
      const rest = this.folders().filter((f) => f.rootId !== rootId);
      const rows = this.db
        .prepare('SELECT catalog_id, real_root FROM catalog_repos WHERE root_id = ?')
        .all(rootId) as { catalog_id: string; real_root: string }[];
      this.dropRows(
        rows.flatMap((row) => {
          const next = holdingFolders(row.real_root, rest)[0];
          if (!next) return [row.catalog_id];
          this.db
            .prepare('UPDATE catalog_repos SET root_id = ? WHERE catalog_id = ?')
            .run(next.rootId, row.catalog_id);
          return [];
        }),
      );
      this.db.prepare('DELETE FROM catalog_roots WHERE root_id = ?').run(rootId);
    });
    const left = new Set(
      (
        this.db.prepare('SELECT catalog_id FROM catalog_repos').all() as { catalog_id: string }[]
      ).map((row) => row.catalog_id),
    );
    const dropped = [...before].filter(([id, { name }]) => name !== null && !left.has(id));
    const { copies, left: stays } = this.afterDrop(dropped.map(([id]) => id));
    this.enforcePrivatePermissions();

    const notes = kept.length > 0 ? [this.keptNote(kept)] : [];
    if (dropped.length > 0 && (isClientTrustZone(folder.zone) || folder.locked)) {
      notes.push(
        `The zone ${folder.zone}${folder.locked ? ' and the NDA lock' : ''} went with the folder. Name ${folder.locked ? 'them' : 'it'} again if you add these repositories later.`,
      );
    }
    const inExplorer = dropped.flatMap(([id, { name }]) => (entries.has(id) && name ? [name] : []));
    if (inExplorer.length > 0) {
      notes.push(
        `The Explorer still lists ${nameList(inExplorer)}, and copies the code again when it is opened there. To remove it there too: npx salidium storage forget --project=<its folder>`,
      );
    }
    for (const id of stays.keys()) {
      const path = before.get(id)?.subject.realRoot;
      notes.push(
        `To delete what is left of the copies: npx salidium storage forget --project=${path}`,
      );
    }
    return {
      rootId,
      label,
      repositories: dropped.length,
      copies,
      notes,
      ...(stays.size > 0 ? { leftBehind: [...new Set(stays.values())] } : {}),
    };
  }

  private keptNote(kept: readonly Placed[]): string {
    const names = kept.map(
      ({ name, subject, standing }) =>
        `${name ?? basename(subject.realRoot)} (${standing.locked ? 'NDA lock' : describeZones(standing.zones)})`,
    );
    return `Still in the catalog through another folder, with the zone and lock ${kept.length === 1 ? 'it' : 'they'} had: ${nameList(names)}. To change that, add that folder again with --trust-zone=... --widen, or with --no-nda-lock.`;
  }

  /**
   * Takes a repository out of the Explorer's list and deletes the copies of its code. If a folder of the
   * catalog holds it, it stays there with the zone and lock it had. Null when nothing was known about it.
   */
  forgetRepo(repoId: string): { notes: string[] } | null {
    this.assertOpen();
    const entries = readRegisteredRepos(this.registeredPath);
    const entry = entries.get(repoId);
    const listed = this.db
      .prepare(
        'SELECT o.label, o.root_id FROM catalog_repos r JOIN catalog_roots o ON o.root_id = r.root_id WHERE r.catalog_id = ?',
      )
      .get(repoId) as { label: string; root_id: string } | undefined;
    if (!entry && !listed) return null;
    const notes: string[] = [];
    if (entry) {
      entries.delete(repoId);
      const { kept } = this.keepingZones(() => writeRegisteredRepos(this.registeredPath, entries));
      const had = [
        ...(isClientTrustZone(entry.trustZone) ? [`the zone ${entry.trustZone}`] : []),
        ...(entry.ndaLock ? ['the NDA lock'] : []),
      ];
      if (kept.length > 0) notes.push(this.keptNote(kept));
      if (listed) notes.push('Its entry in the Explorer is gone.');
      else if (had.length > 0) {
        notes.push(
          `Its entry in the Explorer is gone, and with it ${had.join(' and ')}. Set ${had.length > 1 ? 'them' : 'it'} again if you open the repository there later.`,
        );
      }
    }
    if (listed) {
      notes.push(
        `Its name, path and README headings stay in the catalog, through the folder ${listed.label}. To remove that folder: npx salidium catalog remove ${listed.root_id}`,
      );
    }
    // The caller deletes the copies as well, and says what stays of them.
    this.afterDrop([repoId]);
    this.enforcePrivatePermissions();
    return { notes };
  }

  /**
   * Empties the catalog of what it read from the repositories. The folders stay, with their zones and
   * locks, and a rescan fills it again.
   */
  clearRepos(): number {
    this.assertOpen();
    const ids = this.transaction(() => {
      const listed = [...this.place()].flatMap(([id, { name, own, subject }]) => {
        if (name === null) return [];
        if (level(own) > 0) this.remember(id, subject.realRoot, { gone: true });
        return [id];
      });
      this.dropRows(listed);
      this.settle();
      this.db.exec('UPDATE catalog_roots SET last_scanned_at = NULL');
      return listed;
    });
    this.afterDrop(ids);
    return ids.length;
  }

  /**
   * Rescans a single opted-in catalog root using symlink-free traversal and fast mtime/stat
   * short-circuiting (< 3 ms/repo warm rescan).
   */
  rescanRoot(rootId: string): CatalogScanReport {
    this.assertOpen();
    const folder = this.folders().find((f) => f.rootId === rootId);
    if (!folder) {
      throw new CatalogError('unknown_root', 'no such catalog root');
    }
    const before = this.place();
    const report = this.scan(rootId);
    report.notes = this.explain(before, this.place(), folder.path);
    this.enforcePrivatePermissions();
    return report;
  }

  private scan(rootId: string): CatalogScanReport {
    const started = performance.now();
    const folder = this.folders().find((f) => f.rootId === rootId) as Folder;
    // The rows of every folder: a repository can lie under two.
    const existingRows = this.db
      .prepare(
        `SELECT r.catalog_id, r.root_id, r.real_root, r.stat_fingerprint,
                COALESCE(k.identity_json, 'null') <> 'null' AS identified
         FROM catalog_repos r LEFT JOIN catalog_known k ON k.source_id = r.catalog_id`,
      )
      .all() as {
      catalog_id: string;
      root_id: string;
      real_root: string;
      stat_fingerprint: string;
      identified: number;
    }[];
    const existingByRealRoot = new Map(existingRows.map((r) => [r.real_root, r]));
    const knownGoodStat = new Map(existingRows.map((r) => [r.real_root, r.stat_fingerprint]));
    const discovered = discoverGitReposUnderRoot(folder.path, {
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

    const toUpsert: {
      realRoot: string;
      fp: NonNullable<ReturnType<typeof fingerprintRepo>>;
      identity: RepoIdentity | null;
    }[] = [];
    const toTouch: string[] = [];

    for (const repoRoot of discovered.repos) {
      seenRoots.add(repoRoot);
      const prev = existingByRealRoot.get(repoRoot);
      if (prev && prev.identified === 1) {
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
        scrubRoots: [this.home, folder.path],
      });
      if (!fp) continue;
      scanned++;
      toUpsert.push({ realRoot: repoRoot, fp, identity: identifyRepo(repoRoot) });
    }

    const removedIds: string[] = [];
    for (const prev of existingRows) {
      if (seenRoots.has(prev.real_root) || !isInside(prev.real_root, folder.path)) continue;
      // Another folder can reach further down, and a scan that stopped early did not look everywhere.
      const mayBeThere = prev.root_id !== rootId || discovered.truncated;
      if (mayBeThere && existsSync(prev.real_root)) continue;
      removedIds.push(prev.catalog_id);
    }

    const dropped = this.transaction(() => {
      const known = this.known();
      const folders = this.folders();
      for (const prev of existingRows) {
        if (!removedIds.includes(prev.catalog_id)) continue;
        // It may have been moved: its zone has to be known when it turns up again.
        const subject = this.subjectOf(
          { id: prev.catalog_id, realRoot: prev.real_root },
          known.get(prev.catalog_id),
        );
        if (level(ownStanding(subject, folders, undefined)) > 0) {
          this.remember(prev.catalog_id, prev.real_root, { gone: true });
        }
      }
      for (const { realRoot, fp, identity } of toUpsert) {
        upsertRepo.run(
          fp.catalogId,
          rootId,
          realRoot,
          fp.displayName,
          folder.zone,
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
          folder.zone,
          fp.displayName,
          fp.capabilities.join(' '),
          fp.topModules.join(' '),
          fp.readmeHeadings.join(' '),
        );
        this.leaveBehind(known.get(fp.catalogId), realRoot, identity);
        this.remember(fp.catalogId, realRoot, {
          gone: false,
          identity: { state: fp.statFingerprint, value: identity },
        });
      }
      for (const cid of toTouch) {
        touchScanned.run(now, cid);
      }
      this.dropRows(removedIds);
      this.db
        .prepare('UPDATE catalog_roots SET last_scanned_at = ? WHERE root_id = ?')
        .run(now, rootId);
      return [...removedIds, ...this.settle()];
    });
    // A README that changed left its old text in the log as well.
    if (dropped.length > 0 || toUpsert.length > 0) this.afterDrop(dropped);

    return {
      rootId,
      label: this.listRoots().find((r) => r.rootId === rootId)?.label ?? '',
      trustZone: folder.zone,
      ndaLock: folder.locked,
      discovered: discovered.repos.length,
      scanned,
      reused,
      removed: removedIds.length,
      skippedSymlinks: discovered.skippedSymlinks,
      skippedUnsafe: discovered.skippedUnsafe,
      scanMs: Math.round((performance.now() - started) * 100) / 100,
      notes: discovered.truncated
        ? ['The folder was not read to the end, so it may hold more repositories.']
        : [],
    };
  }

  /** Another repository lies in the folder now. The one before may have been moved, and is still known. */
  private leaveBehind(was: KnownRow | undefined, realRoot: string, now: RepoIdentity | null): void {
    const before = readIdentity(was?.identity_json ?? null);
    if (!was || !before || !now || before.shallow || before.roots.length === 0) return;
    if (commitsIn(realRoot, before.roots)?.size !== 0) return;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO catalog_known
           (source_id, real_root, state, identity_json, kept_json, opened_json, nda_lock, gone)
         SELECT ?, real_root, state, identity_json, kept_json, opened_json, nda_lock, 1
         FROM catalog_known WHERE source_id = ?`,
      )
      .run(folderId(`${realRoot}\0${before.roots[0]}`), was.source_id);
  }

  /** Rescans all opted-in roots with mtime short-circuiting. */
  rescanAll(): CatalogScanReport[] {
    this.assertOpen();
    return this.listRoots().map((r) => this.rescanRoot(r.rootId));
  }

  /** Says in plain sentences whose zone or lock changed, and who does not have that of its folder. */
  private explain(
    before: ReadonlyMap<string, Placed>,
    after: ReadonlyMap<string, Placed>,
    path: string,
  ): string[] {
    const changed: string[] = [];
    const locked: string[] = [];
    const unlocked: string[] = [];
    const twoClients: string[] = [];
    const inExplorer: string[] = [];
    const inOwnFolder: string[] = [];
    const elsewhere = new Map<Standing['source'], string[]>();
    const folders = this.folders();
    const folder = folders.find((f) => f.path === path) as Folder;
    for (const [id, { name, subject, standing }] of after) {
      if (name === null) continue;
      const was = before.get(id);
      const old = was && was.name !== null ? was.standing : null;
      const inside = isInside(subject.realRoot, path);
      if (standing.locked) {
        if (!old?.locked || inside) locked.push(name);
        continue;
      }
      if (old?.locked) unlocked.push(name);
      const zones = describeZones(standing.zones);
      const entry = `${name} (${zones})`;
      const changedNow = old !== null && describeZones(old.zones) !== zones;
      if (changedNow) {
        changed.push(`${name} was ${describeZones(old.zones)} and is now ${zones}`);
      }
      if (!inside || changedNow || zones === folder.zone) {
        // It has the zone of the folder, or that is said above.
      } else if (holdingFolders(subject.realRoot, folders)[0] !== folder) inOwnFolder.push(entry);
      else if (clientsOf(standing.zones).length > 1) {
        (standing.source === 'explorer' ? inExplorer : twoClients).push(entry);
      } else elsewhere.set(standing.source, [...(elsewhere.get(standing.source) ?? []), entry]);
    }
    const notes: string[] = [];
    if (locked.length > 0) {
      notes.push(
        `The NDA lock hides ${nameList(locked)} from every list, search and comparison. To take it off: add the locked folder again with --no-nda-lock, or change it in the Explorer if it was set there.`,
      );
    }
    if (unlocked.length > 0) notes.push(`No NDA lock any more: ${nameList(unlocked)}.`);
    if (changed.length > 0) {
      const open = changed.some((text) => text.endsWith('oss-reference'));
      notes.push(
        `${nameList(changed)}.${open ? ' Every client can see what is oss-reference.' : ''}`,
      );
    }
    if (inOwnFolder.length > 0) {
      notes.push(`Keeps the zone of its own folder: ${nameList(inOwnFolder)}.`);
    }
    if (twoClients.length > 0) {
      notes.push(
        `Claimed by two clients, so neither sees it: ${nameList(twoClients)}. To give ${twoClients.length === 1 ? 'it' : 'them'} the zone of this folder all the same, add the folder again with --trust-zone=${folder.zone} --widen.`,
      );
    }
    if (inExplorer.length > 0) notes.push(twoClientsBecauseOfExplorer(inExplorer));
    for (const [source, names] of elsewhere) {
      notes.push(
        `Not in the zone ${folder.zone} of this folder: ${nameList(names)}, because ${BECAUSE[source]}. ${
          source === 'explorer'
            ? 'It can be changed there.'
            : `To give ${names.length === 1 ? 'it' : 'them'} the zone of this folder all the same, add the folder again with --trust-zone=${folder.zone} --widen.`
        }`,
      );
    }
    return notes;
  }

  /**
   * What is known about a repository that somebody works in, whether the catalog lists it or not. For the
   * side that asks: a lock closes the catalog for it, and its zone says what it may see.
   */
  standingsOf(realRoots: readonly string[]): RepoStanding[] {
    this.assertOpen();
    const placed = this.place(performance.now() + IDENTIFY_MS, realRoots);
    const entries = readRegisteredRepos(this.registeredPath);
    return realRoots.map((realRoot) => {
      const id = folderId(realRoot);
      const { standing } = placed.get(id) as Placed;
      const zones = [...standing.zones];
      return {
        trustZone:
          zones.length === 0 || clientsOf(zones).length > 1 ? null : zoneLabel(standing.zones),
        ndaLock: standing.locked,
        allowPersonalRecall: entries.get(id)?.allowPersonalRecall === true,
        zones,
      };
    });
  }

  standingOf(realRoot: string): RepoStanding {
    return this.standingsOf([realRoot])[0] as RepoStanding;
  }

  /** The zones that folders and other repositories have. */
  zonesInUse(exceptOf: string): Set<string> {
    this.assertOpen();
    const own = folderId(exceptOf);
    const rows = this.db
      .prepare('SELECT trust_zone FROM catalog_repos WHERE catalog_id <> ?')
      .all(own) as { trust_zone: string }[];
    const entries = [...readRegisteredRepos(this.registeredPath).values()];
    return new Set([
      ...this.folders().map((folder) => folder.zone),
      ...rows.map((row) => row.trust_zone),
      ...entries.filter((entry) => entry.repoId !== own).map((entry) => entry.trustZone),
    ]);
  }

  /** The rows that a decision shows. */
  private visible(decision: RecallPolicyDecision): Visible {
    const allowed = new Set(decision.allowedZones);
    const ids: string[] = [];
    const zones = new Map<string, TrustZone>();
    const folders = this.folders();
    let heldBack = 0;
    for (const [id, { name, subject, standing }] of this.place(performance.now() + IDENTIFY_MS)) {
      if (name === null) continue;
      if (
        !standing.locked &&
        !standing.unsure &&
        [...standing.zones].every((z) => allowed.has(z))
      ) {
        ids.push(id);
        zones.set(id, zoneLabel(standing.zones));
      } else if (allowed.has(holdingFolders(subject.realRoot, folders)[0]?.zone ?? 'personal')) {
        heldBack++;
      }
    }
    return { ids: JSON.stringify(ids), zones, heldBack };
  }

  /**
   * Fast recency picker (`GET /catalog/repos`): enforces fail-closed TrustZone SQL predicate
   * before sorting/limiting and returns opaque `catalogId` entries only (never raw paths).
   */
  listRepos(policy: RecallPolicyInput, options: { limit?: number } = {}): CatalogRepoList {
    this.assertOpen();
    const decision = resolveAllowedRecallZones(policy);
    if (!decision.allowed || decision.allowedZones.length === 0) {
      return { policy: decision, repos: [] };
    }
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const seen = this.visible(decision);
    return {
      policy: decision,
      repos: this.recentRepos(seen, limit),
      ...(seen.heldBack > 0 ? { heldBack: seen.heldBack } : {}),
    };
  }

  private recentRepos(seen: Visible, limit: number): CatalogRepoSummary[] {
    const sql = `
      SELECT catalog_id, root_id, display_name, trust_zone, origin_kind, head_commit, branch,
             last_commit_at, last_touched_at, stat_fingerprint, languages_json, capabilities_json,
             top_modules_json, readme_headings_json, warm_snapshot, warm_store, warm_checkpoint
      FROM catalog_repos
      WHERE catalog_id IN (SELECT value FROM json_each(?))
      ORDER BY last_touched_at DESC, display_name ASC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(seen.ids, limit) as unknown as RepoRow[];
    return rows.map((row) => rowToSummary(row, seen.zones.get(row.catalog_id)));
  }

  /**
   * Fail-closed FTS5/BM25 catalog search (`POST /catalog/search`): only the ids that the policy may see
   * reach the SQL layer, BEFORE scoring, ranking, or returning candidates.
   */
  search(
    query: string,
    policy: RecallPolicyInput,
    options: { limit?: number; excludeCatalogIds?: readonly string[] } = {},
  ): {
    policy: RecallPolicyDecision;
    elapsedMs: number;
    results: CatalogSearchMatch[];
    heldBack?: number;
  } {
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
    const seen = this.visible(decision);
    const held = seen.heldBack > 0 ? { heldBack: seen.heldBack } : {};

    if (!ftsExpr) {
      const results = this.recentRepos(seen, limit + excluded.size)
        .filter((r) => !excluded.has(r.catalogId))
        .slice(0, limit)
        .map((r) => ({ ...r, score: 0, matchedTags: [] }));
      return {
        policy: decision,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        results,
        ...held,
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
        AND r.catalog_id IN (SELECT value FROM json_each(?))
      ORDER BY bm25_score ASC, r.last_touched_at DESC
      LIMIT ?
    `;

    const rows = this.db
      .prepare(sql)
      .all(ftsExpr, seen.ids, limit + excluded.size) as unknown as RepoRow[];
    const results: CatalogSearchMatch[] = [];
    for (const row of rows) {
      if (excluded.has(row.catalog_id)) continue;
      const summary = rowToSummary(row, seen.zones.get(row.catalog_id));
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
      ...held,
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
      ...(searched.heldBack ? { heldBack: searched.heldBack } : {}),
    };
  }

  /**
   * Internal server/hydrator-only resolution of a catalog entry's on-disk real root.
   * Re-enforces fail-closed TrustZone filtering so a caller can never bypass zone isolation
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
    const row = this.db
      .prepare(
        `SELECT catalog_id, display_name, real_root, head_commit
         FROM catalog_repos
         WHERE catalog_id = ?`,
      )
      .get(catalogId) as
      | { catalog_id: string; display_name: string; real_root: string; head_commit: string | null }
      | undefined;
    if (!row) return null;
    // Its files are read next, so what lies in the folder now counts, not what the last scan found.
    this.identify(
      this.subjectOf({ id: catalogId, realRoot: row.real_root }, this.known().get(catalogId)),
      Number.POSITIVE_INFINITY,
      { asScanned: false, stays: true },
    );
    const trustZone = this.visible(decision).zones.get(catalogId);
    if (!trustZone) return null;
    return {
      catalogId: row.catalog_id,
      displayName: row.display_name,
      trustZone,
      realRoot: row.real_root,
      headCommit: row.head_commit,
    };
  }

  /** Returns a single public summary by `catalogId` ONLY if permitted by `policy` (fail-closed). */
  getRepo(catalogId: string, policy: RecallPolicyInput): CatalogRepoSummary | null {
    this.assertOpen();
    if (!ROOT_ID_RE.test(catalogId)) return null;
    const decision = resolveAllowedRecallZones(policy);
    if (!decision.allowed || decision.allowedZones.length === 0) return null;
    const seen = this.visible(decision);
    if (!seen.zones.has(catalogId)) return null;
    return this.recentRepos({ ...seen, ids: JSON.stringify([catalogId]) }, 1)[0] ?? null;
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
