/**
 * Which tree paths never enter a snapshot, and how two paths collide on this filesystem.
 *
 * The rules, in order: malformed paths; anything macOS could open as a `.git` folder; agent
 * configuration the CLI could act on; Salidium's sensitive paths (`sensitive.ts`, copied) plus the
 * names the auditor found it allows (auditor threat model 1.1.5) and any `secret`, `secrets` or
 * `private` folder. Git-ignored files never reach this point: snapshots read committed objects only.
 *
 * Files that hold secrets among other text (a kubeconfig, a dump, a table of users) are not listed
 * here: they are read with their values taken out (`redact.ts`).
 */
import { isEnvTemplate } from './redact.ts';
import { isSensitivePath } from './sensitive.ts';

/**
 * Code points HFS+ and APFS ignore when comparing names, as git's `core.protectHFS` lists them:
 * zero-width joiners, direction marks and overrides, and the byte order mark.
 */
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_PATH = 1024;
const MAX_COMPONENT_BYTES = 255;

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return false;
  }
  return true;
}

/** A spelling folded the way this filesystem compares names. */
export function collisionKey(path: string): string {
  if (isAscii(path)) return path.toLowerCase();
  // Upper then lower case folds pairs plain lower casing keeps apart (Greek final and medial sigma).
  return path.replace(HFS_IGNORABLE, '').normalize('NFC').toUpperCase().toLowerCase();
}

/** A path component macOS (or NTFS short names) could resolve to `.git`. */
export function isGitLookalike(component: string): boolean {
  const folded = (
    isAscii(component)
      ? component.toLowerCase()
      : component.replace(HFS_IGNORABLE, '').normalize('NFC').toUpperCase().toLowerCase()
  ).replace(/[.\s]+$/, '');
  return folded === '.git' || folded === 'git~1';
}

const AGENT_BASENAMES = new Set(['claude.md', 'claude.local.md', '.mcp.json']);
const AGENT_FOLDERS = new Set(['.claude']);

/** Secret-bearing names Salidium's list allows (auditor threat model 1.1.5). */
const EXTRA_BASENAMES = new Set([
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
]);

const EXTRA_PATTERNS: RegExp[] = [
  /\.p8$/,
  /\.tfstate(\.backup)?$/,
  /(^|\/)\.cargo\/credentials(\.toml)?$/,
  /\.kdbx$/,
  /\.keychain(-db)?$/,
  /\.sqlite3?$/,
  /\.(mobileprovision|provisionprofile)$/,
  // What a shell remembers: whole command lines. Dot files only, so `bin/show_history` is read.
  /(^|\/)(\.[\w.-]+_history|fish_history)$/,
  /\.ovpn$/,
  /\.tfvars\.json$/,
  /adminsdk[\w.-]*\.json$/,
  // Copies of a key (`id_rsa_prod`), not the code that handles them (`deploy_key.ts`).
  /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)|deploy_key)[\w-]*(\.(pub|txt|bak|old|json|ya?ml|conf))?$/,
  /(^|\/)\.[\w-]+credentials$/,
  /(^|\/)(credentials|accesskeys|rootkey)\.(csv|txt|ini)$/,
];

const SECRET_FOLDERS = new Set(['secret', 'secrets', 'private']);

const utf8Encoder = new TextEncoder();

function isValidPath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_PATH) return false;
  if (CONTROL.test(path) || path.includes('\\') || path.startsWith('/')) return false;
  return path
    .split('/')
    .every(
      (c) =>
        c.length > 0 &&
        c !== '.' &&
        c !== '..' &&
        utf8Encoder.encode(c).length <= MAX_COMPONENT_BYTES,
    );
}

export type ExcludeReason = 'invalid-path' | 'git-metadata' | 'agent-config' | 'sensitive';

const EXCLUDE_REASON_CACHE_MAX = 16_000;
const EXCLUDE_REASON_CACHE = new Map<string, ExcludeReason | null>();

function computeExcludeReason(path: string): ExcludeReason | null {
  if (!isValidPath(path)) return 'invalid-path';
  const components = path.split('/');
  if (components.some(isGitLookalike)) return 'git-metadata';
  const folded = collisionKey(path);
  const parts = folded.split('/');
  const base = parts.at(-1) as string;
  const folders = parts.slice(0, -1);
  if (AGENT_BASENAMES.has(base) || folders.some((f) => AGENT_FOLDERS.has(f))) return 'agent-config';
  // `.env.example` is committed to say which variables there are; `redact` keeps only their names.
  const template = isEnvTemplate(base) ? [...folders, 'env.example'].join('/') : null;
  if (
    isSensitivePath(template ?? path) ||
    (folded !== path && isSensitivePath(template ?? folded))
  ) {
    return 'sensitive';
  }
  if (EXTRA_BASENAMES.has(base) || EXTRA_PATTERNS.some((p) => p.test(folded))) return 'sensitive';
  if (folders.some((f) => SECRET_FOLDERS.has(f))) return 'sensitive';
  return null;
}

/** Why a tree path must not be written into a snapshot, or null when it may be. */
export function excludeReason(path: string): ExcludeReason | null {
  if (path.length <= 256) {
    const cached = EXCLUDE_REASON_CACHE.get(path);
    if (cached !== undefined) return cached;
    const result = computeExcludeReason(path);
    if (EXCLUDE_REASON_CACHE.size >= EXCLUDE_REASON_CACHE_MAX) {
      EXCLUDE_REASON_CACHE.clear();
    }
    EXCLUDE_REASON_CACHE.set(path, result);
    return result;
  }
  return computeExcludeReason(path);
}
