/**
 * Content redaction for snapshot files: a secret with an innocent file name, or hard-coded in
 * source, is replaced before any byte can reach the model.
 *
 * Each match becomes `[redacted: <kind>]`. A private key block is redacted line by line from its
 * BEGIN line to its END line (or the end of the file). Line breaks are never touched, so every line
 * number in the snapshot is the line number in the repository.
 *
 * Line rule, shared by the snapshot, the checker and the overlay: lines end at `\n`; a `\r` right
 * before it belongs to the break. Files with a lone `\r` are dropped from snapshots, so editors and
 * the service always agree on numbering.
 */

export interface Redaction {
  line: number;
  kind: string;
}

/**
 * Unit 25 (auditor finding on 22f): every name pattern matches a whole run of key characters once,
 * from its first character to its last, and then asks whether the run holds a secret word. The old
 * patterns (`[...]*word[...]*`) restarted at every position of a run and rescanned it, so time grew
 * with the square of a long unbroken run: one 1 MB base64 line held the service for about half an
 * hour. A run is matched greedily and must end where the key characters end, so a failed match
 * backtracks only into positions that fail at once.
 */
const RUN = '[A-Za-z0-9_.-]';
const NAME_RUN = `(?<!${RUN})${RUN}+(?!${RUN})`;
const SECRET_WORDS =
  'password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth[_-]?(?:token|key|secret|pass)';
/** Key names whose assigned value is treated as a secret: the run holds a secret word (`_key`, `_pass` not followed by a letter or digit). */
const SECRET_NAME = `${NAME_RUN}(?<=(?:${SECRET_WORDS}|(?:_key|_pass)(?![A-Za-z0-9]))${RUN}*)`;
/** Characters an unquoted value may hold: no spaces, quotes, separators or brackets (code, not data). */
const UNQUOTED = '[^\\s"\'`,;#(){}\\[\\]<>]';

/** `keep` returns the text kept before and after the marker, from the match's capture groups. */
/**
 * In data files the secret word must end the key or be followed by a separator: `DB_PASSWORD`,
 * `client_secret`, `secret_key_base`, but not `js-tokens` or `passwordPolicy`.
 */
const DATA_SECRET_NAME = `${NAME_RUN}(?<=(?:${SECRET_WORDS}|_key|_pass)(?:[_.-]${RUN}*)?)`;

interface Rule {
  kind: string;
  pattern: RegExp;
  keep?: (groups: string[]) => [string, string];
  /** Capture group holding the value; the match is kept unless `accept` (default keyLike) passes. */
  valueGroup?: number;
  accept?: (value: string) => boolean;
  /** The match is kept when the text after it matches (checked once, instead of a lookahead the engine retries). */
  keepIfFollowedBy?: RegExp;
  /** A hand-written pass over the line instead of `pattern` (unit 25f): returns the text and how many it redacted. */
  scan?: (line: string) => { text: string; count: number };
}

const TOKEN_RUN = /[A-Za-z0-9_-]+/g;
const JWT_REST = /\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/y;
/**
 * JWTs, as the old rule found them (an `eyJ` at a word boundary, five or more token characters, then
 * `.eyJ`, five or more, a dot and the signature), in one pass over the runs of token characters: each
 * run is looked at once, and the token is cut from its first word-boundary `eyJ` inside the run, so
 * `session-eyJ...` keeps `session-` and a run of `eyJ-eyJ-...` costs its length, not its square.
 */
