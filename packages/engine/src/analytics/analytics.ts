/**
 * Deterministic, snapshot-only repository intelligence and architecture analytics.
 *
 * Reads strictly from `snapshot.manifest.files` and bounded `snapshot.read` calls: never touches
 * the filesystem directly, never executes code, and never exposes paths that fail `safeRelPath`,
 * `excludeReason`, `overlaySensitiveEntry`, or scope `prefixes`.
 */
import {
  excludeReason,
  isTestLikePath,
  overlaySensitiveEntry,
  type ReadRange,
  safeRelPath,
} from '@salidium/views';
import { followsImports } from '../links/import-map.ts';
import { importFamily, type RepoImports, readRepoImports } from '../links/repo-imports.ts';
import type { ManifestFile, OpenSnapshot } from '../repo/snapshot.ts';
export interface ToolOutcome {
  ok: boolean;
  text: string;
  looked: readonly unknown[];
  shown: readonly ReadRange[];
  verifiedNumbers?: readonly number[];
}

export interface LanguageStat {
  language: string;
  files: number;
  lines: number;
  primaryPath: string;
  primaryLines: number;
}

export interface DirectoryStat {
  directory: string;
  files: number;
  lines: number;
  primaryPath: string;
  primaryLines: number;
}

export interface LargestFileStat {
  path: string;
  lines: number;
  language: string;
  isTest: boolean;
}

export interface RepoStatsSummary {
  pathPrefix: string;
  totalFiles: number;
  totalLines: number;
  productFiles: number;
  productLines: number;
  testFiles: number;
  testLines: number;
  languages: LanguageStat[];
  directories: DirectoryStat[];
  largestFiles: LargestFileStat[];
}

const MAX_LANGUAGES = 12;
const MAX_DIRECTORIES = 12;
const MAX_LARGEST_FILES = 10;

const ARCH_MAX_MODULES = 24;
const ARCH_MAX_EDGES = 24;

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function inScopePrefixes(path: string, prefixes?: readonly string[]): boolean {
  // An empty list is a command without `--prefix`: all folders, as everywhere else in the engine.
  if (prefixes === undefined || prefixes.length === 0) return true;
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

function normalizePrefix(
  raw?: string,
): { ok: true; prefix: string } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, prefix: '' };
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === './') return { ok: true, prefix: '' };
  const cleaned = trimmed.replace(/^\.\//, '').replace(/\/+$/, '');
  if (cleaned === '' || cleaned === '.') return { ok: true, prefix: '' };
  if (safeRelPath(cleaned) !== cleaned) {
    return {
      ok: false,
      error:
        'prefix must be a repository-relative folder path without leading slash or .. segments',
    };
  }
  return { ok: true, prefix: cleaned };
}

function safeLineCount(f: ManifestFile): number {
  return Number.isSafeInteger(f.lines) && f.lines >= 0 ? f.lines : 0;
}

function isAllowedManifestFile(
  path: string,
  prefixes?: readonly string[],
  pathPrefix = '',
): boolean {
  if (safeRelPath(path) !== path) return false;
  if (excludeReason(path) !== null || overlaySensitiveEntry(path)) return false;
  if (!inScopePrefixes(path, prefixes)) return false;
  if (pathPrefix !== '' && path !== pathPrefix && !path.startsWith(`${pathPrefix}/`)) return false;
  return true;
}

interface CachedSnapshotEntry<T> {
  fp: string;
  filesRef: readonly ManifestFile[];
  readRef: OpenSnapshot['read'];
  value: T;
}

const MAX_SNAPSHOT_CACHE_KEYS = 16;

