import type { ToolInput } from '@salidium/protocol';
import { maskHeredocs } from '../heredocs.ts';
import { nativePath } from '../shell/nativePath.ts';
import { spend, withinSteps } from '../shell/readingSteps.ts';
import { kindsOfNames } from './kindsOfNames.ts';

/** Stands where the contents of a sensitive file, or a credential dump, would have been. */
export const SUPPRESSED = '[contents suppressed: sensitive file or credential dump]';

/**
 * The same for an output without which nobody can tell how its command went. The exit code beside it
 * is not known then, or it is the one of a command that failed.
 */
export const UNTOLD = `${SUPPRESSED}\n[contents suppressed: result of the command]`;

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

/** `prod.env` and `$STAGE.env`. A word of a command has no space in it, as a commit message has. */
const ENDS_IN_ENV = /^[^\s:=()'"`<>|;&,*?[\]]+\.env$/;
/** What code calls its variables, which is a word in a command and no file. */
const ENV_OF_CODE =
  /^\.*(?:(?:[\w$]+\.)*process|import\.meta|deno|bun|globalthis|window|self|this|ctx|opts)\.env$/i;

function isEnvFileName(base: string, isWord: boolean): boolean {
  if (!base.endsWith('.env') || ENV_OF_CODE.test(base)) return false;
  return !isWord || ENDS_IN_ENV.test(base);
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

function matchesSensitive(norm: string, isWord: boolean): boolean {
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (SENSITIVE_BASENAMES.has(base) || isSecretFileName(base)) return true;
  if (isEnvFileName(base, isWord)) return true;
  return SENSITIVE_PATTERNS.some((p) => p.test(norm));
}

/** Each word of a command is asked about many times, and the answer depends on nothing else. */
const asked = new Map<string, boolean>();
const MAX_ASKED = 5_000;

function isSensitiveSpelling(
  path: string,
  decoding: Decoding,
  isWord = decoding === 'none',
): boolean {
  if (path.length > MAX_PATH_CHARS) return true;
  spend(50 + path.length);
  const question = `${decoding}${isWord ? ' word ' : ' '}${path}`;
  let answer = asked.get(question);
  if (answer === undefined) {
    answer = readSensitiveSpelling(path, decoding, isWord);
    if (asked.size >= MAX_ASKED) asked.clear();
    asked.set(question, answer);
  }
  return answer;
}

function readSensitiveSpelling(path: string, decoding: Decoding, isWord: boolean): boolean {
  const spellings = pathSpellings(path, decoding);
  if (spellings === undefined) return true;
  const checked = new Set<string>();
  for (const spelling of spellings) {
    for (const form of lexicalForms(spelling)) {
      if (checked.has(form)) continue;
      checked.add(form);
      if (matchesSensitive(form, isWord)) return true;
    }
  }
  return false;
}

/**
 * Whether a path argument names a sensitive file, however it is spelled: a `file:` URI,
 * percent-encoded, with doubled separators, `.` or `..` segments, trailing dots, an NTFS stream,
 * or in another case. A `file:` value with a malformed escape counts as sensitive; in a native
 * path a `%` that is not a valid escape is literal. The comparison is lexical only; the real
 * filesystem is never consulted. Within {@link inFolder} a name means a file of that folder.
 */
export function isSensitivePath(path: string): boolean {
  return isSensitiveByItself(path) || isSensitiveByItself(wholeName(path) ?? '');
}

/** As above, wherever it stands: for a text that need not be the name of a file. */
export const isSensitiveByItself = (path: string): boolean => isSensitiveSpelling(path, 'path');

/** As above for a text of a script: `rg options.env` ends as a file name does and is a command. */
export function isSensitivePathInText(text: string): boolean {
  return isSensitiveSpelling(text, 'path', true);
}

/** A URI with a scheme other than `file:` (`https:`); a one-letter drive (`C:`) is not one. */
const OTHER_SCHEME = /^(?!file:)[a-z][a-z0-9+.-]+:/i;

/**
 * As {@link isSensitivePath}, for a value given as a URI (under a `uri`, `url` or `href` key):
 * a `file:` or scheme-less value with a malformed escape counts as sensitive. A web address
 * (`https://x/?q=100%`) is not a file a tool opens, so its `%` is read as in a path.
 */
export function isSensitiveUri(value: string): boolean {
  return isSensitiveSpelling(value, OTHER_SCHEME.test(trimControls(value)) ? 'path' : 'uri');
}

/** Keys whose values are URIs, decoded by whatever opens them. */
const URI_KEY =
  /(?:^|[_-])(?:[Uu][Rr][Ii]|[Uu][Rr][Ll]|[Hh][Rr][Ee][Ff])[Ss]?$|[a-z0-9](?:Uri|Url|Href|URI|URL|HREF)s?$|^[A-Z0-9]+(?:URI|URL|HREF)S?$/;

type McpInput = Extract<ToolInput, { kind: 'mcp' }>;

const MCP_FILE_READ_TOOLS = new Set([
  'read_file',
  'read_text_file',
  'read_multiple_files',
  'get_file_contents',
  'get_contents',
  'read_media_file',
]);

function normalizeToolName(tool: string): string {
  return tool
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function isPathArgument(key: string): boolean {
  return (
    /(?:^|[_-])(?:path|file|file_?path|file_?name)s?$/i.test(key) ||
    /[a-z0-9](?:Path|File|File[Nn]ame)s?$/.test(key) ||
    URI_KEY.test(key)
  );
}

type PathContext = 'none' | 'path' | 'uri';

function sensitivePathArgument(value: unknown, context: PathContext = 'none'): boolean {
  if (typeof value === 'string')
    return context === 'uri' ? isSensitiveUri(value) : context === 'path' && isSensitivePath(value);
  if (Array.isArray(value)) return value.some((item) => sensitivePathArgument(item, context));
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => {
    const next: PathContext = URI_KEY.test(key)
      ? 'uri'
      : context !== 'none'
        ? context
        : isPathArgument(key)
          ? 'path'
          : 'none';
    return sensitivePathArgument(child, next);
  });
}

/** A JSON string's value, escapes included; a single-quoted one only loses its quotes. */
function unquote(quoted: string): string {
  if (quoted.startsWith('"')) {
    try {
      return JSON.parse(quoted) as string;
    } catch {
      // A malformed escape: the text between the quotes is checked as written.
    }
  }
  return quoted.slice(1, -1);
}

/**
 * Recognizes the narrowly scoped MCP equivalent of a file read. MCP results are otherwise
 * generic text, so without tying the result back to its call a read of `.env` bypasses the
 * structural file-read suppression used by native tools.
 */
export function isSensitiveMcpFileRead(input: McpInput): boolean {
  if (!MCP_FILE_READ_TOOLS.has(normalizeToolName(input.tool))) return false;
  return namesSensitiveMcpFile(input);
}

/**
 * Whether an MCP call names a sensitive file, whatever it does with it: the arguments of a write
 * hold the new contents, and the error of a failed edit quotes the old ones.
 */
export function namesSensitiveMcpFile(input: McpInput): boolean {
  // A call with path metadata beyond the bound or an undecodable URI is suppressed conservatively:
  // the omitted entry may be the sensitive one, and selecting the first N must not become a bypass.
  if (input.pathArgsTruncated || input.pathArgsUndecodable) return true;
  if (input.pathArgs?.some(isSensitivePath)) return true;
  const args = input.argsExcerpt;
  if (!args) return false;
  if (args.includes(SUPPRESSED)) return true;
  try {
    const parsed = JSON.parse(args) as unknown;
    // A few filesystem MCPs accept a bare path string instead of an object.
    return typeof parsed === 'string' ? isSensitivePath(parsed) : sensitivePathArgument(parsed);
  } catch {
    // Excerpts can be clipped before they reach this layer. Recover complete, quoted path-like
    // fields only, alone or in a list; scanning all strings would suppress unrelated
    // database/browser MCP evidence. A quote or a backslash may be escaped inside the value.
    const fields =
      /["']([\w-]{0,40}(?:path|file|file_?name|uri|url|href)s?)["']\s*:\s*(\[\s*)?((?:"(?:[^"\\]|\\.)*"\s*,\s*)*"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi;
    for (const match of args.matchAll(fields)) {
      const key = match[1] ?? '';
      const check = URI_KEY.test(key)
        ? isSensitiveUri
        : isPathArgument(key)
          ? isSensitivePath
          : undefined;
      if (!check) continue;
      for (const quoted of (match[3] ?? '').matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g))
        if (check(unquote(quoted[0]))) return true;
    }
    return false;
  }
}

/** `printenv` prints a value even when named; `set` and `export` print only when bare. */
const ENV_OUTPUT_COMMANDS = new Set(['printenv']);
const BARE_ENV_OUTPUT_COMMANDS = new Set(['set', 'export', 'declare', 'typeset']);

/** Commands that print the contents of a file named in their arguments. */
const FILE_OUTPUT_COMMANDS = new Set([
  'cat',
  'tac',
  'nl',
  'head',
  'tail',
  'less',
  'more',
  'bat',
  'batcat',
  'sed',
  'awk',
  'gawk',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'base64',
  'base32',
  'xxd',
  'od',
  'hexdump',
  'hd',
  'strings',
  'sort',
  'uniq',
  'cut',
  'paste',
  'fold',
  'rev',
  'column',
  'diff',
  'cmp',
  'jq',
  'yq',
  'iconv',
  'dd',
]);

/**
 * How a reader's options and operands are read: which options take a value that is a pattern
 * or program (never a path), a file (checked), or something else (skipped), and whether the first
 * operand is a pattern or program unless an option supplies one. Short options are single
 * letters, so a cluster (`-rne PATTERN`) is read letter by letter. Case matters: `-E` is not `-e`.
 */
/** A character that can be a short option in a cluster; anything else begins a value. */
const OPTION_CHAR = /^[A-Za-z0-9]$/;

interface ReaderSyntax {
  /** Words before the program that say what to do with it, as `yq eval`. */
  verbs?: string[];
  scriptFirst?: boolean;
  pattern?: string[];
  file?: string[];
  value?: string[];
}

/*
 * These tables under-claim on purpose. An option listed as taking a value hides the next word,
 * so a wrong entry can hide the real file (`grep --color KEY .env`) and leak it; an option left
 * out only exposes its value to the sensitive-name check, which at worst over-suppresses. An
 * option is listed only when every common implementation (GNU and BSD) requires its value, and
 * one whose value is optional or attached only (`--color[=when]`, BSD `grep -C[num]`, BSD
 * `sed -l`) is left out.
 */
const GREP_SYNTAX: ReaderSyntax = {
  scriptFirst: true,
  pattern: ['e', '--regexp'],
  file: ['f', '--file'],
  value: ['A', 'B', 'm', 'd', 'D', '--max-count', '--label'],
};

const READER_SYNTAX: Record<string, ReaderSyntax> = {
  grep: GREP_SYNTAX,
  egrep: GREP_SYNTAX,
  fgrep: GREP_SYNTAX,
  rg: {
    scriptFirst: true,
    pattern: ['e', '--regexp'],
    file: ['f', '--file'],
    value: ['g', 't', 'T', 'A', 'B', 'C', 'm', 'M', 'j', 'E', 'r', '--glob', '--iglob', '--type'],
  },
  sed: {
    scriptFirst: true,
    pattern: ['e', '--expression'],
    file: ['f', '--file'],
    value: ['--line-length'],
  },
  awk: {
    scriptFirst: true,
    pattern: ['e', '--source'],
    file: ['f', '--file'],
    value: ['v', 'F', '--assign', '--field-separator'],
  },
  jq: {
    scriptFirst: true,
    file: ['f', '--from-file'],
    value: ['--indent'],
  },
  yq: {
    verbs: ['e', 'eval', 'ea', 'eval-all'],
    scriptFirst: true,
    file: ['--from-file'],
    value: ['--indent'],
  },
  head: { value: ['n', 'c', '--lines', '--bytes'] },
  tail: { value: ['n', 'c', '--lines', '--bytes'] },
  cut: { value: ['b', 'c', 'd', 'f', '--delimiter', '--fields'] },
  sort: { value: ['k', 't', '--key', '--field-separator'] },
  column: { value: ['s'] },
  bat: { value: ['l', 'r', 'H', 'm', '--language', '--line-range', '--theme', '--style'] },
};
READER_SYNTAX.gawk = READER_SYNTAX.awk as ReaderSyntax;
READER_SYNTAX.batcat = READER_SYNTAX.bat as ReaderSyntax;

/** jq options followed by a name and then a value: the value of the file ones is read. */
const JQ_NAMED_VALUES: Record<string, 'file' | 'value'> = {
  '--arg': 'value',
  '--argjson': 'value',
  '--slurpfile': 'file',
  '--rawfile': 'file',
};

/** What kind of value an option takes for this reader; `--include*` and `--exclude*` are filters. */
function optionKind(syntax: ReaderSyntax, name: string): 'pattern' | 'file' | 'value' | 'flag' {
  if (syntax.pattern?.includes(name)) return 'pattern';
  if (syntax.file?.includes(name)) return 'file';
  if (syntax.value?.includes(name) || /^--(?:include|exclude)/.test(name)) return 'value';
  return 'flag';
}

/** What stands behind an option, as in `head -n 20`, `tail -c 5k` and `cut -d : -f 1,3`. */
const NO_NAME = /^\+?\d[\d.,:-]*[a-z]{0,2}$|^[^\p{L}\p{N}*?.$]+$|^(?:always|never|auto)$/iu;

interface ReaderWords {
  files: string[];
  /** The options without a value. */
  flags: Set<string>;
  /** The patterns or programs that stand in the command itself. */
  scripts: string[];
}

/**
 * The words a reader is given as files: its operands, less a leading pattern or program, plus the
 * values of options that name a file. Pattern and filter values are never read as paths.
 */
function readerWords(executable: string, args: string[]): ReaderWords {
  const syntax = READER_SYNTAX[executable] ?? {};
  const files: string[] = [];
  const flags = new Set<string>();
  const scripts: string[] = [];
  const operands: string[] = [];
  let scriptGiven = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--') {
      for (const one of args.slice(i + 1)) operands.push(one);
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq < 0 ? arg : arg.slice(0, eq);
      const named = executable === 'jq' ? JQ_NAMED_VALUES[name] : undefined;
      if (named) {
        if (named === 'file' && args[i + 2] !== undefined) files.push(args[i + 2] ?? '');
        i += 2;
        continue;
      }
      const kind = optionKind(syntax, name);
      if (kind === 'flag') {
        flags.add(name);
        // An unknown `--option=value` may name a file; checking it only over-matches.
        if (eq >= 0 && !NO_NAME.test(arg.slice(eq + 1))) files.push(arg.slice(eq + 1));
        continue;
      }
      if (kind === 'pattern' || kind === 'file') scriptGiven = true;
      const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
      if (kind === 'file' && value !== undefined) files.push(value);
      if (kind === 'pattern') scripts.push(value ?? '');
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let k = 1; k < arg.length; k++) {
        // A character that is not an option letter starts an attached value (`-d/tmp/x`).
        if (!OPTION_CHAR.test(arg[k] ?? '')) break;
        const kind = optionKind(syntax, arg[k] ?? '');
        if (kind === 'flag') {
          flags.add(arg[k] ?? '');
          continue;
        }
        if (kind === 'pattern' || kind === 'file') scriptGiven = true;
        const value = k + 1 < arg.length ? arg.slice(k + 1) : args[++i];
        if (kind === 'file' && value !== undefined) files.push(value);
        if (kind === 'pattern') scripts.push(value ?? '');
        break;
      }
      continue;
    }
    // The number behind an option that the table does not know. `cat` has none that takes one.
    const isBehind = /^--?\w/.test(args[i - 1] ?? '') && executable !== 'cat';
    const isScript = syntax.scriptFirst && !scriptGiven && operands.length === 0;
    if (!isBehind || isScript || !NO_NAME.test(arg)) operands.push(arg);
  }
  if (syntax.verbs?.includes(operands[0] ?? '')) operands.shift();
  // `rg --files` is given no pattern.
  if (syntax.scriptFirst && !scriptGiven && !flags.has('--files')) {
    // `sed -i .bak 's/a/b/' x` of a Mac, which keeps the file under another name.
    const isKept = executable === 'sed' && flags.has('i') && operands.length > 2;
    if (isKept && /^\.\w+$/.test(operands[0] ?? '')) operands.shift();
    scripts.push(...operands.splice(0, 1));
  }
  return { files: [...files, ...operands], flags, scripts };
}

