/**
 * Browser-safe and Node-safe path hygiene, redaction guards, display-name cleaning,
 * and verification predicates shared across `@salidium/views` and `@salidium/engine`.
 */
import { excludeReason } from './exclude.ts';
import { isEnvTemplate } from './redact.ts';

export const COMMIT = /^[0-9a-f]{40}$/;
export const MAX_FIELD_CHARS = 16 * 1024;
export const MAX_CITATIONS = 200;

const MAX_PATH = 1024;
const UNSAFE_IN_PATH = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const INVISIBLE_ALL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const MAX_NAME = 80;

/** Pure POSIX path normalization (no `node:path` dependency so `@salidium/views` stays browser-safe). */
function normalizePosixRelative(raw: string): string {
  const parts = raw.split('/');
  const stack: string[] = [];
  for (const seg of parts) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else {
        stack.push('..');
      }
    } else {
      stack.push(seg);
    }
  }
  const joined = stack.join('/');
  return joined.length === 0 ? '.' : joined;
}

/** A normalized repo-relative path, or null when the value is absolute, escapes, or is malformed. */
export function safeRelPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH) return null;
  if (
    UNSAFE_IN_PATH.test(value) ||
    value.includes('\\') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return null;
  }
  const hadTrailingSlash = value.endsWith('/');
  const normalized = normalizePosixRelative(value);
  if (
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    hadTrailingSlash
  ) {
    return null;
  }
  if (normalized.split('/').some((segment) => segment === '..' || segment === '')) return null;
  return normalized;
}

/**
 * Removes absolute folder paths (repo root, snapshot root, data dir, home) from free text
 * so host disk paths never leak into CLI, MCP, HTTP, or UI output. Longest first.
 */
export function scrubText(text: string, roots: readonly string[], max: number): string {
  let out = text;
  for (const root of [...roots].filter((r) => r.length > 1).sort((a, b) => b.length - a.length)) {
    out = out.split(`${root}/`).join('').split(root).join('');
  }
  return out.length <= max ? out : out.slice(0, max);
}

/** Checks whether a repo-relative path falls within any allowed scope prefix (`''` = whole repo). */
export function inPrefixes(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

/** A stored or derived label cleaned for display: invisible characters dropped, max 80 UTF-16 units. */
export function displayName(raw: string, fallback = 'Source'): string {
  let out = '';
  for (const ch of raw.replace(INVISIBLE_ALL, '').toWellFormed().trim()) {
    if (out.length + ch.length > MAX_NAME) break;
    out += ch;
  }
  return out.trim() || fallback;
}

/** Excluded paths for history and snapshots, including `.mailmap` and control/format characters. */
export function excluded(path: string): boolean {
  return (
    excludeReason(path) !== null || /(?:^|\/)\.mailmap$/i.test(path) || UNSAFE_IN_PATH.test(path)
  );
}

/** Test files by standard repository naming conventions. */
export function isTestPath(path: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures?)\//.test(path) ||
    /[._-](?:test|spec)\.[cm]?[jt]sx?$/.test(path) ||
    /_test\.(?:go|py)$/.test(path) ||
    /(?:^|\/)test_[^/]*\.py$/.test(path)
  );
}