function snapshotFingerprint(snapshot: OpenSnapshot): string {
  const files = snapshot.manifest.files;
  const len = files.length;
  const wtRev = (snapshot as { workingTreeRevision?: number }).workingTreeRevision ?? -1;
  if (len === 0) return `${snapshot.commit}\u0000${snapshot.dir}\u0000${wtRev}\u00000`;
  if (Object.isFrozen(files)) {
    const f0 = files[0]!;
    const fLast = files[len - 1]!;
    return `${snapshot.commit}\u0000${snapshot.dir}\u0000${wtRev}\u0000${len}\u0000${f0.path}:${f0.lines}\u0000${fLast.path}:${fLast.lines}`;
  }
  // For non-frozen snapshots (e.g. mutable test mocks), hash all entries when small (<= 64)
  // or 16 evenly-spaced samples when large so in-place mutations invalidate the cache safely in O(1).
  let h = len * 2654435761;
  const step = len <= 64 ? 1 : Math.max(1, Math.floor(len / 16));
  for (let i = 0; i < len; i += step) {
    const f = files[i]!;
    const p = f.path;
    h = Math.imul(h ^ (f.lines | 0) ^ (f.size | 0) ^ p.length, 2654435761) >>> 0;
    if (p.length > 0) {
      h = Math.imul(h ^ p.charCodeAt(0) ^ p.charCodeAt(p.length - 1), 2246822519) >>> 0;
    }
  }
  const fLast = files[len - 1]!;
  h = Math.imul(h ^ (fLast.lines | 0) ^ (fLast.size | 0) ^ fLast.path.length, 2654435761) >>> 0;
  return `${snapshot.commit}\u0000${snapshot.dir}\u0000${wtRev}\u0000${len}\u0000${h}\u0000${files[0]!.path}\u0000${fLast.path}`;
}

function getSnapshotCached<T>(
  cache: WeakMap<OpenSnapshot, Map<string, CachedSnapshotEntry<T>>>,
  snapshot: OpenSnapshot,
  key: string,
  fp: string,
): { hit: true; value: T } | { hit: false } {
  const byKey = cache.get(snapshot);
  const entry = byKey?.get(key);
  if (
    entry &&
    entry.fp === fp &&
    entry.filesRef === snapshot.manifest.files &&
    entry.readRef === snapshot.read
  ) {
    return { hit: true, value: entry.value };
  }
  return { hit: false };
}

function setSnapshotCached<T>(
  cache: WeakMap<OpenSnapshot, Map<string, CachedSnapshotEntry<T>>>,
  snapshot: OpenSnapshot,
  key: string,
  fp: string,
  value: T,
): void {
  let byKey = cache.get(snapshot);
  if (!byKey) {
    byKey = new Map();
    cache.set(snapshot, byKey);
  }
  if (!byKey.has(key) && byKey.size >= MAX_SNAPSHOT_CACHE_KEYS) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) byKey.delete(oldest);
  }
  byKey.set(key, {
    fp,
    filesRef: snapshot.manifest.files,
    readRef: snapshot.read,
    value,
  });
}

const ELIGIBLE_FILES_CACHE = new WeakMap<
  OpenSnapshot,
  Map<string, CachedSnapshotEntry<ManifestFile[]>>
>();

function eligibleFilesOf(
  snapshot: OpenSnapshot,
  options?: { pathPrefix?: string; prefixes?: readonly string[] },
): ManifestFile[] {
  const pathPrefix = options?.pathPrefix ?? '';
  const prefixes = options?.prefixes;
  const cacheKey = `${pathPrefix}\0${prefixes ? prefixes.join('\u0001') : '*'}`;
  const fp = snapshotFingerprint(snapshot);
  const cached = getSnapshotCached(ELIGIBLE_FILES_CACHE, snapshot, cacheKey, fp);
  if (cached.hit) return cached.value;
  const out: ManifestFile[] = [];
  for (const f of snapshot.manifest.files) {
    if (isAllowedManifestFile(f.path, prefixes, pathPrefix)) out.push(f);
  }
  setSnapshotCached(ELIGIBLE_FILES_CACHE, snapshot, cacheKey, fp, out);
  return out;
}