const has = (flags: ReadonlySet<string>, ...names: string[]): boolean =>
  names.some((name) => flags.has(name));

/** Whether a search that is given no file reads all of the folder. `rg` first asks its input. */
const readsAllOfFolder = (
  executable: string,
  flags: ReadonlySet<string>,
  isFed: boolean,
): boolean =>
  executable === 'rg'
    ? !isFed
    : /grep$/.test(executable) && has(flags, 'r', 'R', '--recursive', '--dereference-recursive');

const SED_ADDRESS = String.raw`(?:\d+|\$|\/(?:[^/\\\n]|\\.)*\/I?)`;
/** What sets lines or takes some out. With `w` and `e` it could print them as well. */
const SED_CHANGE = String.raw`(?:(?:s([^\w\s\\])(?:(?!\1)[^\\\n]|\\[^])*\1(?:(?!\1)[^\\\n]|\\[^])*\1[gIip\d]*|d)[ \t]*(?:[;\n][\s;]*|$)|[aic](?:\\\n)?[^\n]*(?:\n[\s;]*|$))`;
/**
 * A script of nothing else. Blanks belong to what stands before them, and a text goes on to the end of
 * its line: with two ways to share them out, a few lines that end in another command take minutes.
 */
const ONLY_CHANGES = new RegExp(
  String.raw`^\s*(?:(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?[ \t]*)?(?:![ \t]*)?${SED_CHANGE})+$`,
);

/**
 * Whether a reader prints no line of its files: `sed -i` writes them, and a search can be asked only
 * whether or how often. With `names` it says in which of them, for whoever opens those.
 */
function printsNoLine(
  executable: string,
  args: string[],
  { flags, scripts }: ReaderWords,
): 'nothing' | 'names' | undefined {
  if (executable === 'sed') {
    const isKnown = !args.some((arg) => /^-[a-zA-Z]*f|^--(?:file|debug)/.test(arg));
    const isInPlace = has(flags, 'i', '--in-place') && isKnown;
    return isInPlace && scripts.every((one) => ONLY_CHANGES.test(one)) ? 'nothing' : undefined;
  }
  const isGrep = /^[ef]?grep$/.test(executable);
  if (!isGrep && (executable !== 'rg' || flags.has('--json'))) return undefined;
  if (has(flags, 'q', 'c', '--quiet', '--silent', '--count', '--count-matches')) return 'nothing';
  const lists = has(flags, 'l', '--files', '--files-with-matches', '--files-without-match');
  return lists || (isGrep && flags.has('L')) ? 'names' : undefined;
}

/**
 * Commands that run the command after them, with the options that take a value and the number of
 * operands before that command (`timeout 5 cat .env`).
 */
/*
 * For a prefix both mistakes misplace the command: a missing value is read as the command, and a
 * wrong one skips it. These follow each tool's own option string (sudo's is
 * `+Aa:BbC:c:D:Eeg:Hh::iKklNnPp:R:r:SsT:t:U:u:Vv`, so `-h` takes no separate value), with BSD
 * additions.
 */
const COMMAND_PREFIXES: Record<
  string,
  {
    values?: string[];
    operands?: number;
    /** The long options that take no value, to resolve an abbreviated long option uniquely. */
    longFlags?: string[];
    /** Those of `values` that say in which folder the command runs. */
    folder?: string[];
  }
