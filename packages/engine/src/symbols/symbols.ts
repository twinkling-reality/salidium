/**
 * The engine's symbol and reference index for one source at one commit (engine-unit-1): the
 * declarations, call sites and references of every source file, with each call resolved to a
 * declaration where the file's scopes, imports or a unique name settle it. Built only from
 * `snapshot.read` over the snapshot manifest; nothing is executed, nothing outside the manifest is
 * opened, and time, files and tokens are bounded.
 *
 * Resolution, in order, for `name(...)`:
 *   1. a declaration of that name in an enclosing scope of the same file;
 *   2. an import binding of the file, followed through re-exports (relative paths and workspace
 *      packages by their `package.json` name; anything else is external);
 *   3. the only non-test top-level declaration of that name in the source.
 * For `this.name(`: the enclosing class, then its bases. For `X.name(`: a namespace import, a
 * class or object `X`, else the only non-test member of that name that is not a common library
 * method. A call that stays open keeps its candidates count, so `callers` can say "possibly".
 */

import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';

import { isTestPath, langOf } from '@salidium/views';
import { type SanitizedVfsOverlay, sanitizeVfsOverlay, type VfsOverlay } from '../precise/vfs.ts';
import type { NotRead } from '../review/notRead.ts';
import { type FileScan, type RawCall, scanFile } from './scan.ts';

/** What the index reads: a snapshot's manifest and its `read`. */
export interface SnapshotLike {
  commit: string;
  manifest: { files: { path: string; size?: number; sha256?: string }[] };
  read(path: string): { text: string } | null;
}

export type How =
  | 'scope'
  | 'import'
  | 'this'
  | 'namespace'
  | 'static'
  | 'unique'
  | 'folder'
  | 'ambiguous'
  | 'dynamic'
  | 'external'
  | 'none';
const HOWS: How[] = [
  'scope',
  'import',
  'this',
  'namespace',
  'static',
  'unique',
  'folder',
  'ambiguous',
  'dynamic',
  'external',
  'none',
];
const QUALS: RawCall['qual'][] = ['none', 'this', 'super', 'member', 'new'];

export interface Decl {
  id: number;
  file: number;
  name: string;
  qualified: string;
  kind: string;
  line: number;
  endLine: number;
  container: number | null;
  local: boolean;
  callable: boolean;
  member: boolean;
  exported: boolean;
  base: string | null;
  impls: string[];
}

export interface Site {
  id: number;
  path: string;
  line: number;
  name: string;
  qual: RawCall['qual'];
  receiver: string | null;
  /** The innermost named declaration around the call. */
  caller: number | null;
  target: number | null;
  how: How;
  /** Declarations the name could mean when it is not resolved. */
  candidates: number;
  test: boolean;
  /** Set when the site calls an interface member this declaration implements. */
  via?: number;
}

export interface BuildOptions {
  sourceId?: string;
  /** Whole build; files after it are left out and `partial` is set. */
  deadlineMs?: number;
  maxFiles?: number;
  maxTokensPerFile?: number;
  maxFileBytes?: number;
  /**
   * Most bytes the index may hold (by `approxBytes`), default 256 MB. Files past it are left out and
   * `partial` is set; the index never grows past it (unit 1f, F3).
   */
  maxBytes?: number;
}

/**
 * A copy of a string that holds no reference to the text it was cut from. Names come from
 * `text.slice`, and in V8 a slice of 13 or more characters keeps its whole file alive; the index
 * keeps only copies, so a file's text is freed after the build (unit 1g, F4).
 */
function own(s: string): string {
  return s.length < 13 ? s : Buffer.from(s, 'utf8').toString('utf8');
}

/** Calibrated against the measured retained heap of real TypeScript repositories. */
const BYTES_PER_DECL = 400;
const BYTES_PER_SITE = 60;
const BYTES_PER_REF = 40;
/** One re-export lookup's state (unit 1j). */
interface Walk {
  seen: Set<string>;
  cuts: number;
  visits: number;
  stopped: boolean;
  /** False for a lookup from outside the build (`exportedFrom`): it reads the memo and adds nothing to it (unit 8f). */
  store: boolean;
}
/** Most answers `exportedFrom` keeps of its own; the cache is emptied when full (unit 8f). */
const MAX_EXPORTED_FROM = 10_000;
/** Package manifests that mark a package folder for `manifestOf` (unit 7f). */
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'setup.py', 'go.mod', 'Cargo.toml']);

/** Most files one re-export lookup visits (unit 1j, F7). */
const MAX_WALK_FILES = 256;
/** How many open sites are kept by their name for the next one who asks. */
const MAX_POSSIBLE_KEPT = 100_000;

/** How often the deadline is looked at: every this many calls or references resolved. */
const DEADLINE_EVERY = 256;

export interface IndexStats {
  files: number;
  skippedFiles: number;
  truncatedFiles: number;
  decls: number;
  calls: number;
  refs: number;
  resolved: Record<How, number>;
  ms: number;
  partial: boolean;
  /** Set with `partial` when it was the time that ran out. Another try can get further. */
  outOfTime?: boolean;
  /** With edits on top of a commit: the files of which not everything was looked at. */
  unfinished?: { path: string; why: 'time' | 'size' | 'part' }[];
  /** Bytes held by the index's arrays and an estimate for its objects. */
  approxBytes: number;
}

export interface WorkingTreeSymbolOverlayOptions {
  /** Monotonic overlay revision tagged on the returned working-tree index. */
  revision?: number;
  /** Optional base manifest paths for exact collision/confinement parity. */
  basePaths?: ReadonlySet<string>;
  /** Maximum tokens scanned per dirty file. */
  maxTokensPerFile?: number;
  /** Maximum byte size per dirty file (default 1,000,000). */
  maxFileBytes?: number;
  /** Deadline for dirty delta build in milliseconds (default 2,000, which a page can wait for). */
  deadlineMs?: number;
  /** Override commit SHA on the returned delta index (used by `withSnapshotDiff`). */
  targetCommit?: string;
  /** Whether to tag the returned delta index as a dirty working tree (default true). */
  markWorkingTree?: boolean;
}

export interface WorkingTreeOverlaySource {
  exportVfsOverlay(): {
    dirty: boolean;
    overrides: Record<string, string>;
    deleted: string[];
    fingerprint: string;
    revision: number;
  };
}

interface ManifestMetaEntry {
  base: string;
  dir: string;
  isTest: boolean;
  pkgName?: string;
  pkgEntry?: string | null;
  goModule?: string;
  rustCrateNames?: string[];
}

export function parseManifestMeta(path: string, text: string): ManifestMetaEntry | null {
  const base = path.split('/').pop();
  if (!base || !MANIFESTS.has(base)) return null;
  const dir = posix.dirname(path) === '.' ? '' : posix.dirname(path);
  const entry: ManifestMetaEntry = { base, dir, isTest: isTestPath(path) };
  if (base === 'Cargo.toml') {
    let section = '';
    let pkgName: string | null = null;
    let libName: string | null = null;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        const close = line.indexOf(']');
        section = close > 0 ? line.slice(1, close).trim() : '';
        continue;
      }
      if ((section === 'lib' || section === 'package') && line.startsWith('name')) {
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const rhs = line.slice(eq + 1).trim();
        const q = rhs[0];
        if (q !== '"' && q !== "'") continue;
        const endQ = rhs.indexOf(q, 1);
        if (endQ <= 1) continue;
        const rawName = rhs.slice(1, endQ).trim();
        if (rawName.length === 0 || rawName.length > 128) continue;
        const norm = rawName.replace(/-/g, '_');
        if (section === 'lib') libName = norm;
        else if (pkgName === null) pkgName = norm;
      }
    }
    const names: string[] = [];
    if (libName) names.push(libName);
    if (pkgName && !names.includes(pkgName)) names.push(pkgName);
    if (names.length > 0) entry.rustCrateNames = names;
    return entry;
  }
  if (base === 'go.mod') {
    const m = /^module\s+(\S+)/m.exec(text);
    if (m?.[1]) entry.goModule = m[1];
    return entry;
  }
  if (base === 'package.json') {
    try {
      const pkg = JSON.parse(text) as Record<string, unknown>;
      if (typeof pkg.name === 'string' && pkg.name.length <= 214) {
        const exp = pkg.exports;
        const dot =
          typeof exp === 'string'
            ? exp
            : exp && typeof exp === 'object'
              ? (exp as Record<string, unknown>)['.']
              : undefined;
        const pick = (v: unknown): string | null => {
          if (typeof v === 'string') return v;
          if (v && typeof v === 'object') {
            for (const k of ['source', 'import', 'types', 'default', 'require']) {
              const x = pick((v as Record<string, unknown>)[k]);
              if (x) return x;
            }
          }
          return null;
        };
        entry.pkgName = pkg.name;
        entry.pkgEntry =
          pick(dot) ??
          (typeof pkg.module === 'string' ? pkg.module : null) ??
          (typeof pkg.main === 'string' ? pkg.main : null) ??
          (typeof pkg.types === 'string' ? pkg.types : null);
      }
    } catch {
      // Not valid JSON: still counts as a manifest folder.
    }
    return entry;
  }
  return entry;
}

interface FileInfo {
  path: string;
  lang: string;
  test: boolean;
  firstDecl: number;
  declCount: number;
  firstSite: number;
  siteCount: number;
  firstRef: number;
  refCount: number;
  imports: FileScan['imports'];
  reexports: FileScan['reexports'];
  defaultExport: string | null;
  /** The package folder the file belongs to (nearest `package.json` or `go.mod`), '' at the root. */
  pkg: string;
  /** Package folders this file's imports reach, with its own; computed on first use. */
  reach?: Set<string>;
}

/** Library method names on common built-in values: a member call by one of these names is not resolved by name alone. */
const LIBRARY_METHODS = new Set(
  (
    'map filter reduce reduceRight forEach find findIndex findLast findLastIndex some every includes indexOf lastIndexOf push pop shift unshift splice slice concat join split replace replaceAll trim trimStart trimEnd startsWith endsWith ' +
    'toLowerCase toUpperCase toString toJSON valueOf get set has delete clear add keys values entries then catch finally resolve reject call apply bind parse stringify assign freeze from of isArray now max min floor ceil round abs ' +
    'sort reverse fill flat flatMap match matchAll test exec padStart padEnd charAt charCodeAt codePointAt at localeCompare write end on once off emit close open read next return throw log error warn info debug ' +
    'append remove insert update digest subarray readFileSync writeFileSync existsSync mkdirSync join resolve normalize render all run prepare iterate'
  ).split(' '),
);

const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

class Columns {
  private data: Int32Array;
  readonly width: number;
  length = 0;
  constructor(width: number, capacity = 1024) {
    this.width = width;
    this.data = new Int32Array(width * capacity);
  }
  push(...values: number[]): number {
    if ((this.length + 1) * this.width > this.data.length) {
      const next = new Int32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data.set(values, this.length * this.width);
    return this.length++;
  }
  get(row: number, col: number): number {
    return this.data[row * this.width + col] as number;
  }
  setAt(row: number, col: number, v: number): void {
    this.data[row * this.width + col] = v;
  }
  trim(): void {
    this.data = this.data.slice(0, this.length * this.width);
  }
  get bytes(): number {
    return this.data.byteLength;
  }
  rawView(): Int32Array {
    return this.data.subarray(0, this.length * this.width);
  }
  loadRaw(data: Int32Array): void {
    if (data.length % this.width !== 0) {
      throw new Error('corrupt column data length');
    }
    this.data = data;
    this.length = data.length / this.width;
  }
}

/** A file as it is stored. JSON keeps nothing of a map, so the names it exports again are a list. */
type StoredFile = Omit<FileInfo, 'reach' | 'reexports'> & {
  reexports: { from: string; names: [string, string][] | null }[];
};

export interface SerializedSymbolIndexMeta {
  readonly schema: 3;
  readonly sourceId: string | null;
  readonly commit: string;
  readonly files: StoredFile[];
  readonly declImpls: string[][];
  readonly manifestMeta: Array<[string, ManifestMetaEntry]>;
  readonly packages: Array<[string, { dir: string; entry: string | null }]>;
  readonly goModules: Array<{ dir: string; module: string }>;
  readonly rustCrates: string[];
  readonly rustCrateNames: Array<[string, string]>;
  readonly externalMembers: Array<[number, number[]]>;
  readonly extraImplFiles: Array<[string, number]>;
  readonly packageDirs: string[];
  readonly manifestDirs: string[];
  readonly stats: IndexStats;
}

export interface SymbolIndexCachePayload {
  readonly meta: SerializedSymbolIndexMeta;
  readonly names: string[];
  readonly declStrings: string[];
  readonly declsData: Int32Array;
  readonly sitesData: Int32Array;
  readonly refsData: Int32Array;
  /** Set true ONLY after cryptographic SHA-256 verification of the cache envelope. */
  readonly trustedHashVerified?: boolean;
}

// Site columns.
const S_FILE = 0;
const S_LINE = 1;
const S_NAME = 2;
const S_QUAL = 3;
const S_RECV = 4;
const S_CALLER = 5;
const S_TARGET = 6;
const S_HOW = 7;
const S_CAND = 8;
// Reference columns.
const R_FILE = 0;
const R_LINE = 1;
// R_NAME = 2 (unused slot marker).
const R_CONTAINER = 3;
const R_MEMBER = 4;

export class SymbolIndex {
  readonly sourceId: string | null;
  readonly commit: string;
  readonly isWorkingTree: boolean;
  readonly workingTreeRevision: number;
  readonly workingTreeFingerprint: string;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly files: FileInfo[] = [];
  readonly decls: Decl[] = [];
  readonly stats: IndexStats;
  private readonly baseIndex: SymbolIndex | null = null;
  private readonly baseNameCount: number = 0;
  private readonly baseSiteCount: number = 0;
  private readonly replacedFileIds: ReadonlySet<number> | null = null;
  private readonly shadowedSiteFileIds: ReadonlySet<number> | null = null;
  private readonly overlayDeclIdsMemo: Map<string, number[]> | null = null;
  private readonly overlayFileSiteRange: Map<number, { first: number; count: number }> | null =
    null;
  private readonly manifestMeta = new Map<string, ManifestMetaEntry>();
  private names: string[] = [];
  private readonly nameIds = new Map<string, number>();
  private readonly fileIds = new Map<string, number>();
  private readonly sites = new Columns(9);
  private readonly refsCols = new Columns(5);
  private readonly declsByName = new Map<string, number[]>();
  private readonly sitesByTarget = new Map<number, number[]>();
  private readonly sitesByCaller = new Map<number, number[]>();
  private readonly openSitesByName = new Map<number, number[]>();
  private readonly possible = new Map<string, Site[]>();
  private possibleCount = 0;
  private readonly refsByName = new Map<number, number[]>();
  private siteMapsBuilt = true;
  private refMapsBuilt = true;
  private nameIdsBuilt = true;
  private declsByNameBuilt = true;
  private readonly packages = new Map<string, { dir: string; entry: string | null }>();
  private readonly goModules: { dir: string; module: string }[] = [];
  private readonly rustCrates: string[] = [];
  private readonly rustCrateNames = new Map<string, string>();
  private readonly externalMembers = new Map<number, number[]>();
  private readonly extraImplFiles = new Map<string, number>();
  private packageDirs: string[] = [];
  /** Folders holding a package manifest of any language (unit 7f), '' for the root. */
  private readonly manifestDirs = new Set<string>();
  // Caches for resolution, so each call costs about constant time (unit 1f, F2).
  private readonly declsByFileName: (Map<string, Decl[]> | undefined)[] = [];
  private readonly exportedMemo = new Map<string, number | null>();
  private readonly exportedFromMemo = new Map<string, number | null>();
  private lastWalkStopped = false;
  private readonly moduleMemo = new Map<string, { file: number } | { dir: string } | null>();
  private readonly inDirMemo = new Map<string, number[]>();
  private readonly uniqueMemo = new Map<string, number[]>();
  private readonly memberMemo = new Map<
    string,
    { target: number | null; how: How; candidates: number }
  >();
  private pySuffixes: Map<string, number[]> | null = null;
  /** The build's deadline, read inside long resolution walks (unit 1j). */
  private deadlineAt = Number.POSITIVE_INFINITY;

  private constructor(
    sourceId: string | null,
    commit: string,
    overlayState?: {
      baseIndex: SymbolIndex;
      revision: number;
      fingerprint: string;
      dirtyPaths: Set<string>;
      replacedFileIds: Set<number>;
      shadowedSiteFileIds: Set<number>;
      isWorkingTree?: boolean;
    },
  ) {
    this.sourceId = sourceId;
    this.commit = commit;
    if (overlayState) {
      this.isWorkingTree = overlayState.isWorkingTree ?? true;
      this.workingTreeRevision = overlayState.revision;
      this.workingTreeFingerprint = overlayState.fingerprint;
      this.dirtyPaths = overlayState.dirtyPaths;
      this.baseIndex = overlayState.baseIndex;
      this.baseNameCount = overlayState.baseIndex.names.length;
      this.baseSiteCount = overlayState.baseIndex.sites.length;
      this.replacedFileIds = overlayState.replacedFileIds;
      this.shadowedSiteFileIds = overlayState.shadowedSiteFileIds;
      this.overlayDeclIdsMemo = new Map();
      this.overlayFileSiteRange = new Map();
    } else {
      this.isWorkingTree = false;
      this.workingTreeRevision = 0;
      this.workingTreeFingerprint = '';
      this.dirtyPaths = new Set();
    }
    this.stats = {
      files: 0,
      skippedFiles: 0,
      truncatedFiles: 0,
      decls: 0,
      calls: 0,
      refs: 0,
      resolved: Object.fromEntries(HOWS.map((h) => [h, 0])) as Record<How, number>,
      ms: 0,
      partial: false,
      approxBytes: 0,
    };
  }

