/**
 * Sensitive path rules, copied from Salidium's `packages/core/src/redaction/sensitivePaths.ts`: the
 * path lists and `isSensitivePath` with its spelling helpers. Its MCP and shell-command parts are
 * not copied. This package may not import core, so change the rules there first and then here;
 * `packages/daemon/src/explorer/sensitiveLists.test.ts` fails when a name is only in one of the two.
 */
/**
 * Paths whose *contents* must never be persisted or shown, even when a tool read them.
 * Matching is by basename or path suffix; conservative and user-extensible later.
 */
const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.envrc',
  '.flaskenv',
  '.dev.vars',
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
]);

const SENSITIVE_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)\.dev\.vars\.[\w.-]+$/,
  /\.(pem|key|p12|pfx|jks|keystore|asc|gpg|ppk|tfvars|tfstate)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /(^|\/)\.ssh\//,
  /(^|\/)\.aws\//,
  /(^|\/)\.gnupg\//,
  /(^|\/)\.config\/gcloud\//,
  /(^|\/)\.kube\/config$/,
  // The address of a remote can hold a token.
  /(^|\/)\.git\/config$/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)service-account[\w.-]*\.json$/i,
  /(^|\/)\.claude\/settings(\.local)?\.json$/,
  /(^|\/)\.codex\/(auth\.json|config\.toml)$/,
  // The variables a process was started with.
  /^\/proc\/[^/]+\/environ$/,
];

/** A secret file by name: `app-secrets.yaml`, `secret.json`, `prod.secret.env`. */
function isSecretFileName(base: string): boolean {
  return base.includes('secret') && /^[\w.-]+$/.test(base) && /\.(ya?ml|json|toml|env)$/.test(base);
}

/** What code calls its variables, which is no file. */
const ENV_OF_CODE =
  /^\.*(?:(?:[\w$]+\.)*process|import\.meta|deno|bun|globalthis|window|self|this|ctx|opts)\.env$/i;

/** `prod.env` and `$STAGE.env`. */
function isEnvFileName(base: string): boolean {
  return base.endsWith('.env') && !ENV_OF_CODE.test(base);
}

/**
 * Decoding layers tried beyond the first. A tool or a chain of them may decode more than once;
 * past this many layers the spelling is treated as sensitive rather than decoded further.
 */
const MAX_EXTRA_DECODES = 3;
/** Longer than any real path (Linux PATH_MAX is 4096); treated as sensitive, not scanned. */
const MAX_PATH_CHARS = 4096;
const ESCAPE = /%[0-9a-f]{2}/i;