> = {
  sudo: {
    folder: ['-D', '--chdir'],
    values: [
      '-a',
      '-C',
      '-c',
      '-D',
      '-g',
      '-p',
      '-R',
      '-r',
      '-T',
      '-t',
      '-U',
      '-u',
      '--auth-type',
      '--close-from',
      '--login-class',
      '--chdir',
      '--group',
      '--host',
      '--prompt',
      '--chroot',
      '--role',
      '--type',
      '--command-timeout',
      '--other-user',
      '--user',
    ],
    longFlags: [
      '--askpass',
      '--background',
      '--bell',
      '--edit',
      '--help',
      '--login',
      '--list',
      '--non-interactive',
      '--no-update',
      '--preserve-env',
      '--preserve-groups',
      '--remove-timestamp',
      '--reset-timestamp',
      '--set-home',
      '--shell',
      '--stdin',
      '--validate',
      '--version',
    ],
  },
  doas: { values: ['-a', '-u', '-C'] },
  // FreeBSD adds `-L user[/class]` and `-P altpath`.
  env: { values: ['-u', '--unset', '-C', '--chdir', '-L', '-P'], folder: ['-C', '--chdir'] },
  command: {},
  builtin: {},
  exec: { values: ['-a'] },
  nohup: {},
  nice: { values: ['-n', '--adjustment'] },
  ionice: { values: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'] },
  time: { values: ['-f', '-o', '--format', '--output'] },
  timeout: { values: ['-k', '-s', '--kill-after', '--signal'], operands: 1 },
  stdbuf: { values: ['-i', '-o', '-e'] },
  // GNU `-e[eof]`, `-i[replace]` and `-l[lines]` take only an attached value; BSD adds -J, -R, -S.
  xargs: {
    values: [
      '-a',
      '-d',
      '-E',
      '-I',
      '-J',
      '-L',
      '-n',
      '-P',
      '-R',
      '-S',
      '-s',
      '--arg-file',
      '--delimiter',
      '--max-args',
      '--max-chars',
      '--max-lines',
      '--max-procs',
      '--process-slot-var',
    ],
    // `--eof[=E]` and `--replace[=R]` take only an attached value.
    longFlags: [
      '--eof',
      '--exit',
      '--interactive',
      '--no-run-if-empty',
      '--null',
      '--open-tty',
      '--replace',
      '--show-limits',
      '--verbose',
      '--version',
      '--help',
    ],
  },
};

/**
 * How a program that runs a command for someone (on another machine, in a container, with the
 * variables of a file) is told which: its options and words of its own, and then the command.
 */
interface Runner {
  /** The letters of its short options that take a value. */
  short?: string;
  /** Its long options that take no value. Any other takes the next word, unless it carries `=`. */
  flags?: string[];
  /** Words of its own before the command, such as the host or the container. */
  operands?: number;
  /** The word that must come first, with what follows it. `''` stands for none of the others. */
  verbs?: Record<string, Runner>;
  /** The command begins at `--`, whatever is still missing before it. */
  dashes?: true;
  /** A shell reads the command's words once more, joined by spaces. */
  joined?: true;
  /** Options whose value is a script. */
  scripts?: string[];
  /** The option that names the program, for which the command's words are the arguments. */
  entry?: string;
  /** It runs on another machine or in a container, where the folder is another one. */
  elsewhere?: true;
  /** The options that say in which folder it runs. */
  folder?: string[];
}

const CONTAINER_FLAGS = [
  '--all-resources',
  '--build',
  '--compatibility',
  '--debug',
  '--detach',
  '--dry-run',
  '--env-host',
  '--help',
  '--init',
  '--interactive',
  '--latest',
  '--no-deps',
  '--no-healthcheck',
  '--no-hosts',
  '--no-tty',
  '--oom-kill-disable',
  '--privileged',
  '--publish-all',
  '--quiet',
  '--quiet-build',
  '--quiet-pull',
  '--read-only',
  '--remote',
  '--remove-orphans',
  '--replace',
  '--rm',
  '--rmi',
  '--service-ports',
  '--sig-proxy',
  '--tls',
  '--tlsverify',
  '--tty',
  '--use-aliases',
  '--use-api-socket',
  '--verbose',
  '--version',
];
const inContainer: Record<string, Runner> = {
  exec: {
    short: 'euw',
    flags: CONTAINER_FLAGS,
    operands: 1,
    elsewhere: true,
    folder: ['-w', '--workdir'],
  },
  // Most give it the folder of the command, as in `-v "$PWD:/app"`.
  run: {
    short: 'acehlmpuvw',
    flags: CONTAINER_FLAGS,
    operands: 1,
    entry: '--entrypoint',
    folder: ['-w', '--workdir'],
  },
};
const COMPOSE: Runner = { short: 'fp', flags: CONTAINER_FLAGS, verbs: inContainer };
const DOCKER: Runner = {
  // `f` and `p` belong to `compose`.
  short: 'acfHlnp',
  flags: CONTAINER_FLAGS,
  verbs: { ...inContainer, container: { verbs: inContainer }, compose: COMPOSE },
};
const inPod: Runner = {
  short: 'cfkLlnosv',
  flags: [
    '--all-namespaces',
    '--attach',
    '--command',
    '--disable-compression',
    '--expose',
    '--ignore-not-found',
    '--insecure-skip-tls-verify',
    '--leave-stdin-open',
    '--match-server-version',
    '--no-headers',
    '--privileged',
    '--quiet',
    '--rm',
    '--share-processes',
    '--stdin',
    '--tty',
    '--warnings-as-errors',
    '--watch',
  ],
  operands: 1,
  dashes: true,
  elsewhere: true,
};
const KUBECTL: Runner = { ...inPod, verbs: { exec: inPod, run: inPod, debug: inPod } };
/** All words before `--` are its own, or an option carries the command as a script. */
const behindDashes: Runner = { operands: Infinity, dashes: true, scripts: ['--command'] };
const REMOTE_SHELL: Runner = {
  short: 'BbcDEeFIiJLlmOoPpQRSWw',
  operands: 1,
  joined: true,
  elsewhere: true,
};
const remoteConsole: Runner = {
  operands: Infinity,
  scripts: ['-C', '--command'],
  elsewhere: true,
};
const FLY: Runner = { verbs: { ssh: { verbs: { console: remoteConsole } } } };
const JS_FLAGS = [
  '--ignore-existing',
  '--no',
  '--no-install',
  '--offline',
  '--quiet',
  '--recursive',
  '--silent',
  '--workspace-root',
  '--workspaces',
  '--yes',
];
const packageRunner: Runner = { short: 'pw', flags: JS_FLAGS, scripts: ['-c', '--call'] };
const PYTHON_FLAGS = [
  '--active',
  '--all-extras',
  '--all-groups',
  '--exact',
  '--frozen',
  '--isolated',
  '--locked',
  '--no-config',
  '--no-dev',
  '--no-env-file',
  '--no-project',
  '--no-sync',
  '--offline',
  '--quiet',
  '--verbose',
];
const pythonRunner: Runner = {
  short: 'CPp',
  flags: PYTHON_FLAGS,
  verbs: { run: { short: 'p', flags: PYTHON_FLAGS } },
};

const RUNNERS: Record<string, Runner> = {
  ssh: REMOTE_SHELL,
  autossh: { ...REMOTE_SHELL, short: `${REMOTE_SHELL.short}M` },
  sshpass: { short: 'dfPp' },
  mosh: { short: 'p', operands: 1, dashes: true, elsewhere: true },
  tailscale: { verbs: { ssh: { operands: 1, joined: true, elsewhere: true } } },
  docker: DOCKER,
  podman: DOCKER,
  nerdctl: DOCKER,
  'docker-compose': COMPOSE,
  'podman-compose': COMPOSE,
  kubectl: KUBECTL,
  oc: KUBECTL,
  k: KUBECTL,
  k3s: { verbs: { kubectl: KUBECTL } },
  microk8s: { verbs: { kubectl: KUBECTL } },
  gcloud: {
    flags: ['--quiet'],
    verbs: { compute: { verbs: { ssh: { ...behindDashes, joined: true, elsewhere: true } } } },
  },
  aws: { verbs: { ecs: { verbs: { 'execute-command': { ...behindDashes, elsewhere: true } } } } },
  fly: FLY,
  flyctl: FLY,
  vagrant: {
    verbs: { ssh: { operands: Infinity, scripts: ['-c', '--command'], elsewhere: true } },
  },
  heroku: {
    verbs: { run: { short: 'aers', flags: ['--exit-code', '--no-tty'], elsewhere: true } },
  },
  multipass: { verbs: { exec: { short: 'd', operands: 1, dashes: true } } },
  limactl: { verbs: { shell: { operands: 1 } } },
  lima: {},
  wsl: { short: 'du', flags: ['--exec'] },
  colima: { short: 'p', verbs: { ssh: { short: 'p' } } },
  lxc: { verbs: { exec: { operands: 1, dashes: true } } },
  incus: { verbs: { exec: { operands: 1, dashes: true } } },
  // These add the variables of a file or a vault to the command's own.
  op: { verbs: { run: behindDashes } },
  doppler: { verbs: { run: behindDashes } },
  infisical: { verbs: { run: behindDashes } },
  dotenvx: { verbs: { run: behindDashes } },
  'env-cmd': { short: 'efr', flags: ['--no-override', '--silent', '--use-shell', '--verbose'] },
  dotenv: { short: 'efqv', verbs: { run: {}, '': {} } },
  'aws-vault': { verbs: { exec: { operands: 1, dashes: true } } },
  chamber: { verbs: { exec: behindDashes } },
  direnv: { verbs: { exec: { operands: 1 } } },
  npx: packageRunner,
  bunx: packageRunner,
  npm: { short: 'w', flags: JS_FLAGS, verbs: { exec: packageRunner, x: packageRunner } },
  pnpm: { short: 'CF', flags: JS_FLAGS, verbs: { exec: packageRunner, dlx: packageRunner } },
  yarn: { verbs: { exec: {}, dlx: packageRunner } },
  uv: pythonRunner,
  poetry: pythonRunner,
  pipenv: pythonRunner,
  bundle: { verbs: { exec: {} } },
  mise: { verbs: { exec: behindDashes, x: behindDashes } },
  su: { short: 'gGsw', operands: Infinity, scripts: ['-c', '--command'] },
  runuser: { short: 'gGsuw', scripts: ['-c', '--command'] },
  gosu: { operands: 1 },
  nsenter: {
    short: 'GSt',
    flags: ['--all', '--cgroup', '--ipc', '--mount', '--net', '--pid', '--time', '--user', '--uts'],
  },
  'systemd-run': {
    short: 'EHMpu',
    flags: ['--collect', '--pipe', '--pty', '--quiet', '--scope', '--system', '--user', '--wait'],
  },
  machinectl: { verbs: { shell: { operands: 1 } } },
  'su-exec': { operands: 1 },
  chroot: { operands: 1 },
  flock: { short: 'Ew', operands: 1, scripts: ['-c', '--command'] },
  script: { short: 'Tt', operands: 1, scripts: ['-c', '--command'] },
  watch: { short: 'n', flags: ['--color', '--differences', '--no-title'], joined: true },
  caffeinate: { short: 'tw' },
  arch: {},
  setsid: {},
  unbuffer: {},
  noglob: {},
  nocorrect: {},
};

/** Words a command may follow without being part of it. */
export const SHELL_KEYWORDS = new Set([
  '!',
  '{',
  '}',
  'then',
  'do',
  'else',
  'elif',
  'if',
  'while',
  'until',
]);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
/** Git subcommands that print a file's contents, or its changes, when given its path. */
const GIT_CONTENT_COMMANDS = new Set([
  'show',
  'cat-file',
  'diff',
  'log',
  'blame',
  'annotate',
  'grep',
  'whatchanged',
  'format-patch',
]);
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Nested scripts (`bash -c "..."`, `$(...)`) followed before the command counts as a dump. */
const MAX_NESTED_SCRIPTS = 4;

/** Character codes of bash's named ANSI-C escapes (`$'\n'`). */
const ANSI_C_NAMED: Record<string, number> = {
  a: 7,
  b: 8,
  e: 27,
  E: 27,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
};

/** Decodes the ANSI-C escape after a backslash at `start`; `used` counts the characters read. */
function ansiCEscape(chars: string[], start: number): { text: string; used: number } {
  const c = chars[start];
  if (c === undefined) return { text: '\\', used: 0 };
  const digits = (pattern: RegExp, from: number, max: number) => {
    let out = '';
    while (out.length < max && pattern.test(chars[from + out.length] ?? '')) {
      out += chars[from + out.length];
    }
    return out;
  };
  if (c === 'x' || c === 'u' || c === 'U') {
    const hex = digits(/^[0-9a-f]$/i, start + 1, c === 'x' ? 2 : c === 'u' ? 4 : 8);
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return { text: code <= 0x10ffff ? String.fromCodePoint(code) : '', used: 1 + hex.length };
    }
  }
  const octal = digits(/^[0-7]$/, start, 3);
  if (octal)
    return { text: String.fromCharCode(Number.parseInt(octal, 8) & 0xff), used: octal.length };
  const named = ANSI_C_NAMED[c];
  return { text: named === undefined ? c : String.fromCharCode(named), used: 1 };
}

interface ShellSegment {
  words: string[];
  /** Files read on standard input (`< .env`). */
  inputs: string[];
  /** Its output goes to another command or to a file, so a reader never sees it. */
  taken: 'file' | 'pipe' | undefined;
  /** The same of the brackets that end behind it, as in `(ls; pwd) | sort`. */
  isLastOfTaken?: true;
  /** Brackets closed, and then opened, since the segment before it. */
  closed: number;
  opened: number;
}

/**
 * Minimal shell tokenization for command-aware output suppression, without executing input. A
 * segment ends at `|`, `;`, `&`, a newline or a parenthesis. A redirection's target is kept apart
 * from the words: an input one is a file read, an output one and a here-document delimiter are
 * dropped.
 */
function shellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let words: string[] = [];
  let inputs: string[] = [];
  let taken: ShellSegment['taken'];
  let closed = 0;
  let opened = 0;
  let word = '';
  let quote: "'" | '"' | "$'" | undefined;
  let escaped = false;
  let redirect: 'in' | 'drop' | undefined;
  const flushWord = () => {
    if (word) {
      if (redirect === 'in') inputs.push(word);
      else if (redirect === undefined) words.push(word);
      redirect = undefined;
    }
    word = '';
  };
  const flushSegment = () => {
    flushWord();
    if (words.length || inputs.length) {
      segments.push({ words, inputs, taken, closed, opened });
      closed = 0;
      opened = 0;
    } else if (taken && segments.length > 0) (segments.at(-1) as ShellSegment).isLastOfTaken = true;
    words = [];
    inputs = [];
    taken = undefined;
    redirect = undefined;
  };
  const chars = [...command];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i] ?? '';
    if (escaped) {
      word += char;
      escaped = false;
      continue;
    }
    // Bash's `$'...'` decodes escapes, so `$'\x2eenv'` names `.env`.
    if (quote === "$'") {
      if (char === "'") quote = undefined;
      else if (char === '\\') {
        const decoded = ansiCEscape(chars, i + 1);
        word += decoded.text;
        i += decoded.used;
      } else word += char;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      // A line continuation joins the lines: `ca\<newline>t .env` runs `cat .env`.
      if (chars[i + 1] === '\n') i++;
      else if (chars[i + 1] === '\r' && chars[i + 2] === '\n') i += 2;
      else escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
      continue;
    }
    if (char === '$' && (chars[i + 1] === "'" || chars[i + 1] === '"')) {
      quote = chars[i + 1] === "'" ? "$'" : '"';
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    // A comment runs to the end of its line, and a quote in it opens nothing.
    if (char === '#' && word === '' && /^[\s;&|()]?$/.test(chars[i - 1] ?? '')) {
      while (i + 1 < chars.length && chars[i + 1] !== '\n' && chars[i + 1] !== '\r') i++;
      continue;
    }
    if (/\s/.test(char)) {
      if (char === '\n' || char === '\r') flushSegment();
      else flushWord();
      continue;
    }
    if (char === '|' || char === ';' || char === '&' || char === '(' || char === ')') {
      if (char === '|' && chars[i + 1] !== '|' && chars[i - 1] !== '|') taken ??= 'pipe';
      flushSegment();
      if (char === '(') opened++;
      else if (char === ')' && opened > 0) opened--;
      else if (char === ')') closed++;
      continue;
    }
    // The number of a descriptor belongs to the redirection: `env 2>&1` has no argument.
    const descriptor = (char === '<' || char === '>') && /^[0-9]$/.test(word) ? word : undefined;
    if (descriptor !== undefined) word = '';
    if (char === '<') {
      flushWord();
      const next = chars[i + 1];
      if (next === '<' || next === '&') {
        // A here-document's delimiter, a here-string, or a duplicated descriptor: not a file.
        while (chars[i + 1] === '<' || chars[i + 1] === '&') i++;
        redirect = 'drop';
      } else {
        if (next === '>') i++;
        redirect = 'in';
      }
      continue;
    }
    if (char === '>') {
      if (descriptor === undefined || descriptor < '2') taken = 'file';
      flushWord();
      while (chars[i + 1] === '>' || chars[i + 1] === '|' || chars[i + 1] === '&') i++;
      redirect = 'drop';
      continue;
    }
    word += char;
  }
  flushSegment();
  return segments;
}