  static build(snapshot: SnapshotLike, options: BuildOptions = {}): SymbolIndex {
    const steps = SymbolIndex.steps(snapshot, options);
    for (let r = steps.next(); ; r = steps.next()) if (r.done) return r.value;
  }

  private ensureSiteMaps(): void {
    if (this.siteMapsBuilt) return;
    this.siteMapsBuilt = true;
    const siteRows = this.sites.length;
    for (let row = 0; row < siteRows; row++) {
      const target = this.sites.get(row, S_TARGET);
      if (target >= 0) push(this.sitesByTarget, target, row);
      else push(this.openSitesByName, this.sites.get(row, S_NAME), row);
      const caller = this.sites.get(row, S_CALLER);
      if (caller >= 0) push(this.sitesByCaller, caller, row);
    }
  }

  private ensureRefMaps(): void {
    if (this.refMapsBuilt) return;
    this.refMapsBuilt = true;
    const refRows = this.refsCols.length;
    for (let row = 0; row < refRows; row++) {
      push(this.refsByName, this.refsCols.get(row, 2), row);
    }
  }

  /**
   * Exports this clean commit-pinned index into a compact columnar cache payload with raw
   * `Int32Array` buffers for declarations, call sites, and references. Returns null for dirty
   * working-tree or overlay indexes.
   */
  toCachePayload(): SymbolIndexCachePayload | null {
    if (this.isWorkingTree || this.baseIndex !== null) return null;
    const files: StoredFile[] = new Array(this.files.length);
    for (let i = 0; i < this.files.length; i++) {
      const f = this.files[i]!;
      files[i] = {
        path: f.path,
        lang: f.lang,
        test: f.test,
        firstDecl: f.firstDecl,
        declCount: f.declCount,
        firstSite: f.firstSite,
        siteCount: f.siteCount,
        firstRef: f.firstRef,
        refCount: f.refCount,
        imports: f.imports,
        reexports: f.reexports.map((r) => ({ from: r.from, names: r.names && [...r.names] })),
        defaultExport: f.defaultExport,
        pkg: f.pkg,
      };
    }

    const declStrings: string[] = [];
    const declStrIds = new Map<string, number>();
    const internDeclStr = (s: string): number => {
      const hit = declStrIds.get(s);
      if (hit !== undefined) return hit;
      const id = declStrings.length;
      declStrings.push(s);
      declStrIds.set(s, id);
      return id;
    };

    const declImpls: string[][] = [];
    const declCount = this.decls.length;
    const declsData = new Int32Array(declCount * 10);
    for (let i = 0; i < declCount; i++) {
      const d = this.decls[i]!;
      const off = i * 10;
      declsData[off] = d.file;
      declsData[off + 1] = internDeclStr(d.name);
      declsData[off + 2] = d.qualified === d.name ? -1 : internDeclStr(d.qualified);
      declsData[off + 3] = internDeclStr(d.kind);
      declsData[off + 4] = d.line;
      declsData[off + 5] = d.endLine;
      declsData[off + 6] = d.container ?? -1;
      declsData[off + 7] =
        (d.local ? 1 : 0) | (d.callable ? 2 : 0) | (d.member ? 4 : 0) | (d.exported ? 8 : 0);
      declsData[off + 8] = d.base === null ? -1 : internDeclStr(d.base);
      if (d.impls.length > 0) {
        declsData[off + 9] = declImpls.length;
        declImpls.push(d.impls);
      } else {
        declsData[off + 9] = -1;
      }
    }

    return {
      meta: {
        schema: 3,
        sourceId: this.sourceId,
        commit: this.commit,
        files,
        declImpls,
        manifestMeta: [...this.manifestMeta.entries()],
        packages: [...this.packages.entries()],
        goModules: this.goModules,
        rustCrates: this.rustCrates,
        rustCrateNames: [...this.rustCrateNames.entries()],
        externalMembers: [...this.externalMembers.entries()],
        extraImplFiles: [...this.extraImplFiles.entries()],
        packageDirs: this.packageDirs,
        manifestDirs: [...this.manifestDirs],
        stats: this.stats,
      },
      names: this.names,
      declStrings,
      declsData,
      sitesData: this.sites.rawView(),
      refsData: this.refsCols.rawView(),
    };
  }

  /**
   * Hydrates a `SymbolIndex` from a verified columnar cache payload. Validates all numeric bounds
   * fail-closed and populates `sites` / `refs` lookup maps lazily on first access.
   */
  static fromCachePayload(payload: SymbolIndexCachePayload): SymbolIndex | null {
    const meta = payload?.meta;
    if (!meta || meta.schema !== 3 || typeof meta.commit !== 'string') return null;
    if (
      !Array.isArray(meta.files) ||
      !Array.isArray(meta.declImpls) ||
      !Array.isArray(payload.names) ||
      !Array.isArray(payload.declStrings)
    ) {
      return null;
    }
    if (
      !(payload.declsData instanceof Int32Array) ||
      !(payload.sitesData instanceof Int32Array) ||
      !(payload.refsData instanceof Int32Array) ||
      payload.declsData.length % 10 !== 0 ||
      payload.sitesData.length % 9 !== 0 ||
      payload.refsData.length % 5 !== 0
    ) {
      return null;
    }

    const ix = new SymbolIndex(meta.sourceId ?? null, meta.commit);
    const fileCount = meta.files.length;
    const declCount = payload.declsData.length / 10;
    const declStrCount = payload.declStrings.length;
    const implCount = meta.declImpls.length;
    const nameCount = payload.names.length;

    for (let i = 0; i < fileCount; i++) {
      const f = meta.files[i];
      if (!f || typeof f.path !== 'string' || !Array.isArray(f.reexports)) return null;
      ix.files.push({
        ...f,
        reexports: f.reexports.map((r) => ({ from: r.from, names: r.names && new Map(r.names) })),
      });
      ix.fileIds.set(f.path, i);
    }

    const emptyImpls: string[] = [];
    const dd = payload.declsData;
    const ds = payload.declStrings;
    const decls = ix.decls;
    decls.length = declCount;
    const trusted = payload.trustedHashVerified === true;
    for (let i = 0; i < declCount; i++) {
      const off = i * 10;
      const file = dd[off]!;
      const nameIdx = dd[off + 1]!;
      const qualIdx = dd[off + 2]!;
      const kindIdx = dd[off + 3]!;
      const line = dd[off + 4]!;
      const endLine = dd[off + 5]!;
      const container = dd[off + 6]!;
      const flags = dd[off + 7]!;
      const baseIdx = dd[off + 8]!;
      const implsIdx = dd[off + 9]!;
      if (
        !trusted &&
        (file < 0 ||
          file >= fileCount ||
          nameIdx < 0 ||
          nameIdx >= declStrCount ||
          qualIdx < -1 ||
          qualIdx >= declStrCount ||
          kindIdx < 0 ||
          kindIdx >= declStrCount ||
          container < -1 ||
          container >= declCount ||
          baseIdx < -1 ||
          baseIdx >= declStrCount ||
          implsIdx < -1 ||
          implsIdx >= implCount)
      ) {
        return null;
      }
      const name = ds[nameIdx]!;
      const qualified = qualIdx < 0 ? name : ds[qualIdx]!;
      decls[i] = {
        id: i,
        file,
        name,
        qualified,
        kind: ds[kindIdx]!,
        line,
        endLine,
        container: container < 0 ? null : container,
        local: (flags & 1) !== 0,
        callable: (flags & 2) !== 0,
        member: (flags & 4) !== 0,
        exported: (flags & 8) !== 0,
        base: baseIdx < 0 ? null : ds[baseIdx]!,
        impls: implsIdx < 0 ? emptyImpls : meta.declImpls[implsIdx]!,
      };
    }

    if (trusted) {
      ix.names = payload.names;
    } else {
      for (let i = 0; i < nameCount; i++) {
        const n = payload.names[i];
        if (typeof n !== 'string') return null;
        ix.names.push(n);
      }
    }
    ix.nameIdsBuilt = false;
    ix.declsByNameBuilt = false;

    ix.sites.loadRaw(payload.sitesData);
    ix.refsCols.loadRaw(payload.refsData);

    // Fast integer bounds validation for untrusted/direct payloads; hash-verified SLIX skips redundant scans.
    if (!trusted) {
      const sd = payload.sitesData;
      const sLen = sd.length;
      const qualLen = QUALS.length;
      const howLen = HOWS.length;
      for (let off = 0; off < sLen; off += 9) {
        const fId = sd[off]!;
        const nameId = sd[off + 2]!;
        const qual = sd[off + 3]!;
        const recvId = sd[off + 4]!;
        const caller = sd[off + 5]!;
        const target = sd[off + 6]!;
        const how = sd[off + 7]!;
        if (
          fId < 0 ||
          fId >= fileCount ||
          nameId < 0 ||
          nameId >= nameCount ||
          qual < 0 ||
          qual >= qualLen ||
          recvId < -1 ||
          recvId >= nameCount ||
          caller < -1 ||
          caller >= declCount ||
          target < -1 ||
          target >= declCount ||
          how < 0 ||
          how >= howLen
        ) {
          return null;
        }
      }

      const rd = payload.refsData;
      const rLen = rd.length;
      for (let off = 0; off < rLen; off += 5) {
        const fId = rd[off]!;
        const nameId = rd[off + 2]!;
        const container = rd[off + 3]!;
        if (
          fId < 0 ||
          fId >= fileCount ||
          nameId < 0 ||
          nameId >= nameCount ||
          container < -1 ||
          container >= declCount
        ) {
          return null;
        }
      }
    }

    ix.siteMapsBuilt = false;
    ix.refMapsBuilt = false;

    if (Array.isArray(meta.manifestMeta)) {
      for (const [k, v] of meta.manifestMeta) ix.manifestMeta.set(k, v);
    }
    if (Array.isArray(meta.packages)) {
      for (const [k, v] of meta.packages) ix.packages.set(k, v);
    }
    if (Array.isArray(meta.goModules)) {
      for (const g of meta.goModules) ix.goModules.push(g);
    }
    if (Array.isArray(meta.rustCrates)) {
      for (const rc of meta.rustCrates) ix.rustCrates.push(rc);
    }
    if (Array.isArray(meta.rustCrateNames)) {
      for (const [k, v] of meta.rustCrateNames) ix.rustCrateNames.set(k, v);
    }
    if (Array.isArray(meta.externalMembers)) {
      for (const [k, v] of meta.externalMembers) ix.externalMembers.set(k, v);
    }
    if (Array.isArray(meta.extraImplFiles)) {
      for (const [k, v] of meta.extraImplFiles) ix.extraImplFiles.set(k, v);
    }
    if (Array.isArray(meta.packageDirs)) {
      ix.packageDirs = [...meta.packageDirs];
    }
    if (Array.isArray(meta.manifestDirs)) {
      for (const d of meta.manifestDirs) ix.manifestDirs.add(d);
    }
    if (meta.stats) {
      Object.assign(ix.stats, meta.stats);
    }
    ix.deadlineAt = Number.POSITIVE_INFINITY;
    return ix;
  }

  /**
   * The same build, giving the event loop a turn about every `sliceMs` (default 20 ms), so a large
   * source does not hold the service while it is indexed (unit 1f, F3).
   */
  static async buildAsync(
    snapshot: SnapshotLike,
    options: BuildOptions = {},
    sliceMs = 20,
  ): Promise<SymbolIndex> {
    const steps = SymbolIndex.steps(snapshot, options);
    let since = performance.now();
    for (let r = steps.next(); ; r = steps.next()) {
      if (r.done) return r.value;
      if (performance.now() - since >= sliceMs) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        since = performance.now();
      }
    }
  }

  /** The build as steps: it yields after each file and every few hundred calls, and stops at its deadline and its byte ceiling. */
  private static *steps(
    snapshot: SnapshotLike,
    options: BuildOptions,
  ): Generator<void, SymbolIndex, void> {
    const t0 = performance.now();
    const ix = new SymbolIndex(options.sourceId ?? null, snapshot.commit);
    const deadline = t0 + (options.deadlineMs ?? 30_000);
    const maxFiles = options.maxFiles ?? 50_000;
    const maxBytes = options.maxFileBytes ?? 1_000_000;
    const ceiling = options.maxBytes ?? 256 * 1024 * 1024;
    const late = (): boolean => performance.now() > deadline;
    ix.deadlineAt = deadline;
    ix.readPackages(snapshot);
    ix.packageDirs = [
      ...new Set([
        ...[...ix.packages.values()].map((p) => p.dir),
        ...ix.goModules.map((g) => g.dir),
      ]),
    ].filter((d) => d !== '');
    const scans: FileScan[] = [];
    // What the scans kept so far will cost once indexed, by the calibrated rates.
    let projected = 0;
    for (const entry of snapshot.manifest.files) {
      if (langOf(entry.path) === null) continue;
      if (scans.length >= maxFiles || late()) {
        ix.stats.partial = true;
        if (scans.length < maxFiles) ix.stats.outOfTime = true;
        ix.stats.skippedFiles++;
        continue;
      }
      if ((entry.size ?? 0) > maxBytes) {
        ix.stats.skippedFiles++;
        continue;
      }
      const file = snapshot.read(entry.path);
      if (!file) {
        ix.stats.skippedFiles++;
        continue;
      }
      const scan = scanFile(entry.path, file.text, options.maxTokensPerFile);
      yield;
      if (!scan) continue;
      // Kept name text counts too: two bytes a character, one copy when the qualified name is the name (unit 1h).
      let nameBytes = 0;
      for (const d of scan.decls)
        nameBytes += 2 * (d.name.length + (d.qualified === d.name ? 0 : d.qualified.length));
      const cost =
        scan.decls.length * BYTES_PER_DECL +
        nameBytes +
        scan.calls.length * BYTES_PER_SITE +
        scan.refs.length * BYTES_PER_REF;
      if (projected + cost > ceiling) {
        // Past the byte ceiling: this file and the rest are left out.
        ix.stats.partial = true;
        ix.stats.skippedFiles++;
        continue;
      }
      projected += cost;
      if (scan.truncated) ix.stats.truncatedFiles++;
      scans.push(scan);
    }
    // Pass 1: files and declarations, with ids global to the index.
    for (const scan of scans) {
      const fileId = ix.files.length;
      const base = ix.decls.length;
      ix.fileIds.set(scan.path, fileId);
      // Every string kept from the scan is copied out of the file text (unit 1g).
      const imports = scan.imports.map((m) => ({
        ...m,
        local: own(m.local),
        imported: own(m.imported),
        from: own(m.from),
      }));
      const reexports = scan.reexports.map((r) => ({
        from: own(r.from),
        names: r.names ? new Map([...r.names].map(([k, v]) => [own(k), own(v)])) : null,
      }));
      ix.files.push({
        path: scan.path,
        lang: scan.lang,
        test: isTestPath(scan.path),
        firstDecl: base,
        declCount: scan.decls.length,
        firstSite: 0,
        siteCount: 0,
        firstRef: 0,
        refCount: 0,
        imports,
        reexports,
        defaultExport: scan.defaultExport ? own(scan.defaultExport) : null,
        pkg: ix.pkgOf(scan.path),
      });
      for (const d of scan.decls) {
        const name = own(d.name);
        const decl: Decl = {
          id: base + d.id,
          file: fileId,
          name,
          qualified: d.qualified === d.name ? name : own(d.qualified),
          kind: d.kind,
          line: d.line,
          endLine: d.endLine,
          container: d.container === null ? null : base + d.container,
          local: d.local,
          callable: d.callable,
          member: d.member,
          exported: d.exported,
          base: d.base ? own(d.base) : null,
          impls: (d.impls ?? []).map(own),
        };
        ix.decls.push(decl);
        const list = ix.declsByName.get(decl.name);
        if (list) list.push(decl.id);
        else ix.declsByName.set(decl.name, [decl.id]);
      }
    }
    // Pass 1.5: link cross-file Rust impls, Go receiver methods, and Go structural interfaces.
    ix.linkNonTsTypes();
    yield;
    // Pass 2: sites and references, resolved until the deadline; past it, sites are kept unresolved.
    let work = 0;
    let resolving = !late();
    // The time can also end while the last file is read.
    if (!resolving) {
      ix.stats.partial = true;
      ix.stats.outOfTime = true;
    }
    for (const [fileId, scan] of scans.entries()) {
      const f = ix.files[fileId] as FileInfo;
      const base = f.firstDecl;
      f.firstSite = ix.sites.length;
      for (const c of scan.calls) {
        if (++work % DEADLINE_EVERY === 0) {
          if (resolving && late()) {
            resolving = false;
            ix.stats.partial = true;
            ix.stats.outOfTime = true;
          }
          yield;
        }
        const caller = c.container === null ? null : base + c.container;
        const r = resolving
          ? ix.resolve(fileId, c, caller)
          : { target: null, how: 'none' as How, candidates: 0 };
        const row = ix.sites.push(
          fileId,
          c.line,
          ix.intern(c.name),
          QUALS.indexOf(c.qual),
          c.receiver === null ? -1 : ix.intern(c.receiver),
          caller ?? -1,
          r.target ?? -1,
          HOWS.indexOf(r.how),
          r.candidates,
        );
        ix.stats.resolved[r.how]++;
        if (r.target !== null) push(ix.sitesByTarget, r.target, row);
        else push(ix.openSitesByName, ix.intern(c.name), row);
        if (caller !== null) push(ix.sitesByCaller, caller, row);
      }
      f.siteCount = ix.sites.length - f.firstSite;
      f.firstRef = ix.refsCols.length;
      for (const r of scan.refs) {
        if (++work % DEADLINE_EVERY === 0) yield;
        // Only names some file declares: the rest (locals, library names) are not needed for queries.
        if (!ix.declsByName.has(r.name)) continue;
        const row = ix.refsCols.push(
          fileId,
          r.line,
          ix.intern(r.name),
          r.container === null ? -1 : base + r.container,
          r.member ? 1 : 0,
        );
        push(ix.refsByName, ix.intern(r.name), row);
      }
      f.refCount = ix.refsCols.length - f.firstRef;
    }
    if (resolving && late()) {
      ix.stats.partial = true;
      ix.stats.outOfTime = true;
    }
    // Queries after the build are not bound by the build's deadline.
    ix.deadlineAt = Number.POSITIVE_INFINITY;
    // The resolution caches are for the build; queries refill what they need.
    ix.exportedMemo.clear();
    ix.moduleMemo.clear();
    ix.inDirMemo.clear();
    ix.uniqueMemo.clear();
    ix.memberMemo.clear();
    ix.pySuffixes = null;
    ix.declsByFileName.length = 0;
    ix.sites.trim();
    ix.refsCols.trim();
    ix.stats.files = ix.files.length;
    ix.stats.decls = ix.decls.length;
    ix.stats.calls = ix.sites.length;
    ix.stats.refs = ix.refsCols.length;
    ix.stats.ms = Math.round(performance.now() - t0);
    let declNameBytes = 0;
    for (const d of ix.decls)
      declNameBytes += 2 * (d.name.length + (d.qualified === d.name ? 0 : d.qualified.length));
    ix.stats.approxBytes =
      ix.decls.length * BYTES_PER_DECL +
      declNameBytes +
      ix.sites.length * BYTES_PER_SITE +
      ix.refsCols.length * BYTES_PER_REF +
      ix.names.reduce((a, n) => a + 2 * n.length + 60, 0);
    return ix;
  }