const EXT_LANGUAGE: Readonly<Record<string, string>> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  rs: 'Rust',
  css: 'CSS',
  scss: 'CSS',
  sass: 'CSS',
  less: 'CSS',
  html: 'HTML',
  htm: 'HTML',
  json: 'JSON',
  jsonc: 'JSON',
  json5: 'JSON',
  md: 'Markdown',
  mdx: 'Markdown',
  markdown: 'Markdown',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  fish: 'Shell',
  sql: 'SQL',
  py: 'Python',
  pyi: 'Python',
  go: 'Go',
  yml: 'YAML',
  yaml: 'YAML',
  toml: 'TOML',
  java: 'Java',
  c: 'C/C++',
  h: 'C/C++',
  cc: 'C/C++',
  cpp: 'C/C++',
  cxx: 'C/C++',
  hpp: 'C/C++',
  hh: 'C/C++',
  cs: 'C#',
  swift: 'Swift',
  kt: 'Kotlin',
  kts: 'Kotlin',
  rb: 'Ruby',
  php: 'PHP',
  proto: 'Protobuf',
};

/** Infers a human-readable language label from a repository-relative file path. */
export function inferLanguage(path: string): string {
  const slash = path.lastIndexOf('/');
  const base = (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1);
    const mapped = EXT_LANGUAGE[ext];
    if (mapped) return mapped;
  }
  if (base === 'makefile' || base === 'gnumakefile') return 'Shell';
  return 'Config/Other';
}

const PRIMARY_CODE_EXTS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'rs',
  'py',
  'pyi',
  'go',
  'java',
  'c',
  'cc',
  'cpp',
  'cxx',
  'h',
  'hpp',
  'hh',
  'cs',
  'swift',
  'kt',
  'kts',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'sql',
  'css',
  'scss',
  'html',
  'vue',
  'svelte',
]);

const LOCK_OR_DATA_EXTS = new Set([
  'json',
  'jsonc',
  'json5',
  'lock',
  'yaml',
  'yml',
  'toml',
  'xml',
  'csv',
  'txt',
  'md',
  'mdx',
  'markdown',
  'rst',
]);

const LOCK_BASENAME_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.lock|poetry\.lock|gemfile\.lock|composer\.lock|bun\.lockb?|uv\.lock|flake\.lock|pipfile\.lock|go\.sum|package\.resolved)$/i;

function pathExtLower(path: string): string {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Returns true for JSON files and dependency lockfiles that should be deprioritized as representative code fallbacks. */
export function isJsonOrLockPath(path: string): boolean {
  if (LOCK_BASENAME_RE.test(path)) return true;
  const ext = pathExtLower(path);
  return ext === 'json' || ext === 'jsonc' || ext === 'json5' || ext === 'lock';
}

function fallbackFileTier(path: string): number {
  const ext = pathExtLower(path);
  const testLike = isTestLikePath(path);
  const isCode = PRIMARY_CODE_EXTS.has(ext);
  const isJsonLock = isJsonOrLockPath(path);
  if (!testLike && isCode) return 0;
  if (!testLike && !isJsonLock && !LOCK_OR_DATA_EXTS.has(ext)) return 1;
  if (testLike && isCode) return 2;
  if (!isJsonLock) return 3;
  if (!LOCK_BASENAME_RE.test(path) && ext !== 'lock') return 4;
  return 5;
}

/** Picks the best representative file from `stats`, preferring non-test code over JSON/lock/test files. */
export function pickRepresentativeFile(
  stats: RepoStatsSummary,
  allow?: (path: string) => boolean,
): { path: string; lines: number; language: string } | null {
  const seen = new Set<string>();
  const candidates: { path: string; lines: number; language: string; tier: number }[] = [];
  const add = (path: string, lines: number, language: string): void => {
    if (lines < 1 || seen.has(path)) return;
    if (allow && !allow(path)) return;
    seen.add(path);
    candidates.push({ path, lines, language, tier: fallbackFileTier(path) });
  };
  for (const f of stats.largestFiles) add(f.path, f.lines, f.language);
  for (const d of stats.directories)
    add(d.primaryPath, d.primaryLines, inferLanguage(d.primaryPath));
  for (const l of stats.languages) add(l.primaryPath, l.primaryLines, l.language);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.tier - b.tier || b.lines - a.lines || cmpStr(a.path, b.path));
  const best = candidates[0]!;
  return { path: best.path, lines: best.lines, language: best.language };
}

