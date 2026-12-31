/**
 * Bounded, symlink-free repository discovery and lightweight Architectural Fingerprinter
 * for the Tier-2 opt-in portfolio catalog.
 *
 * Design invariants:
 * - Zero background FSEvents watchers and zero heavy AST parsing on scan.
 * - Strict symlink-free directory traversal (`lstatSync`, `O_NOFOLLOW`) with explicit depth,
 *   directory, repo, byte, and deadline caps.
 * - Every discovered git root passes `isSensitivePath` and `checkRepoRoot` (`protocol.allow=never`).
 * - Fast stat/mtime signature short-circuits warm rescans to < 3 ms/repo without spawning git.
 * - README headings (<= 4 KiB) pass `redact.ts` and root-path scrubbing before storage.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { basename, isAbsolute, join, sep } from 'node:path';
import { displayName, excludeReason, isSensitivePath, redact, scrubText } from '@salidium/views';
import { checkRepoRoot, gitSync } from '../repo/git.ts';
import { folderId, realHomeOf } from '../repo/registry.ts';

/** `public-host` is an address where public code is often kept. It does not say that this code is public. */
export type OriginKind = 'local' | 'private-remote' | 'public-host';

export interface WarmArtifacts {
  snapshot: boolean;
  store: boolean;
  checkpoint: boolean;
}

export interface RepoFingerprint {
  catalogId: string;
  displayName: string;
  originKind: OriginKind;
  headCommit: string | null;
  branch: string | null;
  lastCommitAt: number;
  lastTouchedAt: number;
  statFingerprint: string;
  languages: Record<string, number>;
  capabilities: string[];
  topModules: string[];
  readmeHeadings: string[];
  warmArtifacts: WarmArtifacts;
}

export interface DiscoveryOptions {
  maxDepth?: number;
  maxDirsVisited?: number;
  maxRepos?: number;
  deadlineMs?: number;
  /**
   * Optional map of `realRoot -> statFingerprint` for repos already verified by `checkRepoRoot`.
   * When a directory still passes all symlink/sensitive/alternates filesystem checks AND its
   * `computeFastStatSignature` matches identically, warm discovery skips redundant git subprocesses.
   */
  knownGoodStat?: ReadonlyMap<string, string>;
}

export interface DiscoveryResult {
  repos: string[];
  dirsVisited: number;
  skippedSymlinks: number;
  skippedUnsafe: number;
  truncated: boolean;
}

export interface FingerprintOptions {
  snapshotsRoot?: string;
  storeDir?: string;
  scrubRoots?: readonly string[];
}

export type CatalogRootErrorCode =
  | 'invalid-path'
  | 'not-absolute'
  | 'not-found'
  | 'not-a-folder'
  | 'too-broad'
  | 'sensitive';

export class CatalogRootError extends Error {
  readonly code: CatalogRootErrorCode;
  constructor(code: CatalogRootErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const MAX_ROOT_PATH = 4096;
const DEFAULT_MAX_DEPTH = 3;
const HARD_MAX_DEPTH = 5;
const DEFAULT_MAX_DIRS = 5_000;
const HARD_MAX_DIRS = 20_000;
const DEFAULT_MAX_REPOS = 1_000;
const HARD_MAX_REPOS = 2_000;
const DEFAULT_DEADLINE_MS = 15_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_README_BYTES = 64 * 1024;
const MAX_README_HEADINGS_BYTES = 4 * 1024;
const MAX_README_HEADINGS_COUNT = 32;
const MAX_TOP_MODULES = 24;
const MAX_REPO_WALK_ENTRIES = 600;
const MAX_CAPABILITIES = 32;

const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'vendor',
  '.cargo',
  '.gradle',
  '.idea',
  '.vscode',
  '.Trash',
  'Library',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.claude',
  '.codex',
  'Pods',
  'DerivedData',
]);

const EXT_TO_LANG: Readonly<Record<string, string>> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  rs: 'Rust',
  py: 'Python',
  pyi: 'Python',
  go: 'Go',
  java: 'Java',
  kt: 'Kotlin',
  kts: 'Kotlin',
  swift: 'Swift',
  c: 'C/C++',
  cc: 'C/C++',
  cpp: 'C/C++',
  h: 'C/C++',
  hpp: 'C/C++',
  cs: 'C#',
  rb: 'Ruby',
  php: 'PHP',
  sql: 'SQL',
  proto: 'Protobuf',
  sh: 'Shell',
  zsh: 'Shell',
  css: 'CSS',
  html: 'HTML',
};