  /** Read-only view of Pass 1.5 cross-file non-TS links for incremental ViewStore persistence. */
  nonTsLinks(): {
    externalMembers: ReadonlyMap<number, readonly number[]>;
    extraImplFiles: ReadonlyMap<string, number>;
  } {
    return { externalMembers: this.externalMembers, extraImplFiles: this.extraImplFiles };
  }

  /**
   * The folder of the nearest package manifest above a path (`package.json`, `pyproject.toml`,
   * `setup.py`, `go.mod`, `Cargo.toml`): '' for one at the root, null when no manifest stands
   * above the path (unit 7f, auditor-verdict-engine-7.md F1). Unlike the resolver's package
   * folders, a manifest counts whatever it holds.
   */
  manifestOf(path: string): string | null {
    let d = posix.dirname(path);
    for (let steps = 0; steps < 256 && d !== '.' && d !== '/' && d !== ''; steps++) {
      if (this.manifestDirs.has(d)) return d;
      d = posix.dirname(d);
    }
    return this.manifestDirs.has('') ? '' : null;
  }

  private pkgOf(path: string): string {
    let best = '';
    for (const d of this.packageDirs)
      if (d.length > best.length && path.startsWith(`${d}/`)) best = d;
    return best;
  }

  /** Package folders a file can reach: its own and those its imports resolve into. */
  private reachOf(file: number): Set<string> {
    const f = this.files[file] as FileInfo;
    if (f.reach) return f.reach;
    const reach = new Set<string>([f.pkg]);
    for (const m of f.imports) {
      const r = this.resolveModule(f.path, m.from, f.lang);
      if (!r) continue;
      reach.add('file' in r ? (this.files[r.file] as FileInfo).pkg : this.pkgOf(`${r.dir}/x`));
    }
    f.reach = reach;
    return reach;
  }

  private ensureNameIds(): void {
    if (this.nameIdsBuilt) return;
    this.nameIdsBuilt = true;
    const base = this.baseNameCount;
    for (let i = 0; i < this.names.length; i++) {
      this.nameIds.set(this.names[i]!, base + i);
    }
  }

  private ensureDeclsByName(): void {
    if (this.declsByNameBuilt) return;
    this.declsByNameBuilt = true;
    for (let i = 0; i < this.decls.length; i++) {
      const name = this.decls[i]!.name;
      const list = this.declsByName.get(name);
      if (list) list.push(i);
      else this.declsByName.set(name, [i]);
    }
  }

  private intern(name: string): number {
    if (this.baseIndex) {
      this.baseIndex.ensureNameIds();
      const baseId = this.baseIndex.nameIds.get(name);
      if (baseId !== undefined) return baseId;
    }
    this.ensureNameIds();
    let id = this.nameIds.get(name);
    if (id === undefined) {
      const kept = own(name);
      id = this.baseNameCount + this.names.length;
      this.names.push(kept);
      this.nameIds.set(kept, id);
    }
    return id;
  }

  private lookupNameId(name: string): number | undefined {
    if (this.baseIndex) {
      this.baseIndex.ensureNameIds();
      const baseId = this.baseIndex.nameIds.get(name);
      if (baseId !== undefined) return baseId;
    }
    this.ensureNameIds();
    return this.nameIds.get(name);
  }

  private nameStr(id: number): string {
    if (this.baseIndex && id < this.baseNameCount) {
      return this.baseIndex.names[id] as string;
    }
    return this.names[id - this.baseNameCount] as string;
  }

  private isReplacedFile(fileId: number): boolean {
    return this.replacedFileIds !== null && this.replacedFileIds.has(fileId);
  }

  /** `decls` still holds what the commit declares in a file that was edited or deleted since. */
  isOutdated(d: Decl): boolean {
    return this.isReplacedFile(d.file);
  }

  /** `files` without what the commit has of a file that was edited or deleted since. */
  get filesNow(): readonly FileInfo[] {
    return this.replacedFileIds === null
      ? this.files
      : this.files.filter((_, id) => !this.isReplacedFile(id));
  }

  private isSiteShadowed(fileId: number): boolean {
    return this.shadowedSiteFileIds !== null && this.shadowedSiteFileIds.has(fileId);
  }

  private declIdsNamed(name: string): number[] {
    if (!this.baseIndex) {
      this.ensureDeclsByName();
      return this.declsByName.get(name) ?? [];
    }
    const memo = this.overlayDeclIdsMemo!;
    const hit = memo.get(name);
    if (hit) return hit;
    this.baseIndex.ensureDeclsByName();
    this.ensureDeclsByName();
    const baseIds = this.baseIndex.declsByName.get(name);
    const ovIds = this.declsByName.get(name);
    const out: number[] = [];
    if (baseIds) {
      for (const id of baseIds) {
        const d = this.decls[id] as Decl;
        if (!this.replacedFileIds!.has(d.file)) out.push(id);
      }
    }
    if (ovIds) {
      for (const id of ovIds) out.push(id);
    }
    memo.set(name, out);
    return out;
  }

  private hasDeclName(name: string): boolean {
    if (!this.baseIndex) {
      this.ensureDeclsByName();
      return this.declsByName.has(name);
    }
    return this.declIdsNamed(name).length > 0;
  }

  private rebuildManifestTables(): void {
    this.manifestDirs.clear();
    this.packages.clear();
    this.goModules.length = 0;
    this.rustCrates.length = 0;
    this.rustCrateNames.clear();
    for (const entry of this.manifestMeta.values()) {
      if (!entry.isTest) {
        this.manifestDirs.add(entry.dir);
        if (entry.base === 'Cargo.toml') this.rustCrates.push(entry.dir);
      }
      if (entry.base === 'Cargo.toml' && entry.rustCrateNames) {
        for (const cn of entry.rustCrateNames) {
          if (!this.rustCrateNames.has(cn)) this.rustCrateNames.set(cn, entry.dir);
        }
      } else if (entry.base === 'go.mod' && entry.goModule) {
        this.goModules.push({ dir: entry.dir, module: entry.goModule });
      } else if (entry.base === 'package.json' && entry.pkgName) {
        this.packages.set(entry.pkgName, { dir: entry.dir, entry: entry.pkgEntry ?? null });
      }
    }
    this.rustCrates.sort((a, b) => b.length - a.length);
    this.packageDirs = [
      ...new Set([
        ...[...this.packages.values()].map((p) => p.dir),
        ...this.goModules.map((g) => g.dir),
      ]),
    ].filter((d) => d !== '');
  }

  private readPackages(snapshot: SnapshotLike): void {
    for (const entry of snapshot.manifest.files) {
      const base = entry.path.split('/').pop();
      if (base === undefined || !MANIFESTS.has(base)) continue;
      if (base !== 'package.json' && base !== 'go.mod' && base !== 'Cargo.toml') {
        const dir = posix.dirname(entry.path) === '.' ? '' : posix.dirname(entry.path);
        this.manifestMeta.set(entry.path, { base, dir, isTest: isTestPath(entry.path) });
        continue;
      }
      if ((entry.size ?? 0) > 200_000) {
        const dir = posix.dirname(entry.path) === '.' ? '' : posix.dirname(entry.path);
        this.manifestMeta.set(entry.path, { base, dir, isTest: isTestPath(entry.path) });
        continue;
      }
      const file = snapshot.read(entry.path);
      if (!file) continue;
      const meta = parseManifestMeta(entry.path, file.text);
      if (meta) this.manifestMeta.set(entry.path, meta);
    }
    this.rebuildManifestTables();
  }

  /** Link cross-file Rust `impl` blocks, cross-file Go receiver methods, and Go structural interfaces. */
  private linkNonTsTypes(): void {
    // 1. Rust cross-file `impl` blocks: attach traits and external methods onto the target type.
    for (const d of this.decls) {
      if (d.kind !== 'impl') continue;
      const f = this.files[d.file] as FileInfo;
      if (f.lang !== 'rust') continue;
      const resolved = this.resolveName(d.file, d.name, d.container, false, true);
      if (resolved.target === null || resolved.target === d.id) continue;
      const target = this.decls[resolved.target] as Decl;
      if (target.kind !== 'class' && target.kind !== 'type') continue;
      for (const traitName of d.impls) {
        if (!target.impls.includes(traitName) && target.impls.length < 256)
          target.impls.push(traitName);
        if (!this.extraImplFiles.has(`${target.id}\0${traitName}`))
          this.extraImplFiles.set(`${target.id}\0${traitName}`, d.file);
      }
      for (let k = f.firstDecl; k < f.firstDecl + f.declCount; k++) {
        const m = this.decls[k] as Decl;
        if (m.container === d.id && m.member) push(this.externalMembers, target.id, m.id);
      }
    }
    // 2. Go cross-file receiver methods: connect `func (r *T) M()` to `type T struct` in the same package folder.
    let hasGoInterfaces = false;
    const ownersOf = new Map<string, number[]>();
    for (const d of this.decls) {
      const f = this.files[d.file] as FileInfo;
      if (f.lang !== 'go') continue;
      if (d.kind === 'interface' && d.container === null) hasGoInterfaces = true;
      if (!d.member || !d.callable || d.container !== null) continue;
      const dot = d.qualified.indexOf('.');
      if (dot <= 0) continue;
      const ownerName = d.qualified.slice(0, dot);
      const dir = posix.dirname(f.path);
      this.ensureDeclsByName();
      const key = `${dir}\0${ownerName}`;
      let owners = ownersOf.get(key);
      if (!owners) {
        owners = (this.declsByName.get(ownerName) ?? []).filter((id) => {
          const od = this.decls[id] as Decl;
          const of = this.files[od.file] as FileInfo;
          return (
            od.container === null &&
            (od.kind === 'class' || od.kind === 'type') &&
            of.lang === 'go' &&
            posix.dirname(of.path) === dir
          );
        });
        ownersOf.set(key, owners);
      }
      if (owners.length === 1) {
        const ownerId = owners[0] as number;
        d.container = ownerId;
        if ((this.decls[ownerId] as Decl).file !== d.file)
          push(this.externalMembers, ownerId, d.id);
      }
    }
    if (hasGoInterfaces) this.linkGoInterfaces(null, (id) => this.decls[id] as Decl);
  }

  /**
   * Go structural interface satisfaction: attach Go interface names to structs implementing every required
   * method (including methods promoted from embedded structs). `outdated` files count no more, and `mutable`
   * gives the declaration that may be changed.
   */
  private linkGoInterfaces(
    outdated: ReadonlySet<number> | null,
    mutable: (id: number) => Decl,
  ): void {
    const ifaceMethods = new Map<number, string[]>();
    const directStructMethods = new Map<number, Set<string>>();
    const goStructs: number[] = [];
    const initialEmbeds = new Map<number, string[]>();
    for (const d of this.decls) {
      if (outdated?.has(d.file)) continue;
      const f = this.files[d.file] as FileInfo;
      if (f.lang !== 'go' || f.test) continue;
      if (d.kind === 'class' && d.container === null) {
        goStructs.push(d.id);
        const embeds: string[] = [];
        if (d.base) embeds.push(d.base);
        for (const imp of d.impls) embeds.push(imp);
        if (embeds.length > 0) initialEmbeds.set(d.id, embeds);
        continue;
      }
      if (!d.member || !d.callable || d.container === null) continue;
      const owner = this.decls[d.container] as Decl;
      if (outdated?.has(owner.file)) continue;
      if (owner.kind === 'interface') {
        let list = ifaceMethods.get(owner.id);
        if (!list) {
          list = [];
          ifaceMethods.set(owner.id, list);
        }
        if (list.length < 32 && !list.includes(d.name)) list.push(d.name);
      } else if (owner.kind === 'class') {
        let set = directStructMethods.get(owner.id);
        if (!set) {
          set = new Set();
          directStructMethods.set(owner.id, set);
        }
        set.add(d.name);
      }
    }
    const structMethods = new Map<number, Set<string>>();
    const resolveGoStructMethods = (
      sId: number,
      visiting: Set<number>,
      depth: number,
    ): Set<string> => {
      if (depth === 0) {
        const hit = structMethods.get(sId);
        if (hit) return hit;
      }
      const set = new Set<string>(directStructMethods.get(sId) ?? []);
      if (depth < 4 && !visiting.has(sId)) {
        visiting.add(sId);
        const sd = this.decls[sId] as Decl;
        for (const emb of initialEmbeds.get(sId) ?? []) {
          const target = this.resolveTypeExpr(sd.file, emb, sd.container, 0);
          if (target !== null && target !== sId) {
            const td = this.decls[target] as Decl;
            const tf = this.files[td.file] as FileInfo;
            if (td.kind === 'class' && tf.lang === 'go' && !tf.test && !outdated?.has(td.file)) {
              for (const m of resolveGoStructMethods(target, visiting, depth + 1)) set.add(m);
            }
          }
        }
        visiting.delete(sId);
      }
      if (depth === 0) structMethods.set(sId, set);
      return set;
    };
    const methodToStructs = new Map<string, number[]>();
    for (const sId of goStructs) {
      const methods = resolveGoStructMethods(sId, new Set(), 0);
      for (const m of methods) {
        const list = methodToStructs.get(m);
        if (list) list.push(sId);
        else methodToStructs.set(m, [sId]);
      }
    }
    for (const [ifaceId, req] of ifaceMethods) {
      if (req.length === 0) continue;
      const iface = this.decls[ifaceId] as Decl;
      const candidates = methodToStructs.get(req[0] as string) ?? [];
      const limit = Math.min(candidates.length, 256);
      for (let i = 0; i < limit; i++) {
        const sId = candidates[i] as number;
        const have = structMethods.get(sId);
        if (!have || !req.every((m) => have.has(m))) continue;
        const sd = mutable(sId);
        if (!sd.impls.includes(iface.name) && sd.impls.length < 256) sd.impls.push(iface.name);
        if (!this.extraImplFiles.has(`${sd.id}\0${iface.name}`))
          this.extraImplFiles.set(`${sd.id}\0${iface.name}`, iface.file);
      }
    }
  }

  /** The file a module specifier names, from `fromPath`; or a package folder; or null (external). */
  private resolveModule(
    fromPath: string,
    spec: string,
    lang: string,
  ): { file: number } | { dir: string } | null {
    // Rust and relative specifiers depend on the importing file/folder; others only on the language.
    const scope = lang === 'rust' ? fromPath : spec.startsWith('.') ? posix.dirname(fromPath) : '';
    const key = `${lang}\0${scope}\0${spec}`;
    if (this.moduleMemo.has(key)) return this.moduleMemo.get(key) ?? null;
    const r = this.resolveModuleUncached(fromPath, spec, lang);
    this.moduleMemo.set(key, r);
    return r;
  }