function directoryBucket(path: string, pathPrefix: string): string {
  let rel = path;
  if (pathPrefix !== '') {
    if (path === pathPrefix) return '(root)';
    if (path.startsWith(`${pathPrefix}/`)) rel = path.slice(pathPrefix.length + 1);
  }
  const slash = rel.indexOf('/');
  return slash >= 0 ? rel.slice(0, slash) : '(root)';
}

const REPO_STATS_CACHE = new WeakMap<
  OpenSnapshot,
  Map<string, CachedSnapshotEntry<RepoStatsSummary>>
>();

/** Computes exact deterministic repository metrics from a snapshot manifest. */
export function computeRepoStats(
  snapshot: OpenSnapshot,
  options?: { pathPrefix?: string; prefixes?: readonly string[] },
): RepoStatsSummary {
  const norm = normalizePrefix(options?.pathPrefix);
  const pathPrefix = norm.ok ? norm.prefix : '';
  const cacheKey = `${pathPrefix}\0${options?.prefixes ? options.prefixes.join('\u0001') : '*'}`;
  const fp = snapshotFingerprint(snapshot);
  const cached = getSnapshotCached(REPO_STATS_CACHE, snapshot, cacheKey, fp);
  if (cached.hit) return cached.value;
  const files = norm.ok
    ? eligibleFilesOf(snapshot, { pathPrefix, prefixes: options?.prefixes })
    : [];

  let totalFiles = 0;
  let totalLines = 0;
  let productFiles = 0;
  let productLines = 0;
  let testFiles = 0;
  let testLines = 0;

  const langMap = new Map<string, LanguageStat>();
  const dirMap = new Map<string, DirectoryStat & { primaryTier: number }>();
  const largestFiles: LargestFileStat[] = [];

  for (const f of files) {
    const lines = safeLineCount(f);
    const isTest = isTestLikePath(f.path);
    const language = inferLanguage(f.path);
    const directory = directoryBucket(f.path, pathPrefix);
    const tier = fallbackFileTier(f.path);

    totalFiles++;
    totalLines += lines;
    if (isTest) {
      testFiles++;
      testLines += lines;
    } else {
      productFiles++;
      productLines += lines;
    }

    const lang = langMap.get(language);
    if (!lang) {
      langMap.set(language, {
        language,
        files: 1,
        lines,
        primaryPath: f.path,
        primaryLines: lines,
      });
    } else {
      lang.files++;
      lang.lines += lines;
      const curTest = isTestLikePath(lang.primaryPath);
      const curLock = LOCK_BASENAME_RE.test(lang.primaryPath);
      const nextLock = LOCK_BASENAME_RE.test(f.path);
      const betterLangPrimary =
        (curLock && !nextLock) ||
        (curLock === nextLock && curTest && !isTest) ||
        (curLock === nextLock &&
          curTest === isTest &&
          (lines > lang.primaryLines ||
            (lines === lang.primaryLines && f.path < lang.primaryPath)));
      if (betterLangPrimary) {
        lang.primaryPath = f.path;
        lang.primaryLines = lines;
      }
    }

    const dir = dirMap.get(directory);
    if (!dir) {
      dirMap.set(directory, {
        directory,
        files: 1,
        lines,
        primaryPath: f.path,
        primaryLines: lines,
        primaryTier: tier,
      });
    } else {
      dir.files++;
      dir.lines += lines;
      if (
        tier < dir.primaryTier ||
        (tier === dir.primaryTier &&
          (lines > dir.primaryLines || (lines === dir.primaryLines && f.path < dir.primaryPath)))
      ) {
        dir.primaryPath = f.path;
        dir.primaryLines = lines;
        dir.primaryTier = tier;
      }
    }

    // Maintain exact sorted top-K (MAX_LARGEST_FILES = 10) in O(1) memory instead of sorting all N files.
    const worst =
      largestFiles.length === MAX_LARGEST_FILES ? largestFiles[MAX_LARGEST_FILES - 1]! : null;
    if (!worst || lines > worst.lines || (lines === worst.lines && f.path < worst.path)) {
      const entry: LargestFileStat = { path: f.path, lines, language, isTest };
      let pos = largestFiles.length;
      while (pos > 0) {
        const prev = largestFiles[pos - 1]!;
        if (lines > prev.lines || (lines === prev.lines && f.path < prev.path)) {
          pos--;
        } else {
          break;
        }
      }
      largestFiles.splice(pos, 0, entry);
      if (largestFiles.length > MAX_LARGEST_FILES) largestFiles.pop();
    }
  }

  const languages = [...langMap.values()]
    .sort((a, b) => b.lines - a.lines || b.files - a.files || cmpStr(a.language, b.language))
    .slice(0, MAX_LANGUAGES);

  const directories: DirectoryStat[] = [...dirMap.values()]
    .sort((a, b) => b.lines - a.lines || b.files - a.files || cmpStr(a.directory, b.directory))
    .slice(0, MAX_DIRECTORIES)
    .map(({ directory, files: fileCount, lines: lineTotal, primaryPath, primaryLines }) => ({
      directory,
      files: fileCount,
      lines: lineTotal,
      primaryPath,
      primaryLines,
    }));

  const summary: RepoStatsSummary = {
    pathPrefix,
    totalFiles,
    totalLines,
    productFiles,
    productLines,
    testFiles,
    testLines,
    languages,
    directories,
    largestFiles,
  };
  setSnapshotCached(REPO_STATS_CACHE, snapshot, cacheKey, fp, summary);
  return summary;
}

function basenameOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

const CODE_ENTRYPOINT_RE = /^(?:main|index|server|app|lib|mod|cli|router|routes)\.[a-z0-9]+$/i;
const MANIFEST_ENTRYPOINT_NAMES = new Set([
  'package.json',
  'cargo.toml',
  'go.mod',
  'pyproject.toml',
  'tsconfig.json',
  'dockerfile',
  'makefile',
]);

function entrypointRank(path: string): number {
  const base = basenameOf(path);
  if (CODE_ENTRYPOINT_RE.test(base)) return 1;
  if (MANIFEST_ENTRYPOINT_NAMES.has(base.toLowerCase())) return 2;
  return 0;
}

function moduleOf(path: string, pathPrefix: string, depth: number): string {
  let rel = path;
  if (pathPrefix !== '') {
    if (path === pathPrefix) return pathPrefix;
    if (path.startsWith(`${pathPrefix}/`)) rel = path.slice(pathPrefix.length + 1);
  }
  const parts = rel.split('/');
  const dirParts = parts.slice(0, -1);
  if (dirParts.length === 0) return pathPrefix !== '' ? pathPrefix : '(root)';
  const sub = dirParts.slice(0, depth).join('/');
  return pathPrefix !== '' ? `${pathPrefix}/${sub}` : sub;
}

export interface ArchModule {
  name: string;
  files: number;
  lines: number;
  topLanguage: string;
  entrypoints: { path: string; lines: number; rank: number; depth: number; isTest: boolean }[];
}

export interface ArchEdge {
  from: string;
  to: string;
  count: number;
  /** The language of all these imports, when it is one and not TypeScript or JavaScript. */
  lang?: string;
  example: { fromFile: string; line: number; toFile: string; isTest: boolean };
}

export interface ArchMapData {
  pathPrefix: string;
  depth: number;
  totalFiles: number;
  totalLines: number;
  totalModules: number;
  modules: ArchModule[];
  totalEdges: number;
  edges: ArchEdge[];
  /** Code files whose imports were read, of `codeFiles`. */
  scannedFiles: number;
  codeFiles: number;
  /** Imports that look like the repository's own and lead to no file that was read. */
  unresolved: number;
  /** Languages whose imports are not followed, most files first. */
  notFollowed: { language: string; files: number }[];
  /** Something above kept an import out of `edges`, so every count is "at least". */
  partial: boolean;
}

/** An import that is not in `edges`, because where it leads is not known. */
export interface ArchGap {
  from: string;
  /** The modules it may lead to. */
  to: readonly string[];
  /** How many imports it stands for at most. */
  atMost: number;
  /** What was not looked at, in plain words. */
  reason: string;
}

export interface WholeArchMap extends ArchMapData {
  gaps: readonly ArchGap[];
}