/** A script that a command runs inside it. It is read once, from the folder where it stands. */
interface InnerScript {
  text: string;
  depth: number;
  isRead: boolean;
}

/**
 * Pulls out the scripts a command runs inside it: `$(...)`, backticks and process substitution,
 * innermost first. In its place stands `_` with its number in `inner`. Quoting is ignored, so a
 * quoted one is checked too; that only over-matches.
 */
function withoutSubstitutions(command: string, inner: InnerScript[], depth: number): string {
  let outer = command;
  for (let round = 0; round < 16; round++) {
    const next = outer.replace(
      /\$\(([^()]*)\)|[<>]\(([^()]*)\)|`([^`]*)`/g,
      (_match, a?: string, b?: string, c?: string) =>
        ` _${inner.push({ text: a ?? b ?? c ?? '', depth, isRead: false }) - 1} `,
    );
    if (next === outer) break;
    outer = next;
  }
  return outer;
}

function executableName(token: string): string {
  const normalized = token.replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

/**
 * Whether an option takes the next word as its value: named in `values`, a long option that is
 * an unambiguous abbreviation of one (`sudo --us root`, as getopt_long accepts), or a short-option
 * cluster in which the first letter that takes a value is the last (`sudo -Eu root`,
 * `xargs -0n 1`). An earlier one takes the rest of the cluster instead (`sudo -uroot`), and so
 * does any character that is not an option letter (`-O/dev/stdin`): nothing more is consumed.
 */
const takesValue = (arg: string, values?: string[], longFlags?: string[]): boolean => {
  const option = valuedOption(arg, values, longFlags);
  return option !== undefined && option.attached === undefined;
};

/** The option of `values` that a word holds, with its value where that stands in the same word. */
function valuedOption(
  arg: string,
  values: string[] = [],
  longFlags: string[] = [],
): { name: string; attached?: string } | undefined {
  if (values.includes(arg)) return { name: arg };
  if (arg.startsWith('--')) {
    const eq = arg.indexOf('=');
    const given = eq < 0 ? arg : arg.slice(0, eq);
    const matches = [...values, ...longFlags].filter(
      (one) => one.startsWith('--') && one.startsWith(given),
    );
    const name = values.includes(given) ? given : matches.length === 1 ? matches[0] : undefined;
    if (name === undefined || !values.includes(name)) return undefined;
    return eq < 0 ? { name } : { name, attached: arg.slice(eq + 1) };
  }
  for (let k = 1; k < arg.length; k++) {
    if (!OPTION_CHAR.test(arg[k] ?? '')) return undefined;
    const name = `-${arg[k]}`;
    if (values.includes(name))
      return k + 1 < arg.length ? { name, attached: arg.slice(k + 1) } : { name };
  }
  return undefined;
}

const ENV_VALUE_OPTIONS = ['-u', '--unset', '-C', '--chdir', '-L', '-P', '-S', '--split-string'];

/** Whether `env` with the arguments from `start` prints the environment rather than running one. */
function envCommandIsDump(args: string[], start = 0): boolean {
  let i = start;
  while (i < args.length) {
    const arg = args[i] ?? '';
    if (ASSIGNMENT.test(arg)) {
      i++;
      continue;
    }
    // A bare `-` is `-i`.
    if (arg.startsWith('-')) {
      i += takesValue(arg, ENV_VALUE_OPTIONS) ? 2 : 1;
      continue;
    }
    return false;
  }
  return true;
}

/** What a runner's option does, and its value when that stands in the same word. */
function runnerOption(
  runner: Runner,
  arg: string,
): { kind: 'flag' | 'value' | 'script' | 'entry'; attached?: string; isFolder?: boolean } {
  if (arg.startsWith('--')) {
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg : arg.slice(0, eq);
    const attached = eq < 0 ? undefined : arg.slice(eq + 1);
    if (runner.scripts?.includes(name)) return { kind: 'script', attached };
    if (name === runner.entry) return { kind: 'entry', attached };
    const isFolder = runner.folder?.includes(name);
    return { kind: eq >= 0 || runner.flags?.includes(name) ? 'flag' : 'value', attached, isFolder };
  }
  for (let k = 1; k < arg.length; k++) {
    const letter = arg[k] ?? '';
    if (!OPTION_CHAR.test(letter)) break;
    const attached = k + 1 < arg.length ? arg.slice(k + 1) : undefined;
    if (runner.scripts?.includes(`-${letter}`)) return { kind: 'script', attached };
    if (runner.short?.includes(letter)) {
      const isFolder = runner.folder?.includes(`-${letter}`);
      return { kind: attached === undefined ? 'value' : 'flag', attached, isFolder };
    }
  }
  return { kind: 'flag' };
}

const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * The command that a runner is given, from `start` on: the place of its first word, or a script
 * for a shell. Reads each word once, so a chain of runners stays linear. The folder in which it runs
 * goes to `folders`.
 */
function commandBehind(
  words: string[],
  start: number,
  first: Runner,
  folders: string[],
): { at: number } | { script: string } | undefined {
  let runner = first;
  let operands = runner.operands ?? 0;
  let entry: string | undefined;
  let i = start;
  for (; i < words.length; i++) {
    const word = words[i] ?? '';
    if (word === '--') {
      if (!runner.dashes || runner.verbs) continue;
      i++;
      break;
    }
    if (word.startsWith('-')) {
      const { kind, attached, isFolder } = runnerOption(runner, word);
      if (isFolder && kind === 'flag') folders.push(attached ?? '');
      if (kind === 'flag') continue;
      // An option that the table does not know may be a flag, so it takes no option as its value.
      const value = attached ?? (words[i + 1]?.startsWith('-') ? undefined : words[++i]);
      if (isFolder) folders.push(value ?? '');
      if (kind === 'script') return { script: value ?? '' };
      if (kind === 'entry') entry = value;
      continue;
    }
    if (runner.verbs) {
      const named = word !== '' && Object.hasOwn(runner.verbs, word);
      const next = runner.verbs[named ? word : ''];
      if (!next) return undefined;
      runner = next;
      operands = next.operands ?? 0;
      if (next.elsewhere) folders.push('');
      if (named) continue;
    }
    if (operands === 0) break;
    operands--;
    // Most take all that follows as the command. Some go on with options of their own.
    if (operands === 0 && !runner.dashes && !runner.joined && !runner.scripts) {
      i++;
      break;
    }
  }
  if (runner.verbs) return undefined;
  if (entry) return { script: [entry, ...words.slice(i).map(quoted)].join(' ') };
  return runner.joined ? { script: words.slice(i).join(' ') } : { at: i };
}

interface Invocation {
  executable: string;
  args: string[];
  /** Run by `xargs`, which takes further arguments from its input. */
  viaXargs: boolean;
  /** A script the words carry for a shell to run (`env -S '...'`, `ssh host '...'`). */
  script?: string;
  /**
   * The folders to which its programs go first, each from the one before it, as in `env -C ~/x` and
   * `docker exec -w /app web`. An empty one stands for another machine, where nobody knows it.
   */
  folders?: string[];
}

/** The command a segment runs, past assignments, keywords and prefixes such as `sudo`. */
export function invocation(words: string[]): Invocation | undefined {
  let i = 0;
  let viaXargs = false;
  const gone: string[] = [];
  const folders = () => (gone.length > 0 ? { folders: gone } : {});
  for (;;) {
    while (
      i < words.length &&
      (ASSIGNMENT.test(words[i] ?? '') || SHELL_KEYWORDS.has(words[i] ?? ''))
    )
      i++;
    const word = words[i];
    if (word === undefined) return undefined;
    const executable = executableName(word);
    const runner = Object.hasOwn(RUNNERS, executable) ? RUNNERS[executable] : undefined;
    if (runner?.elsewhere) gone.push('');
    const behind = runner && commandBehind(words, i + 1, runner, gone);
    if (behind) {
      if ('script' in behind) {
        const { script } = behind;
        return { executable, args: words.slice(i + 1), viaXargs, script, ...folders() };
      }
      i = behind.at;
      continue;
    }
    const prefix = COMMAND_PREFIXES[executable];
    // The arguments are copied only once, for the command finally run, so a long prefix chain
    // stays linear.
    if (!prefix || (executable === 'env' && envCommandIsDump(words, i + 1)))
      return { executable, args: words.slice(i + 1), viaXargs, ...folders() };
    if (executable === 'xargs') viaXargs = true;
    i++;
    let operands = prefix.operands ?? 0;
    while (i < words.length) {
      const arg = words[i] ?? '';
      if (executable === 'env' && /^(?:-S|--split-string)/.test(arg)) {
        const inline = arg.replace(/^(?:-S|--split-string=?)/, '');
        return {
          executable: 'env',
          args: [],
          viaXargs,
          script: [inline, ...words.slice(i + 1)].join(' '),
          ...folders(),
        };
      }
      if (arg === '--') {
        i++;
        continue;
      }
      // After `env`, a bare `-` is an option (`-i`), not a command.
      if (arg.startsWith('-') && (arg !== '-' || executable === 'env')) {
        const { name = '', attached } = valuedOption(arg, prefix.values, prefix.longFlags) ?? {};
        if (prefix.folder?.includes(name)) gone.push(attached ?? words[i + 1] ?? '');
        i += name && attached === undefined ? 2 : 1;
        continue;
      }
      if (executable === 'env' && ASSIGNMENT.test(arg)) {
        i++;
        continue;
      }
      if (operands > 0) {
        operands--;
        i++;
        continue;
      }
      break;
    }
  }
}

/**
 * Distinctive stem of each sensitive name: a glob counts only when its literal characters carry
 * the stem of a name it can match, so `*.json` or `package*.json` names no sensitive file while
 * `auth*.json` does. `env` must stand as a name segment (`.env*`, not `environment*`).
 */
const ENV_STEM = /(?:^|[^a-z0-9])env(?:[^a-z0-9]|$)/;
const stem = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

const BASENAME_STEMS: Record<string, RegExp> = {
  '.env': ENV_STEM,
  '.envrc': stem('envrc'),
  '.flaskenv': stem('flask'),
  '.npmrc': stem('npm'),
  '.yarnrc': stem('yarn'),
  '.yarnrc.yml': stem('yarn'),
  '.pypirc': stem('pypi'),
  '.netrc': stem('netrc'),
  _netrc: stem('netrc'),
  '.pgpass': stem('pgpass'),
  '.my.cnf': stem('cnf'),
  '.git-credentials': stem('credential'),
  'auth.json': stem('auth'),
  credentials: stem('credential'),
  'credentials.json': stem('credential'),
  id_rsa: /id_|rsa/,
  id_dsa: /id_|dsa/,
  id_ecdsa: /id_|ecdsa/,
  id_ed25519: /id_|ed25519/,
  known_hosts: stem('known'),
  '.claude.json': stem('claude'),
  'secrets.json': stem('secret'),
  'secrets.yaml': stem('secret'),
  'secrets.yml': stem('secret'),
};

/**
 * Family globs for every sensitive name, one entry per path segment, each with its stem. They
 * mirror SENSITIVE_BASENAMES and SENSITIVE_PATTERNS, so a shell glob is checked against what the
 * patterns describe rather than against a literal name; keep them in step.
 */
const SENSITIVE_GLOBS: Array<{ segments: string[]; stem: RegExp }> = [
  ...[...SENSITIVE_BASENAMES].map((name) => ({
    segments: [name],
    stem: BASENAME_STEMS[name] ?? stem(name.replace(/^[._]/, '')),
  })),
  { segments: ['.env.*'], stem: ENV_STEM },
  { segments: ['*.env'], stem: /\.env(?:\0|$)|\0env$/ },
  { segments: ['.dev.vars.*'], stem: stem('dev.vars') },
  ...['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'asc', 'gpg', 'ppk', 'tfvars', 'tfstate'].map(
    (ext) => ({ segments: [`*.${ext}`], stem: stem(ext) }),
  ),
  ...(['rsa', 'dsa', 'ecdsa', 'ed25519'] as const).map((kind) => ({
    segments: [`id_${kind}.pub`],
    stem: new RegExp(`id_|${kind}`),
  })),
  { segments: ['.ssh', '*'], stem: stem('ssh') },
  { segments: ['.aws', '*'], stem: stem('aws') },
  { segments: ['.gnupg', '*'], stem: stem('gnupg') },
  { segments: ['.config', 'gcloud', '*'], stem: stem('gcloud') },
  { segments: ['.kube', 'config'], stem: stem('kube') },
  { segments: ['.git', 'config'], stem: stem('.git') },
  { segments: ['.docker', 'config.json'], stem: stem('docker') },
  { segments: ['service-account*.json'], stem: stem('service') },
  { segments: ['.claude', 'settings.json'], stem: stem('claude') },
  { segments: ['.claude', 'settings.local.json'], stem: stem('claude') },
  { segments: ['.codex', 'auth.json'], stem: stem('codex') },
  { segments: ['.codex', 'config.toml'], stem: stem('codex') },
  { segments: ['proc', '*', 'environ'], stem: stem('environ') },
  ...['yaml', 'yml', 'json', 'toml', 'env'].map((ext) => ({
    segments: [`*secret*.${ext}`],
    stem: stem('secret'),
  })),
];

/** All that the rules here look for in a name. */
export const WORDS_OF_RULES = [
  ...SENSITIVE_GLOBS.flatMap(({ segments }) => segments),
  ENV_OF_CODE.source,
  'file:',
].join(' ');
const oneOfEachKind = kindsOfNames(WORDS_OF_RULES);

type GlobToken =
  | { kind: 'star' }
  | { kind: 'any' }
  | { kind: 'char'; char: string }
  | { kind: 'set'; test: (char: string) => boolean; dot: boolean };

function globTokens(segment: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  const chars = [...segment];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i] ?? '';
    if (char === '*') {
      if (tokens.at(-1)?.kind !== 'star') tokens.push({ kind: 'star' });
    } else if (char === '?') tokens.push({ kind: 'any' });
    else if (char === '[') {
      const close = chars.indexOf(']', i + 2);
      if (close < 0) {
        tokens.push({ kind: 'char', char });
        continue;
      }
      const body = chars.slice(i + 1, close);
      const negated = body[0] === '!' || body[0] === '^';
      const members = negated ? body.slice(1) : body;
      const inSet = (c: string) =>
        members.some(
          (m, k) =>
            m === c ||
            (members[k + 1] === '-' &&
              members[k + 2] !== undefined &&
              m <= c &&
              c <= (members[k + 2] ?? '')),
        );
      tokens.push({ kind: 'set', test: (c) => inSet(c) !== negated, dot: inSet('.') !== negated });
      i = close;
    } else tokens.push({ kind: 'char', char });
  }
  return tokens;
}

function tokensCompatible(x: GlobToken, y: GlobToken): boolean {
  if (x.kind === 'char' && y.kind === 'char') return x.char === y.char;
  if (x.kind === 'char' && y.kind === 'set') return y.test(x.char);
  if (y.kind === 'char' && x.kind === 'set') return x.test(y.char);
  return true;
}

/** Whether some name matches both globs. Two character classes are assumed to overlap. */
function globsIntersect(a: GlobToken[], b: GlobToken[]): boolean {
  // Cheap rejects first: two fixed ends must agree.
  const [a0, b0, an, bn] = [a[0], b[0], a.at(-1), b.at(-1)];
  if (a0 && b0 && a0.kind !== 'star' && b0.kind !== 'star' && !tokensCompatible(a0, b0))
    return false;
  if (an && bn && an.kind !== 'star' && bn.kind !== 'star' && !tokensCompatible(an, bn))
    return false;
  const width = b.length + 1;
  // 0 unknown, 1 true, 2 false.
  const memo = new Uint8Array((a.length + 1) * width);
  const go = (i: number, j: number): boolean => {
    const key = i * width + j;
    const cached = memo[key];
    if (cached) return cached === 1;
    const x = a[i];
    const y = b[j];
    let result: boolean;
    if (x === undefined && y === undefined) result = true;
    else if (x?.kind === 'star') result = go(i + 1, j) || (y !== undefined && go(i, j + 1));
    else if (y?.kind === 'star') result = go(i, j + 1) || (x !== undefined && go(i + 1, j));
    else if (x === undefined || y === undefined) result = false;
    else result = tokensCompatible(x, y) && go(i + 1, j + 1);
    memo[key] = result ? 1 : 2;
    return result;
  };
  return go(0, 0);
}

const allStars = (tokens: GlobToken[]) => tokens.every((t) => t.kind === 'star');

/**
 * Whether a user's glob segment can match a sensitive one. A leading dot is matched only by a
 * dot (the shell default), and a segment that is all `*` names everything rather than a sensitive
 * file, so it matches only a sensitive segment that is itself all `*` (`~/.ssh/*`), unless the
 * caller has already matched the directories above it literally (`~/.kube/*`).
 */
function segmentMatches(
  user: GlobToken[],
  family: GlobToken[],
  underLiteralDirs: boolean,
): boolean {
  if (allStars(user)) return allStars(family) || underLiteralDirs;
  const first = user[0];
  if (
    family[0]?.kind === 'char' &&
    family[0].char === '.' &&
    !(first?.kind === 'char' && first.char === '.') &&
    !(first?.kind === 'set' && first.dot)
  )
    return false;
  return globsIntersect(user, family);
}

const MAX_NAME_CHARS = 255;
const MAX_READER_OPERANDS = 1024;
const SENSITIVE_GLOB_TOKENS = SENSITIVE_GLOBS.map((family) => ({
  segments: family.segments.map(globTokens),
  /** Each segment's literal text, wildcards removed (`*.key` is `.key`). */
  literals: family.segments.map((segment) => segment.replace(/[*?]/g, '')),
  stem: family.stem,
}));

/** A glob's literal characters, a one-character class read as that character, wildcards as NUL. */
function globLiterals(glob: string): string {
  return glob.replace(/\[([^\]!^])\]/g, '$1').replace(/\[[^\]]*\]|[*?]/g, '\0');
}