const PUBLIC_OSS_HOSTS = new Set([
  'github.com',
  'gitlab.com',
  'codeberg.org',
  'bitbucket.org',
  'sr.ht',
  'git.sr.ht',
]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu;
const DASHES_RE = /[\u2013\u2014]/g;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Validates an opt-in parent catalog root folder: must be an absolute real directory, not the
 * disk root, home or an ancestor of home, and never a sensitive credentials folder.
 */
export function checkCatalogRootPath(
  input: unknown,
  home: string,
): { realPath: string; rootId: string } {
  if (
    typeof input !== 'string' ||
    input.length === 0 ||
    input.length > MAX_ROOT_PATH ||
    input.includes('\0')
  ) {
    throw new CatalogRootError('invalid-path', 'the catalog root path is not valid');
  }
  if (!isAbsolute(input)) {
    throw new CatalogRootError('not-absolute', 'the catalog root path must be absolute');
  }
  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(input);
  } catch {
    throw new CatalogRootError('not-found', 'the catalog root folder does not exist');
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new CatalogRootError(
      'not-a-folder',
      'the catalog root path must be a real directory, not a symlink',
    );
  }
  let realPath: string;
  try {
    realPath = realpathSync.native(input);
  } catch {
    throw new CatalogRootError('not-found', 'the catalog root folder could not be resolved');
  }
  const realHome = realHomeOf(home);
  if (realPath === sep || realPath === realHome || realHome.startsWith(`${realPath}${sep}`)) {
    throw new CatalogRootError(
      'too-broad',
      'choose a project parent folder, not the home folder or disk root',
    );
  }
  if (isSensitivePath(realPath) || isSensitivePath(`${realPath}${sep}probe`)) {
    throw new CatalogRootError(
      'sensitive',
      'that folder holds credentials or keys and cannot be cataloged',
    );
  }
  return { realPath, rootId: folderId(realPath) };
}

/**
 * Bounded, symlink-free discovery of valid git repositories under an explicitly opted-in root.
 * Never follows symlinks and verifies every candidate with `isSensitivePath` and `checkRepoRoot`.
 */