  private resolveModuleUncached(
    fromPath: string,
    spec: string,
    lang: string,
  ): { file: number } | { dir: string } | null {
    if (lang === 'py') return this.resolvePython(fromPath, spec);
    if (lang === 'rust') {
      const direct = this.resolveRust(fromPath, spec);
      if (direct) return direct;
      return this.resolveRustReexportedSubmod(fromPath, spec);
    }
    if (lang === 'go') {
      for (const g of this.goModules) {
        if (spec === g.module || spec.startsWith(`${g.module}/`))
          return { dir: posix.join(g.dir, spec.slice(g.module.length + 1)) };
      }
      return null;
    }
    if (spec.startsWith('.')) {
      const joined = posix.normalize(posix.join(posix.dirname(fromPath), spec));
      return this.fileFor(joined);
    }
    // Workspace package, optionally with a subpath.
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] as string);
    const pkg = this.packages.get(name);
    if (!pkg) return null;
    const sub = parts.slice(spec.startsWith('@') ? 2 : 1).join('/');
    if (sub)
      return (
        this.fileFor(posix.join(pkg.dir, sub)) ??
        this.fileFor(posix.join(pkg.dir, 'src', sub)) ?? { dir: pkg.dir }
      );
    return this.entryFile(pkg);
  }

  private resolveRust(fromPath: string, spec: string): { file: number } | null {
    let crateDir = '';
    for (const d of this.rustCrates) {
      if (d === '' || fromPath.startsWith(`${d}/`)) {
        crateDir = d;
        break;
      }
    }
    const joinDir = (base: string, rel: string): string =>
      !base ? rel : !rel ? base : `${base}/${rel}`;
    const srcCandidate = joinDir(crateDir, 'src');
    const hasSrc =
      this.fileIds.has(joinDir(srcCandidate, 'lib.rs')) ||
      this.fileIds.has(joinDir(srcCandidate, 'main.rs')) ||
      fromPath.startsWith(`${srcCandidate}/`);
    const srcRoot = hasSrc ? srcCandidate : crateDir;
    const crateRootFile = (): { file: number } | null => {
      for (const name of ['lib.rs', 'main.rs']) {
        const id = this.fileIds.get(joinDir(srcRoot, name));
        if (id !== undefined) return { file: id };
      }
      return null;
    };
    const modFile = (baseDir: string, segs: string[]): { file: number } | null => {
      if (segs.length === 0) return null;
      const rel = segs.join('/');
      for (const cand of [joinDir(baseDir, `${rel}.rs`), joinDir(baseDir, `${rel}/mod.rs`)]) {
        const id = this.fileIds.get(cand);
        if (id !== undefined) return { file: id };
      }
      return null;
    };
    const subModDir = (p: string): string => {
      const base = p.split('/').pop() ?? '';
      if (base === 'lib.rs' || base === 'main.rs' || base === 'mod.rs') {
        const d = posix.dirname(p);
        return d === '.' ? '' : d;
      }
      return p.endsWith('.rs') ? p.slice(0, -3) : posix.dirname(p);
    };
    const parentModFile = (p: string): string | null => {
      const base = p.split('/').pop() ?? '';
      const dir = posix.dirname(p) === '.' ? '' : posix.dirname(p);
      if (dir === srcRoot && (base === 'lib.rs' || base === 'main.rs')) return null;
      if (base === 'mod.rs') {
        const up = posix.dirname(dir) === '.' ? '' : posix.dirname(dir);
        if (dir === '' || dir === srcRoot) return null;
        if (up === srcRoot) {
          for (const rootName of ['lib.rs', 'main.rs']) {
            const c = joinDir(srcRoot, rootName);
            if (this.fileIds.has(c)) return c;
          }
        }
        const upMod = joinDir(up, 'mod.rs');
        if (this.fileIds.has(upMod)) return upMod;
        if (up) {
          const upFile = `${up}.rs`;
          if (this.fileIds.has(upFile)) return upFile;
        }
        return null;
      }
      // `foo.rs` in `dir`: parent is `dir/mod.rs`, `dir.rs`, or crate root if `dir === srcRoot`.
      if (dir === srcRoot) {
        for (const rootName of ['lib.rs', 'main.rs']) {
          const c = joinDir(srcRoot, rootName);
          if (this.fileIds.has(c)) return c;
        }
      }
      const dm = joinDir(dir, 'mod.rs');
      if (this.fileIds.has(dm)) return dm;
      if (dir && this.fileIds.has(`${dir}.rs`)) return `${dir}.rs`;
      return null;
    };

    const segs = spec.split('::').filter(Boolean);
    if (segs.length === 0) return null;
    if (segs[0] === 'crate') {
      if (segs.length === 1) return crateRootFile();
      return modFile(srcRoot, segs.slice(1));
    }
    if (segs[0] === 'self') {
      if (segs.length === 1) {
        const id = this.fileIds.get(fromPath);
        return id === undefined ? null : { file: id };
      }
      return (
        modFile(subModDir(fromPath), segs.slice(1)) ??
        modFile(posix.dirname(fromPath) === '.' ? '' : posix.dirname(fromPath), segs.slice(1))
      );
    }
    if (segs[0] === 'super') {
      let cur: string | null = fromPath;
      let idx = 0;
      while (idx < segs.length && segs[idx] === 'super' && cur !== null) {
        cur = parentModFile(cur);
        idx++;
      }
      if (cur === null) return null;
      if (idx === segs.length) {
        const id = this.fileIds.get(cur);
        return id === undefined ? null : { file: id };
      }
      return modFile(subModDir(cur), segs.slice(idx));
    }
    // Named crate in this workspace (e.g. `overlay_lib::run()` from Cargo.toml `[lib] name`).
    const namedCrateDir = this.rustCrateNames.get(segs[0] as string);
    if (namedCrateDir !== undefined) {
      const otherSrc = joinDir(namedCrateDir, 'src');
      const otherHasSrc =
        this.fileIds.has(joinDir(otherSrc, 'lib.rs')) ||
        this.fileIds.has(joinDir(otherSrc, 'main.rs'));
      const otherRoot = otherHasSrc ? otherSrc : namedCrateDir;
      if (segs.length === 1) {
        for (const rootName of ['lib.rs', 'main.rs']) {
          const id = this.fileIds.get(joinDir(otherRoot, rootName));
          if (id !== undefined) return { file: id };
        }
        return null;
      }
      return modFile(otherRoot, segs.slice(1));
    }
    // Bare crate-local module path (e.g. `use repo::RepoState;` inside `lib.rs`).
    return modFile(subModDir(fromPath), segs) ?? modFile(srcRoot, segs);
  }

  /** Resolves a 1-hop `pub use` re-exported Rust submodule (e.g. `pub use crate::deep::sub as s;`). */
  private resolveRustReexportedSubmod(fromPath: string, spec: string): { file: number } | null {
    const sep = spec.lastIndexOf('::');
    if (sep <= 0 || sep >= spec.length - 2) return null;
    const parentSpec = spec.slice(0, sep);
    const childName = spec.slice(sep + 2);
    const parent = this.resolveRust(fromPath, parentSpec);
    if (!parent) return null;
    const pf = this.files[parent.file] as FileInfo;
    for (const re of pf.reexports) {
      if (re.names) {
        const orig = re.names.get(childName);
        if (orig !== undefined) {
          const hit = this.resolveRust(pf.path, `${re.from}::${orig}`);
          if (hit) return hit;
        }
      } else {
        const hit = this.resolveRust(pf.path, `${re.from}::${childName}`);
        if (hit) return hit;
      }
    }
    return null;
  }

  /** A package's entry file as an import of the bare package name resolves it, or its folder. */
  private entryFile(pkg: {
    dir: string;
    entry: string | null;
  }): { file: number } | { dir: string } {
    if (pkg.entry) {
      const e = this.fileFor(posix.normalize(posix.join(pkg.dir, pkg.entry)));
      if (e) return e;
      // A built entry (dist/index.js) maps to the source next to it.
      const src = this.fileFor(
        posix.normalize(
          posix.join(pkg.dir, pkg.entry.replace(/^\.?\/?(dist|build|lib|out)\//, 'src/')),
        ),
      );
      if (src) return src;
    }
    return (
      this.fileFor(posix.join(pkg.dir, 'src/index')) ??
      this.fileFor(posix.join(pkg.dir, 'index')) ?? { dir: pkg.dir }
    );
  }

  /**
   * The entry file of a workspace package folder (`exports`, `module`, `main` or `types` of its
   * `package.json`, a built entry mapped to its source, else `src/index` or `index`), resolved the
   * way an import of the package's bare name is; null when the folder is no named package or the
   * entry is not an indexed file (crossrepo ask 1).
   */
  entryOf(pkgDir: string): string | null {
    for (const pkg of this.packages.values()) {
      if (pkg.dir !== pkgDir) continue;
      const r = this.entryFile(pkg);
      return 'file' in r ? (this.files[r.file] as FileInfo).path : null;
    }
    return null;
  }

  /**
   * The declaration a module exports under `name`, following re-exports with the walk imports use
   * (units 1i and 1j: the memo, the visit cap and a deadline, here `deadlineMs`); null when the path
   * is no indexed file or nothing is exported under that name (crossrepo ask 1).
   */
  exportedFrom(path: string, name: string, deadlineMs = 200): Decl | null {
    if (name.length > 512) return null;
    const f = this.fileFor(path);
    if (!f) return null;
    // Its own answers in a bounded cache; the build's memo is read, never grown (unit 8f, F1).
    const key = `${f.file}\0${name}`;
    if (this.exportedFromMemo.has(key)) {
      const known = this.exportedFromMemo.get(key) ?? null;
      return known === null ? null : (this.decls[known] ?? null);
    }
    const saved = this.deadlineAt;
    this.deadlineAt = performance.now() + deadlineMs;
    let id: number | null;
    try {
      id = this.exported(f.file, name, false);
    } finally {
      this.deadlineAt = saved;
    }
    // An answer cut short by the visit cap or the deadline is not kept.
    if (!this.lastWalkStopped) {
      if (this.exportedFromMemo.size >= MAX_EXPORTED_FROM) this.exportedFromMemo.clear();
      this.exportedFromMemo.set(key, id);
    }
    return id === null ? null : (this.decls[id] ?? null);
  }

  /**
   * The call sites of one file between two lines, in line order, at most `max` (crossrepo ask 2).
   * The per-file, line-sorted row order is built once, on the first call, from the site columns
   * (4 bytes a site plus 4 a file); no `Site` is made for sites outside the range.
   */
  sitesIn(path: string, startLine: number, endLine: number, max = 10_000): Site[] {
    const file = this.fileIds.get(path);
    if (file === undefined || endLine < startLine) return [];
    if (this.baseIndex && file < this.baseIndex.files.length && !this.isSiteShadowed(file)) {
      return this.baseIndex.sitesIn(path, startLine, endLine, max);
    }
    if (this.baseIndex) {
      const range = this.overlayFileSiteRange?.get(file);
      if (!range || range.count === 0) return [];
      const out: Site[] = [];
      for (let r = range.first; r < range.first + range.count; r++) {
        const line = this.sites.get(r, S_LINE);
        if (line >= startLine && line <= endLine) out.push(this.site(r));
      }
      out.sort((a, b) => a.line - b.line || a.id - b.id);
      return out.length > max ? out.slice(0, max) : out;
    }
    const { rows, from } = this.siteOrder();
    const lo0 = from[file] as number;
    const hi0 = from[file + 1] as number;
    const lineOf = (k: number): number => this.sites.get(rows[k] as number, S_LINE);
    let lo = lo0;
    let hi = hi0;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lineOf(mid) < startLine) lo = mid + 1;
      else hi = mid;
    }
    const out: Site[] = [];
    for (let k = lo; k < hi0 && out.length < max && lineOf(k) <= endLine; k++)
      out.push(this.site(rows[k] as number));
    return out;
  }

  private siteOrderCache: { rows: Int32Array; from: Int32Array } | null = null;
  private siteOrder(): { rows: Int32Array; from: Int32Array } {
    if (this.siteOrderCache) return this.siteOrderCache;
    const n = this.sites.length;
    const from = new Int32Array(this.files.length + 1);
    for (let r = 0; r < n; r++) {
      const k = this.sites.get(r, S_FILE) + 1;
      from[k] = (from[k] as number) + 1;
    }
    for (let f = 0; f < this.files.length; f++)
      from[f + 1] = (from[f + 1] as number) + (from[f] as number);
    const next = from.slice(0, this.files.length);
    const rows = new Int32Array(n);
    for (let r = 0; r < n; r++) {
      const f = this.sites.get(r, S_FILE);
      rows[next[f] as number] = r;
      next[f] = (next[f] as number) + 1;
    }
    for (let f = 0; f < this.files.length; f++) {
      const start = from[f] as number;
      const end = from[f + 1] as number;
      if (end - start <= 1) continue;
      let sorted = true;
      let prevLine = this.sites.get(rows[start] as number, S_LINE);
      for (let i = start + 1; i < end; i++) {
        const line = this.sites.get(rows[i] as number, S_LINE);
        if (line < prevLine) {
          sorted = false;
          break;
        }
        prevLine = line;
      }
      if (!sorted) {
        rows
          .subarray(start, end)
          .sort((a, b) => this.sites.get(a, S_LINE) - this.sites.get(b, S_LINE) || a - b);
      }
    }
    this.siteOrderCache = { rows, from };
    return this.siteOrderCache;
  }

  private fileFor(path: string): { file: number } | null {
    const clean = path.replace(/^\.\//, '');
    const direct = this.fileIds.get(clean);
    if (direct !== undefined) return { file: direct };
    const stem = clean.replace(/\.(m|c)?jsx?$/, '');
    for (const ext of JS_EXTS) {
      const f = this.fileIds.get(stem + ext);
      if (f !== undefined) return { file: f };
    }
    for (const ext of JS_EXTS) {
      const f = this.fileIds.get(`${clean}/index${ext}`);
      if (f !== undefined) return { file: f };
    }
    return null;
  }

  private resolvePython(fromPath: string, spec: string): { file: number } | { dir: string } | null {
    const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
    const rest = spec.slice(dots).split('.').filter(Boolean).join('/');
    const candidates: string[] = [];
    if (dots > 0) {
      let dir = posix.dirname(fromPath);
      for (let k = 1; k < dots; k++) dir = posix.dirname(dir);
      const p = posix.join(dir === '.' ? '' : dir, rest);
      candidates.push(`${p}.py`, `${p}/__init__.py`);
    } else
      candidates.push(
        `${rest}.py`,
        `${rest}/__init__.py`,
        `src/${rest}.py`,
        `src/${rest}/__init__.py`,
      );
    for (const c of candidates) {
      const f = this.fileIds.get(c.replace(/^\//, ''));
      if (f !== undefined) return { file: f };
    }
    if (dots === 0 && rest) {
      // A package rooted somewhere in the tree: a unique path suffix, from an index of suffixes built once.
      if (this.pySuffixes === null) {
        this.pySuffixes = new Map();
        for (const [path, id] of this.fileIds) {
          if (!path.endsWith('.py')) continue;
          const parts = path.split('/');
          for (let k = 1; k < parts.length && k <= 12; k++) {
            const suffix = parts.slice(k).join('/');
            const list = this.pySuffixes.get(suffix);
            if (list) list.push(id);
            else this.pySuffixes.set(suffix, [id]);
          }
        }
      }
      const hits = [
        ...(this.pySuffixes.get(`${rest}.py`) ?? []),
        ...(this.pySuffixes.get(`${rest}/__init__.py`) ?? []),
      ];
      if (hits.length === 1) return { file: hits[0] as number };
    }
    return null;
  }

  /** A file's declarations of one name, from a map built once per file. */
  private named(file: number, name: string): Decl[] {
    let m = this.declsByFileName[file];
    if (!m) {
      m = new Map();
      const f = this.files[file] as FileInfo;
      for (let k = f.firstDecl; k < f.firstDecl + f.declCount; k++) {
        const d = this.decls[k] as Decl;
        const list = m.get(d.name);
        if (list) list.push(d);
        else m.set(d.name, [d]);
      }
      this.declsByFileName[file] = m;
    }
    return m.get(name) ?? [];
  }

  /** A top-level declaration a module exports under `name`, following re-exports a few levels. */
  /**
   * The declaration a module exports under `name`, following re-exports up to 5 hops in the order
   * unit 1 did. Only the outermost answer is memoised: an inner lookup cut short by a cycle is never
   * stored, so its answer cannot leak into a later import of that inner file (unit 1i, F6). Within
   * one lookup a file is not looked at again at the same or a greater depth, which cannot change the
   * first answer found and keeps a re-export mesh linear (1f, F2a).
   */
  private exported(file: number, name: string, store = true): number | null {
    const key = `${file}\0${name}`;
    this.lastWalkStopped = false;
    if (this.exportedMemo.has(key)) return this.exportedMemo.get(key) ?? null;
    const walk: Walk = { seen: new Set(), cuts: 0, visits: 0, stopped: false, store };
    const r = this.exportedWalk(file, name, 0, walk);
    this.lastWalkStopped = walk.stopped;
    // The outermost answer is stored unless the walk was stopped by its cap or the deadline.
    if (!walk.stopped && store) this.exportedMemo.set(key, r);
    return r;
  }

  /**
   * One lookup's walk (unit 1j, F7): each file and name is visited once; a revisit of one not yet
   * answered is a cut (a cycle or a deeper first visit) and makes the answers above it unstorable;
   * an inner answer whose walk met no cut is stored and reused by later lookups; at most
   * MAX_WALK_FILES visits, and the build's deadline is read every 32 visits.
   */
  private exportedWalk(file: number, name: string, depth: number, walk: Walk): number | null {
    if (depth > 5) {
      walk.cuts++;
      return null;
    }
    const key = `${file}\0${name}`;
    if (this.exportedMemo.has(key)) return this.exportedMemo.get(key) ?? null;
    if (walk.seen.has(key)) {
      walk.cuts++;
      return null;
    }
    if (
      ++walk.visits > MAX_WALK_FILES ||
      (walk.visits % 32 === 0 && performance.now() > this.deadlineAt)
    ) {
      walk.stopped = true;
      return null;
    }
    walk.seen.add(key);
    const cutsBefore = walk.cuts;
    const r = this.exportedUncached(file, name, depth, walk);
    if (walk.store && !walk.stopped && (r !== null || walk.cuts === cutsBefore))
      this.exportedMemo.set(key, r);
    return r;
  }

  private exportedUncached(file: number, name: string, depth: number, walk: Walk): number | null {
    const f = this.files[file] as FileInfo;
    const local = name === 'default' ? f.defaultExport : name;
    if (local) {
      const own = this.named(file, local).find((d) => d.container === null);
      if (own) return own.id;
      // Imported here and exported again (`import { x } from`, `export { x }`).
      const imp = f.imports.find((m) => m.local === local);
      if (imp && imp.imported !== '*') {
        const r = this.resolveModule(f.path, imp.from, f.lang);
        if (r && 'file' in r) return this.exportedWalk(r.file, imp.imported, depth + 1, walk);
      }
    }
    for (const re of f.reexports) {
      if (re.names && !re.names.has(name)) continue;
      const r = this.resolveModule(f.path, re.from, f.lang);
      if (!r || !('file' in r)) continue;
      const found = this.exportedWalk(
        r.file,
        re.names ? (re.names.get(name) as string) : name,
        depth + 1,
        walk,
      );
      if (found !== null) return found;
    }
    return null;
  }

  private inDir(dir: string, name: string): number[] {
    const key = `${dir}\0${name}`;
    const known = this.inDirMemo.get(key);
    if (known) return known;
    const prefix = dir === '' ? '' : `${dir}/`;
    const out = this.declIdsNamed(name).filter((id) => {
      const d = this.decls[id] as Decl;
      const f = this.files[d.file] as FileInfo;
      return d.container === null && !f.test && f.path.startsWith(prefix);
    });
    this.inDirMemo.set(key, out);
    return out;
  }

  /** What a bare name means at a place in a file: scope, import, or a unique top-level declaration. */
  private resolveName(
    file: number,
    name: string,
    caller: number | null,
    wantMember = false,
    allowInterface = false,
  ): { target: number | null; how: How; candidates: number } {
    const f = this.files[file] as FileInfo;
    // 1. Enclosing scopes of this file (including inline `mod` / `namespace` siblings).
    const own = this.named(file, name).filter(
      (d) =>
        (!d.member ||
          (d.container !== null && (this.decls[d.container] as Decl).kind === 'module')) &&
        d.kind !== 'impl',
    );
    if (own.length > 0) {
      for (
        let c: number | null = caller;
        ;
        c = c === null ? null : ((this.decls[c] as Decl).container ?? null)
      ) {
        const hit = own.find((d) => d.container === c);
        // A parameter or a local value: the callee is whatever it holds at run time.
        if (
          hit &&
          (hit.kind === 'param' ||
            (hit.local && !hit.callable && (hit.kind === 'const' || hit.kind === 'let')))
        )
          return { target: null, how: 'dynamic', candidates: 0 };
        if (hit) return { target: hit.id, how: 'scope', candidates: 1 };
        if (c === null) break;
      }
    }
    // 2. Imports (explicit bindings first, then wildcard imports such as Rust `use super::*;`).
    const imp = f.imports.find((m) => m.local === name);
    if (imp) {
      const r = this.resolveModule(f.path, imp.from, f.lang);
      if (r === null) return { target: null, how: 'external', candidates: 0 };
      if (imp.imported === '*' && !(imp.whole && 'file' in r))
        return { target: null, how: 'none', candidates: 0 };
      if ('file' in r) {
        const t = this.exported(r.file, imp.imported === '*' ? 'default' : imp.imported);
        if (t !== null) return { target: t, how: 'import', candidates: 1 };
      }
      const dir = 'dir' in r ? r.dir : posix.dirname((this.files[r.file] as FileInfo).path);
      if (imp.imported === '*') return { target: null, how: 'none', candidates: 0 };
      const hits = this.inDir(dir, imp.imported === 'default' ? name : imp.imported);
      // A declaration found by name in the imported module's folder is a guess, not a followed import (1i).
      if (hits.length === 1) return { target: hits[0] as number, how: 'folder', candidates: 1 };
      return { target: null, how: hits.length > 1 ? 'ambiguous' : 'none', candidates: hits.length };
    }
    let globsChecked = 0;
    for (const m of f.imports) {
      if (m.local !== '*' || m.imported !== '*') continue;
      if (++globsChecked > 16) break;
      const r = this.resolveModule(f.path, m.from, f.lang);
      if (!r) continue;
      if ('file' in r) {
        const t = this.exported(r.file, name);
        if (t !== null) return { target: t, how: 'import', candidates: 1 };
      } else if ('dir' in r && f.lang === 'go') {
        const hits = this.inDir(r.dir, name);
        if (hits.length === 1) return { target: hits[0] as number, how: 'import', candidates: 1 };
      }
    }
    // 3. The only non-test top-level declaration of that name, where the language lets a bare name
    // reach another file without an import: not in JavaScript modules or Python; in Go only within
    // the package's folder.
    if (f.lang === 'js' || f.lang === 'py') return { target: null, how: 'none', candidates: 0 };
    const dir = posix.dirname(f.path);
    const ukey = `${f.lang === 'go' ? dir : ''}\0${name}\0${wantMember}\0${allowInterface}`;
    let all = this.uniqueMemo.get(ukey);
    if (!all) {
      all = this.declIdsNamed(name).filter((id) => {
        const d = this.decls[id] as Decl;
        const df = this.files[d.file] as FileInfo;
        return (
          d.member === wantMember &&
          d.container === null &&
          !df.test &&
          !d.local &&
          (d.callable ||
            d.kind === 'class' ||
            (allowInterface && (d.kind === 'interface' || d.kind === 'type'))) &&
          (f.lang !== 'go' || posix.dirname(df.path) === dir)
        );
      });
      this.uniqueMemo.set(ukey, all);
    }
    if (all.length === 1) return { target: all[0] as number, how: 'unique', candidates: 1 };
    return { target: null, how: all.length > 1 ? 'ambiguous' : 'none', candidates: all.length };
  }

  private static isTypeDecl(kind: string): boolean {
    return kind === 'class' || kind === 'interface' || kind === 'type' || kind === 'impl';
  }

  private fieldOf(owner: number, name: string, depth = 0): Decl | null {
    if (depth > 4) return null;
    const o = this.decls[owner] as Decl;
    const hit = this.named(o.file, name).find(
      (d) =>
        d.container === owner &&
        d.member &&
        !d.callable &&
        (d.kind === 'property' || d.kind === 'const') &&
        d.base !== null,
    );
    if (hit) return hit;
    if (SymbolIndex.isTypeDecl(o.kind) && o.base) {
      const b = this.resolveTypeExpr(o.file, o.base, o.container, depth + 1);
      if (b !== null && b !== owner) {
        const fromBase = this.fieldOf(b, name, depth + 1);
        if (fromBase !== null) return fromBase;
      }
    }
    if (SymbolIndex.isTypeDecl(o.kind) && o.impls.length > 0) {
      const lang = (this.files[o.file] as FileInfo).lang;
      if (lang === 'go' || lang === 'py') {
        for (const baseName of o.impls) {
          const b = this.resolveTypeExpr(o.file, baseName, o.container, depth + 1);
          if (b !== null && b !== owner) {
            const fromMixin = this.fieldOf(b, name, depth + 1);
            if (fromMixin !== null) return fromMixin;
          }
        }
      }
    }
    return null;
  }

  /**
   * Resolves a concrete, qualified (`pkg.Foo`, `mod::Foo`), field (`$field:Owner.field`), or
   * factory/method return (`$ret:callee`) type expression to its target declaration id (depth <= 4).
   */
  private resolveTypeExpr(
    file: number,
    expr: string,
    caller: number | null,
    depth = 0,
  ): number | null {
    if (depth > 4 || !expr || expr.length > 256) return null;
    const f = this.files[file] as FileInfo;

    if (expr.startsWith('$field:')) {
      const rest = expr.slice('$field:'.length);
      const dot = rest.lastIndexOf('.');
      if (dot <= 0 || dot >= rest.length - 1) return null;
      const ownerExpr = rest.slice(0, dot);
      const fieldName = rest.slice(dot + 1);
      const ownerId = this.resolveTypeExpr(file, ownerExpr, caller, depth + 1);
      if (ownerId === null) return null;
      const field = this.fieldOf(ownerId, fieldName, 0);
      if (!field || !field.base) return null;
      return this.resolveTypeExpr(field.file, field.base, field.container, depth + 1);
    }

    if (expr.startsWith('$ret:') || expr.startsWith('$err:')) {
      const isErr = expr.startsWith('$err:');
      const callee = expr.slice(5);
      const fnId = this.resolveCalleeExpr(file, callee, caller, depth + 1);
      if (fnId === null) return null;
      const fnDecl = this.decls[fnId] as Decl;
      if (!fnDecl.callable || !fnDecl.base) return null;
      const pipe = fnDecl.base.indexOf('|');
      const targetExpr = isErr
        ? pipe >= 0
          ? fnDecl.base.slice(pipe + 1)
          : ''
        : pipe >= 0
          ? fnDecl.base.slice(0, pipe)
          : fnDecl.base;
      if (!targetExpr || targetExpr === '_') return null;
      return this.resolveTypeExpr(fnDecl.file, targetExpr, fnDecl.container, depth + 1);
    }

    // Rust qualified type path (`crate::repo::Settings`, `speech_macos::SpeechState`).
    if (f.lang === 'rust' && expr.includes('::')) {
      const sep = expr.lastIndexOf('::');
      const modPart = expr.slice(0, sep);
      const typeName = expr.slice(sep + 2);
      if (modPart && typeName) {
        const modTarget = this.resolveRustModuleRef(file, modPart);
        if (modTarget !== null) {
          const t = this.exported(modTarget, typeName);
          if (t !== null) return this.unwrapImplTarget(t);
        }
      }
      return null;
    }

    // Go/Python qualified type path (`store.Storage`, `pkg.Client`).
    if ((f.lang === 'go' || f.lang === 'py') && expr.includes('.')) {
      const dot = expr.lastIndexOf('.');
      const modPart = expr.slice(0, dot);
      const typeName = expr.slice(dot + 1);
      if (modPart && typeName) {
        const ns = f.imports.find((m) => m.local === modPart && m.imported === '*');
        if (ns) {
          const r = this.resolveModule(f.path, ns.from, f.lang);
          if (r && 'file' in r) {
            const t = this.exported(r.file, typeName);
            if (t !== null) return t;
          } else if (r && 'dir' in r) {
            const hits = this.inDir(r.dir, typeName);
            if (hits.length === 1) return hits[0] as number;
          }
        }
        if (f.lang === 'py') {
          const imp = f.imports.find((m) => m.local === modPart && m.imported !== '*');
          if (imp) {
            const subSpec = imp.from.endsWith('.')
              ? `${imp.from}${imp.imported}`
              : `${imp.from}.${imp.imported}`;
            const sub = this.resolveModule(f.path, subSpec, 'py');
            if (sub && 'file' in sub) {
              const t = this.exported(sub.file, typeName);
              if (t !== null) return t;
            }
          }
        }
      }
      return null;
    }

    const r = this.resolveName(file, expr, caller, false, true);
    if (r.target === null) return null;
    const d = this.decls[r.target] as Decl;
    if (!SymbolIndex.isTypeDecl(d.kind)) return null;
    return this.unwrapImplTarget(r.target);
  }

  private unwrapImplTarget(declId: number): number {
    const d = this.decls[declId] as Decl;
    if (d.kind !== 'impl') return declId;
    const r = this.resolveName(d.file, d.name, d.container, false, true);
    return r.target !== null && r.target !== declId ? r.target : declId;
  }

  private resolveRustModuleRef(file: number, modPart: string): number | null {
    const f = this.files[file] as FileInfo;
    if (
      modPart === 'crate' ||
      modPart === 'self' ||
      modPart === 'super' ||
      modPart.startsWith('crate::') ||
      modPart.startsWith('self::') ||
      modPart.startsWith('super::')
    ) {
      const r = this.resolveModule(f.path, modPart, 'rust');
      return r && 'file' in r ? r.file : null;
    }
    const segs = modPart.split('::').filter(Boolean);
    if (segs.length === 0) return null;
    const head = segs[0] as string;
    const tail = segs.slice(1);
    const ns = f.imports.find((m) => m.local === head && m.imported === '*');
    if (ns) {
      const spec = tail.length > 0 ? `${ns.from}::${tail.join('::')}` : ns.from;
      const r = this.resolveModule(f.path, spec, 'rust');
      if (r && 'file' in r) return r.file;
    }
    const imp = f.imports.find((m) => m.local === head && m.imported !== '*');
    if (imp) {
      const spec =
        tail.length > 0
          ? `${imp.from}::${imp.imported}::${tail.join('::')}`
          : `${imp.from}::${imp.imported}`;
      const r = this.resolveModule(f.path, spec, 'rust');
      if (r && 'file' in r) return r.file;
    }
    const direct = this.resolveModule(f.path, modPart, 'rust');
    return direct && 'file' in direct ? direct.file : null;
  }

  private resolveCalleeExpr(
    file: number,
    callee: string,
    caller: number | null,
    depth: number,
  ): number | null {
    if (depth > 4 || !callee) return null;
    const f = this.files[file] as FileInfo;

    if (f.lang === 'rust' && callee.includes('::')) {
      const sep = callee.lastIndexOf('::');
      const left = callee.slice(0, sep);
      const right = callee.slice(sep + 2);
      if (left && right) {
        const modFile = this.resolveRustModuleRef(file, left);
        if (modFile !== null) {
          const t = this.exported(modFile, right);
          if (t !== null) return t;
        }
        const ownerId = this.resolveTypeExpr(file, left, caller, depth + 1);
        if (ownerId !== null) {
          const hit = this.memberOf(ownerId, right);
          if (hit !== null) return hit;
        }
      }
      return null;
    }

    if (callee.includes('.')) {
      const dot = callee.lastIndexOf('.');
      const left = callee.slice(0, dot);
      const right = callee.slice(dot + 1);
      if (left && right) {
        const ns = f.imports.find((m) => m.local === left && m.imported === '*');
        if (ns) {
          const r = this.resolveModule(f.path, ns.from, f.lang);
          if (r && 'file' in r) {
            const t = this.exported(r.file, right);
            if (t !== null) return t;
          } else if (r && 'dir' in r) {
            const hits = this.inDir(r.dir, right);
            if (hits.length === 1) return hits[0] as number;
          }
        }
        if (f.lang === 'py') {
          const imp = f.imports.find((m) => m.local === left && m.imported !== '*');
          if (imp) {
            const subSpec = imp.from.endsWith('.')
              ? `${imp.from}${imp.imported}`
              : `${imp.from}.${imp.imported}`;
            const sub = this.resolveModule(f.path, subSpec, 'py');
            if (sub && 'file' in sub) {
              const t = this.exported(sub.file, right);
              if (t !== null) return t;
            }
          }
        }
        const ownerId = this.resolveTypeExpr(file, left, caller, depth + 1);
        if (ownerId !== null) {
          const hit = this.memberOf(ownerId, right);
          if (hit !== null) return hit;
        }
      }
      return null;
    }

    const r = this.resolveName(file, callee, caller, false, false);
    return r.target;
  }

  private memberOf(owner: number, name: string, depth = 0): number | null {
    if (depth > 5) return null;
    const o = this.decls[owner] as Decl;
    const hit = this.named(o.file, name).find(
      (d) => d.container === owner && d.member && d.kind !== 'property',
    );
    if (hit) return hit.id;
    const ext = this.externalMembers.get(owner);
    if (ext) {
      for (const id of ext) {
        const d = this.decls[id] as Decl;
        if (d.name === name && d.member && d.kind !== 'property') return d.id;
      }
    }
    if (o.kind === 'impl') {
      const target = this.resolveName(o.file, o.name, o.container, false, true);
      if (target.target !== null && target.target !== owner) {
        const fromTarget = this.memberOf(target.target, name, depth + 1);
        if (fromTarget !== null) return fromTarget;
      }
    }
    if (SymbolIndex.isTypeDecl(o.kind) && o.base) {
      const b = this.resolveTypeExpr(o.file, o.base, o.container, depth + 1);
      if (b !== null && b !== owner) {
        const fromBase = this.memberOf(b, name, depth + 1);
        if (fromBase !== null) return fromBase;
      }
    }
    if (SymbolIndex.isTypeDecl(o.kind) && o.impls.length > 0) {
      const lang = (this.files[o.file] as FileInfo).lang;
      if (lang === 'py' || lang === 'rust' || lang === 'go') {
        for (const baseName of o.impls) {
          let targetId = this.resolveTypeExpr(o.file, baseName, o.container, depth + 1);
          if (targetId === null) {
            const extraFile = this.extraImplFiles.get(`${o.id}\0${baseName}`);
            if (extraFile !== undefined)
              targetId = this.resolveName(extraFile, baseName, null, false, true).target;
          }
          if (targetId !== null && targetId !== owner) {
            const fromMixin = this.memberOf(targetId, name, depth + 1);
            if (fromMixin !== null) return fromMixin;
          }
        }
      }
    }
    return null;
  }

  private enclosingClass(caller: number | null): number | null {
    for (let c = caller; c !== null; c = (this.decls[c] as Decl).container) {
      const k = (this.decls[c] as Decl).kind;
      if (k === 'class' || k === 'impl') return c;
    }
    return null;
  }

  private resolve(
    file: number,
    c: RawCall,
    caller: number | null,
  ): { target: number | null; how: How; candidates: number } {
    if (c.qual === 'none') {
      const r = this.resolveName(file, c.name, caller);
      return r;
    }
    if (c.qual === 'new') {
      if (c.receiver) {
        const ns = (this.files[file] as FileInfo).imports.find(
          (m) => m.local === c.receiver && m.imported === '*',
        );
        if (ns) {
          const r = this.resolveModule(
            (this.files[file] as FileInfo).path,
            ns.from,
            (this.files[file] as FileInfo).lang,
          );
          if (r && 'file' in r) {
            const t = this.exported(r.file, c.name);
            if (t !== null) return { target: t, how: 'namespace', candidates: 1 };
          }
          return { target: null, how: r === null ? 'external' : 'none', candidates: 0 };
        }
      }
      return this.resolveName(file, c.name, caller);
    }
    if (c.qual === 'this' || c.qual === 'super') {
      const cls = this.enclosingClass(caller);
      if (cls !== null) {
        if (c.qual === 'super') {
          const base = this.baseOf(cls);
          const hit = base === null ? null : this.memberOf(base, c.name);
          if (hit !== null) return { target: hit, how: 'this', candidates: 1 };
          const d = this.decls[cls] as Decl;
          if ((this.files[d.file] as FileInfo).lang === 'py') {
            for (const baseName of d.impls) {
              const r = this.resolveName(d.file, baseName, d.container, false, true);
              if (r.target !== null && r.target !== cls) {
                const m = this.memberOf(r.target, c.name);
                if (m !== null) return { target: m, how: 'this', candidates: 1 };
              }
            }
          }
        } else {
          const hit = this.memberOf(cls, c.name);
          if (hit !== null) return { target: hit, how: 'this', candidates: 1 };
        }
      }
      // Go and Rust receivers, Python `self`: the method of that name on the enclosing type.
      return this.byMemberName(c.name, true, file);
    }
    // `receiver.name(` or `receiver::name(`
    const f = this.files[file] as FileInfo;
    if (c.receiver) {
      if (
        c.receiver.startsWith('$field:') ||
        c.receiver.startsWith('$ret:') ||
        c.receiver.startsWith('$err:')
      ) {
        const typeId = this.resolveTypeExpr(file, c.receiver, caller, 0);
        if (typeId !== null) {
          const hit = this.memberOf(typeId, c.name);
          if (hit !== null) return { target: hit, how: 'static', candidates: 1 };
        }
        return this.byMemberName(c.name, false, file);
      }
      if (
        f.lang === 'rust' &&
        (c.receiver === 'crate' ||
          c.receiver === 'self' ||
          c.receiver === 'super' ||
          c.receiver.startsWith('crate::') ||
          c.receiver.startsWith('self::') ||
          c.receiver.startsWith('super::') ||
          this.rustCrateNames.has(c.receiver.split('::')[0] as string))
      ) {
        const r = this.resolveModule(f.path, c.receiver, 'rust');
        if (r && 'file' in r) {
          const t = this.exported(r.file, c.name);
          if (t !== null) return { target: t, how: 'namespace', candidates: 1 };
        }
        // Also handle qualified type path `crate::mod::Type` for method calls on typed values.
        const typeId = this.resolveTypeExpr(file, c.receiver, caller, 0);
        if (typeId !== null) {
          const hit = this.memberOf(typeId, c.name);
          if (hit !== null) return { target: hit, how: 'static', candidates: 1 };
        }
        return { target: null, how: r === null ? 'external' : 'none', candidates: 0 };
      }
      // Qualified type receivers from intra-procedural inference (`pkg.Type` in Go/Python, `mod::Type` in Rust).
      if (
        ((f.lang === 'go' || f.lang === 'py') && c.receiver.includes('.')) ||
        (f.lang === 'rust' && c.receiver.includes('::'))
      ) {
        const typeId = this.resolveTypeExpr(file, c.receiver, caller, 0);
        if (typeId !== null) {
          const hit = this.memberOf(typeId, c.name);
          if (hit !== null) return { target: hit, how: 'static', candidates: 1 };
        }
      }
      const ns = f.imports.find((m) => m.local === c.receiver && m.imported === '*');
      if (ns) {
        const r = this.resolveModule(f.path, ns.from, f.lang);
        if (r === null) return { target: null, how: 'external', candidates: 0 };
        if ('file' in r) {
          const t = this.exported(r.file, c.name);
          if (t !== null) return { target: t, how: 'namespace', candidates: 1 };
          if (ns.whole) {
            const all = this.exported(r.file, 'default');
            const hit = all === null ? null : this.memberOf(all, c.name);
            if (hit !== null) return { target: hit, how: 'static', candidates: 1 };
            return this.byMemberName(c.name, false, file);
          }
        } else {
          const hits = this.inDir(r.dir, c.name);
          // A Go package is its folder; anywhere else a name found in a folder is a guess (1i).
          if (hits.length === 1)
            return {
              target: hits[0] as number,
              how: f.lang === 'go' ? 'namespace' : 'folder',
              candidates: 1,
            };
        }
        return { target: null, how: 'none', candidates: 0 };
      }
      // Rust `use crate::foo;` followed by `foo::bar()` or Python `from pkg import sub` followed by `sub.bar()`.
      if (f.lang === 'rust') {
        const imp = f.imports.find((m) => m.local === c.receiver && m.imported !== '*');
        if (imp) {
          const sub = this.resolveModule(f.path, `${imp.from}::${imp.imported}`, 'rust');
          if (sub && 'file' in sub) {
            const t = this.exported(sub.file, c.name);
            if (t !== null) return { target: t, how: 'namespace', candidates: 1 };
          }
        }
      } else if (f.lang === 'py') {
        const imp = f.imports.find((m) => m.local === c.receiver && m.imported !== '*');
        if (imp) {
          const subSpec = imp.from.endsWith('.')
            ? `${imp.from}${imp.imported}`
            : `${imp.from}.${imp.imported}`;
          const sub = this.resolveModule(f.path, subSpec, 'py');
          if (sub && 'file' in sub) {
            const t = this.exported(sub.file, c.name);
            if (t !== null) return { target: t, how: 'namespace', candidates: 1 };
          }
        }
      }
      const owner = this.resolveName(file, c.receiver, caller, false, true);
      if (owner.how === 'external') return { target: null, how: 'external', candidates: 0 };
      if (owner.target !== null) {
        const o = this.decls[owner.target] as Decl;
        if (
          o.kind === 'class' ||
          o.kind === 'const' ||
          o.kind === 'let' ||
          o.kind === 'module' ||
          o.kind === 'interface' ||
          o.kind === 'type' ||
          o.kind === 'impl'
        ) {
          const hit = this.memberOf(owner.target, c.name);
          if (hit !== null) return { target: hit, how: 'static', candidates: 1 };
        }
      }
    }
    return this.byMemberName(c.name, false, file);
  }

  private baseOf(cls: number): number | null {
    const d = this.decls[cls] as Decl;
    if (!d.base || !SymbolIndex.isTypeDecl(d.kind)) return null;
    const r = this.resolveName(d.file, d.base, d.container, false, true);
    return r.target;
  }

  /**
   * A member call that only its name can settle: the one callable member of that name in a package
   * the calling file can reach, or, among several, the one declared by an interface or object type
   * (the others being its implementations).
   */
  private byMemberName(
    name: string,
    viaThis: boolean,
    file: number,
  ): { target: number | null; how: How; candidates: number } {
    if (!viaThis && LIBRARY_METHODS.has(name)) return { target: null, how: 'none', candidates: 0 };
    // Memoised per file (the packages it reaches) and name (unit 1f, F2).
    const key = `${file}\0${name}\0${viaThis}`;
    const known = this.memberMemo.get(key);
    if (known) return known;
    const r = this.byMemberNameUncached(name, file);
    this.memberMemo.set(key, r);
    return r;
  }

  private byMemberNameUncached(
    name: string,
    file: number,
  ): { target: number | null; how: How; candidates: number } {
    const f = this.files[file] as FileInfo;
    const reach = f.lang === 'js' ? this.reachOf(file) : null;
    const named = this.declIdsNamed(name);
    // Thousands of declarations by one name settle nothing; counted, not filtered (unit 1f, F2).
    if (named.length > 2_000) return { target: null, how: 'ambiguous', candidates: named.length };
    const all = named.filter((id) => {
      const d = this.decls[id] as Decl;
      const df = this.files[d.file] as FileInfo;
      return d.member && d.callable && !df.test && (reach === null || reach.has(df.pkg));
    });
    if (all.length === 1) return { target: all[0] as number, how: 'unique', candidates: 1 };
    const types = all.filter((id) => {
      const c = (this.decls[id] as Decl).container;
      const k = c === null ? '' : (this.decls[c] as Decl).kind;
      return k === 'interface' || k === 'type';
    });
    // The interface wins only when every other candidate is a method of a class that says it
    // implements that interface (or extends a class that does).
    if (types.length === 1) {
      const iface = (this.decls[types[0] as number] as Decl).container as number;
      const ifaceName = (this.decls[iface] as Decl).name;
      const implementsIt = (cls: number | null, depth = 0): boolean => {
        if (cls === null || depth > 5) return false;
        if (cls === iface) return true;
        const c = this.decls[cls] as Decl;
        if (c.impls.includes(ifaceName)) return true;
        return c.base !== null && implementsIt(this.baseOf(cls), depth + 1);
      };
      if (all.every((id) => id === types[0] || implementsIt((this.decls[id] as Decl).container)))
        return { target: types[0] as number, how: 'unique', candidates: all.length };
    }
    return { target: null, how: all.length > 1 ? 'ambiguous' : 'none', candidates: all.length };
  }

  /** Interface or object type members a class method implements, by the class's `implements` and base types. */
  implemented(declId: number): number[] {
    const d = this.decls[declId];
    if (!d || d.container === null) return [];
    const cls = this.decls[d.container] as Decl;
    const out: number[] = [];
    const clsLang = (this.files[cls.file] as FileInfo).lang;
    for (const name of cls.impls) {
      let r = this.resolveName(cls.file, name, cls.container, false, true);
      if (r.target === null && d.file !== cls.file)
        r = this.resolveName(d.file, name, null, false, true);
      if (r.target === null) {
        const extraFile = this.extraImplFiles.get(`${cls.id}\0${name}`);
        if (extraFile !== undefined) r = this.resolveName(extraFile, name, null, false, true);
      }
      if (r.target === null) continue;
      if (clsLang === 'go' && (this.decls[r.target] as Decl).kind !== 'interface') continue;
      const m = this.memberOf(r.target, d.name);
      // Two `implements` names can resolve to one interface: each member once, never the declaration itself (1k).
      if (m !== null && m !== declId && !out.includes(m)) out.push(m);
    }
    if (cls.base) {
      const br = this.resolveTypeExpr(cls.file, cls.base, cls.container, 0);
      if (br !== null && br !== cls.id) {
        const bd = this.decls[br] as Decl;
        if (bd.kind === 'interface') {
          const m = this.memberOf(br, d.name);
          if (m !== null && m !== declId && !out.includes(m)) out.push(m);
        }
      }
    }
    return out;
  }

  // Queries.

  private site(row: number): Site {
    const s = this.sites;
    const file = this.files[s.get(row, S_FILE)] as FileInfo;
    const recv = s.get(row, S_RECV);
    const caller = s.get(row, S_CALLER);
    const target = s.get(row, S_TARGET);
    return {
      id: this.baseSiteCount + row,
      path: file.path,
      line: s.get(row, S_LINE),
      name: this.nameStr(s.get(row, S_NAME)),
      qual: QUALS[s.get(row, S_QUAL)] as RawCall['qual'],
      receiver: recv < 0 ? null : this.nameStr(recv),
      caller: caller < 0 ? null : caller,
      target: target < 0 ? null : target,
      how: HOWS[s.get(row, S_HOW)] as How,
      candidates: s.get(row, S_CAND),
      test: file.test,
    };
  }

  private baseSite(row: number): Site {
    const b = this.baseIndex as SymbolIndex;
    const s = b.sites;
    const file = b.files[s.get(row, S_FILE)] as FileInfo;
    const recv = s.get(row, S_RECV);
    const caller = s.get(row, S_CALLER);
    const target = s.get(row, S_TARGET);
    return {
      id: row,
      path: file.path,
      line: s.get(row, S_LINE),
      name: b.names[s.get(row, S_NAME)] as string,
      qual: QUALS[s.get(row, S_QUAL)] as RawCall['qual'],
      receiver: recv < 0 ? null : (b.names[recv] as string),
      caller: caller < 0 ? null : caller,
      target: target < 0 ? null : target,
      how: HOWS[s.get(row, S_HOW)] as How,
      candidates: s.get(row, S_CAND),
      test: file.test,
    };
  }

  /** Every call site, for measurement. */
  allSites(): Site[] {
    const out: Site[] = [];
    if (this.baseIndex) {
      const bs = this.baseIndex.sites;
      for (let r = 0; r < bs.length; r++) {
        if (!this.isSiteShadowed(bs.get(r, S_FILE))) out.push(this.baseSite(r));
      }
    }
    for (let r = 0; r < this.sites.length; r++) out.push(this.site(r));
    return out;
  }

  pathOf(decl: Decl): string {
    return (this.files[decl.file] as FileInfo).path;
  }

  isTestDecl(decl: Decl): boolean {
    return (this.files[decl.file] as FileInfo).test;
  }

  /** Declarations by name or qualified name (`Class.method`). */
  defs(name: string): Decl[] {
    const last = name.split('.').pop() as string;
    const ids = this.declIdsNamed(last);
    const exact = ids
      .map((id) => this.decls[id] as Decl)
      .filter((d) => d.qualified === name || d.name === name);
    return exact;
  }

  private resolvedSitesForTarget(targetId: number): Site[] {
    this.ensureSiteMaps();
    const out: Site[] = [];
    if (this.baseIndex && targetId < this.baseIndex.decls.length) {
      this.baseIndex.ensureSiteMaps();
      const bs = this.baseIndex.sites;
      for (const r of this.baseIndex.sitesByTarget.get(targetId) ?? []) {
        if (!this.isSiteShadowed(bs.get(r, S_FILE))) out.push(this.baseSite(r));
      }
    }
    for (const r of this.sitesByTarget.get(targetId) ?? []) out.push(this.site(r));
    return out;
  }

  /** Call sites resolved to a declaration, and open sites of the same name that may be it. */
  callers(declId: number): { resolved: Site[]; possible: Site[] } {
    const d = this.decls[declId];
    if (!d || this.isReplacedFile(d.file)) return { resolved: [], possible: [] };
    const resolved = this.resolvedSitesForTarget(declId);
    const directCount = resolved.length;
    // Calls through an interface the declaration's class implements.
    const listed = new Set(resolved.map((x) => x.id));
    for (const via of this.implemented(declId)) {
      for (const s of this.resolvedSitesForTarget(via)) {
        // Each call site once, whatever path reaches it (unit 1k).
        if (listed.has(s.id)) continue;
        listed.add(s.id);
        resolved.push({ ...s, via });
      }
    }
    if (resolved.length > directCount) resolved.sort((a, b) => a.id - b.id);
    return { resolved, possible: this.possibleSites(d.name, d.member) };
  }

  /** Open sites that may be a declaration of this name. Kept: thousands of methods can be called `get`. */
  private possibleSites(name: string, member: boolean): Site[] {
    const key = `${member ? '.' : ''}${name}`;
    let possible = this.possible.get(key);
    if (!possible) {
      possible = this.openSitesNamed(name).filter(
        (s) =>
          s.how === 'ambiguous' &&
          (member ? s.qual !== 'none' : s.qual === 'none' || s.qual === 'new'),
      );
      this.possibleCount += possible.length;
      if (this.possibleCount > MAX_POSSIBLE_KEPT) {
        this.possible.clear();
        this.possibleCount = possible.length;
      }
      this.possible.set(key, possible);
    }
    return possible.slice();
  }

  /** What a bare name means in a file at file level (scope, import or unique), for views that must not take a same-named name for it (unit 5f). */
  bindingOf(path: string, name: string): number | null {
    const file = this.fileIds.get(path);
    if (file === undefined) return null;
    return this.resolveName(file, name, null).target;
  }

  /** The declarations of one file, in order (unit 5f: one lookup per file, not per line). */
  declsOfFile(path: string): Decl[] {
    const file = this.fileIds.get(path);
    if (file === undefined) return [];
    const f = this.files[file] as FileInfo;
    return this.decls.slice(f.firstDecl, f.firstDecl + f.declCount);
  }

  /** Call sites of this name that nothing in the source resolved (external, ambiguous or unknown). */
  openSitesNamed(name: string): Site[] {
    this.ensureSiteMaps();
    const id = this.lookupNameId(name);
    if (id === undefined) return [];
    const out: Site[] = [];
    if (this.baseIndex && id < this.baseNameCount) {
      this.baseIndex.ensureSiteMaps();
      const bs = this.baseIndex.sites;
      for (const r of this.baseIndex.openSitesByName.get(id) ?? []) {
        if (!this.isSiteShadowed(bs.get(r, S_FILE))) out.push(this.baseSite(r));
      }
    }
    for (const r of this.openSitesByName.get(id) ?? []) out.push(this.site(r));
    return out;
  }

  /** The calls made inside a declaration (directly, not inside its named inner declarations). */
  callees(declId: number): Site[] {
    const d = this.decls[declId];
    if (!d || this.isReplacedFile(d.file)) return [];
    if (this.baseIndex && d.file < this.baseIndex.files.length && !this.isSiteShadowed(d.file)) {
      this.baseIndex.ensureSiteMaps();
      return (this.baseIndex.sitesByCaller.get(declId) ?? []).map((r) => this.baseSite(r));
    }
    this.ensureSiteMaps();
    return (this.sitesByCaller.get(declId) ?? []).map((r) => this.site(r));
  }

  /** Non-call mentions of a declared name: path, line, whether through a receiver. */
  refs(name: string): { path: string; line: number; container: number | null; member: boolean }[] {
    this.ensureRefMaps();
    const id = this.lookupNameId(name);
    if (id === undefined) return [];
    const out: { path: string; line: number; container: number | null; member: boolean }[] = [];
    if (this.baseIndex && id < this.baseNameCount) {
      this.baseIndex.ensureRefMaps();
      const br = this.baseIndex.refsCols;
      for (const r of this.baseIndex.refsByName.get(id) ?? []) {
        const fid = br.get(r, R_FILE);
        if (this.isReplacedFile(fid)) continue;
        out.push({
          path: (this.baseIndex.files[fid] as FileInfo).path,
          line: br.get(r, R_LINE),
          container: br.get(r, R_CONTAINER) < 0 ? null : br.get(r, R_CONTAINER),
          member: br.get(r, R_MEMBER) === 1,
        });
      }
    }
    for (const r of this.refsByName.get(id) ?? []) {
      out.push({
        path: (this.files[this.refsCols.get(r, R_FILE)] as FileInfo).path,
        line: this.refsCols.get(r, R_LINE),
        container: this.refsCols.get(r, R_CONTAINER) < 0 ? null : this.refsCols.get(r, R_CONTAINER),
        member: this.refsCols.get(r, R_MEMBER) === 1,
      });
    }
    return out;
  }

  /** The innermost declaration whose span holds this line of this file. */
  declAt(path: string, line: number): Decl | null {
    const file = this.fileIds.get(path);
    if (file === undefined) return null;
    let best: Decl | null = null;
    const f = this.files[file] as FileInfo;
    for (let k = f.firstDecl; k < f.firstDecl + f.declCount; k++) {
      const d = this.decls[k] as Decl;
      if (
        d.line <= line &&
        line <= d.endLine &&
        (!best || d.endLine - d.line <= best.endLine - best.line)
      )
        best = d;
    }
    return best;
  }

  /**
   * One call's worth of what a reader of `decl` needs next: the declaration's span, who calls it,
   * what it calls, declarations with the same name elsewhere, and tests that call it. Capped.
   */
  neighbourhood(
    declId: number,
    cap = 8,
  ): {
    decl: Decl;
    path: string;
    callers: Site[];
    possibleCallers: number;
    callees: { site: Site; target: Decl | null }[];
    namesakes: Decl[];
    tests: Site[];
  } | null {
    const decl = this.decls[declId];
    if (!decl || this.isReplacedFile(decl.file)) return null;
    const { resolved, possible } = this.callers(declId);
    const callees = this.callees(declId)
      .filter((s) => s.target !== null)
      .map((site) => ({ site, target: this.decls[site.target as number] ?? null }));
    const namesakes = this.declIdsNamed(decl.name)
      .map((id) => this.decls[id] as Decl)
      .filter((d) => d.id !== declId && d.file !== decl.file && !d.local);
    return {
      decl,
      path: this.pathOf(decl),
      callers: resolved.filter((s) => !s.test).slice(0, cap),
      possibleCallers: possible.length,
      callees: callees.slice(0, cap),
      namesakes: namesakes.slice(0, cap),
      tests: resolved.filter((s) => s.test).slice(0, cap),
    };
  }

  /**
   * Builds a lightweight, isolated working-tree delta overlay on top of this committed `SymbolIndex`
   * in a few milliseconds by scanning only dirty non-deleted files and re-resolving only impacted
   * sites. Enforces full `working-tree.ts` redaction and confinement parity via `sanitizeVfsOverlay`
   * and NEVER mutates the committed base `SymbolIndex`.
   */
  withWorkingTreeOverlay(
    overlay: WorkingTreeOverlaySource | VfsOverlay | SanitizedVfsOverlay | null | undefined,
    options: WorkingTreeSymbolOverlayOptions = {},
  ): SymbolIndex {
    // Always layer directly onto the immutable committed base index to prevent chaining drift.
    if (this.baseIndex) {
      return this.baseIndex.withWorkingTreeOverlay(overlay, options);
    }
    if (!overlay) return this;

    const t0 = performance.now();
    let plainOverlay: VfsOverlay | SanitizedVfsOverlay;
    let revision = options.revision ?? 0;

    if ('exportVfsOverlay' in overlay && typeof overlay.exportVfsOverlay === 'function') {
      const exported = overlay.exportVfsOverlay();
      if (!exported.dirty) return this;
      plainOverlay = { overrides: exported.overrides, deleted: exported.deleted };
      if (options.revision === undefined) revision = exported.revision;
    } else {
      plainOverlay = overlay as VfsOverlay | SanitizedVfsOverlay;
    }

    const basePaths =
      options.basePaths ?? new Set<string>([...this.fileIds.keys(), ...this.manifestMeta.keys()]);
    const sanitized = sanitizeVfsOverlay(plainOverlay, basePaths);
    if (!sanitized.dirty) return this;

    const dirtyPaths = new Set<string>();
    const replacedFileIds = new Set<number>();
    const shadowedSiteFileIds = new Set<number>();
    for (const p of sanitized.deleted) {
      dirtyPaths.add(p);
      const oldFid = this.fileIds.get(p);
      if (oldFid !== undefined) {
        replacedFileIds.add(oldFid);
        shadowedSiteFileIds.add(oldFid);
      }
    }
    for (const p of sanitized.overrides.keys()) {
      dirtyPaths.add(p);
      const oldFid = this.fileIds.get(p);
      if (oldFid !== undefined) {
        replacedFileIds.add(oldFid);
        shadowedSiteFileIds.add(oldFid);
      }
    }

    const ix = new SymbolIndex(this.sourceId, options.targetCommit ?? this.commit, {
      baseIndex: this,
      revision,
      fingerprint: sanitized.fingerprint,
      dirtyPaths,
      replacedFileIds,
      shadowedSiteFileIds,
      isWorkingTree: options.markWorkingTree ?? true,
    });
    const deadline = t0 + (options.deadlineMs ?? 2_000);
    ix.deadlineAt = deadline;
    const maxFileBytes = options.maxFileBytes ?? 1_000_000;
    const unfinished: NonNullable<IndexStats['unfinished']> = [];
    // Of these the index would go on to hold what the commit has.
    for (const path of sanitized.rejectedPaths)
      if (langOf(path) !== null) unfinished.push({ path, why: 'size' });

    // 1. Shallow-copy file/decl pointer arrays and small maps (~0.2 ms total; zero mutation of `this`).
    // One by one: a call takes no more than about 120,000 arguments.
    for (const f of this.files) ix.files.push(f);
    for (const d of this.decls) ix.decls.push(d);
    // What is missing in the index of the commit is missing here too.
    ix.stats.skippedFiles = this.stats.skippedFiles;
    ix.stats.truncatedFiles = this.stats.truncatedFiles;
    ix.stats.partial = this.stats.partial;
    if (this.stats.outOfTime) ix.stats.outOfTime = true;
    for (const [p, fid] of this.fileIds) {
      if (!sanitized.deleted.has(p)) ix.fileIds.set(p, fid);
    }

    // 2. Apply manifest deltas (Cargo.toml, go.mod, package.json, pyproject.toml, setup.py).
    let manifestChanged = false;
    const changedManifestNames = new Set<string>();
    for (const [mp, meta] of this.manifestMeta) {
      if (sanitized.deleted.has(mp)) {
        manifestChanged = true;
        if (meta.pkgName) changedManifestNames.add(meta.pkgName);
        if (meta.goModule) changedManifestNames.add(meta.goModule);
        for (const cn of meta.rustCrateNames ?? []) changedManifestNames.add(cn);
        continue;
      }
      ix.manifestMeta.set(mp, meta);
    }
    for (const [p, ov] of sanitized.overrides) {
      const base = p.split('/').pop();
      if (base && MANIFESTS.has(base)) {
        manifestChanged = true;
        const prev = ix.manifestMeta.get(p);
        if (prev?.pkgName) changedManifestNames.add(prev.pkgName);
        if (prev?.goModule) changedManifestNames.add(prev.goModule);
        for (const cn of prev?.rustCrateNames ?? []) changedManifestNames.add(cn);
        const meta =
          ov.size <= 200_000
            ? parseManifestMeta(p, ov.text)
            : {
                base,
                dir: posix.dirname(p) === '.' ? '' : posix.dirname(p),
                isTest: isTestPath(p),
              };
        if (meta) {
          ix.manifestMeta.set(p, meta);
          if (meta.pkgName) changedManifestNames.add(meta.pkgName);
          if (meta.goModule) changedManifestNames.add(meta.goModule);
          for (const cn of meta.rustCrateNames ?? []) changedManifestNames.add(cn);
        }
      }
    }
    if (manifestChanged) {
      ix.rebuildManifestTables();
    } else {
      for (const d of this.manifestDirs) ix.manifestDirs.add(d);
      for (const [k, v] of this.packages) ix.packages.set(k, v);
      ix.goModules.push(...this.goModules);
      ix.rustCrates.push(...this.rustCrates);
      for (const [k, v] of this.rustCrateNames) ix.rustCrateNames.set(k, v);
      ix.packageDirs = this.packageDirs.slice();
    }

    // Helper: clone a base Decl on first write so `this.decls[id]` is NEVER mutated.
    const clonedDecls = new Set<number>();
    const mutableDecl = (id: number): Decl => {
      if (id >= this.decls.length || clonedDecls.has(id)) return ix.decls[id] as Decl;
      const orig = this.decls[id] as Decl;
      const copy: Decl = { ...orig, impls: orig.impls.slice() };
      ix.decls[id] = copy;
      clonedDecls.add(id);
      return copy;
    };

    // 3. Copy externalMembers & extraImplFiles while pruning entries originating from replaced/deleted files.
    const prunedTraitTargets = new Set<number>();
    for (const [ownerId, members] of this.externalMembers) {
      const ownerDecl = this.decls[ownerId];
      if (!ownerDecl || replacedFileIds.has(ownerDecl.file)) continue;
      const kept = members.filter((mid) => {
        const md = this.decls[mid];
        return md !== undefined && !replacedFileIds.has(md.file);
      });
      if (kept.length > 0) ix.externalMembers.set(ownerId, kept);
    }
    for (const [k, srcFileId] of this.extraImplFiles) {
      const sep = k.indexOf('\0');
      const targetId = Number(k.slice(0, sep));
      const traitName = k.slice(sep + 1);
      const targetDecl = this.decls[targetId];
      if (!targetDecl || replacedFileIds.has(targetDecl.file)) continue;
      if (replacedFileIds.has(srcFileId)) {
        const copy = mutableDecl(targetId);
        const idx = copy.impls.indexOf(traitName);
        if (idx >= 0) copy.impls.splice(idx, 1);
        prunedTraitTargets.add(targetId);
        continue;
      }
      ix.extraImplFiles.set(k, srcFileId);
    }

    // 4. Scan ONLY dirty non-deleted code files.
    const dirtyScans: { fileId: number; scan: FileScan }[] = [];
    const dirtyFileIds = new Set<number>();
    const dirtyLangs = new Set<string>();
    const dirtyNames = new Set<string>();
    const dirtyTypeOrFieldNames = new Set<string>();
    const dirtyGoDirs = new Set<string>();
    const dirtyRustFiles = new Set<number>();
    const dirtyStems = new Set<string>();
    const recordStem = (p: string): void => {
      const base = p.split('/').pop() ?? '';
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      if (stem) dirtyStems.add(stem);
      if (base === 'mod.rs' || base === '__init__.py' || base.startsWith('index.')) {
        const parent = posix.dirname(p).split('/').pop();
        if (parent && parent !== '.') dirtyStems.add(parent);
      }
    };

    for (const oldFid of replacedFileIds) {
      const oldF = this.files[oldFid] as FileInfo;
      dirtyLangs.add(oldF.lang);
      recordStem(oldF.path);
      if (oldF.lang === 'go') dirtyGoDirs.add(posix.dirname(oldF.path));
      for (let id = oldF.firstDecl; id < oldF.firstDecl + oldF.declCount; id++) {
        const d = this.decls[id] as Decl;
        if (d.local && !d.member) continue;
        dirtyNames.add(d.name);
        if (
          SymbolIndex.isTypeDecl(d.kind) ||
          d.kind === 'property' ||
          d.kind === 'module' ||
          (d.callable && d.base !== null)
        ) {
          dirtyTypeOrFieldNames.add(d.name);
          if (d.container !== null) {
            const parent = this.decls[d.container];
            if (parent) dirtyTypeOrFieldNames.add(parent.name);
          }
        }
      }
    }

    for (const [p, ov] of sanitized.overrides) {
      if (langOf(p) === null) continue;
      recordStem(p);
      if (ov.size > maxFileBytes) {
        ix.stats.skippedFiles++;
        unfinished.push({ path: p, why: 'size' });
        continue;
      }
      const scan = scanFile(p, ov.text, options.maxTokensPerFile);
      if (!scan) continue;
      if (scan.truncated) {
        ix.stats.truncatedFiles++;
        unfinished.push({ path: p, why: 'part' });
      }
      const fileId = ix.files.length;
      const baseDeclId = ix.decls.length;
      ix.fileIds.set(scan.path, fileId);
      dirtyFileIds.add(fileId);
      dirtyLangs.add(scan.lang);
      if (scan.lang === 'go') dirtyGoDirs.add(posix.dirname(scan.path));
      if (scan.lang === 'rust') dirtyRustFiles.add(fileId);
      const imports = scan.imports.map((m) => ({
        ...m,
        local: own(m.local),
        imported: own(m.imported),
        from: own(m.from),
      }));
      const reexports = scan.reexports.map((r) => ({
        from: own(r.from),
        names: r.names ? new Map([...r.names].map(([k, v]) => [own(k), own(v)])) : null,
      }));
      ix.files.push({
        path: scan.path,
        lang: scan.lang,
        test: isTestPath(scan.path),
        firstDecl: baseDeclId,
        declCount: scan.decls.length,
        firstSite: 0,
        siteCount: 0,
        firstRef: 0,
        refCount: 0,
        imports,
        reexports,
        defaultExport: scan.defaultExport ? own(scan.defaultExport) : null,
        pkg: ix.pkgOf(scan.path),
      });
      for (const d of scan.decls) {
        const name = own(d.name);
        const decl: Decl = {
          id: baseDeclId + d.id,
          file: fileId,
          name,
          qualified: d.qualified === d.name ? name : own(d.qualified),
          kind: d.kind,
          line: d.line,
          endLine: d.endLine,
          container: d.container === null ? null : baseDeclId + d.container,
          local: d.local,
          callable: d.callable,
          member: d.member,
          exported: d.exported,
          base: d.base ? own(d.base) : null,
          impls: (d.impls ?? []).map(own),
        };
        ix.decls.push(decl);
        const list = ix.declsByName.get(decl.name);
        if (list) list.push(decl.id);
        else ix.declsByName.set(decl.name, [decl.id]);
        if (!decl.local || decl.member) {
          dirtyNames.add(decl.name);
          if (
            SymbolIndex.isTypeDecl(decl.kind) ||
            decl.kind === 'property' ||
            decl.kind === 'module' ||
            (decl.callable && decl.base !== null)
          ) {
            dirtyTypeOrFieldNames.add(decl.name);
            if (decl.container !== null) {
              const parent = ix.decls[decl.container];
              if (parent) dirtyTypeOrFieldNames.add(parent.name);
            }
          }
        }
      }
      dirtyScans.push({ fileId, scan });
    }

    // 5. Overlay Pass 1.5: re-link dirty/impacted Rust impl blocks, Go receiver methods, and Go structural interfaces.
    const extraImpactedCleanFiles = new Set<number>();
    const hasRustChange =
      dirtyRustFiles.size > 0 ||
      [...replacedFileIds].some((fid) => (this.files[fid] as FileInfo).lang === 'rust');
    const hasGoChange = dirtyGoDirs.size > 0;

    if (hasRustChange) {
      // Link Rust `impl` blocks in dirty files AND clean Rust `impl` blocks targeting a dirty Rust type.
      const rustImplCandidates: Decl[] = [];
      for (const fid of dirtyRustFiles) {
        const f = ix.files[fid] as FileInfo;
        for (let id = f.firstDecl; id < f.firstDecl + f.declCount; id++) {
          const d = ix.decls[id] as Decl;
          if (d.kind === 'impl') rustImplCandidates.push(d);
        }
      }
      this.ensureDeclsByName();
      for (const name of dirtyTypeOrFieldNames) {
        for (const id of this.declsByName.get(name) ?? []) {
          const d = this.decls[id] as Decl;
          if (d.kind !== 'impl' || replacedFileIds.has(d.file)) continue;
          if ((this.files[d.file] as FileInfo).lang === 'rust') rustImplCandidates.push(d);
        }
      }
      for (const d of rustImplCandidates) {
        const f = ix.files[d.file] as FileInfo;
        const resolved = ix.resolveName(d.file, d.name, d.container, false, true);
        if (resolved.target === null || resolved.target === d.id) continue;
        const target = mutableDecl(resolved.target);
        if (target.kind !== 'class' && target.kind !== 'type') continue;
        for (const traitName of d.impls) {
          if (!target.impls.includes(traitName) && target.impls.length < 256)
            target.impls.push(traitName);
          if (!ix.extraImplFiles.has(`${target.id}\0${traitName}`))
            ix.extraImplFiles.set(`${target.id}\0${traitName}`, d.file);
        }
        for (let k = f.firstDecl; k < f.firstDecl + f.declCount; k++) {
          const m = ix.decls[k] as Decl;
          if (m.container === d.id && m.member) {
            const list = ix.externalMembers.get(target.id);
            if (!list) ix.externalMembers.set(target.id, [m.id]);
            else if (!list.includes(m.id)) list.push(m.id);
          }
        }
      }
    }

    if (hasGoChange) {
      // Re-link Go receiver methods in dirty files and clean files sharing a dirty Go package directory.
      const ownersOf = new Map<string, number[]>();
      for (let fid = 0; fid < ix.files.length; fid++) {
        if (replacedFileIds.has(fid)) continue;
        const f = ix.files[fid] as FileInfo;
        if (f.lang !== 'go') continue;
        const dir = posix.dirname(f.path);
        if (!dirtyFileIds.has(fid) && !dirtyGoDirs.has(dir)) continue;
        if (fid < this.files.length) extraImpactedCleanFiles.add(fid);
        for (let id = f.firstDecl; id < f.firstDecl + f.declCount; id++) {
          const raw = ix.decls[id] as Decl;
          if (!raw.member || !raw.callable) continue;
          const dot = raw.qualified.indexOf('.');
          if (dot <= 0) continue;
          // Detach if previously pointing to a replaced Go struct file.
          if (raw.container !== null) {
            const curOwner = ix.decls[raw.container];
            if (!curOwner || replacedFileIds.has(curOwner.file)) {
              const copy = mutableDecl(id);
              copy.container = null;
            } else {
              continue;
            }
          }
          const ownerName = raw.qualified.slice(0, dot);
          const key = `${dir}\0${ownerName}`;
          let owners = ownersOf.get(key);
          if (!owners) {
            owners = ix.declIdsNamed(ownerName).filter((oid) => {
              const od = ix.decls[oid] as Decl;
              const of = ix.files[od.file] as FileInfo;
              return (
                od.container === null &&
                (od.kind === 'class' || od.kind === 'type') &&
                of.lang === 'go' &&
                posix.dirname(of.path) === dir
              );
            });
            ownersOf.set(key, owners);
          }
          if (owners.length === 1) {
            const ownerId = owners[0] as number;
            const copy = mutableDecl(id);
            copy.container = ownerId;
            if ((ix.decls[ownerId] as Decl).file !== copy.file) {
              const list = ix.externalMembers.get(ownerId);
              if (!list) ix.externalMembers.set(ownerId, [copy.id]);
              else if (!list.includes(copy.id)) list.push(copy.id);
            }
          }
        }
      }
      // Which struct satisfies which interface is found anew: a method can stand in another file, also in that
      // of an embedded struct.
      const before: { id: number; name: string }[] = [];
      for (const key of [...ix.extraImplFiles.keys()]) {
        const sep = key.indexOf('\0');
        const id = Number(key.slice(0, sep));
        const name = key.slice(sep + 1);
        if ((ix.files[(ix.decls[id] as Decl).file] as FileInfo).lang !== 'go') continue;
        const copy = mutableDecl(id);
        copy.impls = copy.impls.filter((other) => other !== name);
        ix.extraImplFiles.delete(key);
        before.push({ id, name });
      }
      ix.linkGoInterfaces(replacedFileIds, mutableDecl);
      for (const { id, name } of before)
        if (!ix.extraImplFiles.has(`${id}\0${name}`)) prunedTraitTargets.add(id);
    }

    // 6. Identify clean base files whose call sites could change due to dirty edits.
    const reresolvedFileIds = new Set<number>();
    const addImpacted = (fid: number): void => {
      if (fid >= 0 && fid < this.files.length && !replacedFileIds.has(fid)) {
        reresolvedFileIds.add(fid);
        shadowedSiteFileIds.add(fid);
      }
    };
    for (const fid of extraImpactedCleanFiles) addImpacted(fid);

    // 6a. Clean files with sites that previously targeted an old decl in a modified/deleted file.
    this.ensureSiteMaps();
    for (const oldFid of replacedFileIds) {
      const oldF = this.files[oldFid] as FileInfo;
      for (let id = oldF.firstDecl; id < oldF.firstDecl + oldF.declCount; id++) {
        for (const r of this.sitesByTarget.get(id) ?? []) {
          addImpacted(this.sites.get(r, S_FILE));
        }
      }
    }
    // 6b. Clean files with sites targeting pruned trait/interface owners or open sites matching dirty decl names.
    for (const targetId of prunedTraitTargets) {
      for (const r of this.sitesByTarget.get(targetId) ?? [])
        addImpacted(this.sites.get(r, S_FILE));
    }
    this.ensureNameIds();
    this.ensureDeclsByName();
    for (const name of dirtyNames) {
      const baseNid = this.nameIds.get(name);
      if (baseNid !== undefined) {
        for (const r of this.openSitesByName.get(baseNid) ?? []) {
          const fid = this.sites.get(r, S_FILE);
          if (dirtyLangs.has((this.files[fid] as FileInfo).lang)) addImpacted(fid);
        }
      }
      const existingIds = this.declsByName.get(name);
      if (existingIds && existingIds.length <= 64) {
        for (const id of existingIds) {
          for (const r of this.sitesByTarget.get(id) ?? []) {
            const fid = this.sites.get(r, S_FILE);
            if (dirtyLangs.has((this.files[fid] as FileInfo).lang)) addImpacted(fid);
          }
        }
      }
    }
    // 6c. Clean files referencing dirty types, traits, interfaces, structs, fields, or modules.
    if (dirtyTypeOrFieldNames.size > 0) this.ensureRefMaps();
    for (const name of dirtyTypeOrFieldNames) {
      const baseNid = this.nameIds.get(name);
      if (baseNid === undefined) continue;
      const rows = this.refsByName.get(baseNid);
      if (!rows || rows.length > 512) continue;
      for (const r of rows) {
        const fid = this.refsCols.get(r, R_FILE);
        if (dirtyLangs.has((this.files[fid] as FileInfo).lang)) addImpacted(fid);
      }
    }
    // 6d. Clean files importing a dirty module stem, wildcard Rust import, or changed manifest package/crate.
    for (let fid = 0; fid < this.files.length; fid++) {
      if (replacedFileIds.has(fid) || reresolvedFileIds.has(fid)) continue;
      const f = this.files[fid] as FileInfo;
      if (!manifestChanged && !dirtyLangs.has(f.lang)) continue;
      let hit = false;
      for (const m of f.imports) {
        if (m.local === '*' && m.imported === '*' && hasRustChange && f.lang === 'rust') {
          hit = true;
          break;
        }
        if (dirtyNames.has(m.imported) || dirtyNames.has(m.local)) {
          hit = true;
          break;
        }
        for (const stem of dirtyStems) {
          if (m.from.includes(stem)) {
            hit = true;
            break;
          }
        }
        if (hit) break;
        if (manifestChanged) {
          for (const mn of changedManifestNames) {
            if (m.from === mn || m.from.startsWith(`${mn}/`) || m.from.startsWith(`${mn}::`)) {
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
      }
      if (!hit && f.reexports.length > 0) {
        for (const re of f.reexports) {
          for (const stem of dirtyStems) {
            if (re.from.includes(stem)) {
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
      }
      if (hit) addImpacted(fid);
    }

    // 7. Resolve calls & record refs for dirty files, plus re-resolve calls for impacted clean files.
    let work = 0;
    let resolving = performance.now() <= deadline;
    /** After each file, because a walk inside it also ends with the time, and then answers less. */
    const finish = (path: string, calls: number): void => {
      if (resolving && performance.now() > deadline) resolving = false;
      if (!resolving && calls > 0) unfinished.push({ path, why: 'time' });
    };
    const resolveAndPush = (fileId: number, c: RawCall, caller: number | null): void => {
      if (++work % DEADLINE_EVERY === 0 && resolving && performance.now() > deadline) {
        resolving = false;
      }
      const r = resolving
        ? ix.resolve(fileId, c, caller)
        : { target: null, how: 'none' as How, candidates: 0 };
      const nameId = ix.intern(c.name);
      const recvId = c.receiver === null ? -1 : ix.intern(c.receiver);
      const row = ix.sites.push(
        fileId,
        c.line,
        nameId,
        QUALS.indexOf(c.qual),
        recvId,
        caller ?? -1,
        r.target ?? -1,
        HOWS.indexOf(r.how),
        r.candidates,
      );
      ix.stats.resolved[r.how]++;
      if (r.target !== null) push(ix.sitesByTarget, r.target, row);
      else push(ix.openSitesByName, nameId, row);
      if (caller !== null) push(ix.sitesByCaller, caller, row);
    };

    for (const { fileId, scan } of dirtyScans) {
      const f = ix.files[fileId] as FileInfo;
      const baseDeclId = f.firstDecl;
      const firstSite = ix.sites.length;
      for (const c of scan.calls) {
        const caller = c.container === null ? null : baseDeclId + c.container;
        resolveAndPush(fileId, c, caller);
      }
      finish(f.path, scan.calls.length);
      const siteCount = ix.sites.length - firstSite;
      f.firstSite = firstSite;
      f.siteCount = siteCount;
      ix.overlayFileSiteRange!.set(fileId, { first: firstSite, count: siteCount });
      const firstRef = ix.refsCols.length;
      for (const r of scan.refs) {
        if (!ix.hasDeclName(r.name)) continue;
        const nameId = ix.intern(r.name);
        const row = ix.refsCols.push(
          fileId,
          r.line,
          nameId,
          r.container === null ? -1 : baseDeclId + r.container,
          r.member ? 1 : 0,
        );
        push(ix.refsByName, nameId, row);
      }
      f.firstRef = firstRef;
      f.refCount = ix.refsCols.length - firstRef;
    }

    for (const cleanFid of reresolvedFileIds) {
      const f = this.files[cleanFid] as FileInfo;
      const firstSite = ix.sites.length;
      const bs = this.sites;
      for (let r = f.firstSite; r < f.firstSite + f.siteCount; r++) {
        const recvId = bs.get(r, S_RECV);
        const callerId = bs.get(r, S_CALLER);
        const c: RawCall = {
          line: bs.get(r, S_LINE),
          name: this.names[bs.get(r, S_NAME)] as string,
          qual: QUALS[bs.get(r, S_QUAL)] as RawCall['qual'],
          receiver: recvId < 0 ? null : (this.names[recvId] as string),
          container: null,
        };
        resolveAndPush(cleanFid, c, callerId < 0 ? null : callerId);
      }
      finish(f.path, f.siteCount);
      ix.overlayFileSiteRange!.set(cleanFid, {
        first: firstSite,
        count: ix.sites.length - firstSite,
      });
    }

    if (unfinished.length > 0) {
      ix.stats.unfinished = unfinished;
      if (unfinished.some(({ why }) => why !== 'part')) ix.stats.partial = true;
      if (unfinished.some(({ why }) => why === 'time')) ix.stats.outOfTime = true;
    }
    ix.deadlineAt = Number.POSITIVE_INFINITY;
    ix.exportedMemo.clear();
    ix.moduleMemo.clear();
    ix.inDirMemo.clear();
    ix.uniqueMemo.clear();
    ix.memberMemo.clear();
    ix.pySuffixes = null;
    ix.declsByFileName.length = 0;
    ix.sites.trim();
    ix.refsCols.trim();
    ix.stats.files = ix.fileIds.size;
    ix.stats.decls = ix.decls.length;
    ix.stats.calls = ix.sites.length;
    ix.stats.refs = ix.refsCols.length;
    ix.stats.ms = Math.round(performance.now() - t0);
    ix.stats.approxBytes =
      (ix.decls.length - this.decls.length) * BYTES_PER_DECL +
      ix.sites.length * BYTES_PER_SITE +
      ix.refsCols.length * BYTES_PER_REF +
      ix.names.reduce((a, n) => a + 2 * n.length + 60, 0);
    return ix;
  }

  /** The index of the commit below the edits, or this one. */
  get committed(): SymbolIndex {
    return this.baseIndex ?? this;
  }

  /** True when this declaration belongs to an active (non-replaced, non-deleted) file. */
  isDeclActive(d: Decl): boolean {
    return !this.isReplacedFile(d.file);
  }

  /** All active declarations defined in a single repository-relative file path. */
  declsInFile(path: string): Decl[] {
    const fid = this.fileIds.get(path);
    if (fid === undefined || this.isReplacedFile(fid)) return [];
    const f = this.files[fid] as FileInfo;
    const out: Decl[] = [];
    for (let id = f.firstDecl; id < f.firstDecl + f.declCount; id++) {
      out.push(this.decls[id] as Decl);
    }
    return out;
  }

  /**
   * Builds an incremental `SymbolIndex` for `targetSnapshot` by re-scanning only files that differ
   * between `refSnapshot` (the snapshot this index was built from) and `targetSnapshot`.
   * Falls back to a full `SymbolIndex.build` when too many files changed or when `this` is already
   * an overlay index.
   */
  withSnapshotDiff(
    refSnapshot: SnapshotLike,
    targetSnapshot: SnapshotLike,
    options: WorkingTreeSymbolOverlayOptions = {},
  ): SymbolIndex {
    if (this.baseIndex || this.stats.partial) {
      return SymbolIndex.build(targetSnapshot, {
        ...(this.sourceId ? { sourceId: this.sourceId } : {}),
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        ...(options.maxTokensPerFile ? { maxTokensPerFile: options.maxTokensPerFile } : {}),
        ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}),
      });
    }
    const refByPath = new Map<string, { sha256?: string; size?: number }>();
    for (const f of refSnapshot.manifest.files) refByPath.set(f.path, f);
    const targetPaths = new Set<string>();
    const changedPaths: string[] = [];
    for (const f of targetSnapshot.manifest.files) {
      targetPaths.add(f.path);
      const prev = refByPath.get(f.path);
      if (!prev || !prev.sha256 || !f.sha256 || prev.sha256 !== f.sha256 || prev.size !== f.size) {
        changedPaths.push(f.path);
      }
    }
    const deleted: string[] = [];
    for (const p of refByPath.keys()) {
      if (!targetPaths.has(p)) deleted.push(p);
    }
    if (changedPaths.length === 0 && deleted.length === 0) return this;
    const deltaLimit = Math.max(250, Math.floor(this.files.length * 0.4));
    if (changedPaths.length > deltaLimit) {
      return SymbolIndex.build(targetSnapshot, {
        ...(this.sourceId ? { sourceId: this.sourceId } : {}),
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        ...(options.maxTokensPerFile ? { maxTokensPerFile: options.maxTokensPerFile } : {}),
        ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}),
      });
    }
    const overrides: Record<string, string> = {};
    for (const p of changedPaths) {
      const read = targetSnapshot.read(p);
      if (read) overrides[p] = read.text;
    }
    return this.withWorkingTreeOverlay(
      { overrides, deleted },
      {
        ...options,
        basePaths: new Set(refByPath.keys()),
        targetCommit: targetSnapshot.commit,
        markWorkingTree: false,
      },
    );
  }
}

function push(map: Map<number, number[]>, key: number, value: number): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const WHY = {
  time: 'the time ran out before the calls in it were followed, so what depends on the change can be missing',
  size: 'left out, because it is too large or its name differs from another one only in capital letters',
  part: 'too long, so only the first part of it was looked at',
} as const;

/**
 * What a review cannot answer for because the index of names stopped early, for its list `notRead`:
 * each changed file and each user of one that was not finished, and in one line that files of the
 * commit are missing.
 */
export function cutShort(symbols: SymbolIndex): NotRead[] {
  const files = (symbols.stats.unfinished ?? []).map(({ path, why }) => ({
    path,
    reason: WHY[why],
  }));
  const { partial, skippedFiles } = symbols.committed.stats;
  if (!partial) return files;
  const what =
    skippedFiles > 0
      ? `${skippedFiles.toLocaleString('en-US')} ${skippedFiles === 1 ? 'file of this repository is' : 'files of this repository are'} missing in the index of names`
      : 'not every call in this repository was followed';
  return [
    ...files,
    { path: null, reason: `${what}, so what depends on the change can be missing` },
  ];
}

/** What a person has to know when files are missing in the index of names. Empty when it is whole. */
export function symbolIndexNotes({ stats }: SymbolIndex): string[] {
  if (!stats.partial && stats.truncatedFiles === 0) return [];
  const files = (n: number): string => `${n.toLocaleString('en-US')} ${n === 1 ? 'file' : 'files'}`;
  const notes: string[] = [];
  if (stats.partial)
    notes.push(
      `${
        stats.outOfTime
          ? 'Salidium ran out of time while it read the names in this repository.'
          : 'This repository has more names than Salidium keeps.'
      } ${stats.skippedFiles > 0 ? `${files(stats.skippedFiles)} ${stats.skippedFiles === 1 ? 'is' : 'are'} missing in this answer.` : 'Some calls are missing in this answer.'}`,
    );
  if (stats.truncatedFiles > 0)
    notes.push(
      `${files(stats.truncatedFiles)} ${stats.truncatedFiles === 1 ? 'was' : 'were'} too long and read only in part.`,
    );
  return notes;
}