/** Of more alternatives than this one of each kind is asked about. */
const MAX_ALTERNATIVES = 1000;
/** `{a,b}` alternatives, innermost first and bounded; ranges are left as written. */
function braceExpansions(word: string): string[] {
  let out = [word];
  for (let round = 0; round < 8; round++) {
    let changed = false;
    out = out.flatMap((w) => {
      const match = /\{([^{}]*,[^{}]*)\}/.exec(w);
      if (!match) return [w];
      changed = true;
      const alternatives = match[1]?.split(',') ?? [];
      const [before, after] = [w.slice(0, match.index), w.slice(match.index + match[0].length)];
      spend(match[0].length + alternatives.length * (1 + before.length + after.length));
      return alternatives.map((alt) => before + alt + after);
    });
    if (!changed) break;
    if (out.length > MAX_ALTERNATIVES) out = oneOfEachKind(out);
    // The sensitive file can be among them, so the command is given up.
    spend(out.length > MAX_ALTERNATIVES ? Number.POSITIVE_INFINITY : out.length);
  }
  return out;
}

/**
 * Whether a glob that can match a sensitive name also carries enough of it to single it out:
 * the name's distinctive stem (`auth*.json`, `*.pem`); a leading dot against a dotfile or dot
 * directory (`.e*`, `.*`, a `.s*` directory), since dotfiles are globbed on purpose; or a literal run of
 * three or more characters that begins the name (`cred*`, `*.ke?`). `*.json` and `package*.json`
 * carry none of these.
 */
function carriesSensitiveName(
  userParts: string[],
  user: GlobToken[][],
  family: { literals: string[]; stem: RegExp },
): boolean {
  if (family.stem.test(globLiterals(userParts.join('/')))) return true;
  return user.some((tokens, k) => {
    const name = family.literals[k] ?? '';
    const first = tokens[0];
    if (name.startsWith('.') && first?.kind === 'char' && first.char === '.') return true;
    const runs = globLiterals(userParts[k] ?? '').split('\0');
    return runs.some((run) => run.length >= 3 && name.startsWith(run));
  });
}