export function discoverGitReposUnderRoot(
  rootDir: string,
  options: DiscoveryOptions = {},
): DiscoveryResult {
  const maxDepth = Math.max(0, Math.min(HARD_MAX_DEPTH, options.maxDepth ?? DEFAULT_MAX_DEPTH));
  const maxDirsVisited = Math.max(
    1,
    Math.min(HARD_MAX_DIRS, options.maxDirsVisited ?? DEFAULT_MAX_DIRS),
  );
  const maxRepos = Math.max(1, Math.min(HARD_MAX_REPOS, options.maxRepos ?? DEFAULT_MAX_REPOS));
  const deadline =
    Date.now() + Math.max(50, Math.min(60_000, options.deadlineMs ?? DEFAULT_DEADLINE_MS));

  let realRoot: string;
  try {
    const st = lstatSync(rootDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return {
        repos: [],
        dirsVisited: 0,
        skippedSymlinks: st.isSymbolicLink() ? 1 : 0,
        skippedUnsafe: 1,
        truncated: false,
      };
    }
    realRoot = realpathSync.native(rootDir);
  } catch {
    return { repos: [], dirsVisited: 0, skippedSymlinks: 0, skippedUnsafe: 1, truncated: false };
  }

  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  const repos: string[] = [];
  const seenRepos = new Set<string>();
  let dirsVisited = 0;
  let skippedSymlinks = 0;
  let skippedUnsafe = 0;
  let truncated = false;

  const queue: { dir: string; depth: number }[] = [{ dir: realRoot, depth: 0 }];

  while (queue.length > 0) {
    if (Date.now() > deadline || dirsVisited >= maxDirsVisited || repos.length >= maxRepos) {
      truncated = true;
      break;
    }
    const current = queue.shift()!;
    dirsVisited++;

    // Enforce strict realpath containment inside realRoot.
    let realCur: string;
    try {
      realCur = realpathSync.native(current.dir);
    } catch {
      skippedUnsafe++;
      continue;
    }
    if (realCur !== realRoot && !realCur.startsWith(rootPrefix)) {
      skippedUnsafe++;
      continue;
    }
    if (isSensitivePath(realCur) || isSensitivePath(`${realCur}${sep}probe`)) {
      skippedUnsafe++;
      continue;
    }

    // Check if `current.dir` itself is a git repository root.
    let hasDotGit = false;
    try {
      const gitSt = lstatSync(join(realCur, '.git'));
      if (gitSt.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (gitSt.isDirectory() || gitSt.isFile()) {
        hasDotGit = true;
      }
    } catch {
      hasDotGit = false;
    }

    if (hasDotGit) {
      const knownSig = options.knownGoodStat?.get(realCur);
      let verified = false;
      if (knownSig !== undefined) {
        const fast = computeFastStatSignature(realCur);
        if (fast && fast.signature === knownSig && fastGitDirHygieneOk(realCur)) {
          verified = true;
        }
      }
      if (!verified) {
        verified = checkRepoRoot(realCur) === 'ok';
      }
      if (verified) {
        if (!seenRepos.has(realCur)) {
          seenRepos.add(realCur);
          repos.push(realCur);
        }
      } else {
        skippedUnsafe++;
      }
      // Stop descending inside a discovered git repository to stay bounded and avoid scanning fixture repos.
      continue;
    }

    if (current.depth >= maxDepth) continue;

    let entries: string[];
    try {
      entries = readdirSync(realCur).sort();
    } catch {
      continue;
    }

    for (const name of entries) {
      if (SKIP_WALK_DIRS.has(name) || name.startsWith('.')) continue;
      const child = join(realCur, name);
      let childSt: ReturnType<typeof lstatSync>;
      try {
        childSt = lstatSync(child);
      } catch {
        continue;
      }
      if (childSt.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (!childSt.isDirectory()) continue;
      queue.push({ dir: child, depth: current.depth + 1 });
    }
  }

  repos.sort();
  return { repos, dirsVisited, skippedSymlinks, skippedUnsafe, truncated };
}

/** Safely reads up to `maxBytes` of a regular non-symlink file inside `realRoot`. */
function readSmallSafeFile(realRoot: string, relPath: string, maxBytes: number): string | null {
  if (excludeReason(relPath) !== null) return null;
  const full = join(realRoot, ...relPath.split('/'));
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(full);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes) return null;
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  let realFile: string;
  try {
    realFile = realpathSync.native(full);
  } catch {
    return null;
  }
  if (!realFile.startsWith(rootPrefix)) return null;

  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let fd = -1;
  try {
    fd = openSync(full, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > maxBytes) return null;
    const len = Math.min(fst.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, off);
      if (n <= 0) break;
      off += n;
    }
    const slice = buf.subarray(0, off);
    if (slice.subarray(0, 4096).includes(0)) return null;
    return slice.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Reads a small `.git` metadata file directly without spawning git (symlink-refused). */
function readSmallGitMeta(path: string, maxBytes = 4096): string | null {
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(path);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes) return null;
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let fd = -1;
  try {
    fd = openSync(path, flags);
    const buf = Buffer.allocUnsafe(lst.size);
    const n = readSync(fd, buf, 0, lst.size, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

const FINGERPRINT_WATCH_FILES = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'requirements.txt',
  'README.md',
  'readme.md',
  'README.txt',
  'Dockerfile',
  'docker-compose.yml',
] as const;

/**
 * Fast microsecond filesystem check verifying `.git` has no symlink entry points or alternates files.
 * Used only alongside an exact `statFingerprint` match for repos already verified by `checkRepoRoot`.
 */
function fastGitDirHygieneOk(realRoot: string): boolean {
  const dotGit = join(realRoot, '.git');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dotGit);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  for (const name of ['HEAD', 'packed-refs', 'commondir', 'objects', 'refs', 'config']) {
    try {
      if (lstatSync(join(dotGit, name)).isSymbolicLink()) return false;
    } catch {
      // Absent optional metadata file is fine.
    }
  }
  for (const alt of ['objects/info/alternates', 'objects/info/http-alternates']) {
    if (existsSync(join(dotGit, alt))) return false;
  }
  return true;
}

/**
 * Computes a fast microsecond stat signature over a repository's `.git` metadata, HEAD ref,
 * packed-refs, root dir, and top-level manifests/README. Enables `< 3 ms/repo` warm rescans
 * with zero git subprocesses whenever nothing changed.
 */
export function computeFastStatSignature(
  realRoot: string,
): { signature: string; latestMtimeMs: number } | null {
  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(realRoot);
  } catch {
    return null;
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return null;

  let latestMtimeMs = Math.floor(rootSt.mtimeMs);
  const parts: string[] = [`root:${Math.floor(rootSt.mtimeMs)}`];

  const statTag = (label: string, full: string): void => {
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return;
      const mt = Math.floor(st.mtimeMs);
      if (mt > latestMtimeMs) latestMtimeMs = mt;
      parts.push(`${label}:${mt}:${st.size}`);
    } catch {
      // Absent file is fine.
    }
  };

  const dotGitPath = join(realRoot, '.git');
  try {
    const gitSt = lstatSync(dotGitPath);
    if (gitSt.isSymbolicLink()) return null;
    if (gitSt.isDirectory()) {
      parts.push(`gitdir:${Math.floor(gitSt.mtimeMs)}`);
      const headPath = join(dotGitPath, 'HEAD');
      statTag('HEAD', headPath);
      statTag('config', join(dotGitPath, 'config'));
      statTag('packed-refs', join(dotGitPath, 'packed-refs'));
      statTag('objects', join(dotGitPath, 'objects'));
      statTag('refs', join(dotGitPath, 'refs'));
      const headText = readSmallGitMeta(headPath, 512)?.trim() ?? '';
      parts.push(`headText:${headText}`);
      if (headText.startsWith('ref: ')) {
        const refRel = headText.slice(5).trim();
        if (refRel.startsWith('refs/') && !refRel.includes('..') && !refRel.includes('\0')) {
          statTag('ref', join(dotGitPath, ...refRel.split('/')));
        }
      }
    } else if (gitSt.isFile()) {
      statTag('gitfile', dotGitPath);
      const ptr = readSmallGitMeta(dotGitPath, 1024)?.trim() ?? '';
      if (ptr.startsWith('gitdir:')) {
        const gitDirRaw = ptr.slice('gitdir:'.length).trim();
        const gitDir = isAbsolute(gitDirRaw) ? gitDirRaw : join(realRoot, gitDirRaw);
        const headPath = join(gitDir, 'HEAD');
        statTag('wt-HEAD', headPath);
        const headText = readSmallGitMeta(headPath, 512)?.trim() ?? '';
        parts.push(`wtHead:${headText}`);
        if (headText.startsWith('ref: ')) {
          const refRel = headText.slice(5).trim();
          if (refRel.startsWith('refs/') && !refRel.includes('..') && !refRel.includes('\0')) {
            statTag('wt-ref', join(gitDir, ...refRel.split('/')));
          }
        }
      }
    }
  } catch {
    return null;
  }

  for (const name of FINGERPRINT_WATCH_FILES) {
    statTag(name, join(realRoot, name));
  }

  const signature = createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
  return { signature, latestMtimeMs };
}

function classifyOriginKind(remoteUrl: string | null): OriginKind {
  if (!remoteUrl) return 'local';
  const trimmed = remoteUrl.trim();
  if (!trimmed) return 'local';
  // Extract host without storing or echoing any userinfo/tokens.
  let host = '';
  const sshMatch = /^(?:ssh:\/\/)?(?:[^@\s/]+@)?([A-Za-z0-9.-]+)(?::\d+)?[:/]/.exec(trimmed);
  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('git://')
  ) {
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      host = '';
    }
  } else if (sshMatch?.[1]) {
    host = sshMatch[1].toLowerCase();
  }
  if (!host) return 'local';
  if (PUBLIC_OSS_HOSTS.has(host) && trimmed.startsWith('https://') && !trimmed.includes('@')) {
    return 'public-host';
  }
  return 'private-remote';
}