/** All of a map, and the part of it that is shown. */
interface ArchMaps {
  readonly whole: WholeArchMap;
  readonly shown: ArchMapData;
}

const ARCH_MAP_CACHE = new WeakMap<OpenSnapshot, Map<string, CachedSnapshotEntry<ArchMaps>>>();
const IMPORTS_CACHE = new WeakMap<OpenSnapshot, Map<string, CachedSnapshotEntry<RepoImports>>>();

/**
 * Every import between the files of a snapshot, and what could not be followed. With `reference`, a
 * snapshot whose imports are known, only the files that differ are read.
 */
export function repoImportsOf(
  snapshot: OpenSnapshot,
  prefixes?: readonly string[],
  reference?: OpenSnapshot,
): RepoImports {
  const key = prefixes ? prefixes.join('\u0001') : '*';
  const fp = snapshotFingerprint(snapshot);
  const cached = getSnapshotCached(IMPORTS_CACHE, snapshot, key, fp);
  if (cached.hit) return cached.value;
  const known = reference
    ? getSnapshotCached(IMPORTS_CACHE, reference, key, snapshotFingerprint(reference))
    : null;
  const value = readRepoImports(
    snapshot,
    eligibleFilesOf(snapshot, { prefixes }),
    eligibleFilesOf(snapshot),
    [
      ...(snapshot.manifest.dropped ?? []),
      ...snapshot.manifest.files.flatMap((f) =>
        isAllowedManifestFile(f.path) ? [] : [{ path: f.path, reason: 'sensitive' }],
      ),
    ].filter((f) => inScopePrefixes(f.path, prefixes)),
    known?.hit ? known.value : undefined,
  );
  setSnapshotCached(IMPORTS_CACHE, snapshot, key, fp, value);
  return value;
}

/** Returns true when `computeArchMap` already has a valid cached result for `snapshot`. */
export function hasCachedArchMap(
  snapshot: OpenSnapshot,
  pathPrefix: string,
  depth: number,
  prefixes?: readonly string[],
): boolean {
  const cacheKey = `${pathPrefix}\0${depth}\0${prefixes ? prefixes.join('\u0001') : '*'}`;
  const fp = snapshotFingerprint(snapshot);
  return getSnapshotCached(ARCH_MAP_CACHE, snapshot, cacheKey, fp).hit;
}
/** The language of an import between modules, as it is named beside the edge. */
function importLanguage(path: string): string | undefined {
  const language = inferLanguage(path);
  // Vue and Svelte files hold TypeScript or JavaScript.
  return /^(?:TypeScript|JavaScript|Config\/Other)$/.test(language) ? undefined : language;
}

function pathSegmentDepth(path: string): number {
  let count = 1;
  for (let i = 0; i < path.length; i++) {
    if (path.charCodeAt(i) === 47) count++;
  }
  return count;
}

export function computeArchMap(
  snapshot: OpenSnapshot,
  pathPrefix: string,
  depth: number,
  prefixes?: readonly string[],
): ArchMapData {
  return archMaps(snapshot, pathPrefix, depth, prefixes).shown;
}

/** The same map with every module and every edge, for an answer that must not miss one. */
export function computeWholeArchMap(
  snapshot: OpenSnapshot,
  pathPrefix: string,
  depth: number,
  prefixes?: readonly string[],
): WholeArchMap {
  return archMaps(snapshot, pathPrefix, depth, prefixes).whole;
}

/**
 * Computes an `ArchMapData` for `snapshot` by reusing the imports of every file that `reference` holds
 * with the same content, when both snapshots have the same paths and the same settings for imports.
 * Guarantees exact parity with full `computeArchMap`.
 */
export function computeArchMapIncremental(
  snapshot: OpenSnapshot,
  pathPrefix: string,
  depth: number,
  reference: { readonly snapshot: OpenSnapshot },
  prefixes?: readonly string[],
): ArchMapData {
  repoImportsOf(snapshot, prefixes, reference.snapshot);
  return computeArchMap(snapshot, pathPrefix, depth, prefixes);
}

