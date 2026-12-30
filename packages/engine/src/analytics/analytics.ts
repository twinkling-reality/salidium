/**
 * Deterministic, snapshot-only repository intelligence and architecture analytics.
 *
 * Reads strictly from `snapshot.manifest.files` and bounded `snapshot.read` calls: never touches
 * the filesystem directly, never executes code, and never exposes paths that fail `safeRelPath`,
 * `excludeReason`, `overlaySensitiveEntry`, or scope `prefixes`.
 */
import {
  dedupeVerifiedNumbers,
  excludeReason,
  isTestLikePath,
  overlaySensitiveEntry,
  type ReadRange,
  safeRelPath,
} from '@salidium/views';
import { followsImports } from '../links/import-map.ts';
import { importFamily, type RepoImports, readRepoImports } from '../links/repo-imports.ts';
import type { ManifestFile, OpenSnapshot } from '../repo/snapshot.ts';
export interface ToolContext {
  readonly snapshot: OpenSnapshot;
  readonly roots: readonly string[];
}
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

export interface AnalyticsScopeEntry {
  sourceId: string;
  name: string;
  prefixes: readonly string[];
  ctx: ToolContext;
}

export interface RepoStatsInput {
  prefix?: string;
}

export interface ListFilesInput {
  prefix?: string;
  pattern?: string;
  limit?: number;
}

export interface ArchMapInput {
  prefix?: string;
  depth?: number;
}

const MAX_LANGUAGES = 12;
const MAX_DIRECTORIES = 12;
const MAX_LARGEST_FILES = 10;
const MAX_STATS_SHOWN = 16;
const MAX_STATS_ACROSS_SHOWN = 24;

const LIST_DEFAULT_LIMIT = 80;
const LIST_MAX_LIMIT = 200;
const MAX_LIST_SHOWN = 20;
const MAX_LIST_CHARS = 16_000;

const ARCH_DEFAULT_DEPTH = 2;
const ARCH_MIN_DEPTH = 1;
const ARCH_MAX_DEPTH = 3;
const ARCH_MAX_MODULES = 24;
const ARCH_MAX_EDGES = 24;
const ARCH_MAX_SHOWN = 32;
const ARCH_MAX_CHARS = 16_000;