function addCapability(caps: Set<string>, tag: string): void {
  if (caps.size < MAX_CAPABILITIES) caps.add(tag);
}

function extractPackageJsonCapabilities(text: string, caps: Set<string>): void {
  try {
    const pkg = JSON.parse(text) as Record<string, unknown>;
    const deps = new Set<string>();
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const obj = pkg[field];
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const k of Object.keys(obj as Record<string, unknown>)) deps.add(k.toLowerCase());
      }
    }
    if (pkg.workspaces !== undefined) addCapability(caps, 'monorepo');
    if (pkg.bin !== undefined) addCapability(caps, 'cli');
    const depMap: readonly [string | RegExp, string][] = [
      ['react', 'react'],
      ['next', 'nextjs'],
      ['vue', 'vue'],
      ['svelte', 'svelte'],
      ['vite', 'vite'],
      ['@tauri-apps/api', 'tauri'],
      ['@tauri-apps/cli', 'tauri'],
      ['electron', 'electron'],
      ['typescript', 'typescript'],
      ['express', 'express'],
      ['fastify', 'fastify'],
      ['hono', 'hono'],
      ['koa', 'http-server'],
      ['better-sqlite3', 'sqlite'],
      ['sqlite3', 'sqlite'],
      ['pg', 'postgres'],
      ['drizzle-orm', 'sql'],
      ['prisma', 'sql'],
      ['redis', 'redis'],
      ['ioredis', 'redis'],
      ['mongodb', 'mongodb'],
      ['mongoose', 'mongodb'],
      ['@grpc/grpc-js', 'grpc'],
      ['graphql', 'graphql'],
      ['ws', 'websocket'],
      ['socket.io', 'websocket'],
      ['@modelcontextprotocol/sdk', 'mcp'],
      ['jsonwebtoken', 'jwt'],
      ['jose', 'jwt'],
      ['passport', 'oauth'],
      ['oauth4webapi', 'oauth'],
      ['vitest', 'vitest'],
      ['jest', 'jest'],
    ];
    for (const [match, tag] of depMap) {
      if (typeof match === 'string') {
        if (deps.has(match)) addCapability(caps, tag);
      } else {
        for (const d of deps) {
          if (match.test(d)) {
            addCapability(caps, tag);
            break;
          }
        }
      }
    }
  } catch {
    // Ignore malformed JSON manifests.
  }
}