/** Whether a shell glob (`.env*`, `*.pem`, `id_*`, `.env{,.local}`) can match a sensitive name. */
function globNamesSensitive(word: string): boolean {
  if (!/[*?[{]/.test(word)) return false;
  for (const expansion of braceExpansions(word)) {
    if (!/[*?[]/.test(expansion)) {
      if (isSensitiveSpelling(expansion, 'none')) return true;
      continue;
    }
    const parts = expansion
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\\/g, '/')
      .split('/')
      .filter((s) => s !== '' && s !== '.');
    // No file name is longer than 255 characters; a longer pattern is not scanned.
    if (parts.some((part) => part.length > MAX_NAME_CHARS)) return true;
    const segments = parts.map(globTokens);
    for (const family of SENSITIVE_GLOB_TOKENS) {
      // Align the ends; a glob shorter than the family may name its directory (`.ss*`).
      const longEnough = segments.length >= family.segments.length;
      const user = longEnough ? segments.slice(-family.segments.length) : segments;
      const against = longEnough ? family.segments : family.segments.slice(0, segments.length);
      if (!user.length) continue;
      const userParts = longEnough ? parts.slice(-family.segments.length) : parts;
      // `~/.kube/*`: the directories match the family's literally, so `*` stands for its files.
      const literalDirs =
        user.length > 1 &&
        userParts.slice(0, -1).every((part, k) => part === family.literals[k]) &&
        family.segments.length === user.length;
      const matches = user.every((u, k) =>
        segmentMatches(u, against[k] ?? [], literalDirs && k === user.length - 1),
      );
      if (matches && carriesSensitiveName(userParts, user, family)) return true;
    }
  }
  return false;
}

/** A shell word naming a sensitive file: literally, as an `option=value`, or as a glob. */
export function isSensitiveShellWord(word: string): boolean {
  const eq = word.indexOf('=');
  for (const candidate of eq > 0 ? [word, word.slice(eq + 1)] : [word]) {
    // A shell passes its words through undecoded, so a `%` here is literal (an awk or grep
    // pattern, often) and is not percent-decoded; the other normalizations still apply.
    if (isSensitiveSpelling(candidate, 'none') || globNamesSensitive(candidate)) return true;
  }
  return false;
}

/** Folders of a person that are there for one sensitive file, so whoever reads all of one reads it. */
const HOLDS_ONE =
  /^(?:~|\$\{?HOME\}?|(?:[a-z]:)?\/(?:Users|home)\/[^/]+|\/root)\/\.(?:kube|docker)\/?$/i;

/** A directory a recursive reader would descend into (`grep -r KEY ~/.aws`). */
export const namesSensitiveTree = (path: string): boolean =>
  isSensitiveSpelling(`${path}/_`, 'none') || HOLDS_ONE.test(path);

const namesSensitiveFileOrTree = (word: string): boolean =>
  isSensitiveShellWord(word) || namesSensitiveTree(word);

/** The names that a family of several parts begins with, as `.aws` in `.aws/*`. */
const TELLING_FOLDERS = new Set(
  SENSITIVE_GLOBS.flatMap(({ segments }) => (segments.length > 1 ? segments.slice(0, 1) : [])),
);

/*
 * The folder in which the command that is read runs. `.env` says alone what it is, and `config` only
 * in `~/.aws`. It is held here, like the steps in readingSteps.ts, so that every rule means the same
 * folder. In nearly every project no name depends on it, and then it is not asked.
 */
let here = '';
let hereTells = false;

/** For what reads a command in turn. Only within {@link inFolder}, which goes back again. */
export function goInto(folder: string): void {
  if (folder === here) return;
  here = folder;
  hereTells = tellsOfFiles(folder);
}

/** Whether a file can be a sensitive one because it stands in this folder, or in one like `~/.a*`. */
export const tellsOfFiles = (folder: string): boolean =>
  /[*?[]|\{[^{}]*,/.test(folder) ||
  folder.split(/[\\/]/).some((part) => TELLING_FOLDERS.has(part.toLowerCase()));

/**
 * Reads names from a folder, or from the one that is known already where none is given. `read` must
 * not wait for anything, or what else is read by then would be read from there.
 */
export function inFolder<T>(folder: string | undefined, read: () => T): T {
  const before = here;
  if (folder !== undefined) goInto(nativePath(folder).replace(/\\/g, '/'));
  try {
    return read();
  } finally {
    goInto(before);
  }
}

export const folderNow = (): string => here;

/** Where the shell is behind a `cd` of an earlier line, a line that is read alone does not say. */
export function goAfter(line: string): void {
  if (/\b(?:cd|pushd|popd)\b/.test(line)) goInto('');
}

/** What stands at its own place, as `/x`, `~/x` and `$HOME/x`. An option and `-` name no file. */
const OF_NO_FOLDER =
  /^(?:$|[/\\~-]|\$\{?(?:HOME|USERPROFILE|TMPDIR|TEMP|TMP)\b|[a-z]:|file:|[a-z][\w+.-]*:\/\/)/i;
/** A setting of the shell, in capitals, holds a whole path: `$REPO/README.md`. */
const OF_A_SETTING = /^\$\{?[A-Z][A-Z0-9_]*\}?\//;
const WORKING_FOLDER = /\$\{PWD\}|\$PWD\b|\$\(pwd\)|`pwd`/g;

const hasOwnPlace = (path: string): boolean => OF_NO_FOLDER.test(path) || OF_A_SETTING.test(path);

/** The whole path of a file that is named from the folder where the command runs, if that says more. */
export function wholeName(name: string): string | undefined {
  if (!hereTells) return undefined;
  const path = name.replace(WORKING_FOLDER, '.');
  if (hasOwnPlace(path)) return undefined;
  return withoutReturns(`${here}/${path}`);
}

/** Whether a word that a program takes for the name of a file names a sensitive one. */
export function isSensitiveFileWord(word: string, isSensitive = isSensitiveShellWord): boolean {
  if (isSensitive(word)) return true;
  if (!hereTells) return false;
  const eq = word.indexOf('=');
  return (eq > 0 ? [word, word.slice(eq + 1)] : [word]).some((name) => {
    const whole = wholeName(name);
    return whole !== undefined && isSensitive(whole);
  });
}

/** Whether any of these words names a sensitive file or tree; too many count as sensitive. */
function anyNamesSensitive(words: Iterable<string>): boolean {
  const unique = new Set(words);
  // More operands than any real invocation names: counted as sensitive rather than scanned.
  if (unique.size > MAX_READER_OPERANDS) return true;
  for (const word of unique) if (isSensitiveFileWord(word, namesSensitiveFileOrTree)) return true;
  return false;
}

/**
 * Git options, per subcommand, that take the next word as a value that is a pattern, a count, a
 * date or a name, never a path to read. Under-claimed like the reader tables: `--pretty`,
 * `--format`, `--date`, `-U` and `-O` take only an attached value, `git log -m` and
 * `git grep -n` are flags, and `git log -n` and `git grep -m` take a count.
 */
const LOG_VALUES = [
  '-n',
  '--max-count',
  '--skip',
  '--since',
  '--after',
  '--until',
  '--before',
  '--author',
  '--committer',
  '--grep',
  '-S',
  '-G',
  '--diff-filter',
];
const GIT_SKIPPED_VALUES: Record<string, string[]> = {
  log: LOG_VALUES,
  whatchanged: LOG_VALUES,
  show: LOG_VALUES,
  // In format-patch `-n` is `--numbered`, a flag.
  'format-patch': LOG_VALUES.filter((option) => option !== '-n'),
  diff: ['-S', '-G', '--diff-filter'],
  grep: [
    '-m',
    '--max-count',
    '--max-depth',
    '-A',
    '-B',
    '-C',
    '--context',
    '--after-context',
    '--before-context',
    '--threads',
  ],
};

/** The commands of git that tell of commits or changes, and print lines of files only as a diff. */
const GIT_DIFFS = new Set(['diff', 'show', 'log', 'whatchanged', 'format-patch']);
/** An option by which `git diff` and `git show` tell which files changed, and print no line of one. */
const ONLY_NAMES_FILES =
  /^(?:-s|--(?:no-patch|quiet|raw|summary|compact-summary|name-only|name-status|(?:short|num|dir)?stat(?:=.*)?))$/;
/** One that makes none of them print a line. Any other can. */
const PRINTS_NO_LINE =
  /^(?:-(?:n?\d*|[abiwzEFM]|[SG].*)|--(?:all|author|branches|cached|color|committer|date|decorate|diff-filter|exit-code|follow|first-parent|format|full-history|graph|grep|max-count|merges|no-color|no-decorate|no-ext-diff|no-merges|no-renames|oneline|pretty|remotes|reverse|since|skip|staged|tags|until|after|before|abbrev|abbrev-commit|topo-order|date-order)(?:=.*)?)$/;

/** Whether git prints lines of the files that it names, and not only that they changed. */
function gitPrintsLines(subcommand: string, args: string[]): boolean {
  const end = args.indexOf('--');
  const options = (end < 0 ? args : args.slice(0, end)).filter((arg) => arg.startsWith('-'));
  const tells = options.filter((arg) => ONLY_NAMES_FILES.test(arg));
  if (!options.every((arg) => tells.includes(arg) || PRINTS_NO_LINE.test(arg))) return true;
  if (subcommand === 'log' || subcommand === 'whatchanged') return false;
  return tells.length === 0 || (subcommand !== 'diff' && subcommand !== 'show');
}

/**
 * The example of a `.env` in a repository, which holds names for whoever sets the project up. `git
 * diff` shows its lines without being given its name, so it does with it.
 */
const EXAMPLE_IN_DIFF = /(^|[\\/])\.env\.(?:example|sample|template)$/i;

/** Options of git that say of files what they are called. */
const NAMES_FILES = /^--(?:raw|name-only|name-status|(?:num)?stat(?:=.*)?)$/;

/**
 * What git prints of a sensitive file: `git show HEAD:.env`, `git cat-file -p :.env`, a path
 * after `--`, `git log -L1,9:.env`, or a `git grep -f` pattern file. Pattern and revision options
 * (`-S`, `--grep`, `--author`) and `git grep`'s own pattern are never read as paths. `isAsked`: the
 * command names one elsewhere, so what shows the changes of any file can show it.
 */
function gitShowsSensitive(
  args: string[],
  isAsked: boolean,
): 'lines' | 'names' | 'nothing' | undefined {
  let i = 0;
  let folder = here;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    if (args[i] === '-C') folder = inFolder(folder, () => folderGiven(args[i + 1]));
    i += GIT_VALUE_OPTIONS.has(args[i] ?? '') ? 2 : 1;
  }
  const subcommand = args[i] ?? '';
  const rest = args.slice(i + 1);
  if (!GIT_CONTENT_COMMANDS.has(subcommand))
    return isAsked && rest.some((arg) => /^(?:-p|--patch)$/.test(arg)) ? 'lines' : undefined;
  const words = gitFiles(subcommand, rest);
  // A diff that goes on under an older name can come to the `.env` that the example once was.
  const isDiff = GIT_DIFFS.has(subcommand) && !rest.includes('--follow');
  /** A file at a revision, which `git show` prints whole. */
  const atRevision = words.flatMap((word) => {
    const colon = word.indexOf(':');
    return colon < 0 ? [] : [word.slice(colon + 1)];
  });
  const isNamed = (name: string) => isSensitiveFileWord(name);
  return inFolder(folder, () => {
    const isAtRevision = atRevision.some(isNamed);
    if (!gitPrintsLines(subcommand, rest)) {
      if (subcommand === 'show' && isAtRevision) return 'lines';
      if (!isAtRevision && !words.some(isNamed)) return undefined;
      return rest.some((arg) => NAMES_FILES.test(arg)) ? 'names' : 'nothing';
    }
    // Only behind `--` it is sure that a word is a file, and no branch.
    const isOfFiles = atRevision.length > 0 || (rest.includes('--') && rest.at(-1) !== '--');
    const isShown =
      isAtRevision ||
      words.some((name) => isNamed(isDiff ? name.replace(EXAMPLE_IN_DIFF, '$1example') : name)) ||
      // It shows all that changed there, and a search looks through all of it.
      isSensitiveFileWord('.', namesSensitiveTree) ||
      (isAsked && !isOfFiles);
    return isShown ? 'lines' : undefined;
  });
}

/** The words of a git command that can name a file or a revision. */
function gitFiles(subcommand: string, args: string[]): string[] {
  const skipped = GIT_SKIPPED_VALUES[subcommand] ?? [];
  const files: string[] = [];
  /** What an option does with its value: a path to check, a pattern, something to skip, none. */
  const kind = (name: string): 'checked' | 'pattern' | 'skipped' | 'flag' => {
    if (name === '-L' || (subcommand === 'grep' && (name === '-f' || name === '--file')))
      return 'checked';
    if (subcommand === 'grep' && (name === '-e' || name === '--regexp')) return 'pattern';
    return skipped.includes(name) ? 'skipped' : 'flag';
  };
  const operands: string[] = [];
  let patternGiven = false;
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] ?? '';
    if (arg === '--') return [...files, ...args.slice(k + 1)];
    if (!arg.startsWith('-') || arg === '-') {
      operands.push(arg);
      continue;
    }
    let name = arg;
    let value: string | undefined;
    let hasValue = false;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        name = arg.slice(0, eq);
        value = arg.slice(eq + 1);
        hasValue = true;
      }
    } else {
      // A cluster: the first letter that takes a value takes the rest of it, or the next word.
      name = '';
      for (let c = 1; c < arg.length; c++) {
        // A character that is not an option letter starts an attached value (`-O/dev/stdin`).
        if (!OPTION_CHAR.test(arg[c] ?? '')) break;
        if (kind(`-${arg[c]}`) === 'flag') continue;
        name = `-${arg[c]}`;
        if (c + 1 < arg.length) {
          value = arg.slice(c + 1);
          hasValue = true;
        }
        break;
      }
      if (!name) continue;
    }
    const what = kind(name);
    if (what === 'flag') continue;
    if (!hasValue) value = args[++k];
    if (what === 'pattern' || (what === 'checked' && name !== '-L')) patternGiven = true;
    if (what === 'checked' && value !== undefined) files.push(value);
  }
  if (subcommand === 'grep' && !patternGiven) operands.shift();
  return [...files, ...operands];
}

/** `set`, `export`, `declare` and `typeset` print variables only when bare (or given `-p`). */
function printsVariables(args: string[]): boolean {
  return args.every((arg) => /^-[px]+$/.test(arg));
}

/**
 * The words a command passes on that may be file names for an `xargs` in it: a reader's files, and any
 * other command's operands. Options and patterns are left out.
 */
function forwardedNames(segments: ShellSegment[]): string[] {
  const names: string[] = [];
  for (const segment of segments) {
    const call = invocation(segment.words);
    if (!call) continue;
    if (FILE_OUTPUT_COMMANDS.has(call.executable))
      names.push(...readerWords(call.executable, call.args).files);
    else names.push(...call.args.filter((arg) => !arg.startsWith('-')));
  }
  return names;
}