/** Decodes each run of escapes that is valid UTF-8 and leaves the rest as written. */
function decodeLeniently(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** Without the C0 controls and spaces at either end, as WHATWG URL parsing removes them. */
function trimControls(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
  return value.slice(start, end);
}

/**
 * A `file:` URI's path. The authority (`localhost`, a UNC host) is dropped, and so are a query
 * and a fragment, which a URI path holds only escaped. Anything else is returned as given.
 */
function fileUriPath(value: string): string | undefined {
  const match = /^file:(.*)$/is.exec(value);
  if (!match) return undefined;
  let rest = match[1] ?? '';
  if (rest.startsWith('//')) {
    const slash = rest.indexOf('/', 2);
    rest = slash < 0 ? '' : rest.slice(slash);
  }
  return rest.replace(/[?#].*$/s, '');
}

/**
 * Lexical forms of one spelling: separators unified, duplicates and `.` segments collapsed, the
 * trailing dots and whitespace Windows ignores trimmed, and NFKC plus lower case for
 * case-insensitive filesystems (the macOS default). A `..` is kept in one form and resolved in
 * another, since a symlink may make either the file actually opened. A Windows drive-relative
 * prefix (`C:.env`) and NTFS stream suffixes (`.env::$DATA`, `.ssh::$INDEX_ALLOCATION`) are
 * dropped in a further form. Nothing touches the real filesystem.
 */
function lexicalForms(spelling: string): string[] {
  const unified = spelling.normalize('NFKC').toLowerCase().replace(/\\/g, '/');
  const absolute = unified.startsWith('/');
  const kept: string[] = [];
  const resolved: string[] = [];
  for (const raw of unified.split('/')) {
    const segment = /^\.+$/.test(raw) ? raw : raw.replace(/[.\s]+$/, '');
    if (segment === '' || segment === '.') continue;
    kept.push(segment);
    if (segment === '..') {
      if (resolved.length && resolved[resolved.length - 1] !== '..') resolved.pop();
      else if (!absolute) resolved.push(segment);
    } else resolved.push(segment);
  }
  const join = (segments: string[]) => (absolute ? '/' : '') + segments.join('/');
  const streamless = (segments: string[]) =>
    segments.map((segment, i) => {
      const local = i === 0 && /^[a-z]:./.test(segment) ? segment.slice(2) : segment;
      const colon = local.indexOf(':');
      return colon > 0 ? local.slice(0, colon) : local;
    });
  return [
    spelling.replace(/\\/g, '/'),
    unified,
    join(kept),
    join(resolved),
    join(streamless(kept)),
    join(streamless(resolved)),
  ];
}

/**
 * What a value may be before decoding: as given, trimmed, and for a `file:` URI as WHATWG URL
 * parsing (which Node's `fileURLToPath` uses) reads it, with tabs and newlines removed anywhere.
 */
function rawSpellings(path: string): string[] {
  const out = new Set([path, path.trim()]);
  const trimmed = trimControls(path);
  if (/^file:/i.test(trimmed)) {
    const cleaned = trimmed.replace(/[\t\n\r]/g, '');
    out.add(cleaned);
    try {
      out.add(new URL(cleaned).pathname);
    } catch {
      // Not a parseable URL; the textual forms above still apply.
    }
  }
  return [...out];
}

/**
 * How a value's percent-encoding is read. A URI (a `file:` value, or one under a `uri`-type key)
 * is decoded by whatever opens it, so a malformed escape there means the value cannot be read with
 * confidence. In a native path a `%` is usually literal (`100%.md`), so escapes are decoded where
 * valid and the rest kept. A shell passes its words through undecoded.
 */
type Decoding = 'uri' | 'path' | 'none';

/** Whether a value is shaped as a `file:` URI, as WHATWG URL parsing would read it. */
function isFileUri(value: string): boolean {
  return /^file:/i.test(trimControls(value));
}

/**
 * Every spelling a path argument might be opened as: as given, as a `file:` URI's path, and
 * percent-decoded (repeatedly, for a value encoded more than once), each with the text before a
 * NUL. Undefined means the argument cannot be read with confidence: a malformed escape in the
 * first decoding of a URI, or encoding nested deeper than the bound. Callers treat that as
 * sensitive.
 */
function pathSpellings(path: string, decoding: Decoding): Set<string> | undefined {
  const spellings = new Set<string>();
  const add = (value: string) => {
    spellings.add(value);
    const uri = fileUriPath(value);
    if (uri !== undefined) spellings.add(uri);
  };
  const strict = decoding === 'uri' || (decoding === 'path' && isFileUri(path));
  for (const raw of rawSpellings(path)) {
    add(raw);
    if (decoding === 'none' || !raw.includes('%')) continue;
    let current: string;
    if (strict) {
      try {
        current = decodeURIComponent(raw);
      } catch {
        return undefined;
      }
    } else current = decodeLeniently(raw);
    add(current);
    // A `%` left after the first layer may be a literal one. Further layers are speculative
    // and lenient: a malformed escape there stays as written.
    for (let layer = 0; ESCAPE.test(current); layer++) {
      if (layer === MAX_EXTRA_DECODES) return undefined;
      const next = decodeLeniently(current);
      if (next === current) break;
      add(next);
      current = next;
    }
  }
  for (const value of [...spellings]) {
    const nul = value.indexOf('\0');
    if (nul >= 0) spellings.add(value.slice(0, nul));
  }
  return spellings;
}

function matchesSensitive(norm: string): boolean {
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (SENSITIVE_BASENAMES.has(base) || isSecretFileName(base)) return true;
  if (isEnvFileName(base)) return true;
  return SENSITIVE_PATTERNS.some((p) => p.test(norm));
}

function isSensitiveSpelling(path: string, decoding: Decoding): boolean {
  if (path.length > MAX_PATH_CHARS) return true;
  const spellings = pathSpellings(path, decoding);
  if (spellings === undefined) return true;
  const checked = new Set<string>();
  for (const spelling of spellings) {
    for (const form of lexicalForms(spelling)) {
      if (checked.has(form)) continue;
      checked.add(form);
      if (matchesSensitive(form)) return true;
    }
  }
  return false;
}

/**
 * Whether a path argument names a sensitive file, however it is spelled: a `file:` URI,
 * percent-encoded, with doubled separators, `.` or `..` segments, trailing dots, an NTFS stream,
 * or in another case. A `file:` value with a malformed escape counts as sensitive; in a native
 * path a `%` that is not a valid escape is literal. The comparison is lexical only; the real
 * filesystem is never consulted.
 */
export function isSensitivePath(path: string): boolean {
  return isSensitiveSpelling(path, 'path');
}