function extractCargoCapabilities(text: string, caps: Set<string>): void {
  addCapability(caps, 'rust');
  const lower = text.toLowerCase();
  if (lower.includes('[workspace]')) addCapability(caps, 'monorepo');
  const patterns: readonly [string, string][] = [
    ['tauri', 'tauri'],
    ['axum', 'axum'],
    ['actix-web', 'actix'],
    ['tokio', 'tokio'],
    ['rusqlite', 'sqlite'],
    ['sqlx', 'sql'],
    ['tonic', 'grpc'],
    ['serde', 'serde'],
    ['clap', 'cli'],
    ['wasm-bindgen', 'wasm'],
  ];
  for (const [needle, tag] of patterns) {
    if (lower.includes(needle)) addCapability(caps, tag);
  }
}

function extractGoModCapabilities(text: string, caps: Set<string>): void {
  addCapability(caps, 'go');
  const lower = text.toLowerCase();
  if (lower.includes('google.golang.org/grpc')) addCapability(caps, 'grpc');
  if (
    lower.includes('github.com/gin-gonic/gin') ||
    lower.includes('github.com/go-chi/chi') ||
    lower.includes('github.com/labstack/echo')
  ) {
    addCapability(caps, 'http-server');
  }
  if (lower.includes('sqlite')) addCapability(caps, 'sqlite');
  if (lower.includes('pgx') || lower.includes('lib/pq')) addCapability(caps, 'postgres');
  if (lower.includes('cobra')) addCapability(caps, 'cli');
}

function extractPythonCapabilities(text: string, caps: Set<string>): void {
  addCapability(caps, 'python');
  const lower = text.toLowerCase();
  if (lower.includes('fastapi')) addCapability(caps, 'fastapi');
  if (lower.includes('django')) addCapability(caps, 'django');
  if (lower.includes('flask')) addCapability(caps, 'flask');
  if (lower.includes('sqlalchemy')) addCapability(caps, 'sql');
  if (lower.includes('grpcio')) addCapability(caps, 'grpc');
  if (lower.includes('pydantic')) addCapability(caps, 'pydantic');
  if (lower.includes('pytest')) addCapability(caps, 'pytest');
  if (lower.includes('mcp')) addCapability(caps, 'mcp');
}

/**
 * Extracts redacted H1/H2 headings from a repository's README (<= 4 KiB total).
 * Passes every line through `redact.ts` and scrubs any disk roots or control chars.
 */