function redactJwts(line: string): { text: string; count: number } {
  if (!line.includes('eyJ')) return { text: line, count: 0 };
  let out = '';
  let from = 0;
  let count = 0;
  TOKEN_RUN.lastIndex = 0;
  for (let m = TOKEN_RUN.exec(line); m; m = TOKEN_RUN.exec(line)) {
    const run = m[0];
    const end = m.index + run.length;
    if (line[end] !== '.') continue;
    let at = -1;
    for (let i = run.indexOf('eyJ'); i >= 0; i = run.indexOf('eyJ', i + 1)) {
      if (i > 0 && /[A-Za-z0-9_]/.test(run[i - 1] as string)) continue;
      if (run.length - (i + 3) >= 5) at = i;
      break;
    }
    if (at < 0) continue;
    JWT_REST.lastIndex = end;
    const rest = JWT_REST.exec(line);
    if (!rest) continue;
    out += `${line.slice(from, m.index + at)}[redacted: jwt]`;
    from = end + rest[0].length;
    count++;
    TOKEN_RUN.lastIndex = from;
  }
  return count === 0 ? { text: line, count: 0 } : { text: out + line.slice(from), count };
}

/** In data files any value counts, except references (`$VAR`, `${{ secrets.X }}`, `$(cmd)`) and version ranges. */
function dataValue(value: string): boolean {
  return !/^\$/.test(value) && !/^[\^~<>=*]*\d+(?:\.[\dx*]+)*(?:\s*(?:\|\||-)\s*.*)?$/.test(value);
}