/** The folders or files that the pipeline before a part names, or all of the folder it runs in. */
function namesBefore(segments: ShellSegment[], index: number): string[] {
  const names: string[] = [];
  let i = index - 1;
  for (; segments[i]?.taken === 'pipe'; i--) {
    spend(1);
    const { executable = '', args = [] } = invocation(segments[i]?.words ?? []) ?? {};
    const isFirst = segments[i - 1]?.taken !== 'pipe';
    const end = args.findIndex((arg) => arg.startsWith('-'));
    const own =
      executable === 'find'
        ? args.slice(0, end < 0 ? args.length : end)
        : executable === 'ls'
          ? args.filter((arg) => !arg.startsWith('-'))
          : /^(?:echo|printf)$/.test(executable)
            ? args
            : FILE_OUTPUT_COMMANDS.has(executable)
              ? readerWords(executable, args).files
              : ['.'];
    // What only passes on names none itself. `cat list` says nothing of those that stand in it.
    const isList = !/^(?:find|ls|echo|printf|rg|[ef]?grep)$/.test(executable);
    if (isFirst || !FILE_OUTPUT_COMMANDS.has(executable)) names.push(...own);
    if (isFirst && (own.length === 0 || isList)) names.push('.');
  }
  return i === index - 1 ? ['.'] : names;
}

/** A name whose value is a credential, as an option, a setting or a variable names it. */
const CREDENTIAL_NAME =
  /secret|token|passw|passphrase|credential|api[_-]?key|access[_-]?key|private[_-]?key/i;

const KUBERNETES_SECRET = /^(?:get|create) (?:\S*,)?secrets?\b|^get .*\bsecrets?\/|^config view\b/;
const CONTAINER_VARIABLES = /^(?:container )?inspect\b|^compose config\b/;

/**
 * Commands of cloud and secret tools that print a bare credential, which no text rule can tell
 * from any other word. Each entry is the words that follow the program, options left out, as one
 * pattern over them joined by spaces.
 */
const CREDENTIAL_PRINTERS: Record<string, RegExp> = {
  gcloud:
    /^(?:beta |alpha )?auth (?:application-default )?print-(?:access|identity)-token|^secrets versions access/,
  az: /^account get-access-token|^keyvault secret show|^storage account keys list/,
  aws: /^secretsmanager get-secret-value|^sts (?:get-session-token|assume-role)|^ecr get-login-password|^ssm get-parameters?\b|^configure (?:get .*(?:secret|token|key)|export-credentials)/,
  gh: /^auth (?:token|status)\b/,
  git: /^credential fill\b/,
  op: /^(?:read|item get)\b/,
  vault: /^(?:kv get|read|token (?:create|lookup))\b/,
  pass: /^(?:show |(?!ls|find|insert|edit|generate|rm|mv|cp|git|init|help|version)\S)/,
  gopass: /^show\b/,
  bw: /^(?:get (?:password|totp|item|notes)|list items)\b/,
  rbw: /^get\b/,
  lpass: /^show\b/,
  chamber: /^read\b/,
  keyring: /^get\b/,
  'secret-tool': /^lookup\b/,
  rails: /^credentials:show\b/,
  'ansible-vault': /^view\b/,
  sops: /^/,
  security: /^find-(?:generic|internet)-password/,
  heroku: /^config\b/,
  doppler: /^secrets\b/,
  kubectl: KUBERNETES_SECRET,
  oc: KUBERNETES_SECRET,
  k: KUBERNETES_SECRET,
  // The variables of a container, with the values that `compose` takes from `.env`.
  docker: CONTAINER_VARIABLES,
  podman: CONTAINER_VARIABLES,
  nerdctl: CONTAINER_VARIABLES,
  'docker-compose': /^config\b/,
  'podman-compose': /^config\b/,
  npm: /^run(?:-script)? env$/,
  yarn: /^run env$/,
  terraform: /^output .*(?:secret|token|passw|credential|key)/i,
  tofu: /^output .*(?:secret|token|passw|credential|key)/i,
};

/** So many options before a subcommand are looked past. */
const MAX_LEADING_VALUES = 8;

/** The words of a command without its options and their values, as far as its options are known. */
function withoutOptions(args: string[], runner: Runner): string {
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('-')) words.push(arg);
    else if (runnerOption(runner, arg).kind === 'value' && !args[i + 1]?.startsWith('-')) i++;
  }
  return words.join(' ');
}

/**
 * The words of a command without its options, in each way they can be read: a word right after an
 * option at the start is the option's value or already the subcommand, `-n prod get`, `--quiet auth`.
 */
function subcommands(args: string[], runner: Runner | undefined): string[] {
  const words: string[] = [];
  let leading = 0;
  args.forEach((arg, i) => {
    if (arg.startsWith('-')) return;
    const before = args[i - 1] ?? '';
    if (leading === words.length && before.startsWith('-') && !before.includes('=')) leading++;
    words.push(arg);
  });
  const read = Array.from({ length: Math.min(leading, MAX_LEADING_VALUES) + 1 }, (_, from) =>
    words.slice(from).join(' '),
  );
  return runner ? [...read, withoutOptions(args, runner)] : read;
}

/** Whether `docker inspect` prints the variables of a container: with no format, or one with them. */
function showsVariables(args: string[]): boolean {
  const at = args.findIndex((arg) => /^(?:-f|--format)/.test(arg));
  if (at < 0) return true;
  const format = args[at]?.replace(/^(?:-f|--format)=?/, '') || args[at + 1] || '';
  return /\.Env\b|\.Config\s*\}|json\s+\.\s*\}|^json$/.test(format);
}