export function extractRedactedReadmeHeadings(
  realRoot: string,
  scrubRoots: readonly string[] = [],
): string[] {
  let raw: string | null = null;
  for (const name of ['README.md', 'readme.md', 'Readme.md', 'README.MD', 'README.txt']) {
    raw = readSmallSafeFile(realRoot, name, MAX_README_BYTES);
    if (raw !== null) break;
  }
  if (raw === null) return [];

  const redacted = redact(raw).text;
  const headings: string[] = [];
  let bytes = 0;
  let inFence = false;

  for (const rawLine of redacted.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,2}\s+(.+)$/.exec(trimmed);
    if (!m?.[1]) continue;
    const cleaned = scrubText(
      m[1]
        .replace(/#+\s*$/, '')
        .replace(DASHES_RE, '-')
        .replace(UNSAFE_TEXT_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      [realRoot, ...scrubRoots],
      140,
    ).trim();
    if (!cleaned) continue;
    const lineBytes = Buffer.byteLength(cleaned, 'utf8') + 1;
    if (
      bytes + lineBytes > MAX_README_HEADINGS_BYTES ||
      headings.length >= MAX_README_HEADINGS_COUNT
    )
      break;
    headings.push(cleaned);
    bytes += lineBytes;
  }
  return headings;
}

function scanLayoutAndManifests(realRoot: string): {
  languages: Record<string, number>;
  capabilities: string[];
  topModules: string[];
} {
  const languages: Record<string, number> = {};
  const caps = new Set<string>();
  const topModules: string[] = [];
  const seenModules = new Set<string>();
  let entriesInspected = 0;

  const inspectManifest = (rel: string, name: string): void => {
    if (name === 'package.json') {
      const txt = readSmallSafeFile(realRoot, rel, MAX_MANIFEST_BYTES);
      if (txt) extractPackageJsonCapabilities(txt, caps);
    } else if (name === 'Cargo.toml') {
      const txt = readSmallSafeFile(realRoot, rel, MAX_MANIFEST_BYTES);
      if (txt) extractCargoCapabilities(txt, caps);
    } else if (name === 'go.mod') {
      const txt = readSmallSafeFile(realRoot, rel, MAX_MANIFEST_BYTES);
      if (txt) extractGoModCapabilities(txt, caps);
    } else if (name === 'pyproject.toml' || name === 'requirements.txt') {
      const txt = readSmallSafeFile(realRoot, rel, MAX_MANIFEST_BYTES);
      if (txt) extractPythonCapabilities(txt, caps);
    } else if (
      name === 'Dockerfile' ||
      name === 'docker-compose.yml' ||
      name === 'docker-compose.yaml'
    ) {
      addCapability(caps, 'docker');
    } else if (name === 'tauri.conf.json') {
      addCapability(caps, 'tauri');
    }
  };

  const walk = (dir: string, relDir: string, depth: number): void => {
    if (depth > 3 || entriesInspected >= MAX_REPO_WALK_ENTRIES) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (entriesInspected >= MAX_REPO_WALK_ENTRIES) return;
      if (SKIP_WALK_DIRS.has(name)) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (excludeReason(rel) !== null) continue;
      const full = join(dir, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      entriesInspected++;

      if (st.isDirectory()) {
        if (
          depth <= 1 &&
          !name.startsWith('.') &&
          !seenModules.has(rel) &&
          topModules.length < MAX_TOP_MODULES
        ) {
          seenModules.add(rel);
          topModules.push(rel);
        }
        walk(full, rel, depth + 1);
      } else if (st.isFile()) {
        if (depth <= 2) inspectManifest(rel, name);
        const dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length - 1) {
          const ext = name.slice(dot + 1).toLowerCase();
          if (ext === 'proto') addCapability(caps, 'grpc');
          if (ext === 'sql') addCapability(caps, 'sql');
          const lang = EXT_TO_LANG[ext];
          if (lang) {
            languages[lang] = (languages[lang] ?? 0) + 1;
          }
        }
      }
    }
  };

  walk(realRoot, '', 0);

  // Add top language tags to capabilities for fast architectural recall.
  if ((languages.TypeScript ?? 0) > 0) addCapability(caps, 'typescript');
  if ((languages.Rust ?? 0) > 0) addCapability(caps, 'rust');
  if ((languages.Python ?? 0) > 0) addCapability(caps, 'python');
  if ((languages.Go ?? 0) > 0) addCapability(caps, 'go');

  // Detect sqlite/sse signals in root manifests/filenames without heavy AST.
  for (const mod of topModules) {
    const low = mod.toLowerCase();
    if (low.includes('sse')) addCapability(caps, 'sse');
    if (low.includes('grpc') || low.includes('proto')) addCapability(caps, 'grpc');
    if (low.includes('mcp')) addCapability(caps, 'mcp');
    if (low.includes('oauth') || low.includes('auth')) addCapability(caps, 'auth');
  }

  // Keep top 8 languages deterministically.
  const topLangs: Record<string, number> = {};
  for (const [lang, count] of Object.entries(languages)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 8)) {
    topLangs[lang] = count;
  }

  return {
    languages: topLangs,
    capabilities: [...caps].sort(),
    topModules,
  };
}