function archMaps(
  snapshot: OpenSnapshot,
  pathPrefix: string,
  depth: number,
  prefixes?: readonly string[],
): ArchMaps {
  const cacheKey = `${pathPrefix}\0${depth}\0${prefixes ? prefixes.join('\u0001') : '*'}`;
  const fp = snapshotFingerprint(snapshot);
  const cached = getSnapshotCached(ARCH_MAP_CACHE, snapshot, cacheKey, fp);
  if (cached.hit) return cached.value;

  const files = eligibleFilesOf(snapshot, { pathPrefix, prefixes });
  const fileModule = new Map<string, string>();

  interface ModAcc {
    name: string;
    files: number;
    lines: number;
    langLines: Map<string, number>;
    entrypoints: { path: string; lines: number; rank: number; depth: number; isTest: boolean }[];
  }
  interface CodeCandidate {
    path: string;
    isTest: boolean;
    testBit: number;
    epBit: number;
    lines: number;
  }
  const modMap = new Map<string, ModAcc>();
  const codeCandidates: CodeCandidate[] = [];
  let totalFiles = 0;
  let totalLines = 0;

  for (const f of files) {
    const lines = safeLineCount(f);
    const modName = moduleOf(f.path, pathPrefix, depth);
    fileModule.set(f.path, modName);
    totalFiles++;
    totalLines += lines;

    let acc = modMap.get(modName);
    if (!acc) {
      acc = { name: modName, files: 0, lines: 0, langLines: new Map(), entrypoints: [] };
      modMap.set(modName, acc);
    }
    acc.files++;
    acc.lines += lines;
    const lang = inferLanguage(f.path);
    acc.langLines.set(lang, (acc.langLines.get(lang) ?? 0) + lines);

    const rank = entrypointRank(f.path);
    const isCode = followsImports(f.path);
    const isTest = rank > 0 || isCode ? isTestLikePath(f.path) : false;

    if (rank > 0) {
      acc.entrypoints.push({
        path: f.path,
        lines,
        rank,
        depth: pathSegmentDepth(f.path),
        isTest,
      });
    }
    if (isCode) {
      codeCandidates.push({
        path: f.path,
        isTest,
        testBit: isTest ? 1 : 0,
        epBit: rank > 0 ? 0 : 1,
        lines,
      });
    }
  }

  const allModules: ArchModule[] = [...modMap.values()]
    .map((m) => {
      let topLanguage = 'Config/Other';
      let topLangLines = -1;
      for (const [lang, lLines] of m.langLines) {
        if (lLines > topLangLines || (lLines === topLangLines && lang < topLanguage)) {
          topLanguage = lang;
          topLangLines = lLines;
        }
      }
      const entrypoints = m.entrypoints
        .sort(
          (a, b) =>
            Number(a.isTest) - Number(b.isTest) ||
            a.rank - b.rank ||
            a.depth - b.depth ||
            b.lines - a.lines ||
            cmpStr(a.path, b.path),
        )
        .slice(0, 3);
      return { name: m.name, files: m.files, lines: m.lines, topLanguage, entrypoints };
    })
    .sort((a, b) => b.lines - a.lines || b.files - a.files || cmpStr(a.name, b.name));

  codeCandidates.sort(
    (a, b) =>
      a.testBit - b.testBit || a.epBit - b.epBit || b.lines - a.lines || cmpStr(a.path, b.path),
  );

  const imports = repoImportsOf(snapshot, prefixes);
  const edgeMap = new Map<string, ArchEdge>();
  const gaps: ArchGap[] = [];
  let scannedFiles = 0;
  let unresolved = 0;

  /** The module a path is in, also for a folder and for a file that is not there. */
  const moduleAt = (path: string): string | undefined => {
    const known = fileModule.get(path);
    if (known !== undefined) return known;
    if (pathPrefix !== '' && !path.startsWith(`${pathPrefix}/`)) return undefined;
    return [`${path}/x`, path]
      .map((p) => moduleOf(p, pathPrefix, depth))
      .find((m) => modMap.has(m));
  };

  const inMap = (path: string): boolean =>
    pathPrefix === '' || path === pathPrefix || path.startsWith(`${pathPrefix}/`);
  const familyModules = new Map<string, string[]>();
  /** The other modules with files that this one can import. */
  const anyFor = (path: string, from: string): string[] => {
    const family = importFamily(path) ?? '';
    let all = familyModules.get(family);
    if (!all) {
      const paths = (imports.families.get(family) ?? []).filter(inMap);
      all = [...new Set(paths.map((p) => moduleOf(p, pathPrefix, depth)))];
      familyModules.set(family, all);
    }
    return all.filter((m) => m !== from);
  };

  for (const c of codeCandidates) {
    const own = imports.files.get(c.path);
    if (!own) continue;
    scannedFiles++;
    const from = fileModule.get(c.path) as string;
    const lang = importLanguage(c.path);
    const onLine = new Set<string>();
    for (const e of own.edges) {
      const to = moduleAt(e.toPath);
      if (to === undefined && !e.read) unresolved++;
      if (to === undefined || to === from || onLine.has(`${e.line}\0${to}`)) continue;
      onLine.add(`${e.line}\0${to}`);
      const example = { fromFile: c.path, line: e.line, toFile: e.toPath, isTest: c.isTest };
      const existing = edgeMap.get(`${from}\0${to}`);
      if (!existing) {
        edgeMap.set(`${from}\0${to}`, {
          from,
          to,
          count: 1,
          ...(lang !== undefined ? { lang } : {}),
          example,
        });
        continue;
      }
      existing.count++;
      if (existing.lang !== lang) delete existing.lang;
      if (existing.example.isTest && !c.isTest) existing.example = example;
    }
    for (const o of own.open) {
      unresolved++;
      const to =
        o.places.length === 0
          ? anyFor(c.path, from)
          : o.places.flatMap((p) => moduleAt(p) ?? []).filter((m) => m !== from);
      if (to.length > 0)
        gaps.push({
          from,
          to,
          atMost: 1,
          reason: `${c.path}:${o.line} imports ${o.spec}, and it is not clear which file that is`,
        });
    }
  }
  for (const { path, reason } of imports.notRead) {
    if (!inMap(path)) continue;
    const from = moduleOf(path, pathPrefix, depth);
    const to = anyFor(path, from);
    if (to.length > 0)
      gaps.push({ from, to, atMost: Infinity, reason: `${path} was not read: ${reason}` });
  }
  const notFollowed: { language: string; files: number }[] = [];
  for (const [language, paths] of imports.notFollowed) {
    const here = paths.filter(inMap);
    if (here.length === 0) continue;
    notFollowed.push({ language, files: here.length });
    const first = new Map(here.map((p) => [fileModule.get(p) as string, p]));
    for (const [from, path] of first) {
      const to = anyFor(path, from);
      if (to.length > 0)
        gaps.push({
          from,
          to,
          atMost: Infinity,
          reason: `imports in ${language} files are not followed`,
        });
    }
  }
  notFollowed.sort((a, b) => b.files - a.files || cmpStr(a.language, b.language));

  const allEdges = [...edgeMap.values()].sort(
    (a, b) => b.count - a.count || cmpStr(a.from, b.from) || cmpStr(a.to, b.to),
  );
  const codeFiles =
    codeCandidates.length +
    imports.notRead.filter((f) => inMap(f.path) && !fileModule.has(f.path)).length;

  const whole: WholeArchMap = {
    pathPrefix,
    depth,
    totalFiles,
    totalLines,
    totalModules: allModules.length,
    modules: allModules,
    totalEdges: allEdges.length,
    edges: allEdges,
    scannedFiles,
    codeFiles,
    unresolved,
    notFollowed,
    partial: scannedFiles < codeFiles || unresolved > 0 || notFollowed.length > 0,
    gaps,
  };
  const { gaps: _, ...map } = whole;
  const shown: ArchMapData = {
    ...map,
    modules: allModules.slice(0, ARCH_MAX_MODULES),
    edges: allEdges.slice(0, ARCH_MAX_EDGES),
  };
  const maps = { whole, shown };
  setSnapshotCached(ARCH_MAP_CACHE, snapshot, cacheKey, fp, maps);
  return maps;
}