function printsCredential(executable: string, args: string[]): boolean {
  if (executable === 'echo' || executable === 'printf')
    return args.some((arg) => {
      for (const [, name] of arg.matchAll(/\$\{?([A-Za-z_]\w{0,200})/g))
        if (CREDENTIAL_NAME.test(name ?? '')) return true;
      return false;
    });
  const printer = CREDENTIAL_PRINTERS[executable];
  if (!printer) return false;
  const runner = Object.hasOwn(RUNNERS, executable) ? RUNNERS[executable] : undefined;
  if (!subcommands(args, runner).some((words) => printer.test(words))) return false;
  // Some print where a value is, unless the option that prints the value is there too, and some
  // print less than all when told so.
  if (executable === 'security') return args.some((arg) => /^-[a-z]*[wg]/.test(arg));
  if (executable === 'sops')
    return (
      args.some((arg) => /^(?:-d|--decrypt|decrypt)$/.test(arg)) &&
      !args.some((arg) => /^(?:-i|--in-place|--output)(?:=|$)/.test(arg))
    );
  if (executable === 'gh' && args.includes('status'))
    return args.some((arg) => /^(?:-[ah]*t[ah]*|--show-token(?:=true)?)$/.test(arg));
  if (printer === KUBERNETES_SECRET)
    return args.includes('config')
      ? args.includes('--raw')
      : args.some((arg) => /^(?:-[Aw]*o|--output|--template)/.test(arg));
  if (args.includes('inspect')) return showsVariables(args);
  if (args.includes('config'))
    return !args.some((arg) =>
      /^(?:-q|--(?:quiet|no-interpolate|services|images|volumes|networks|profiles|hash))\b/.test(
        arg,
      ),
    );
  return true;
}

/** Who gets what a command writes, also when the next ones in the pipe only pass it on. */
function goesTo(segments: ShellSegment[], index: number): 'reader' | 'count' | 'other' {
  for (let i = index; ; i++) {
    spend(1);
    const taken = segments[i]?.taken;
    if (taken !== 'pipe') return taken === undefined ? 'reader' : 'other';
    const next = invocation(segments[i + 1]?.words ?? []);
    if (!next || next.viaXargs) return 'other';
    const { executable, args } = next;
    // A search that only says whether, or how often.
    const isCount =
      executable === 'wc' ||
      (/grep$|^rg$/.test(executable) &&
        args.some((a) => /^-[a-zA-Z]*[cq]|^--(?:count|quiet)/.test(a)));
    if (isCount) return 'count';
    if (!FILE_OUTPUT_COMMANDS.has(executable) && executable !== 'tee' && executable !== 'tr')
      return 'other';
  }
}

/** The word that ends a loop, a condition or a group. */
const ENDS_A_GROUP = /^(?:\}|done|fi|esac)$/;
/** A function prints where it is called, and no one looks for that here. */
const HAS_FUNCTIONS = /\(\s*\)\s*\{|\bfunction\s/;

/** Behind which part of a command nothing more that it prints goes to another one as a group. */
const endOfGroups = (command: string, segments: ShellSegment[]): number =>
  HAS_FUNCTIONS.test(command)
    ? segments.length
    : segments.findLastIndex(
        ({ words, taken, isLastOfTaken }) =>
          isLastOfTaken || (taken !== undefined && ENDS_A_GROUP.test(words[0] ?? '')),
      );

/** Where a shell is, as far as the command says, with where it was before. */
export interface Place {
  folder: string;
  /** What `cd -` goes back to. */
  last?: string;
  /** What `popd` goes back to. */
  pushed?: { folder: string; before: Place['pushed'] };
}

interface Before {
  place: Place;
  before: Before | undefined;
}

export const CHANGES_FOLDER = /^(?:cd|pushd|popd)$/;

/** A shell takes `.aws/..` for the folder it came from. */
function withoutReturns(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '.') continue;
    if (part === '..' && !/^(?:\.\.|~.*|.*\$.*|)$/.test(out.at(-1) ?? '')) out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/** Where a shell is after a `cd`. */
export function goTo({ folder, last, pushed }: Place, executable: string, args: string[]): Place {
  if (executable === 'popd')
    return { folder: pushed?.folder ?? '', last: folder, pushed: pushed?.before };
  const to = (args.find((arg) => !arg.startsWith('-')) ?? '').replace(/\\/g, '/');
  const next = withoutReturns(/^(?:[/~$]|[a-z]:)/i.test(to) || !folder ? to : `${folder}/${to}`);
  const home = executable === 'cd' && args.length === 0;
  return {
    folder: args.includes('-') ? (last ?? '') : home ? '~' : next.slice(-300),
    last: folder,
    pushed: executable === 'pushd' ? { folder, before: pushed } : pushed,
  };
}

/**
 * Each part of a command with what it runs. Its names are read from the folder that the shell is in
 * by then, as in `cd ~/.aws && cat config`. At `again` the same command begins once more.
 */
function* inTurn(segments: ShellSegment[], again = segments.length) {
  const start: Place = { folder: here };
  let place = start;
  let shells: Before | undefined;
  for (const [index, segment] of segments.entries()) {
    if (index === again) {
      place = start;
      shells = undefined;
    }
    // A shell in brackets goes where it likes, and the one around it stays where it was.
    for (let i = 0; i < segment.closed && shells; i++) {
      place = shells.place;
      shells = shells.before;
    }
    for (let i = 0; i < segment.opened; i++) shells = { place, before: shells };
    goInto(place.folder);
    const call = invocation(segment.words);
    yield { index, segment, call };
    if (call && CHANGES_FOLDER.test(call.executable))
      place = goTo(place, call.executable, call.args);
  }
}

/** Where a program works that is given a folder of its own, as in `git -C ~/.aws diff`. */
export const folderGiven = (name = ''): string =>
  goTo({ folder: here }, 'cd', [nativePath(name)]).folder;

/**
 * Reads what a call names, from the folder of its command or else of its session. Without either
 * it is the one that is known already.
 */
export const inFolderOf = <T>(
  input: ToolInput | undefined,
  session: string | undefined,
  read: () => T,
): T =>
  inFolder(session || undefined, () =>
    inFolder(input?.kind === 'command' && input.cwd ? folderGiven(input.cwd) : undefined, read),
  );

/** Where a program is that goes to these folders first, each from the one before it. */
export const folderBehind = (folders: readonly string[]): string =>
  folders.reduce((from, to) => to && inFolder(from, () => folderGiven(to)), here);

/** Programs that print nothing of a file that they are given, or no line of it. */
const OPENS_NOTHING =
  /^(?:touch|rm|chmod|chown|test|\[\[?|ls|mkdir|echo|printf|stat|file|du|wc|basename|dirname|realpath|readlink|tee|git)$/;
const COPIES = /^(?:mv|cp|ln|install)$/;
/** What stands around a name in a text or a script. */
const AROUND_A_NAME = /[\s'"`()<>|;&,=]+/;

/**
 * Whether a part of a command can print lines of a sensitive file that another part names. A program
 * that is not known can, once it is given the name.
 */
function canPrintIt(words: readonly string[], call: Invocation | undefined): boolean {
  const { executable = '', args = [] } = call ?? {};
  if (OPENS_NOTHING.test(executable)) return false;
  const isNamed = (text: string) =>
    text.split(AROUND_A_NAME).some((name) => name !== '' && isSensitiveFileWord(name));
  if (COPIES.test(executable) && isNamed(args.at(-1) ?? '')) return false;
  return words.some(isNamed);
}

/** As above for a search, which can come to it without the name. `rg` leaves out `.env` by itself. */
const comesToIt = (executable: string, { files, flags }: ReaderWords): boolean =>
  readsAllOfFolder(executable, flags, false) &&
  (executable !== 'rg' || has(flags, 'u', '--hidden', '--unrestricted')) &&
  (files.length === 0 || files.some((one) => /^\.{1,2}\/?$/.test(one)));

/** The script that a shell is given in its words, and what else stands there. */
function scriptOf(call: Invocation): { text: string; others: string[] } | undefined {
  const { executable, args, script } = call;
  if (script !== undefined) return { text: script, others: [] };
  if (executable === 'eval') return { text: args.join(' '), others: [] };
  const flag = SHELLS.has(executable) ? args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a)) : -1;
  return flag < 0 ? undefined : { text: args[flag + 1] ?? '', others: args.slice(flag + 2) };
}

/** What is known of a command while its parts are read, also of the scripts in it. */
interface Reading {
  /** The scripts in `$(...)`, by the number that stands in their place. */
  inner: InnerScript[];
  /** One part names a sensitive file and prints nothing of it, as `grep -q KEY .env`. */
  isAsked: boolean;
  /** Such a part was found when it was read before. Now any other one counts that can print it. */
  isStrict: boolean;
}

/** `isTaken`: another command gets what this one prints. */
const dumps = (command: string, reading: Reading, depth: number, isTaken = false): boolean =>
  inFolder(undefined, () => dumpsFromHere(command, reading, depth, isTaken));

function dumpsFromHere(
  command: string,
  reading: Reading,
  depth: number,
  isTaken: boolean,
): boolean {
  spend(command.length);
  if (depth > MAX_NESTED_SCRIPTS) return true;
  const { inner } = reading;
  const first = inner.length;
  const outer = withoutSubstitutions(command.replace(WORKING_FOLDER, '.'), inner, depth + 1);
  const readInner = (one: InnerScript | undefined): boolean => {
    if (!one || one.isRead) return false;
    one.isRead = true;
    return dumps(one.text, reading, one.depth, true);
  };
  const readInnerOf = (text: string): boolean =>
    text.includes('_') &&
    [...text.matchAll(/(?<!\S)_(\d+)(?!\S)/g)].some(([, n]) => readInner(inner[Number(n)]));
  // A backquote in quotes begins no script, so what looks like one is read where it stands as well.
  const segments = shellSegments(outer);
  const again = segments.length;
  const last = endOfGroups(outer, segments);
  if (inner.length > first) for (const one of shellSegments(command)) segments.push(one);
  // What an `xargs` reader may be fed, worked out once per command rather than per segment.
  let isFedOne: boolean | undefined;
  for (const { index, segment, call } of inTurn(segments, again)) {
    const { words, inputs, taken } = segment;
    if (inner.length > 0 && (words.some(readInnerOf) || inputs.some(readInnerOf))) return true;
    // Whatever reads a sensitive file on standard input can print it: `< .env cat`, `done < .env`.
    if (inputs.some((name) => isSensitiveFileWord(name))) return true;
    if (!call) {
      if (reading.isStrict && canPrintIt(words, call)) return true;
      continue;
    }
    if (call.folders) goInto(folderBehind(call.folders));
    const { executable, args, viaXargs } = call;
    if (ENV_OUTPUT_COMMANDS.has(executable)) return true;
    const to = () => goesTo(segments, index);
    if (printsCredential(executable, args) && to() === 'reader') return true;
    if (BARE_ENV_OUTPUT_COMMANDS.has(executable) && printsVariables(args)) return true;
    if (executable === 'env' && envCommandIsDump(args)) return true;
    const isInTaken = isTaken || index < last;
    const script = scriptOf(call);
    if (script) {
      if (dumps(script.text, reading, depth + 1, isInTaken || taken !== undefined)) return true;
      if (reading.isStrict && canPrintIt(script.others, call)) return true;
      continue;
    }
    /** Whether the names that this part prints go to a command that can open the files. */
    const isHandedOn = () => to() === 'other' || (to() === 'reader' && isInTaken);
    if (executable === 'git') {
      const told = gitShowsSensitive(args, reading.isStrict);
      if (told === 'lines' || (told === 'names' && isHandedOn())) return true;
      reading.isAsked ||= told !== undefined;
      continue;
    }
    if (executable === 'find') {
      const exec = args.findIndex((a) => /^-(?:exec|execdir|ok|okdir)$/.test(a));
      const run = exec >= 0 ? invocation(args.slice(exec + 1)) : undefined;
      const names = args.slice(0, exec);
      if (
        run &&
        FILE_OUTPUT_COMMANDS.has(run.executable) &&
        inFolder(folderGiven(names[0]), () => anyNamesSensitive(names))
      )
        return true;
    }
    if (!FILE_OUTPUT_COMMANDS.has(executable)) {
      if (reading.isStrict && canPrintIt(words, call)) return true;
      continue;
    }
    const given = readerWords(executable, args);
    const before = segments[index - 1];
    const isFed =
      before?.taken === 'pipe' ||
      !!before?.isLastOfTaken ||
      inputs.some((one) => one !== '/dev/null');
    const isAll = given.files.length === 0 && readsAllOfFolder(executable, given.flags, isFed);
    let isNamed = anyNamesSensitive(isAll ? ['.'] : given.files);
    // `xargs` takes file names from its input, so a name earlier in the pipeline may be one.
    if (viaXargs && !isNamed) {
      isFedOne ??= inFolder('', () => anyNamesSensitive(forwardedNames(segments)));
      isNamed = isFedOne || (hereTells && anyNamesSensitive(namesBefore(segments, index)));
    }
    if (!isNamed && reading.isStrict && comesToIt(executable, given)) return true;
    if (!isNamed) continue;
    const quiet = printsNoLine(executable, args, given);
    if (!quiet || (quiet === 'names' && isHandedOn())) return true;
    reading.isAsked = true;
  }
  // Those that stand in no word, as in a comment or behind `>`.
  for (let i = first; i < inner.length; i++) if (readInner(inner[i])) return true;
  return false;
}

/** Commands that print nothing when all goes well. */
const SAYS_NOTHING =
  /^(?:cd|mkdir|touch|cp|mv|rm|ln|chmod|chown|export|set|unset|source|\.|true|:|sleep|test|\[|if|then|fi)$/;

/** Files that hold a setting on each line, so that what is secret in them can be told line by line. */
export const HOLDS_SETTINGS = /(?:^|\/)(?:\.env[\w.-]*|[\w.-]+\.env|\.npmrc|credentials)$/i;

/**
 * Whether a `tee` prints what it writes into a sensitive file: `alone`, or among the output of other
 * commands, as in `npm test; echo KEY=x | tee -a .env`. That output stays, without the values in it.
 */
const teesSensitive = (command: string): 'alone' | 'among others' | undefined =>
  /\btee\b/.test(command) ? inFolder(undefined, () => teesInTurn(command)) : undefined;

function teesInTurn(command: string): 'alone' | 'among others' | undefined {
  // The lines of a here-document are no commands.
  const segments = shellSegments(maskHeredocs(command, (text) => text.split('\n')[0] ?? '', true));
  let others = false;
  let into: string[] = [];
  for (const { segment, call } of inTurn(segments)) {
    if (segment.taken || !call) continue;
    const files =
      call.executable === 'tee'
        ? call.args.filter((arg) => !/\.log$/i.test(arg) && isSensitiveFileWord(arg))
        : [];
    if (files.length > 0) into = [...into, ...files];
    else if (!SAYS_NOTHING.test(call.executable)) others = true;
  }
  if (into.length === 0) return undefined;
  return others && into.every((file) => HOLDS_SETTINGS.test(file)) ? 'among others' : 'alone';
}

/** A text without what stands behind the name of a setting, `NAME=`, also over several lines. */
export const withoutValues = (text: string): string =>
  text.replace(
    /^([ \t]*(?:export[ \t]+)?[\w.-]{1,200}[ \t]*=)(?:"[^"]*"|'[^']*')?[^\n]*/gm,
    (whole, name: string) => (whole === name ? whole : `${name}${SUPPRESSED}`),
  );

/** An output without the values that such a `tee` printed among other lines. */
export const withoutTeedValues = (command: string, output: string): string =>
  teesSensitive(command) === 'among others' ? withoutValues(output) : output;

/** Whether a shell that reads only this line still waits for the end of a quote. */
function leavesQuoteOpen(line: string): boolean {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i] ?? '';
    if (char === '\\' && quote !== "'") i++;
    else if (quote) {
      if (char === quote.slice(-1)) quote = '';
    } else if (char === "'" && line[i - 1] === '$') quote = "$'";
    else if (char === "'" || char === '"') quote = char;
  }
  return quote !== '';
}

/**
 * Whether a shell command prints a credential: an environment dump, or a file reader given a
 * sensitive file by name, glob, input redirection or `git show <rev>:<path>`, through prefixes
 * such as `sudo`, `xargs` or `bash -c` and programs that run a command elsewhere, such as `ssh`,
 * `docker exec` or `kubectl exec`. Lexical only, and it prefers over-matching a sensitive
 * name to missing it.
 */
export function isCredentialDumpCommand(command: string): boolean {
  // A command that could not be read is stored as this mark, also as one of several, and may have
  // printed anything.
  if (command.split(' && ').includes(SUPPRESSED)) return true;
  try {
    return withinSteps(command.length, () => printsCredentials(command));
  } catch {
    // Nested so deep that reading it throws, or made to take too long.
    return true;
  }
}

/** `set(name, n) {` in a script is a call. A shell takes it for a mistake, and prints nothing for it. */
const IS_CALLED = /\b(?:set|export|declare|typeset)(?=\()/g;

function printsCredentials(given: string): boolean {
  const command = given.replace(IS_CALLED, 'called');
  const reading: Reading = { inner: [], isAsked: false, isStrict: false };
  if (dumpsAtAll(command, reading) || teesSensitive(command) === 'alone') return true;
  return reading.isAsked && dumpsAtAll(command, { inner: [], isAsked: false, isStrict: true });
}

function dumpsAtAll(command: string, reading: Reading): boolean {
  if (dumps(command, reading, 0)) return true;
  // A quote in a text that is only written, or in a comment, would hide all that comes after it. So
  // each line is read alone as well. One that leaves a quote open may end a text that began before
  // it, so what stands behind its first quote is read too; in `rg "env"` that is only a word.
  if (!/['"]/.test(command)) return false;
  return inFolder(undefined, () =>
    command.split(/[\n\r]+/).some((line) => {
      if (dumps(line, reading, 0)) return true;
      if (leavesQuoteOpen(line) && dumps(line.slice(line.search(/['"]/) + 1), reading, 0))
        return true;
      goAfter(line);
      return false;
    }),
  );
}

// What an agent is refused to read, each as a rule of Claude Code's: `Read(**/.ssh/*)`.
export const refusedReads = (): string[] =>
  SENSITIVE_GLOBS.map(({ segments }) => `Read(**/${segments.join('/')})`);

/** As a disk that does not tell cases apart compares names, where `ſ` is an `s` as well. */
const folded = (text: string) => text.normalize('NFC').toUpperCase().toLowerCase();

let refused: RegExp | undefined;

/**
 * Whether one of {@link refusedReads} closes this path to the agent. A rule holds for folders too,
 * so `src/credentials/index.ts` is closed. The rules begin at the folder in which the agent was
 * started, so the path is given from there: what that folder itself is called closes nothing.
 */
export function isRefusedRead(path: string): boolean {
  if (path.length > MAX_PATH_CHARS) return true;
  refused ??= new RegExp(
    `(?:^|/)(?:${SENSITIVE_GLOBS.map(({ segments }) =>
      folded(segments.join('/'))
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replaceAll('*', '[^/]*'),
    ).join('|')})(?:/|$)`,
  );
  return refused.test(folded(path));
}