function checkWarmArtifacts(
  catalogId: string,
  headCommit: string | null,
  snapshotsRoot?: string,
  storeDir?: string,
): WarmArtifacts {
  const safeRegularFile = (p: string): boolean => {
    try {
      const st = lstatSync(p);
      return !st.isSymbolicLink() && st.isFile();
    } catch {
      return false;
    }
  };
  const snapshot = Boolean(
    snapshotsRoot &&
      headCommit &&
      FULL_SHA_RE.test(headCommit) &&
      safeRegularFile(join(snapshotsRoot, catalogId, headCommit, 'manifest.json')),
  );
  const checkpoint = Boolean(
    snapshotsRoot && safeRegularFile(join(snapshotsRoot, catalogId, 'precise-checkpoint.zst')),
  );
  const store = Boolean(
    storeDir &&
      (safeRegularFile(join(storeDir, `${catalogId}.sqlite`)) ||
        existsSync(join(storeDir, catalogId))),
  );
  return { snapshot, store, checkpoint };
}

/**
 * Computes the compact (~1-2 KiB) Architectural Fingerprint for a verified git repository root.
 * Uses only `protocol.allow=never` git metadata queries, bounded manifest reads, and redacted README headings.
 */
export function fingerprintRepo(
  realRoot: string,
  options: FingerprintOptions = {},
): RepoFingerprint | null {
  if (checkRepoRoot(realRoot) !== 'ok') return null;
  const sig = computeFastStatSignature(realRoot);
  if (!sig) return null;

  const catalogId = folderId(realRoot);
  const name = displayName(basename(realRoot), 'Repository');
  const rawHead = gitSync(realRoot, ['rev-parse', '--verify', 'HEAD^{commit}'], 4_000);
  const headCommit = rawHead && FULL_SHA_RE.test(rawHead) ? rawHead : null;
  const rawBranch = gitSync(realRoot, ['symbolic-ref', '--short', 'HEAD'], 4_000);
  const branch =
    rawBranch && rawBranch.length > 0 && rawBranch.length <= 120
      ? redact(rawBranch.replace(UNSAFE_TEXT_RE, '')).text
      : headCommit
        ? 'HEAD'
        : null;
  const rawCommitTime = headCommit
    ? gitSync(realRoot, ['show', '-s', '--format=%ct', 'HEAD'], 4_000)
    : null;
  const commitSec = rawCommitTime ? Number(rawCommitTime) : 0;
  const lastCommitAt = Number.isFinite(commitSec) && commitSec > 0 ? commitSec * 1000 : 0;
  const lastTouchedAt = Math.max(lastCommitAt, sig.latestMtimeMs);
  const remoteUrl = gitSync(realRoot, ['config', '--get', 'remote.origin.url'], 3_000);
  const originKind = classifyOriginKind(remoteUrl);

  const { languages, capabilities, topModules } = scanLayoutAndManifests(realRoot);
  const readmeHeadings = extractRedactedReadmeHeadings(realRoot, options.scrubRoots);
  const warmArtifacts = checkWarmArtifacts(
    catalogId,
    headCommit,
    options.snapshotsRoot,
    options.storeDir,
  );

  return {
    catalogId,
    displayName: name,
    originKind,
    headCommit,
    branch,
    lastCommitAt,
    lastTouchedAt,
    statFingerprint: sig.signature,
    languages,
    capabilities,
    topModules,
    readmeHeadings,
    warmArtifacts,
  };
}