const RULES: Rule[] = [
  { kind: 'anthropic', pattern: /sk-ant-[A-Za-z0-9_-]{10,}/g },
  { kind: 'openai', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { kind: 'aws', pattern: /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g },
  { kind: 'github', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { kind: 'github', pattern: /\bgh[opusr]_[A-Za-z0-9]{20,}/g },
  { kind: 'gitlab', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'npm', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'huggingface', pattern: /\bhf_[A-Za-z0-9]{30,}/g },
  { kind: 'pypi', pattern: /\bpypi-[A-Za-z0-9_-]{50,}/g },
  { kind: 'google', pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: 'google', pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { kind: 'sendgrid', pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { kind: 'digitalocean', pattern: /\bdo[por]_v1_[a-f0-9]{64}/g },
  { kind: 'slack', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'stripe', pattern: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g },
  // Unit 25f (auditor-2 F1): the whole run of token characters is matched once (one start per run,
  // linear), and the token is found inside it where the old word-boundary rule would have started: at
  // the first eyJ after a non-word character (session-eyJ...) with five or more token characters after it.
  { kind: 'jwt', pattern: /(?!)/g, scan: redactJwts },
  { kind: 'azure', pattern: /(AccountKey=)[A-Za-z0-9+/=]{20,}/g, keep: (g) => [g[0] ?? '', ''] },
  {
    kind: 'webhook',
    pattern: /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9/_-]+/g,
    keep: (g) => [g[0] ?? '', ''],
  },
  {
    kind: 'webhook',
    pattern:
      /(https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/)[0-9]+\/[A-Za-z0-9_-]+/g,
    keep: (g) => [g[0] ?? '', ''],
  },
  {
    // The password runs to the last `@` before the host, so a password holding `@` goes whole.
    kind: 'url-credentials',
    // Unit 25f (auditor-2 F2): the scheme is bounded from the right, up to 32 characters right before
    // the colon and slashes, so credentials are found whatever precedes them; each start scans at most 32.
    pattern: /([a-z0-9+.-]{1,32}:\/\/)[^\s/:@'"`]+:[^\s/'"`]+@/gi,
    keep: (g) => [g[0] ?? '', '@'],
  },
  {
    // Authorization: 'Bearer <token>' or 'Basic <base64>'.
    kind: 'authorization',
    pattern: /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{16,})/g,
    keep: (g) => [`${g[0] ?? ''}${g[1] ?? ''}`, ''],
  },
  {
    // password = "...", "api_key": '...', SECRET_KEY = `...`: a quoted value, spaces allowed
    // (a passphrase is redacted whole).
    kind: 'assignment',
    pattern: new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*)(["'\`])([^"'\`\\n]{12,})\\2`, 'gi'),
    keep: (g) => [`${g[0] ?? ''}${g[1] ?? ''}`, g[1] ?? ''],
    valueGroup: 2,
  },
  {
    // password: value, API_TOKEN=value (YAML, INI, dotenv): an unquoted value to a delimiter, not
    // a call and not a dotted name (`process.env.X`).
    kind: 'assignment',
    pattern: new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*)(${UNQUOTED}{12,})(?!${UNQUOTED})`, 'gi'),
    keep: (g) => [g[0] ?? '', ''],
    valueGroup: 1,
    // Unit 25: every candidate in one unquoted run ends at the same place, so "not a call" is decided once.
    keepIfFollowedBy: /^\s*\(/,
  },
];

/**
 * Rules for data files (`.env` variants, YAML, INI, TOML, properties, JSON, conf): the value of a
 * secret-named key is redacted whatever its shape, from six characters, quoted (spaces allowed)
 * or unquoted to the first space or `#`.
 */
const DATA_RULES: Rule[] = [
  {
    kind: 'assignment',
    pattern: new RegExp(
      `((?<![A-Za-z0-9_.-])${DATA_SECRET_NAME}["']?\\s*[:=]\\s*)(["'\`])([^"'\`\\n]{6,})\\2`,
      'gi',
    ),
    keep: (g) => [`${g[0] ?? ''}${g[1] ?? ''}`, g[1] ?? ''],
    valueGroup: 2,
    accept: dataValue,
  },
  {
    kind: 'assignment',
    pattern: new RegExp(
      `((?<![A-Za-z0-9_.-])${DATA_SECRET_NAME}["']?\\s*[:=]\\s*)([^\\s"'\`#|>][^\\s"'\`#]{5,})`,
      'gi',
    ),
    keep: (g) => [g[0] ?? '', ''],
    valueGroup: 1,
    accept: dataValue,
  },
];

/** A YAML key whose value is a block scalar on the following, more indented lines. */
const BLOCK_SCALAR = new RegExp(
  `^(\\s*)${DATA_SECRET_NAME}\\s*:\\s*[|>][-+]?\\d*\\s*(?:#.*)?$`,
  'i',
);

/** Files whose content is configuration data rather than source code. */
export function isDataFile(path: string): boolean {
  const base = (path.split('/').at(-1) ?? '').toLowerCase();
  return (
    /\.(ya?ml|ini|toml|properties|json|conf|cfg)$/.test(base) ||
    /(^|\.)env$/.test(base) ||
    base.includes('.env.') ||
    base.startsWith('.env') ||
    base.startsWith('docker-compose')
  );
}

/**
 * A value that looks like a key in source code: letters and digits mixed, and neither a dotted
 * identifier (`process.env.API_KEY_V2`) nor a plain identifier with at most a short numeric
 * suffix (`createTokenizerV2`), which is code.
 */
function keyLike(value: string): boolean {
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false;
  if (/^[A-Za-z_$][A-Za-z_$]*\d{0,3}$/.test(value)) return false;
  return /[A-Za-z]/.test(value) && /[0-9]/.test(value);
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;

const TOKEN_RULES: readonly Rule[] = RULES.slice(0, -2);
const ASSIGN_RULES: readonly Rule[] = RULES.slice(-2);
const ASSIGN_DATA_RULES: readonly Rule[] = [...ASSIGN_RULES, ...DATA_RULES];

const FAST_TOKEN_RE =
  /sk-|AKIA|ASIA|github_pat_|gh[opusr]_|glpat-|npm_|hf_|pypi-|AIza|GOCSPX-|SG\.|do[por]_v1_|xox[abprs]-|[sr]k_(?:live|test)_|eyJ|AccountKey=|hooks\.slack\.com\/|discord(?:app)?\.com\/api\/webhooks\/|:\/\/|\b(?:Bearer|Basic)\b/;
const FAST_ASSIGN_WORD_RE =
  /password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth[_-]?(?:token|key|secret|pass)|_key|_pass/i;

const FAST_TOKEN_NO_URL_RE =
  /sk-|AKIA|ASIA|github_pat_|gh[opusr]_|glpat-|npm_|hf_|pypi-|AIza|GOCSPX-|SG\.|do[por]_v1_|xox[abprs]-|[sr]k_(?:live|test)_|eyJ|AccountKey=|hooks\.slack\.com\/|discord(?:app)?\.com\/api\/webhooks\/|\b(?:Bearer|Basic)\b/;

function lineMayHaveToken(line: string): boolean {
  if (line.includes('://') && line.includes('@')) return true;
  return FAST_TOKEN_NO_URL_RE.test(line);
}

function lineMayHaveSourceAssign(line: string): boolean {
  const eq = line.indexOf('=');
  const col = line.indexOf(':');
  const sep = eq >= 0 && col >= 0 ? Math.min(eq, col) : eq >= 0 ? eq : col;
  if (sep < 0 || line.length - sep < 13) return false;
  if (!/[0-9]/.test(line)) return false;
  return FAST_ASSIGN_WORD_RE.test(line);
}

function applySingleRule(out: string, rule: Rule, kinds: string[]): string {
  if (rule.scan) {
    const r = rule.scan(out);
    for (let n = 0; n < r.count; n++) kinds.push(rule.kind);
    return r.text;
  }
  return out.replace(rule.pattern, (whole: string, ...rest: unknown[]) => {
    const groups = rest.slice(0, -2).map((g) => (typeof g === 'string' ? g : ''));
    const offset = rest.at(-2) as number;
    const all = rest.at(-1) as string;
    if (rule.keepIfFollowedBy?.test(all.slice(offset + whole.length, offset + whole.length + 256)))
      return whole;
    if (rule.valueGroup !== undefined && !(rule.accept ?? keyLike)(groups[rule.valueGroup] ?? ''))
      return whole;
    kinds.push(rule.kind);
    const [before, after] = rule.keep ? rule.keep(groups) : ['', ''];
    return `${before}[redacted: ${rule.kind}]${after}`;
  });
}

function applyRuleSet(text: string, rules: readonly Rule[], kinds: string[]): string {
  let out = text;
  for (const rule of rules) {
    out = applySingleRule(out, rule, kinds);
  }
  return out;
}

const TOKEN_RULE_PRECHECKS: readonly ((s: string) => boolean)[] = [
  (s) => s.includes('sk-ant-'),
  (s) => s.includes('sk-'),
  (s) => s.includes('AKIA') || s.includes('ASIA'),
  (s) => s.includes('github_pat_'),
  (s) => s.includes('gh'),
  (s) => s.includes('glpat-'),
  (s) => s.includes('npm_'),
  (s) => s.includes('hf_'),
  (s) => s.includes('pypi-'),
  (s) => s.includes('AIza'),
  (s) => s.includes('GOCSPX-'),
  (s) => s.includes('SG.'),
  (s) => s.includes('_v1_'),
  (s) => s.includes('xox'),
  (s) => s.includes('k_live_') || s.includes('k_test_'),
  (s) => s.includes('eyJ'),
  (s) => s.includes('AccountKey='),
  (s) => s.includes('hooks.slack.com/'),
  (s) => s.includes('discord'),
  (s) => s.includes('://') && s.includes('@'),
  (s) => s.includes('Bearer') || s.includes('Basic'),
];

function applyTokenRulesFast(text: string, kinds: string[]): string {
  let out = text;
  for (let i = 0; i < TOKEN_RULES.length; i++) {
    const rule = TOKEN_RULES[i];
    if (!rule) continue;
    const check = TOKEN_RULE_PRECHECKS[i];
    if (check && !check(out)) continue;
    out = applySingleRule(out, rule, kinds);
  }
  return out;
}

function redactLine(
  line: string,
  data: boolean,
  checkToken: boolean,
  checkAssign: boolean,
): { text: string; kinds: string[] } {
  let text = line;
  const kinds: string[] = [];
  if (checkToken && lineMayHaveToken(line)) {
    text = applyTokenRulesFast(text, kinds);
  }
  if (checkAssign) {
    if (data) {
      if ((text.includes(':') || text.includes('=')) && FAST_ASSIGN_WORD_RE.test(text)) {
        text = applyRuleSet(text, ASSIGN_DATA_RULES, kinds);
      }
    } else if (lineMayHaveSourceAssign(text)) {
      text = applyRuleSet(text, ASSIGN_RULES, kinds);
    }
  }
  return { text, kinds };
}

export interface RedactOptions {
  /** The file is configuration data (`isDataFile`): stricter assignment rules apply. */
  data?: boolean;
}

const FAST_ANY_SOURCE_G =
  /sk-|AKIA|ASIA|github_pat_|gh[opusr]_|glpat-|npm_|hf_|pypi-|AIza|GOCSPX-|SG\.|do[por]_v1_|xox[abprs]-|[sr]k_(?:live|test)_|eyJ|AccountKey=|hooks\.slack\.com\/|discord(?:app)?\.com\/api\/webhooks\/|:\/\/|\b(?:Bearer|Basic)\b|password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth[_-]?(?:token|key|secret|pass)|_key|_pass/gi;

function countNewlines(s: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) {
    if (s.charCodeAt(i) === 10) n++;
  }
  return n;
}

function lineSpanHasAssignShape(input: string, start: number, end: number): boolean {
  let sep = -1;
  let hasDigit = false;
  for (let i = start; i < end; i++) {
    const c = input.charCodeAt(i);
    if (sep < 0 && (c === 61 || c === 58)) {
      sep = i;
    } else if (c >= 48 && c <= 57) {
      hasDigit = true;
    }
  }
  return sep >= 0 && end - sep >= 13 && hasDigit;
}

function isAssignOnlyMarker(matched: string): boolean {
  const c0 = matched.charCodeAt(0);
  // Token prefixes start with specific chars or include `-`/`_v1_`/`://`/`=`/`/`/`.`;
  // Secret assignment words are pure `[A-Za-z_-]` words of length >= 4 matching FAST_ASSIGN_WORD_RE.
  if (
    c0 === 58 /* : */ ||
    matched.includes('://') ||
    matched.includes('=') ||
    matched.includes('.') ||
    matched.includes('/')
  ) {
    return false;
  }
  return FAST_ASSIGN_WORD_RE.test(matched);
}

function redactSourceFast(
  input: string,
  fileHasToken: boolean,
  fileHasAssign: boolean,
): { text: string; redactions: Redaction[] } {
  const redactions: Redaction[] = [];
  let out = '';
  let copiedUpTo = 0;
  let lastLineStart = -1;
  let lastNoAssignLineStart = -1;
  let cachedLineStart = -1;
  let cachedLineEnd = -1;
  let countedPos = 0;
  let currentLineNo = 1;

  FAST_ANY_SOURCE_G.lastIndex = 0;
  for (let m = FAST_ANY_SOURCE_G.exec(input); m !== null; m = FAST_ANY_SOURCE_G.exec(input)) {
    const idx = m.index;
    let lineStart: number;
    let lineEnd: number;
    if (idx >= cachedLineStart && idx < cachedLineEnd) {
      lineStart = cachedLineStart;
      lineEnd = cachedLineEnd;
    } else {
      lineStart = input.lastIndexOf('\n', idx - 1) + 1;
      const nextNl = input.indexOf('\n', idx);
      lineEnd = nextNl === -1 ? input.length : nextNl;
      cachedLineStart = lineStart;
      cachedLineEnd = lineEnd;
    }
    if (lineStart === lastLineStart) {
      FAST_ANY_SOURCE_G.lastIndex = lineEnd < input.length ? lineEnd + 1 : input.length;
      continue;
    }
    const hasCr = lineEnd > lineStart && input.charCodeAt(lineEnd - 1) === 13;
    const rawLineEnd = hasCr ? lineEnd - 1 : lineEnd;

    // Strictly O(N) per-line skip for secret-word mentions without `=`/`:` + digit.
    if (isAssignOnlyMarker(m[0])) {
      if (lineStart === lastNoAssignLineStart) continue;
      if (!lineSpanHasAssignShape(input, lineStart, rawLineEnd)) {
        lastNoAssignLineStart = lineStart;
        continue;
      }
    }
    // Strictly O(1) skip for `://` when the line has no `@`.
    if (m[0] === '://') {
      const atIdx = input.indexOf('@', idx + 3);
      if (atIdx === -1 || atIdx >= rawLineEnd) continue;
    }
    lastLineStart = lineStart;
    FAST_ANY_SOURCE_G.lastIndex = lineEnd < input.length ? lineEnd + 1 : input.length;

    const line = input.slice(lineStart, rawLineEnd);
    const { text, kinds } = redactLine(line, false, fileHasToken, fileHasAssign);
    if (kinds.length === 0) continue;

    currentLineNo += countNewlines(input, countedPos, lineStart);
    countedPos = lineStart;
    out += input.slice(copiedUpTo, lineStart) + text + (hasCr ? '\r' : '');
    copiedUpTo = lineEnd;
    for (const kind of kinds) redactions.push({ line: currentLineNo, kind });
  }

  if (redactions.length === 0) return { text: input, redactions: [] };
  out += input.slice(copiedUpTo);
  const unique = redactions.filter(
    (r, i) => i === 0 || r.line !== redactions[i - 1]?.line || r.kind !== redactions[i - 1]?.kind,
  );
  return { text: out, redactions: unique };
}

export function redact(
  input: string,
  options: RedactOptions = {},
): { text: string; redactions: Redaction[] } {
  const data = options.data === true;
  const fileHasPem = input.includes('PRIVATE KEY');
  if (!data && !fileHasPem) {
    return redactSourceFast(input, true, true);
  }
  const fileHasToken = FAST_TOKEN_RE.test(input);
  const fileHasAssign = FAST_ASSIGN_WORD_RE.test(input);
  if (!fileHasPem && !fileHasToken && !fileHasAssign) {
    return { text: input, redactions: [] };
  }
  const parts = input.split('\n');
  const redactions: Redaction[] = [];
  let inKey = false;
  let blockIndent: number | null = null;
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i] as string;
    const cr = raw.endsWith('\r');
    const line = cr ? raw.slice(0, -1) : raw;
    let out = line;
    if (blockIndent !== null) {
      const indent = /^\s*/.exec(line)?.[0].length ?? 0;
      if (line.trim().length === 0 || indent > blockIndent) {
        if (line.trim().length > 0) {
          out = `${line.slice(0, indent)}[redacted: assignment]`;
          redactions.push({ line: i + 1, kind: 'assignment' });
        }
        parts[i] = cr ? `${out}\r` : out;
        continue;
      }
      blockIndent = null;
    }
    if (
      data &&
      fileHasAssign &&
      line.includes(':') &&
      FAST_ASSIGN_WORD_RE.test(line) &&
      BLOCK_SCALAR.test(line)
    ) {
      blockIndent = /^\s*/.exec(line)?.[0].length ?? 0;
      parts[i] = raw;
      continue;
    }
    if (inKey || (fileHasPem && line.includes('PRIVATE KEY') && PEM_BEGIN.test(line))) {
      out = line.length === 0 ? line : '[redacted: private-key]';
      redactions.push({ line: i + 1, kind: 'private-key' });
      inKey = !(line.includes('PRIVATE KEY') && PEM_END.test(line));
    } else {
      const { text, kinds } = redactLine(line, data, fileHasToken, fileHasAssign);
      out = text;
      for (const kind of kinds) redactions.push({ line: i + 1, kind });
    }
    parts[i] = cr ? `${out}\r` : out;
  }
  if (redactions.length === 0) return { text: input, redactions: [] };
  const unique = redactions.filter(
    (r, i) => i === 0 || r.line !== redactions[i - 1]?.line || r.kind !== redactions[i - 1]?.kind,
  );
  return { text: parts.join('\n'), redactions: unique };
}

/** The number of lines an editor shows: a final `\n` does not start a new line. */
export function lineCount(text: string): number {
  if (text.length === 0) return 0;
  let breaks = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) breaks++;
  }
  return text.charCodeAt(text.length - 1) === 10 ? breaks : breaks + 1;
}