function fail(text: string): ToolOutcome {
  return { ok: false, text, looked: [], shown: [] };
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

function pct(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.round((part * 100) / total);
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

/** Formats a RepoStatsSummary into concise, deterministic plain text. */
export function formatRepoStats(stats: RepoStatsSummary, label?: string): string {
  const scopeNote = stats.pathPrefix ? ` (prefix: ${stats.pathPrefix})` : '';
  const heading = label
    ? `Repository stats for ${label}${scopeNote}:`
    : `Repository stats${scopeNote}:`;
  if (stats.totalFiles === 0) {
    return `${heading}\nTotals: 0 files, 0 lines.`;
  }

  const prodPct = pct(stats.productLines, stats.totalLines);
  const testPct = pct(stats.testLines, stats.totalLines);
  const out: string[] = [
    heading,
    `Totals: ${fmtInt(stats.totalFiles)} files, ${fmtInt(stats.totalLines)} lines (product: ${fmtInt(stats.productFiles)} files, ${fmtInt(stats.productLines)} lines, ${prodPct}%; tests/docs: ${fmtInt(stats.testFiles)} files, ${fmtInt(stats.testLines)} lines, ${testPct}%)`,
  ];

  if (stats.languages.length > 0) {
    out.push('', 'Languages (by lines):');
    for (const l of stats.languages) {
      const p = pct(l.lines, stats.totalLines);
      out.push(
        `- ${l.language}: ${fmtInt(l.files)} files, ${fmtInt(l.lines)} lines (${p}%), primary: ${l.primaryPath} (${fmtInt(l.primaryLines)} lines)`,
      );
    }
  }

  if (stats.directories.length > 0) {
    out.push('', 'Directories (by lines):');
    for (const d of stats.directories) {
      const p = pct(d.lines, stats.totalLines);
      out.push(
        `- ${d.directory}: ${fmtInt(d.files)} files, ${fmtInt(d.lines)} lines (${p}%), primary: ${d.primaryPath} (${fmtInt(d.primaryLines)} lines)`,
      );
    }
  }

  if (stats.largestFiles.length > 0) {
    out.push('', 'Largest files:');
    for (const f of stats.largestFiles) {
      out.push(
        `- ${f.path}: ${fmtInt(f.lines)} lines (${f.language}${f.isTest ? ', test/docs' : ''})`,
      );
    }
  }

  return out.join('\n');
}

function statsVerifiedNumbers(stats: RepoStatsSummary): number[] {
  const nums: number[] = [
    // Priority 1: top-level totals
    stats.totalFiles,
    stats.totalLines,
    stats.productFiles,
    stats.productLines,
    stats.testFiles,
    stats.testLines,
    // Priority 2: rounded integer percentages
    pct(stats.productLines, stats.totalLines),
    pct(stats.testLines, stats.totalLines),
  ];
  for (const l of stats.languages) nums.push(pct(l.lines, stats.totalLines));
  for (const d of stats.directories) nums.push(pct(d.lines, stats.totalLines));
  // Priority 3: per-language lines and files
  for (const l of stats.languages) {
    nums.push(l.lines, l.files);
  }
  // Priority 4: per-directory lines and files
  for (const d of stats.directories) {
    nums.push(d.lines, d.files);
  }
  // Priority 5: largest file lines
  for (const f of stats.largestFiles) nums.push(f.lines);
  // Secondary helpful counts if room remains within the 128 cap
  nums.push(pct(stats.productFiles, stats.totalFiles), pct(stats.testFiles, stats.totalFiles));
  for (const l of stats.languages) nums.push(l.primaryLines);
  for (const d of stats.directories) nums.push(d.primaryLines);
  return dedupeVerifiedNumbers(nums);
}

function statsShownRanges(
  snapshot: OpenSnapshot,
  stats: RepoStatsSummary,
  maxShown: number,
  sourceId?: string,
): ReadRange[] {
  const candidates: { path: string; lines: number; order: number }[] = [
    ...stats.directories.map((d, i) => ({ path: d.primaryPath, lines: d.primaryLines, order: i })),
    ...stats.languages.map((l, i) => ({
      path: l.primaryPath,
      lines: l.primaryLines,
      order: 100 + i,
    })),
    ...stats.largestFiles.map((f, i) => ({ path: f.path, lines: f.lines, order: 200 + i })),
  ].sort((a, b) => fallbackFileTier(a.path) - fallbackFileTier(b.path) || a.order - b.order);
  const seen = new Set<string>();
  const shown: ReadRange[] = [];
  for (const c of candidates) {
    if (shown.length >= maxShown) break;
    if (c.lines < 1 || seen.has(c.path)) continue;
    const file = snapshot.read(c.path);
    if (!file || file.lines < 1) continue;
    seen.add(c.path);
    shown.push(
      sourceId
        ? { path: c.path, startLine: 1, endLine: 1, sourceId }
        : { path: c.path, startLine: 1, endLine: 1 },
    );
  }
  return shown;
}

/** Runs `repo_stats` against a single repository snapshot. */
export function runRepoStats(
  ctx: ToolContext,
  input: RepoStatsInput = {},
  prefixes?: readonly string[],
): ToolOutcome {
  const norm = normalizePrefix(input.prefix);
  if (!norm.ok) return fail(`Invalid input: ${norm.error}.`);
  const stats = computeRepoStats(ctx.snapshot, { pathPrefix: norm.prefix, prefixes });
  const shown = statsShownRanges(ctx.snapshot, stats, MAX_STATS_SHOWN);
  return {
    ok: true,
    text: formatRepoStats(stats),
    looked: [],
    shown,
    verifiedNumbers: statsVerifiedNumbers(stats),
  };
}

/** Runs `repo_stats` across every source in a multi-source scope, aggregating workspace totals. */
export function runRepoStatsAcross(
  entries: readonly AnalyticsScopeEntry[],
  labels: ReadonlyMap<string, string>,
  input: RepoStatsInput = {},
): ToolOutcome {
  const norm = normalizePrefix(input.prefix);
  if (!norm.ok) return fail(`Invalid input: ${norm.error}.`);

  interface RepoRow {
    label: string;
    sourceId: string;
    snapshot: OpenSnapshot;
    stats: RepoStatsSummary;
  }

  const rows: RepoRow[] = [];
  for (const [label, sourceId] of labels) {
    const entry = entries.find((e) => e.sourceId === sourceId);
    if (!entry) continue;
    const stats = computeRepoStats(entry.ctx.snapshot, {
      pathPrefix: norm.prefix,
      prefixes: entry.prefixes,
    });
    rows.push({ label, sourceId, snapshot: entry.ctx.snapshot, stats });
  }

  let totalFiles = 0;
  let totalLines = 0;
  let productFiles = 0;
  let productLines = 0;
  let testFiles = 0;
  let testLines = 0;

  interface CombinedLang {
    language: string;
    files: number;
    lines: number;
    primaryLabel: string;
    primarySourceId: string;
    primaryPath: string;
    primaryLines: number;
  }
  const langMap = new Map<string, CombinedLang>();
  const allLargest: {
    label: string;
    sourceId: string;
    path: string;
    lines: number;
    language: string;
    isTest: boolean;
  }[] = [];

  for (const row of rows) {
    const s = row.stats;
    totalFiles += s.totalFiles;
    totalLines += s.totalLines;
    productFiles += s.productFiles;
    productLines += s.productLines;
    testFiles += s.testFiles;
    testLines += s.testLines;

    for (const l of s.languages) {
      const cur = langMap.get(l.language);
      if (!cur) {
        langMap.set(l.language, {
          language: l.language,
          files: l.files,
          lines: l.lines,
          primaryLabel: row.label,
          primarySourceId: row.sourceId,
          primaryPath: l.primaryPath,
          primaryLines: l.primaryLines,
        });
      } else {
        cur.files += l.files;
        cur.lines += l.lines;
        if (
          l.primaryLines > cur.primaryLines ||
          (l.primaryLines === cur.primaryLines &&
            `${row.label}:${l.primaryPath}` < `${cur.primaryLabel}:${cur.primaryPath}`)
        ) {
          cur.primaryLabel = row.label;
          cur.primarySourceId = row.sourceId;
          cur.primaryPath = l.primaryPath;
          cur.primaryLines = l.primaryLines;
        }
      }
    }

    for (const f of s.largestFiles) {
      allLargest.push({ label: row.label, sourceId: row.sourceId, ...f });
    }
  }

  const sortedRows = [...rows].sort(
    (a, b) => b.stats.totalLines - a.stats.totalLines || cmpStr(a.label, b.label),
  );
  const combinedLanguages = [...langMap.values()]
    .sort((a, b) => b.lines - a.lines || b.files - a.files || cmpStr(a.language, b.language))
    .slice(0, MAX_LANGUAGES);
  const combinedLargest = allLargest
    .sort((a, b) => b.lines - a.lines || cmpStr(a.label, b.label) || cmpStr(a.path, b.path))
    .slice(0, MAX_LARGEST_FILES);

  const scopeNote = norm.prefix ? ` (prefix: ${norm.prefix})` : '';
  const prodPct = pct(productLines, totalLines);
  const testPct = pct(testLines, totalLines);
  const out: string[] = [
    `Workspace stats across ${rows.length} sources${scopeNote}:`,
    `Workspace Total: ${fmtInt(totalFiles)} files, ${fmtInt(totalLines)} lines (product: ${fmtInt(productFiles)} files, ${fmtInt(productLines)} lines, ${prodPct}%; tests/docs: ${fmtInt(testFiles)} files, ${fmtInt(testLines)} lines, ${testPct}%)`,
  ];

  if (sortedRows.length > 0) {
    out.push('', 'Per source (by lines):');
    for (const r of sortedRows) {
      const share = pct(r.stats.totalLines, totalLines);
      const rProdPct = pct(r.stats.productLines, r.stats.totalLines);
      out.push(
        `- ${r.label}: ${fmtInt(r.stats.totalFiles)} files, ${fmtInt(r.stats.totalLines)} lines (${share}% of workspace; product: ${fmtInt(r.stats.productFiles)} files, ${fmtInt(r.stats.productLines)} lines, ${rProdPct}%; tests/docs: ${fmtInt(r.stats.testFiles)} files, ${fmtInt(r.stats.testLines)} lines)`,
      );
    }
  }

  if (combinedLanguages.length > 0) {
    out.push('', 'Combined languages (by lines):');
    for (const l of combinedLanguages) {
      const share = pct(l.lines, totalLines);
      out.push(
        `- ${l.language}: ${fmtInt(l.files)} files, ${fmtInt(l.lines)} lines (${share}%), primary: ${l.primaryLabel}: ${l.primaryPath} (${fmtInt(l.primaryLines)} lines)`,
      );
    }
  }

  if (combinedLargest.length > 0) {
    out.push('', 'Largest files across workspace:');
    for (const f of combinedLargest) {
      out.push(
        `- ${f.label}: ${f.path}: ${fmtInt(f.lines)} lines (${f.language}${f.isTest ? ', test/docs' : ''})`,
      );
    }
  }

  const snapById = new Map(rows.map((r) => [r.sourceId, r.snapshot]));
  const shown: ReadRange[] = [];
  const seenShown = new Set<string>();
  const addShown = (sourceId: string, path: string, lines: number): void => {
    if (shown.length >= MAX_STATS_ACROSS_SHOWN || lines < 1) return;
    const key = `${sourceId}\u0000${path}`;
    if (seenShown.has(key)) return;
    const snap = snapById.get(sourceId);
    const file = snap?.read(path);
    if (!file || file.lines < 1) return;
    seenShown.add(key);
    shown.push({ path, startLine: 1, endLine: 1, sourceId });
  };

  const shownCandidates: { sourceId: string; path: string; lines: number; order: number }[] = [];
  for (const r of sortedRows) {
    const rep = pickRepresentativeFile(r.stats);
    if (rep)
      shownCandidates.push({
        sourceId: r.sourceId,
        path: rep.path,
        lines: rep.lines,
        order: shownCandidates.length,
      });
  }
  for (const l of combinedLanguages) {
    shownCandidates.push({
      sourceId: l.primarySourceId,
      path: l.primaryPath,
      lines: l.primaryLines,
      order: 100 + shownCandidates.length,
    });
  }
  for (const f of combinedLargest) {
    shownCandidates.push({
      sourceId: f.sourceId,
      path: f.path,
      lines: f.lines,
      order: 200 + shownCandidates.length,
    });
  }
  shownCandidates.sort(
    (a, b) => fallbackFileTier(a.path) - fallbackFileTier(b.path) || a.order - b.order,
  );
  for (const c of shownCandidates) addShown(c.sourceId, c.path, c.lines);

  const nums: number[] = [
    rows.length,
    totalFiles,
    totalLines,
    productFiles,
    productLines,
    testFiles,
    testLines,
    prodPct,
    testPct,
  ];
  for (const r of sortedRows) nums.push(pct(r.stats.totalLines, totalLines));
  for (const l of combinedLanguages) nums.push(pct(l.lines, totalLines));
  for (const r of sortedRows) {
    nums.push(
      r.stats.totalFiles,
      r.stats.totalLines,
      r.stats.productFiles,
      r.stats.productLines,
      r.stats.testFiles,
      r.stats.testLines,
      pct(r.stats.productLines, r.stats.totalLines),
    );
  }
  for (const l of combinedLanguages) nums.push(l.lines, l.files);
  for (const f of combinedLargest) nums.push(f.lines);
  for (const l of combinedLanguages) nums.push(l.primaryLines);

  return {
    ok: true,
    text: out.join('\n'),
    looked: [],
    shown,
    verifiedNumbers: dedupeVerifiedNumbers(nums),
  };
}

/**
 * Iterative two-pointer wildcard matcher (`*` and `?`) with zero regex backtracking (immune to ReDoS).
 */
function globMatch(text: string, rawPattern: string): boolean {
  let pattern = '';
  for (let i = 0; i < rawPattern.length; i++) {
    const ch = rawPattern[i]!;
    if (ch === '*' && pattern.endsWith('*')) continue;
    pattern += ch;
  }
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      ti++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

function matchesPattern(path: string, pattern?: string): boolean {
  if (pattern === undefined || pattern.length === 0) return true;
  const pLower = path.toLowerCase();
  const patLower = pattern.toLowerCase();
  if (!patLower.includes('*') && !patLower.includes('?')) {
    return pLower.includes(patLower);
  }
  if (patLower.includes('/')) {
    return globMatch(pLower, patLower);
  }
  const slash = pLower.lastIndexOf('/');
  const baseLower = slash >= 0 ? pLower.slice(slash + 1) : pLower;
  return globMatch(pLower, patLower) || globMatch(baseLower, patLower);
}

/** Lists snapshot files deterministically with exact line counts and verified totals. */
export function runListFiles(
  ctx: ToolContext,
  input: ListFilesInput = {},
  prefixes?: readonly string[],
): ToolOutcome {
  const norm = normalizePrefix(input.prefix);
  if (!norm.ok) return fail(`Invalid input: ${norm.error}.`);
  const limit =
    input.limit === undefined
      ? LIST_DEFAULT_LIMIT
      : Math.max(1, Math.min(LIST_MAX_LIMIT, Math.trunc(input.limit)));
  const pattern = input.pattern?.trim();

  const matched = eligibleFilesOf(ctx.snapshot, { pathPrefix: norm.prefix, prefixes })
    .filter((f) => matchesPattern(f.path, pattern))
    .sort((a, b) => cmpStr(a.path, b.path));

  let matchedLines = 0;
  for (const f of matched) matchedLines += safeLineCount(f);

  const lines: string[] = [];
  const shownFileLines: number[] = [];
  const shown: ReadRange[] = [];
  let usedChars = 0;

  for (const f of matched) {
    if (lines.length >= limit) break;
    const lc = safeLineCount(f);
    const row = `${f.path} (${fmtInt(lc)} lines)`;
    if (lines.length > 0 && usedChars + row.length + 1 > MAX_LIST_CHARS) break;
    lines.push(row);
    usedChars += row.length + 1;
    shownFileLines.push(lc);
    if (shown.length < MAX_LIST_SHOWN && lc >= 1) {
      const file = ctx.snapshot.read(f.path);
      if (file && file.lines >= 1) shown.push({ path: f.path, startLine: 1, endLine: 1 });
    }
  }

  const matchedCount = matched.length;
  const shownCount = lines.length;
  const filters: string[] = [];
  if (norm.prefix) filters.push(`prefix: ${norm.prefix}`);
  if (pattern) filters.push(`pattern: ${JSON.stringify(pattern)}`);
  const filterNote = filters.length > 0 ? ` (${filters.join(', ')})` : '';
  const head =
    matchedCount === 0
      ? `0 files matched (0 lines total)${filterNote}.`
      : shownCount < matchedCount
        ? `${fmtInt(matchedCount)} files matched (${fmtInt(matchedLines)} lines total)${filterNote}; showing first ${fmtInt(shownCount)}:`
        : `${fmtInt(matchedCount)} files matched (${fmtInt(matchedLines)} lines total)${filterNote}:`;

  const remaining = matchedCount > shownCount ? [matchedCount - shownCount] : [];
  const footer =
    matchedCount > shownCount ? `\n(${fmtInt(matchedCount - shownCount)} more not listed)` : '';

  return {
    ok: true,
    text: lines.length > 0 ? `${head}\n${lines.join('\n')}${footer}` : head,
    looked: [],
    shown,
    verifiedNumbers: dedupeVerifiedNumbers([
      matchedCount,
      shownCount,
      matchedLines,
      ...remaining,
      ...shownFileLines,
    ]),
  };
}

/** Lists files across every source in a multi-source scope, respecting per-source prefixes. */
export function runListFilesAcross(
  entries: readonly AnalyticsScopeEntry[],
  labels: ReadonlyMap<string, string>,
  input: ListFilesInput = {},
): ToolOutcome {
  const norm = normalizePrefix(input.prefix);
  if (!norm.ok) return fail(`Invalid input: ${norm.error}.`);
  const limit =
    input.limit === undefined
      ? LIST_DEFAULT_LIMIT
      : Math.max(1, Math.min(LIST_MAX_LIMIT, Math.trunc(input.limit)));
  const pattern = input.pattern?.trim();

  interface TaggedFile {
    label: string;
    sourceId: string;
    snapshot: OpenSnapshot;
    path: string;
    lines: number;
  }

  const matched: TaggedFile[] = [];
  const perSourceCounts: number[] = [];
  let matchedLines = 0;

  for (const [label, sourceId] of labels) {
    const entry = entries.find((e) => e.sourceId === sourceId);
    if (!entry) continue;
    const files = eligibleFilesOf(entry.ctx.snapshot, {
      pathPrefix: norm.prefix,
      prefixes: entry.prefixes,
    })
      .filter((f) => matchesPattern(f.path, pattern))
      .sort((a, b) => cmpStr(a.path, b.path));
    let srcLines = 0;
    for (const f of files) {
      const lc = safeLineCount(f);
      srcLines += lc;
      matchedLines += lc;
      matched.push({ label, sourceId, snapshot: entry.ctx.snapshot, path: f.path, lines: lc });
    }
    perSourceCounts.push(files.length, srcLines);
  }

  matched.sort((a, b) => cmpStr(a.label, b.label) || cmpStr(a.path, b.path));

  const lines: string[] = [];
  const shownFileLines: number[] = [];
  const shown: ReadRange[] = [];
  let usedChars = 0;

  for (const item of matched) {
    if (lines.length >= limit) break;
    const row = `${item.label}: ${item.path} (${fmtInt(item.lines)} lines)`;
    if (lines.length > 0 && usedChars + row.length + 1 > MAX_LIST_CHARS) break;
    lines.push(row);
    usedChars += row.length + 1;
    shownFileLines.push(item.lines);
    if (shown.length < MAX_LIST_SHOWN && item.lines >= 1) {
      const file = item.snapshot.read(item.path);
      if (file && file.lines >= 1)
        shown.push({ path: item.path, startLine: 1, endLine: 1, sourceId: item.sourceId });
    }
  }

  const matchedCount = matched.length;
  const shownCount = lines.length;
  const filters: string[] = [];
  if (norm.prefix) filters.push(`prefix: ${norm.prefix}`);
  if (pattern) filters.push(`pattern: ${JSON.stringify(pattern)}`);
  const filterNote = filters.length > 0 ? ` (${filters.join(', ')})` : '';
  const head =
    matchedCount === 0
      ? `0 files matched across ${labels.size} sources (0 lines total)${filterNote}.`
      : shownCount < matchedCount
        ? `${fmtInt(matchedCount)} files matched across ${labels.size} sources (${fmtInt(matchedLines)} lines total)${filterNote}; showing first ${fmtInt(shownCount)}:`
        : `${fmtInt(matchedCount)} files matched across ${labels.size} sources (${fmtInt(matchedLines)} lines total)${filterNote}:`;

  const remaining = matchedCount > shownCount ? [matchedCount - shownCount] : [];
  const footer =
    matchedCount > shownCount ? `\n(${fmtInt(matchedCount - shownCount)} more not listed)` : '';

  return {
    ok: true,
    text: lines.length > 0 ? `${head}\n${lines.join('\n')}${footer}` : head,
    looked: [],
    shown,
    verifiedNumbers: dedupeVerifiedNumbers([
      matchedCount,
      shownCount,
      matchedLines,
      labels.size,
      ...remaining,
      ...perSourceCounts,
      ...shownFileLines,
    ]),
  };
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

function formatArchMap(data: ArchMapData, label?: string): string {
  const scopeNote = data.pathPrefix ? `, prefix: ${data.pathPrefix}` : '';
  const head = label
    ? `Architecture map for ${label} (depth ${data.depth}${scopeNote}):`
    : `Architecture map (depth ${data.depth}${scopeNote}):`;

  if (data.totalFiles === 0) {
    return `${head}\nSummary: 0 modules, 0 files, 0 lines, 0 inter-module edges.`;
  }

  const out: string[] = [
    head,
    `Summary: ${fmtInt(data.totalModules)} modules, ${fmtInt(data.totalFiles)} files, ${fmtInt(data.totalLines)} lines, ${fmtInt(data.totalEdges)} verified inter-module edges (from ${fmtInt(data.scannedFiles)} of ${fmtInt(data.codeFiles)} code files${data.partial ? ', and some imports could not be followed' : ''}).`,
    '',
    'Modules (by lines):',
  ];

  for (const m of data.modules) {
    const eps =
      m.entrypoints.length > 0
        ? `; entrypoints: ${m.entrypoints.map((e) => e.path).join(', ')}`
        : '';
    out.push(
      `- ${m.name}: ${fmtInt(m.files)} files, ${fmtInt(m.lines)} lines (${m.topLanguage})${eps}`,
    );
  }
  if (data.totalModules > data.modules.length) {
    out.push(`(${fmtInt(data.totalModules - data.modules.length)} more modules not listed)`);
  }

  if (data.edges.length > 0) {
    out.push('', 'Verified inter-module edges:');
    for (const e of data.edges) {
      out.push(
        `- ${e.from} -> ${e.to} (${fmtInt(e.count)} import${e.count === 1 ? '' : 's'}, e.g. ${e.example.fromFile}:${e.example.line} -> ${e.example.toFile})`,
      );
    }
    if (data.totalEdges > data.edges.length) {
      out.push(`(${fmtInt(data.totalEdges - data.edges.length)} more edges not listed)`);
    }
  } else {
    out.push(
      '',
      data.partial
        ? 'Verified inter-module edges: none could be followed, which does not mean that there are none.'
        : 'Verified inter-module edges: none detected.',
    );
  }

  return out.join('\n');
}

function collectArchShown(
  snapshot: OpenSnapshot,
  data: ArchMapData,
  maxShown: number,
  out: ReadRange[],
  seen: Set<string>,
  sourceId?: string,
): void {
  const addRange = (path: string, line: number): void => {
    if (out.length >= maxShown || line < 1) return;
    const key = `${sourceId ?? ''}\u0000${path}\u0000${line}`;
    if (seen.has(key)) return;
    const file = snapshot.read(path);
    if (!file || line > file.lines) return;
    seen.add(key);
    out.push(
      sourceId
        ? { path, startLine: line, endLine: line, sourceId }
        : { path, startLine: line, endLine: line },
    );
  };

  for (const m of data.modules) {
    for (const ep of m.entrypoints) {
      if (ep.lines >= 1) addRange(ep.path, 1);
    }
  }
  for (const e of data.edges) {
    addRange(e.example.fromFile, e.example.line);
  }
}

function archVerifiedNumbers(data: ArchMapData): number[] {
  const nums: number[] = [
    data.totalModules,
    data.totalFiles,
    data.totalLines,
    data.totalEdges,
    data.scannedFiles,
    data.codeFiles,
    data.depth,
  ];
  if (data.totalModules > data.modules.length) nums.push(data.totalModules - data.modules.length);
  if (data.totalEdges > data.edges.length) nums.push(data.totalEdges - data.edges.length);
  for (const m of data.modules) nums.push(m.files, m.lines);
  for (const e of data.edges) nums.push(e.count);
  return dedupeVerifiedNumbers(nums);
}

/** Runs `arch_map` against a single repository snapshot. */
export function runArchMap(
  ctx: ToolContext,
  input: ArchMapInput = {},
  prefixes?: readonly string[],
): ToolOutcome {
  const norm = normalizePrefix(input.prefix);
  if (!norm.ok) return fail(`Invalid input: ${norm.error}.`);
  const depth =
    input.depth === undefined
      ? ARCH_DEFAULT_DEPTH
      : Math.max(ARCH_MIN_DEPTH, Math.min(ARCH_MAX_DEPTH, Math.trunc(input.depth)));

  const data = computeArchMap(ctx.snapshot, norm.prefix, depth, prefixes);
  const shown: ReadRange[] = [];
  collectArchShown(ctx.snapshot, data, ARCH_MAX_SHOWN, shown, new Set<string>());

  let text = formatArchMap(data);
  if (text.length > ARCH_MAX_CHARS)
    text = `${text.slice(0, ARCH_MAX_CHARS)}\n(cut at ${ARCH_MAX_CHARS} characters)`;

  return {
    ok: true,
    text,
    looked: [],
    shown,
    verifiedNumbers: archVerifiedNumbers(data),
  };
}

/** Runs `arch_map` across every source in a multi-source scope, respecting per-source prefixes. */
export function runArchMapAcross(
  entries: readonly AnalyticsScopeEntry[],
  labels: ReadonlyMap<string, string>,
  input: ArchMapInput = {},
): ToolOutcome {
  const norm = normalizePrefix(input.prefix);
  if (!norm.ok) return fail(`Invalid input: ${norm.error}.`);
  const depth =
    input.depth === undefined
      ? ARCH_DEFAULT_DEPTH
      : Math.max(ARCH_MIN_DEPTH, Math.min(ARCH_MAX_DEPTH, Math.trunc(input.depth)));

  interface SourceArch {
    label: string;
    sourceId: string;
    snapshot: OpenSnapshot;
    data: ArchMapData;
  }

  const rows: SourceArch[] = [];
  let totalModules = 0;
  let totalFiles = 0;
  let totalLines = 0;
  let totalEdges = 0;

  for (const [label, sourceId] of labels) {
    const entry = entries.find((e) => e.sourceId === sourceId);
    if (!entry) continue;
    const data = computeArchMap(entry.ctx.snapshot, norm.prefix, depth, entry.prefixes);
    rows.push({ label, sourceId, snapshot: entry.ctx.snapshot, data });
    totalModules += data.totalModules;
    totalFiles += data.totalFiles;
    totalLines += data.totalLines;
    totalEdges += data.totalEdges;
  }

  const sortedRows = [...rows].sort(
    (a, b) => b.data.totalLines - a.data.totalLines || cmpStr(a.label, b.label),
  );
  const scopeNote = norm.prefix ? `, prefix: ${norm.prefix}` : '';
  const blocks: string[] = [
    `Workspace architecture map across ${rows.length} sources (depth ${depth}${scopeNote}):\nWorkspace Summary: ${fmtInt(totalModules)} modules, ${fmtInt(totalFiles)} files, ${fmtInt(totalLines)} lines, ${fmtInt(totalEdges)} verified intra-repo edges.`,
  ];

  let usedChars = blocks[0]!.length;
  const shown: ReadRange[] = [];
  const seenShown = new Set<string>();

  for (const row of sortedRows) {
    const block = formatArchMap(row.data, row.label);
    if (usedChars + block.length + 2 > ARCH_MAX_CHARS) {
      const rem = ARCH_MAX_CHARS - usedChars - 2;
      if (rem > 120) {
        blocks.push(`${block.slice(0, rem)}\n(cut at ${ARCH_MAX_CHARS} characters)`);
        usedChars = ARCH_MAX_CHARS;
      }
      break;
    }
    blocks.push(block);
    usedChars += block.length + 2;
    collectArchShown(row.snapshot, row.data, ARCH_MAX_SHOWN, shown, seenShown, row.sourceId);
  }

  const nums: number[] = [rows.length, totalModules, totalFiles, totalLines, totalEdges, depth];
  for (const row of sortedRows) {
    nums.push(row.data.totalModules, row.data.totalFiles, row.data.totalLines, row.data.totalEdges);
  }
  for (const row of sortedRows) {
    for (const m of row.data.modules) nums.push(m.files, m.lines);
    for (const e of row.data.edges) nums.push(e.count);
  }

  return {
    ok: true,
    text: blocks.join('\n\n'),
    looked: [],
    shown,
    verifiedNumbers: dedupeVerifiedNumbers(nums),
  };
}

function safeArchId(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_.:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  return cleaned.length > 0 ? cleaned : fallback;
}

type FallbackArchViewResult = {
  kind: 'architecture';
  title: string;
  layers: {
    id: string;
    label: string;
    nodes: {
      id: string;
      label: string;
      role: string;
      loc: { path: string; startLine: number; endLine: number; sourceId?: string };
    }[];
  }[];
  edges: { from: string; to: string; label: string }[];
  extraRanges: ReadRange[];
};

function cloneFallbackArchView(view: FallbackArchViewResult | null): FallbackArchViewResult | null {
  if (!view) return null;
  return {
    kind: 'architecture',
    title: view.title,
    layers: view.layers.map((l) => ({
      id: l.id,
      label: l.label,
      nodes: l.nodes.map((n) => ({
        id: n.id,
        label: n.label,
        role: n.role,
        loc: { ...n.loc },
      })),
    })),
    edges: view.edges.map((e) => ({ ...e })),
    extraRanges: view.extraRanges.map((r) => ({ ...r })),
  };
}

const FALLBACK_ARCH_VIEW_CACHE = new WeakMap<
  OpenSnapshot,
  Map<string, CachedSnapshotEntry<FallbackArchViewResult | null>>
>();

interface AcrossArchCacheEntry {
  snapshots: OpenSnapshot[];
  fps: string[];
  filesRefs: (readonly ManifestFile[])[];
  readRefs: OpenSnapshot['read'][];
  value: FallbackArchViewResult | null;
}

const FALLBACK_ARCH_ACROSS_CACHE = new WeakMap<OpenSnapshot, Map<string, AcrossArchCacheEntry>>();

/** Builds a verified fallback ArchitectureView from a single snapshot's deterministic arch_map. */
export function buildFallbackArchView(
  snapshot: OpenSnapshot,
  options?: {
    prefix?: string;
    depth?: number;
    sourceId?: string;
    prefixes?: readonly string[];
    precomputed?: ArchMapData;
  },
): FallbackArchViewResult | null {
  const norm = normalizePrefix(options?.prefix);
  if (!norm.ok) return null;
  const depth =
    options?.depth === undefined
      ? ARCH_DEFAULT_DEPTH
      : Math.max(ARCH_MIN_DEPTH, Math.min(ARCH_MAX_DEPTH, Math.trunc(options.depth)));
  const canMemo = !options?.precomputed;
  const cacheKey = `${norm.prefix}\0${depth}\0${options?.sourceId ?? ''}\0${options?.prefixes ? options.prefixes.join('\u0001') : '*'}`;
  const fp = canMemo ? snapshotFingerprint(snapshot) : '';
  if (canMemo) {
    const cached = getSnapshotCached(FALLBACK_ARCH_VIEW_CACHE, snapshot, cacheKey, fp);
    if (cached.hit) return cloneFallbackArchView(cached.value);
  }
  const data =
    options?.precomputed ?? computeArchMap(snapshot, norm.prefix, depth, options?.prefixes);
  const eligible = eligibleFilesOf(snapshot, {
    pathPrefix: norm.prefix,
    prefixes: options?.prefixes,
  });
  const fallbackByMod = new Map<string, { path: string; tier: number; lines: number }>();
  for (const f of eligible) {
    const lines = safeLineCount(f);
    if (lines < 1) continue;
    const mod = moduleOf(f.path, norm.prefix, depth);
    const tier = fallbackFileTier(f.path);
    const cur = fallbackByMod.get(mod);
    if (
      !cur ||
      tier < cur.tier ||
      (tier === cur.tier && (lines > cur.lines || (lines === cur.lines && f.path < cur.path)))
    ) {
      fallbackByMod.set(mod, { path: f.path, tier, lines });
    }
  }
  const picked = data.modules
    .filter(
      (m) =>
        m.name !== '(root)' &&
        !/(?:^|\/)(?:test|tests|__tests__|eval|fixtures|docs)(?:\/|$)/i.test(m.name),
    )
    .slice(0, 10);
  const chosen = picked.length >= 2 ? picked : data.modules.slice(0, 8);
  const layerMap = new Map<
    string,
    {
      id: string;
      label: string;
      nodes: {
        id: string;
        label: string;
        role: string;
        loc: { path: string; startLine: number; endLine: number; sourceId?: string };
      }[];
    }
  >();
  const modToNodeId = new Map<string, string>();
  const extraRanges: ReadRange[] = [];
  let totalNodes = 0;

  for (const m of chosen) {
    if (totalNodes >= 10) break;
    const fb = fallbackByMod.get(m.name);
    const codeEp = m.entrypoints.find(
      (e) => e.lines >= 1 && !e.isTest && e.rank === 1 && !isJsonOrLockPath(e.path),
    );
    const nonJsonEp = m.entrypoints.find(
      (e) => e.lines >= 1 && !e.isTest && !isJsonOrLockPath(e.path),
    );
    const ep =
      codeEp?.path ??
      (fb && fb.tier <= 1 ? fb.path : undefined) ??
      nonJsonEp?.path ??
      fb?.path ??
      m.entrypoints.find((e) => e.lines >= 1)?.path;
    if (!ep) continue;
    const file = snapshot.read(ep);
    if (!file || file.lines < 1) continue;
    const topDir = m.name.includes('/') ? (m.name.split('/')[0] as string) : 'Core';
    const layerId = safeArchId(`layer_${topDir}`, `layer_${layerMap.size + 1}`);
    let layer = layerMap.get(layerId);
    if (!layer) {
      if (layerMap.size >= 4) continue;
      layer = { id: layerId, label: topDir === '(root)' ? 'Root' : topDir, nodes: [] };
      layerMap.set(layerId, layer);
    }
    if (layer.nodes.length >= 5) continue;
    const nodeId = safeArchId(`mod_${totalNodes + 1}_${m.name}`, `n${totalNodes + 1}`);
    modToNodeId.set(m.name, nodeId);
    let trimmed = m.name;
    if (norm.prefix && trimmed.startsWith(`${norm.prefix}/`))
      trimmed = trimmed.slice(norm.prefix.length + 1);
    else if (trimmed.startsWith(`${topDir}/src/`)) trimmed = trimmed.slice(topDir.length + 5);
    else if (trimmed.startsWith(`${topDir}/`)) trimmed = trimmed.slice(topDir.length + 1);
    const shortLabel =
      trimmed.length > 0 && trimmed.length <= 42 ? trimmed : m.name.split('/').slice(-2).join('/');
    layer.nodes.push({
      id: nodeId,
      label: shortLabel,
      role: `${m.topLanguage} module`,
      loc: {
        path: ep,
        startLine: 1,
        endLine: 1,
        ...(options?.sourceId ? { sourceId: options.sourceId } : {}),
      },
    });
    extraRanges.push({
      path: ep,
      startLine: 1,
      endLine: 1,
      ...(options?.sourceId ? { sourceId: options.sourceId } : {}),
    });
    totalNodes++;
  }

  const layers = [...layerMap.values()].filter((l) => l.nodes.length > 0);
  if (totalNodes < 2 || layers.length === 0) {
    if (canMemo) setSnapshotCached(FALLBACK_ARCH_VIEW_CACHE, snapshot, cacheKey, fp, null);
    return null;
  }

  const edges: { from: string; to: string; label: string }[] = [];
  const seenEdges = new Set<string>();
  for (const e of data.edges) {
    const from = modToNodeId.get(e.from);
    const to = modToNodeId.get(e.to);
    if (!from || !to || from === to) continue;
    const key = `${from}\0${to}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push({ from, to, label: 'imports' });
    if (edges.length >= 16) break;
  }

  const built: FallbackArchViewResult = {
    kind: 'architecture',
    title: norm.prefix ? `Architecture of ${norm.prefix}` : 'Module architecture',
    layers,
    edges,
    extraRanges,
  };
  if (canMemo) {
    setSnapshotCached(FALLBACK_ARCH_VIEW_CACHE, snapshot, cacheKey, fp, built);
    return cloneFallbackArchView(built);
  }
  return built;
}

/** Builds a verified fallback multi-repo ArchitectureView grouped with one layer per repository. */
export function buildFallbackArchViewAcross(
  entries: readonly AnalyticsScopeEntry[],
  labels: ReadonlyMap<string, string>,
  options?: {
    prefix?: string;
    depth?: number;
    precomputedBySourceId?: ReadonlyMap<string, ArchMapData>;
  },
): FallbackArchViewResult | null {
  const norm = normalizePrefix(options?.prefix);
  if (!norm.ok) return null;
  const depth =
    options?.depth === undefined
      ? ARCH_DEFAULT_DEPTH
      : Math.max(ARCH_MIN_DEPTH, Math.min(ARCH_MAX_DEPTH, Math.trunc(options.depth)));

  const resolvedRows: { label: string; sourceId: string; entry: AnalyticsScopeEntry }[] = [];
  for (const [label, sourceId] of labels) {
    const entry = entries.find((e) => e.sourceId === sourceId);
    if (entry) resolvedRows.push({ label, sourceId, entry });
  }
  if (resolvedRows.length === 0) return null;

  const canMemo = !options?.precomputedBySourceId;
  const anchorSnap = resolvedRows[0]!.entry.ctx.snapshot;
  const acrossKey = canMemo
    ? `${norm.prefix}\0${depth}\0${entries.length}\0${resolvedRows
        .map((r) => `${r.label}=${r.sourceId}:${r.entry.prefixes.join(',')}`)
        .join('\u0002')}`
    : '';
  const rowSnapshots = canMemo ? resolvedRows.map((r) => r.entry.ctx.snapshot) : [];
  const rowFps = canMemo ? rowSnapshots.map((s) => snapshotFingerprint(s)) : [];

  if (canMemo) {
    const existing = FALLBACK_ARCH_ACROSS_CACHE.get(anchorSnap)?.get(acrossKey);
    if (
      existing &&
      existing.snapshots.length === rowSnapshots.length &&
      existing.snapshots.every(
        (s, i) =>
          s === rowSnapshots[i] &&
          existing.fps[i] === rowFps[i] &&
          existing.filesRefs[i] === rowSnapshots[i]!.manifest.files &&
          existing.readRefs[i] === rowSnapshots[i]!.read,
      )
    ) {
      return cloneFallbackArchView(existing.value);
    }
  }

  const layers: {
    id: string;
    label: string;
    nodes: {
      id: string;
      label: string;
      role: string;
      loc: { path: string; startLine: number; endLine: number; sourceId?: string };
    }[];
  }[] = [];
  const edges: { from: string; to: string; label: string }[] = [];
  const extraRanges: ReadRange[] = [];
  let totalNodes = 0;

  const perRepoCap = entries.length <= 2 ? 4 : 3;
  for (const { label, sourceId, entry } of resolvedRows) {
    if (layers.length >= 4 || totalNodes >= 10) break;
    const precomputed = options?.precomputedBySourceId?.get(sourceId);
    let sub = buildFallbackArchView(entry.ctx.snapshot, {
      prefix: norm.prefix,
      depth,
      sourceId,
      prefixes: entry.prefixes,
      ...(precomputed ? { precomputed } : {}),
    });
    if (!sub && depth < ARCH_MAX_DEPTH) {
      sub = buildFallbackArchView(entry.ctx.snapshot, {
        prefix: norm.prefix,
        depth: depth + 1,
        sourceId,
        prefixes: entry.prefixes,
      });
    }
    if (sub) {
      const flatNodes = sub.layers
        .flatMap((l) => l.nodes)
        .slice(0, Math.min(perRepoCap, 10 - totalNodes));
      if (flatNodes.length === 0) continue;
      const remap = new Map<string, string>();
      const repoNodes = flatNodes.map((n, idx) => {
        const nid = safeArchId(`${label}_${idx + 1}_${n.id}`, `r${layers.length}_${idx}`);
        remap.set(n.id, nid);
        extraRanges.push({
          path: n.loc.path,
          startLine: n.loc.startLine,
          endLine: n.loc.endLine,
          sourceId,
        });
        totalNodes++;
        return { ...n, id: nid };
      });
      layers.push({
        id: safeArchId(`repo_${label}`, `repo_${layers.length + 1}`),
        label,
        nodes: repoNodes,
      });
      for (const e of sub.edges) {
        const from = remap.get(e.from);
        const to = remap.get(e.to);
        if (from && to && from !== to && edges.length < 18) {
          edges.push({ from, to, label: e.label });
        }
      }
      continue;
    }
    // Single-module repository fallback: represent the repo with its primary entrypoint module.
    const data =
      precomputed ?? computeArchMap(entry.ctx.snapshot, norm.prefix, depth, entry.prefixes);
    const mod = data.modules[0];
    if (!mod) continue;
    const ep =
      mod.entrypoints.find((e) => e.lines >= 1 && !e.isTest && !isJsonOrLockPath(e.path))?.path ??
      eligibleFilesOf(entry.ctx.snapshot, {
        pathPrefix: norm.prefix,
        prefixes: entry.prefixes,
      }).find((f) => safeLineCount(f) >= 1)?.path;
    if (!ep) continue;
    const f = entry.ctx.snapshot.read(ep);
    if (!f || f.lines < 1) continue;
    const nid = safeArchId(`${label}_1_${mod.name}`, `r${layers.length}_0`);
    const shortLabel = mod.name.length <= 42 ? mod.name : mod.name.split('/').slice(-2).join('/');
    extraRanges.push({ path: ep, startLine: 1, endLine: 1, sourceId });
    totalNodes++;
    layers.push({
      id: safeArchId(`repo_${label}`, `repo_${layers.length + 1}`),
      label,
      nodes: [
        {
          id: nid,
          label: shortLabel,
          role: `${mod.topLanguage} module`,
          loc: { path: ep, startLine: 1, endLine: 1, sourceId },
        },
      ],
    });
  }

  const built: FallbackArchViewResult | null =
    totalNodes < 2 || layers.length === 0
      ? null
      : {
          kind: 'architecture',
          title: 'Workspace module architecture',
          layers,
          edges,
          extraRanges,
        };

  if (canMemo) {
    let byKey = FALLBACK_ARCH_ACROSS_CACHE.get(anchorSnap);
    if (!byKey) {
      byKey = new Map();
      FALLBACK_ARCH_ACROSS_CACHE.set(anchorSnap, byKey);
    }
    if (!byKey.has(acrossKey) && byKey.size >= MAX_SNAPSHOT_CACHE_KEYS) {
      const oldest = byKey.keys().next().value;
      if (oldest !== undefined) byKey.delete(oldest);
    }
    byKey.set(acrossKey, {
      snapshots: rowSnapshots,
      fps: rowFps,
      filesRefs: rowSnapshots.map((s) => s.manifest.files),
      readRefs: rowSnapshots.map((s) => s.read),
      value: built,
    });
    return cloneFallbackArchView(built);
  }
  return built;
}