/** Test, mock, example, story, or prose documentation paths. */
export function isTestLikePath(path: string): boolean {
  return (
    isTestPath(path) ||
    /(?:^|\/)(?:__mocks__|mocks?|examples?|samples?|docs?)\//.test(path) ||
    /\.stories\.[cm]?[jt]sx?$/.test(path) ||
    /\.(?:md|mdx|markdown|rst|txt)$/i.test(path)
  );
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Returns true when `value` occurs in `line` as a whole token (not inside a longer word/number). */
export function hasToken(line: string, value: string): boolean {
  const before = /^\d/.test(value) ? '[\\w.$]' : '[\\w$]';
  return new RegExp(`(?<!${before})${escapeRe(value)}(?![\\w$]|\\.\\d)`).test(line);
}

const OVERLAY_HFS = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;
const OVERLAY_SENSITIVE_AGENT_BASES = new Set(['claude.md', 'claude.local.md', '.mcp.json']);
const OVERLAY_SENSITIVE_BASES = new Set([
  '.env',
  '.envrc',
  '.flaskenv',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.my.cnf',
  '.git-credentials',
  'auth.json',
  'credentials',
  'credentials.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'known_hosts',
  '.claude.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  '.htpasswd',
  '.vault-token',
  '.s3cfg',
  '.boto',
  'google-services.json',
  'googleservice-info.plist',
  '.terraformrc',
  'terraform.rc',
  '.dockercfg',
  '.sentryclirc',
  'wp-config.php',
  'deploy_key',
  'deploy_key.pub',
  'id_rsa.pub',
  'id_dsa.pub',
  'id_ecdsa.pub',
  'id_ed25519.pub',
]);
const OVERLAY_SENSITIVE_EXTS = new Set([
  'pem',
  'key',
  'p12',
  'pfx',
  'jks',
  'keystore',
  'asc',
  'gpg',
  'ppk',
  'tfvars',
  'tfstate',
  'p8',
  'kdbx',
  'keychain',
  'keychain-db',
  'sqlite',
  'sqlite3',
  'mobileprovision',
  'provisionprofile',
]);
const OVERLAY_SENSITIVE_DIRS = new Set([
  '.claude',
  '.ssh',
  '.aws',
  '.gnupg',
  'secret',
  'secrets',
  'private',
]);

/** Segment-normalized sensitive path check matching overlay and snapshot boundaries. */
const SENSITIVE_ENTRY_CACHE_MAX = 16_000;
const SENSITIVE_ENTRY_CACHE = new Map<string, boolean>();

function computeOverlaySensitiveEntry(path: string): boolean {
  if (path.startsWith('~') || path.startsWith('/') || path.includes('\\')) return true;
  const rawSegs = path.split('/');
  if (rawSegs.length === 0) return true;
  const segs = rawSegs.map((c) =>
    c
      .replace(OVERLAY_HFS, '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/[.\s]+$/u, ''),
  );
  if (segs.some((s) => s === '' || s === '.' || s === '..' || s === '.git' || s === 'git~1')) {
    return true;
  }
  const normalized = segs.join('/');
  if (excludeReason(normalized) !== null || excluded(normalized)) return true;
  const base = segs[segs.length - 1] ?? '';
  const dirs = segs.slice(0, -1);
  if (
    OVERLAY_SENSITIVE_AGENT_BASES.has(base) ||
    OVERLAY_SENSITIVE_BASES.has(base) ||
    (base.startsWith('.env.') && !isEnvTemplate(base))
  ) {
    return true;
  }
  if (dirs.some((d) => OVERLAY_SENSITIVE_DIRS.has(d))) return true;
  const dot = base.lastIndexOf('.');
  if (dot >= 0 && OVERLAY_SENSITIVE_EXTS.has(base.slice(dot + 1))) return true;
  if (base.endsWith('.tfstate.backup')) return true;
  for (let i = 0; i + 1 < dirs.length; i++) {
    if (dirs[i] === '.config' && dirs[i + 1] === 'gcloud') return true;
  }
  const parent = dirs[dirs.length - 1];
  if (
    (parent === '.kube' && base === 'config') ||
    (parent === '.docker' && base === 'config.json') ||
    (parent === '.cargo' && (base === 'credentials' || base === 'credentials.toml')) ||
    (parent === '.codex' && (base === 'auth.json' || base === 'config.toml'))
  ) {
    return true;
  }
  if (base.startsWith('service-account') && base.endsWith('.json')) return true;
  if (
    base.includes('secret') &&
    /^[a-z0-9_.-]+$/.test(base) &&
    (base.endsWith('.yaml') ||
      base.endsWith('.yml') ||
      base.endsWith('.json') ||
      base.endsWith('.toml') ||
      base.endsWith('.env'))
  ) {
    return true;
  }
  return false;
}

export function overlaySensitiveEntry(path: string): boolean {
  if (path.length <= 256) {
    const hit = SENSITIVE_ENTRY_CACHE.get(path);
    if (hit !== undefined) return hit;
    const res = computeOverlaySensitiveEntry(path);
    if (SENSITIVE_ENTRY_CACHE.size >= SENSITIVE_ENTRY_CACHE_MAX) SENSITIVE_ENTRY_CACHE.clear();
    SENSITIVE_ENTRY_CACHE.set(path, res);
    return res;
  }
  return computeOverlaySensitiveEntry(path);
}

const MAX_SYNTHESIS_POOL = 256;
const MAX_PCT_POOL = 64;
const TILDE_CUE_RE = /(?:^|[^\w$])~[ \t]*$/;
const APPROX_WORD_CUE_RE =
  /\b(?:approx\.?|approximately|about|around|roughly|nearly|almost)[ \t]+$/i;
const OVER_CUE_RE = /\b(?:just[ \t]+over|more[ \t]+than|over)[ \t]+$/i;
const UNDER_CUE_RE = /\b(?:just[ \t]+under|fewer[ \t]+than|less[ \t]+than|under)[ \t]+$/i;
const SHORTHAND_APPROX_RE = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?([kKM])$/;
const PLAIN_INT_APPROX_RE = /^(\d{1,3}(?:,\d{3})+|\d+)$/;
const PCT_TOKEN_RE = /^(\d+(?:\.\d+)?)%$/;

/** Verifies rounded numeric summaries against exact verified integers in `verifiedPool`. */
export function isRoundedApproximation(
  rawToken: string,
  precedingText: string,
  verifiedPool: ReadonlySet<number>,
): boolean {
  if (verifiedPool.size === 0) return false;
  const trimmed = rawToken.trim();
  if (trimmed.length === 0 || trimmed.length > 32 || trimmed.includes('_')) return false;

  let hasTildeInToken = false;
  let body = trimmed;
  if (body.startsWith('~')) {
    hasTildeInToken = true;
    body = body.slice(1).trim();
  }

  const shorthandMatch = SHORTHAND_APPROX_RE.exec(body);
  const plainIntMatch = shorthandMatch ? null : PLAIN_INT_APPROX_RE.exec(body);
  if (!shorthandMatch && !plainIntMatch) return false;

  let approxVal: number;
  if (shorthandMatch) {
    const numStr =
      (shorthandMatch[1] ?? '').replace(/,/g, '') +
      (shorthandMatch[2] ? `.${shorthandMatch[2]}` : '');
    const mult = shorthandMatch[3] === 'M' ? 1_000_000 : 1_000;
    approxVal = Number(numStr) * mult;
  } else {
    approxVal = Number((plainIntMatch?.[1] ?? '').replace(/,/g, ''));
  }
  if (!Number.isFinite(approxVal) || approxVal <= 0) return false;

  const tail = precedingText.length > 48 ? precedingText.slice(-48) : precedingText;
  let cue: 'approx' | 'over' | 'under' | null = null;
  if (hasTildeInToken || TILDE_CUE_RE.test(tail) || APPROX_WORD_CUE_RE.test(tail)) {
    cue = 'approx';
  } else if (OVER_CUE_RE.test(tail)) {
    cue = 'over';
  } else if (UNDER_CUE_RE.test(tail)) {
    cue = 'under';
  } else if (shorthandMatch) {
    cue = 'approx';
  }
  if (cue === null) return false;

  let scanned = 0;
  for (const v of verifiedPool) {
    if (++scanned > MAX_SYNTHESIS_POOL) break;
    if (!Number.isFinite(v) || v < 10) continue;
    if (cue === 'approx') {
      const maxErr = Math.min(v * 0.1, Math.max(1, v * 0.06));
      if (Math.abs(approxVal - v) <= maxErr) return true;
    } else if (cue === 'over') {
      if (approxVal < v && v - approxVal <= v * 0.15) return true;
    } else if (approxVal > v && approxVal - v <= v * 0.15) {
      return true;
    }
  }
  return false;
}

/** Verifies `<num>%` prose percentages against exact integer ratios `(a / b) * 100`. */
export function isDerivablePercentage(pctText: string, verifiedPool: ReadonlySet<number>): boolean {
  if (verifiedPool.size === 0) return false;
  const m = PCT_TOKEN_RE.exec(pctText.trim());
  if (!m) return false;
  const pct = Number(m[1]);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return false;
  const hasDecimal = (m[1] ?? '').includes('.');
  const tol = hasDecimal ? 0.06 : 0.55;

  let hasZero = false;
  const positives: number[] = [];
  for (const v of verifiedPool) {
    if (!Number.isSafeInteger(v) || v < 0) continue;
    if (v === 0) {
      hasZero = true;
      continue;
    }
    if (positives.length < MAX_PCT_POOL) positives.push(v);
  }
  if (pct === 0 && hasZero && positives.length >= 1) return true;
  if (positives.length < 2) return false;
  if (pct === 100) return true;

  positives.sort((x, y) => x - y);
  for (let i = 0; i < positives.length; i++) {
    const a = positives[i] as number;
    for (let j = i + 1; j < positives.length; j++) {
      const b = positives[j] as number;
      if (Math.abs((a / b) * 100 - pct) <= tol) return true;
    }
  }
  return false;
}

/** Deduplicates verified non-negative integers in insertion order. */
export function dedupeVerifiedNumbers(values: Iterable<number>): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const v of values) {
    if (!Number.isSafeInteger(v) || v < 0 || v > 999_999_999_999_999 || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= 128) break;
  }
  return out;
}

/** Shared cross-package symbol identifying working-tree overlaid snapshots without circular imports. */
export const OVERLAID_SNAPSHOT_TAG = Symbol.for('salidium.overlaidSnapshot');
