/**
 * Content redaction, the one set of rules for every text that comes out of a repository, its history
 * or an agent session: a secret with an innocent file name, or hard-coded in source, is replaced
 * before any byte can reach the model or the screen.
 *
 * Each match becomes `[redacted: <kind>]`. Line breaks are never touched, so every line number in
 * the snapshot is the line number in the repository.
 *
 * How a line is judged:
 * 1. Token shapes (`sk_live_...`, a JWT, a password in a URL) are hidden wherever they stand.
 * 2. A name that says what it holds (`dbPassword`, `API_TOKEN`) is followed to its value through a
 *    type, `:=`, `=>`, `??`, `||`, a call or the next line. The value is hidden by what it looks
 *    like and by what the name says: a password is hidden even when it is short, and `token_ttl` is
 *    shown when its value is plainly a duration. Unsure means hidden.
 * 3. A quoted run of random characters is hidden without any name.
 * 4. After a private key header only lines that can be key text are hidden (finding H2: a line of
 *    code that merely mentions the header used to blank the rest of the file).
 *
 * Every pass looks at each character a bounded number of times, so a long line costs its length.
 *
 * Line rule, shared by the snapshot, the checker and the overlay: lines end at `\n`; a `\r` right
 * before it belongs to the break. Files with a lone `\r` are dropped from snapshots, so editors and
 * the service always agree on numbering.
 */

import { holdsSecretNumbers, NUMBER_HINT, NumberReader } from './redact-numbers.ts';

export interface Redaction {
  line: number;
  kind: string;
  /** Set by `redactFile` when code was hidden with the secret. */
  code?: HiddenCode;
}

/**
 * How a file is read. `false`: source code. `true`: settings, where the value of a secret-named key
 * is hidden whatever its shape. `shell`: settings written as `NAME=value` words (scripts, Dockerfiles).
 * `text`: translations, where a sentence is shown; `labels`: the same in source code (`i18n/fr.ts`).
 * `names`: an environment file, of which only the variable names are shown. `table`: rows of data (CSV, SQL dumps), where personal columns are hidden.
 * `note`: what a person wrote about the code (a commit message, the title of an agent session).
 */
export type DataMode = boolean | 'shell' | 'text' | 'labels' | 'names' | 'table' | 'note';

export interface RedactOptions {
  /** What kind of file the text is from (`isDataFile`). */
  data?: DataMode;
}

/** `.env.example` and its siblings: committed on purpose, to say which variables there are. */
export function isEnvTemplate(base: string): boolean {
  return (
    base.startsWith('.') && /^\.env(?:\.[\w-]+)?\.(?:example|sample|template|dist)$/i.test(base)
  );
}

/** How `redact` should read this file: not source code when the result is anything but `false`. */
export function isDataFile(path: string): DataMode {
  const segments = path.toLowerCase().split('/');
  const base = segments.at(-1) ?? '';
  if (/(?:^|\.)env(?:\.[\w-]+)*$/.test(base) || base === '.dev.vars') {
    // `config/app.env.ts` and `env.yaml` hold settings in a language of their own; `env.ts` is source.
    if (/\.(?:ya?ml|json|toml|ini|conf|cfg|properties)$/.test(base)) return true;
    return /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|php|cs|mdx?|html)$/.test(base)
      ? base.includes('.env.')
      : 'names';
  }
  if (/\.(?:csv|tsv|sql)$/.test(base)) return 'table';
  if (
    /\.(?:ya?ml|json|properties|[cm]?[jt]sx?|php|rb|py)$/.test(base) &&
    segments.slice(0, -1).some((s) => LOCALE_FOLDERS.has(s))
  )
    return /\.(?:ya?ml|json|properties)$/.test(base) ? 'text' : 'labels';
  if (
    /\.(?:sh|bash|zsh|fish|dockerfile|containerfile)$/.test(base) ||
    /^(?:dockerfile|containerfile)(?:\.[\w.-]+)?$/.test(base)
  )
    return 'shell';
  return (
    /\.(ya?ml|ini|toml|properties|json|conf|cfg)$/.test(base) ||
    base.startsWith('docker-compose') ||
    /^[\w.-]*kubeconfig$/.test(base)
  );
}

const LOCALE_FOLDERS = new Set([
  'locale',
  'locales',
  'i18n',
  'l10n',
  'lang',
  'langs',
  'language',
  'languages',
  'translation',
  'translations',
  '_locales',
]);

// ---------------------------------------------------------------------------------------------
// Token shapes

interface TokenRule {
  kind: string;
  pattern: RegExp;
  /** Texts of which one must be in the line for the pattern to match at all (regular expression sources). The one list both the file scan and the line scan use. */
  hint: readonly string[];
  /** Returns the text kept before and after the marker, from the match's capture groups. */
  keep?: (groups: string[]) => [string, string];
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

const first = (g: string[]): [string, string] => [g[0] ?? '', ''];

const TOKEN_RULES: readonly TokenRule[] = [
  { kind: 'anthropic', hint: ['sk-ant-'], pattern: /sk-ant-[A-Za-z0-9_-]{10,}/g },
  { kind: 'openai', hint: ['sk-'], pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  {
    kind: 'aws',
    hint: ['A3T', 'A[KS]IA', 'ABIA', 'ACCA'],
    pattern: /\b(?:A3T[A-Z0-9]|A[KS]IA|ABIA|ACCA)[A-Z2-7]{16}\b/g,
  },
  {
    kind: 'aws',
    hint: ['X-Amz-S'],
    pattern: /(\bX-Amz-(?:Signature|Security-Token)=)[^&\s"'`<>]{16,}/g,
    keep: first,
  },
  { kind: 'github', hint: ['github_pat_'], pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { kind: 'github', hint: ['gh[opusr]_'], pattern: /\bgh[opusr]_[A-Za-z0-9]{20,}/g },
  {
    kind: 'gitlab',
    hint: ['gl(?:pat|rt|dt|ptt|ft|cbt|soat|agent)-'],
    pattern: /\bgl(?:pat|rt|dt|ptt|ft|cbt|soat|agent)-[A-Za-z0-9_-]{20,}/g,
  },
  { kind: 'npm', hint: ['npm_'], pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'huggingface', hint: ['hf_'], pattern: /\bhf_[A-Za-z0-9]{30,}/g },
  { kind: 'pypi', hint: ['pypi-'], pattern: /\bpypi-[A-Za-z0-9_-]{50,}/g },
  { kind: 'google', hint: ['AIza'], pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: 'google', hint: ['GOCSPX-'], pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { kind: 'google', hint: ['ya29\\.'], pattern: /\bya29\.[A-Za-z0-9_-]{20,}/g },
  { kind: 'sendgrid', hint: ['SG\\.'], pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { kind: 'digitalocean', hint: ['do[por]_v1_'], pattern: /\bdo[por]_v1_[a-f0-9]{64}/g },
  {
    kind: 'slack',
    hint: ['xox[a-z]-', 'xapp-'],
    pattern: /\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}/g,
  },
  {
    kind: 'stripe',
    hint: ['[sr]k_(?:live|test|prod)_'],
    pattern: /\b[sr]k_(?:live|test|prod)_[A-Za-z0-9]{10,}/g,
  },
  { kind: 'stripe', hint: ['whsec_'], pattern: /\bwhsec_[A-Za-z0-9+/=]{16,}/g },
  {
    kind: 'shopify',
    hint: ['shp(?:at|ca|pa|ss|ua)_'],
    pattern: /\bshp(?:at|ca|pa|ss|ua)_[A-Fa-f0-9]{32}/g,
  },
  { kind: 'vault', hint: ['hv[sbr]\\.'], pattern: /\bhv[sbr]\.[A-Za-z0-9_-]{20,}/g },
  { kind: 'telegram', hint: [':AA'], pattern: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}/g },
  // The account id is public; the 32 hex characters given with it are the password.
  {
    kind: 'twilio',
    hint: ['AC[0-9a-f]{32}'],
    pattern: /(\bAC[0-9a-f]{32}["'`]?\s{0,8}[,:]\s{0,8}["'`]?)[0-9a-f]{32}\b/g,
    keep: first,
  },
  { kind: 'docker', hint: ['dckr_[po]at_'], pattern: /\bdckr_[po]at_[A-Za-z0-9_-]{20,}/g },
  { kind: 'grafana', hint: ['glsa_', 'glc_'], pattern: /\bgl(?:sa|c)_[A-Za-z0-9_+/=-]{30,}/g },
  { kind: 'linear', hint: ['lin_api_'], pattern: /\blin_api_[A-Za-z0-9]{30,}/g },
  { kind: 'notion', hint: ['ntn_'], pattern: /\bntn_[A-Za-z0-9]{40,}/g },
  { kind: 'atlassian', hint: ['ATATT3'], pattern: /\bATATT3[A-Za-z0-9_=.-]{50,}/g },
  { kind: 'sentry', hint: ['sntry[su]_'], pattern: /\bsntry[su]_[A-Za-z0-9_+/=-]{30,}/g },
  {
    kind: 'supabase',
    hint: ['sbp_', 'sb_secret_'],
    pattern: /\b(?:sbp_[a-f0-9]{40}|sb_secret_[A-Za-z0-9_-]{20,})/g,
  },
  { kind: 'square', hint: ['sq0(?:csp|atp)-'], pattern: /\bsq0(?:csp|atp)-[A-Za-z0-9_-]{20,}/g },
  { kind: 'mailgun', hint: ['key-[0-9a-f]{32}'], pattern: /\bkey-[0-9a-f]{32}\b/g },
  { kind: 'databricks', hint: ['dapi[0-9a-f]{32}'], pattern: /\bdapi[0-9a-f]{32}\b/g },
  { kind: 'groq', hint: ['gsk_'], pattern: /\bgsk_[A-Za-z0-9]{40,}/g },
  { kind: 'age', hint: ['AGE-SECRET-KEY-'], pattern: /\bAGE-SECRET-KEY-1[A-Z0-9]{50,}/g },
  // A private key in base64, as Kubernetes secrets and CI settings hold it (certificates and public keys are not secret).
  {
    kind: 'private-key',
    hint: ['LS0tLS1CRUdJTi'],
    pattern: /LS0tLS1CRUdJTi(?!BDRVJUSUZJQ0FUR|BQVUJMSUMg)[A-Za-z0-9+/]{20,}={0,2}/g,
  },
  {
    kind: 'password-hash',
    hint: ['\\$2[abxy]?\\$\\d'],
    pattern: /\$2[abxy]?\$\d\d\$[./A-Za-z0-9]{40,}/g,
  },
  {
    kind: 'password-hash',
    hint: ['\\$(?:[156y]|apr1|scrypt|argon2(?:id|i|d))\\$'],
    pattern: /\$(?:[156y]|apr1|scrypt|argon2(?:id|i|d))\$[./A-Za-z0-9+=,$-]{20,}/g,
  },
  {
    kind: 'password-hash',
    hint: ['pbkdf2_sha'],
    pattern: /\bpbkdf2_sha\d{1,3}\$\d+\$[^\s"'`$]+\$[A-Za-z0-9+/=]{20,}/g,
  },
  { kind: 'salidium', hint: ['sal[cv]_'], pattern: /\bsal[cv]_[A-Za-z0-9_-]{16,}/g },
  // Unit 25f (auditor-2 F1): the whole run of token characters is matched once (one start per run,
  // linear), and the token is found inside it where the old word-boundary rule would have started: at
  // the first eyJ after a non-word character (session-eyJ...) with five or more token characters after it.
  { kind: 'jwt', hint: ['eyJ'], pattern: /(?!)/g, scan: redactJwts },
  {
    kind: 'azure',
    hint: ['AccountKey='],
    pattern: /(AccountKey=)[A-Za-z0-9+/=]{20,}/g,
    keep: first,
  },
  {
    kind: 'azure',
    hint: ['[?&;]sig='],
    pattern: /([?&;]sig=)[A-Za-z0-9%+/=_-]{20,}/g,
    keep: first,
  },
  {
    kind: 'webhook',
    hint: ['hooks\\.slack\\.com\\/'],
    pattern: /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9/_-]+/g,
    keep: first,
  },
  {
    kind: 'webhook',
    hint: ['discord(?:app)?\\.com\\/api\\/webhooks\\/'],
    pattern:
      /(https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/)[0-9]+\/[A-Za-z0-9_-]+/g,
    keep: first,
  },
  {
    // The password runs to the last `@` before the host, so a password holding `@` goes whole. The
    // user name may be empty (`redis://:password@host`).
    kind: 'url-credentials',
    hint: [':\\/\\/'],
    // Unit 25f (auditor-2 F2): the scheme is bounded from the right, up to 32 characters right before
    // the colon and slashes, so credentials are found whatever precedes them; each start scans at most 32.
    // A password that is only filled in (`${user}:${password}@`) is code, not a value. A long name before it is a token.
    pattern:
      /([a-z0-9+.-]{1,32}:\/\/)(?!(?:\$\{[\w$.()[\]?!]{1,100}\}|[\w.-]){0,19}:\$\{[\w$.()[\]?!]{1,100}\}@[^\s/'"`@]{0,200}(?:[\s/'"`]|$))[^\s/:@'"`]*:[^\s/'"`]+@/gi,
    keep: (g) => [g[0] ?? '', '@'],
  },
  {
    // `https://TOKEN@host`: a long name of letters and digits is no user.
    kind: 'url-credentials',
    hint: ['https?:\\/\\/[\\w-]{20,200}@'],
    pattern: /(https?:\/\/)(?=[\w-]{0,199}\d)(?=[\w-]{0,199}[A-Za-z])[\w-]{20,200}@/g,
    keep: (g) => [g[0] ?? '', '@'],
  },
  {
    // `root:password@tcp(host:3306)/db` in Go, `jdbc:oracle:thin:scott/password@//host`
    kind: 'url-credentials',
    hint: ['@(?:tcp|unix)\\(', 'jdbc:oracle:'],
    pattern:
      /((?<![\w.-])[\w.-]{1,100}:(?=[^\s@"'`]{1,200}@(?:tcp|unix)\()|jdbc:oracle:[a-z\d]{2,8}:[\w$]{1,60}\/)(?![%$]?\{|%[a-z]@)[^\s@"'`]{1,200}@/g,
    keep: (g) => [g[0] ?? '', '@'],
  },
  {
    // Authorization: 'Bearer <token>' or 'Basic <base64>'.
    kind: 'authorization',
    hint: ['\\b(?:Bearer|Basic)\\b'],
    pattern: /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{16,})/g,
    keep: (g) => [`${g[0] ?? ''}${g[1] ?? ''}`, ''],
  },
];
const TOKEN_HINTS: readonly RegExp[] = TOKEN_RULES.map((r) => new RegExp(r.hint.join('|')));

/** One pattern for many texts. Those that begin with the same letter share it, which halves the time of a scan. */
function anyOf(texts: readonly string[]): string {
  const byLetter = new Map<string, string[]>();
  const rest: string[] = [];
  for (const t of texts) {
    if (!/^[A-Za-z]/.test(t)) rest.push(t);
    else byLetter.set(t[0] as string, [...(byLetter.get(t[0] as string) ?? []), t.slice(1)]);
  }
  return [...[...byLetter].map(([letter, ends]) => `${letter}(?:${ends.join('|')})`), ...rest].join(
    '|',
  );
}
const ANY_TOKEN = anyOf(TOKEN_RULES.flatMap((r) => r.hint));
const ANY_TOKEN_HINT = new RegExp(ANY_TOKEN);

function redactTokens(line: string, kinds: string[]): string {
  if (!ANY_TOKEN_HINT.test(line)) return line;
  let out = line;
  for (let i = 0; i < TOKEN_RULES.length; i++) {
    const rule = TOKEN_RULES[i] as TokenRule;
    if (!(TOKEN_HINTS[i] as RegExp).test(out)) continue;
    if (rule.kind === 'url-credentials' && !out.includes('@')) continue;
    if (rule.scan) {
      const r = rule.scan(out);
      for (let n = 0; n < r.count; n++) kinds.push(rule.kind);
      out = r.text;
      continue;
    }
    out = out.replace(rule.pattern, (whole: string, ...rest: unknown[]) => {
      if (whole.includes('[redacted: ')) return whole;
      kinds.push(rule.kind);
      const [before, after] = rule.keep
        ? rule.keep(rest.slice(0, -2).map((g) => (typeof g === 'string' ? g : '')))
        : ['', ''];
      return `${before}[redacted: ${rule.kind}]${after}`;
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Names

/**
 * What a name says about its value. `password` and `secret`: hidden even when short or a plain word.
 * `token`: hidden when it looks like a key. `key`: any other key, most of which are database or cache
 * keys. `loose`: a longer word that only contains one of these (`tokenizer`, `maxTokens`).
 */
interface Name {
  cls: 'password' | 'secret' | 'token' | 'key' | 'loose';
  /** The name goes on to say the value is about the secret, not the secret itself (`token_ttl`, `PASSWORD_FIELD`, `cache_key`). */
  about: boolean;
  /** `pass` is as often a test result as a password, so its value must look like one. */
  weak: boolean;
  /** The names the rules knew before a value was judged by its looks; what they hid stays hidden. */
  known: boolean;
  /** A verb stands before the secret (`getPassword`, `verify_token`, `existing_password`). Settings hold the secret itself there; code often holds a text. */
  verb?: 'gives' | 'asks';
  /** Signs or encrypts (`jwtSecret`), so even a sentence is the secret. */
  signs?: boolean;
  /** Several secrets under one name (`PASSWORDS = { ann: '...' }`). */
  many?: boolean;
  /** What the value is about, when that word can also say whose password it is (`password_service`). */
  unsure?: boolean;
  /** `secretKey: ORDERS_DB_PASSWORD` in Kubernetes: the name of an entry. */
  entry?: boolean;
}

const KNOWN_NAME =
  /password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth[_-]?(?:token|key|secret|pass)|(?:_key|_pass)(?![A-Za-z0-9])/i;
const NAME_HINT = /passw|passphrase|passcode|pwd|pass(?![a-z])|secret|token|credential|key/i;

/** Last words that say the value describes the secret. The value must still look harmless to be shown. */
const ABOUT_LAST = new Set(
  (
    'name names header headers field fields url urls uri endpoint host hostname port path paths file files filename dir directory folder policy policies ttl expiry expires expire expiration ' +
    'exp lifetime duration age minutes seconds hours days ms timeout interval rotation refresh length len size min max minimum maximum limit limits count counts total budget usage used type types ' +
    'kind format prefix suffix pattern regex regexp label labels title placeholder hint message messages msg error errors text description desc help required enabled disabled optional visible visibility ' +
    'strength rule rules schema validator validation provider store stores backend manager source ref reference issuer audience scope scopes algorithm alg encoding charset alphabet class cookie param params ' +
    'parameter column table selector service version status state mode method strategy location region action event page route screen view form button input icon color colour keyword punctuation stdin ' +
    'id ids position index offset reset changed updated created match matches mismatch link links query mutation sql template html css style styles component word section arn alias spec resource request response existing flag option choice arg argument keys'
  ).split(' '),
);
/** Keys of tables, caches and lists, not of locks. */
const ABOUT_KEY = new Set(
  (
    'partition primary foreign sort unique composite candidate natural surrogate cache storage routing dedupe dedup idempotency group grouping lookup index object row hash range ' +
    'i18n translation react query map config setting settings shortcut hot order join dict json registry theme item label field column message feature flag react list tag'
  ).split(' '),
);
const ABOUT_FIRST = new Set(
  'show hide is has needs require requires forgot invalid wrong missing toggle expired no max min num total verify check validate hash compare get fetch read load parse on handle existing'.split(
    ' ',
  ),
);
/** Those of them that hand out the secret itself: `getVaultPassword = () => '...'`. */
const GIVES_FIRST = new Set('get fetch read load existing'.split(' '));
/** Words of `ABOUT_LAST` that as often say whose password it is: `password_service: tulip`. */
const UNSURE_LAST = new Set(
  'service store stores backend manager source text reset changed existing match matches state section alias schema table resource request response version region location spec link route screen page event'.split(
    ' ',
  ),
);
/** What stands there when the value is about the secret after all. */
const ABOUT_VALUES = new Set(
  'vault keychain keyring bitwarden lastpass keepass onepassword doppler infisical ldap local remote database db file files env environment external internal memory redis postgres mysql sqlite aws gcp azure google cloud secrets secret manager kms ssm kubernetes k8s latest current previous default awscurrent awsprevious pending active main eu us east west north south central plain hashed encrypted'.split(
    ' ',
  ),
);

function splitWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
}

/** The words of a name in lower case: `dbPassword_2` gives `db`, `password`. */
function nameWords(name: string): string[] {
  return splitWords(name)
    .map((w) => (/^[a-z]+\d+$/.test(w) ? w.replace(/\d+$/, '') : w))
    .filter((w) => /[a-z]/.test(w));
}

const KEY_OWNERS = new Set(
  'private signing sign encryption encrypt decryption decrypt master hmac cipher aes secret shared license jwt webhook ssh tls ssl pgp symmetric'.split(
    ' ',
  ),
);
const SIGNING = new Set(
  'jwt jws jwe signing sign signature session encryption encrypt hmac cookie auth app'.split(' '),
);
/** The last word of a name that is the secret itself. */
const SECRET_LAST =
  /passwords?$|passwd$|passphrase$|passcode$|^pwd$|^pass$|secrets?$|tokens?$|^creds$|credentials?$|keys?$/;
const LONGEST_NAME = 200;

function classify(raw: string, code = false): Name | null {
  if (raw.length > LONGEST_NAME)
    return KNOWN_NAME.test(raw) ? { cls: 'loose', about: false, weak: false, known: true } : null;
  if (!NAME_HINT.test(raw)) return null;
  const known = KNOWN_NAME.test(raw);
  if (code) {
    // `AccessToken.method_config`: the last part says what is given.
    const dot = raw.lastIndexOf('.');
    if (
      dot > 0 &&
      !NAME_HINT.test(raw.slice(dot + 1)) &&
      !/^(?:value|text|data|raw|plain|plaintext|string|default|content|current|production|prod|staging|dev)$/i.test(
        raw.slice(dot + 1),
      )
    )
      return known ? { cls: 'loose', about: false, weak: false, known } : null;
  }
  const words = nameWords(raw);
  const last = words.at(-1) ?? '';
  let cls: Name['cls'] | null = null;
  let weak = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    const before = words[i - 1] ?? '';
    if (/passwords?$|passwd$|passphrase$|passcode$|^pwd$|^passwort$/.test(w)) cls = 'password';
    else if (w === 'pass') {
      if (cls === null) weak = !known;
      cls = 'password';
    } else if (cls === 'password') continue;
    else if (
      /(?:^|[a-z])secret$|^creds$|^secretkey$/.test(w) ||
      (w === 'key' && KEY_OWNERS.has(before)) ||
      (w === 'data' && (before === 'key' || before === 'certificate') && words.includes('client'))
    )
      cls = 'secret';
    else if (cls === 'secret') continue;
    else if (
      /token$|^(?:api|access|auth)key$|^credentials?$/.test(w) ||
      (w === 'key' && /^(?:api|access|auth)$/.test(before)) ||
      (w === 'pat' && before === 'github')
    )
      cls = 'token';
    else if (cls === null && w === 'key') {
      // A public key is meant to be handed out.
      if (before === 'public' || before === 'publishable' || before === 'pub') return null;
      cls = 'key';
    }
  }
  if (cls === null) return known ? { cls: 'loose', about: false, weak: false, known } : null;
  if (cls !== 'password') weak = false;
  // A whole sentence as a name (`Unexpected_token_did_you_mean_...`) is the name of a message.
  if (words.length > 6 && !NAME_HINT.test(words.slice(-2).join(' ')))
    return { cls: 'loose', about: false, weak: false, known };
  const ends = ABOUT_LAST.has(last) || (last.endsWith('s') && ABOUT_LAST.has(last.slice(0, -1)));
  const begins = ABOUT_FIRST.has(words[0] ?? '') && words.length > 1;
  const itself = SECRET_LAST.test(last);
  const about =
    ends || (begins && !itself) || (cls === 'key' && words.some((w) => ABOUT_KEY.has(w)));
  const name: Name = { cls, about, weak, known };
  if (begins && itself && !about)
    name.verb = GIVES_FIRST.has(words[0] as string) ? 'gives' : 'asks';
  if (cls === 'secret' && !about && words.some((w) => SIGNING.has(w))) name.signs = true;
  if (
    !about &&
    (cls === 'password' || cls === 'secret') &&
    /(?:password|passwd|passphrase|passcode|secret)s$/.test(last)
  )
    name.many = true;
  if (
    about &&
    (cls === 'password'
      ? UNSURE_LAST.has(last)
      : cls === 'secret' && (last === 'version' || last === 'text'))
  )
    name.unsure = true;
  if (/^secretKey$/.test(raw)) name.entry = true;
  return name;
}

// ---------------------------------------------------------------------------------------------
// Values

/** Words with a digit in them that are plain technical words. */
const TECH = new Set(
  'sha1 sha224 sha256 sha384 sha512 md5 base32 base64 base64url utf8 utf16 oauth2 s3 ec2 k8s k3s http2 h2 ed25519 x25519 p256 p384 es256 es384 es512 rs256 rs384 rs512 hs256 hs384 hs512 aes128 aes192 aes256 ipv4 ipv6 argon2 argon2i argon2id pbkdf2 x509 pkcs1 pkcs8 pkcs12 auth0 web3 i18n l10n e2e a11y b2b b2c curve25519 r2 d1 v8 h264 secp256k1 blake2b blake3 3des'.split(
    ' ',
  ),
);
/** Words without a vowel that are plain technical words. */
const ACRONYMS = new Set(
  'http https html css tls ssl ssh jwt csrf xsrf sql db ttl dns cdn gcp aws grpc rpc json xml md ns sms gpg pgp dsn smtp ftp tcp udp rsa hmac jwks jwk pwd ctx cfg str num src dst tmp env dev prd stg cms crm sdk npm pnpm gh mfa ldap mtls pkg lib svc srv cmd img btn msg pfx crt csr jks'.split(
    ' ',
  ),
);

/** One word a person would write, in lower case. */
function plainWord(w: string): boolean {
  if (/^v?\d{1,4}$/.test(w) || TECH.has(w)) return true;
  if (!/^[a-z]{1,24}$/.test(w)) return false;
  return w.length <= 2 || ACRONYMS.has(w) || (/[aeiouy]/.test(w) && !/[^aeiouy]{6}/.test(w));
}

/** A run of letters written the way names are: `tenant`, `API`, `orderCreated`, `TenantId`. */
function plainSegment(s: string): boolean {
  if (
    plainWord(s.toLowerCase()) &&
    (/^[a-z\d]+$/.test(s) || /^[A-Z\d]+$/.test(s) || /^[A-Z][a-z\d]+$/.test(s))
  )
    return true;
  if (!/^[A-Za-z]+$/.test(s) || s.length > 80) return false;
  const pieces = s
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .split(' ');
  return s.length / pieces.length >= 3 && pieces.every((p) => plainWord(p.toLowerCase()));
}

/** `secret = env.S ?? "tulip99"`: a name that is given a value, with a quoted text behind it. SQL has rules of its own. */
function quotedCode(content: string): boolean {
  // A longer one holds a whole file, as in a source map.
  if (content.length > LONG_LINE) return false;
  const at = content.search(/[\w$\])]\s{0,8}=\s{0,8}[\w$(]/);
  if (at < 0) return false;
  const line = content.slice(at);
  // In `PASS=$X ./deploy.sh "a"` the value ends at the space.
  if (/^.=(?:\$\{[^{}"'`]*\}|\$(?!\{)|[^\s"'`$])*(?<![;,])\s+(?![\s?+])/.test(line)) return false;
  return /["'`]/.test(line) && !/\b(?:select|update|where|set|alter|merge)\s/i.test(content);
}

/** Plain words and version numbers joined by separators: `tenant_id`, `aws-secrets-manager`, `user:profile:v3`. */
function plainWords(v: string): boolean {
  if (v.length > 200) return false;
  // `Winter-2024!` is no text: next to digits these marks are typed to make a password stronger.
  if (/[+!*?=~&]/.test(v) && /\d/.test(v)) return false;
  const parts = v.split(/[-_:./ ,|&+()?!"'=*~]+/).filter((p) => p !== '');
  return parts.some((p) => /[A-Za-z]{2}/.test(p)) && parts.every(plainSegment);
}

/** An identifier of plain words, with at most single digits inside (`beforeTurn1CarryTokens`): code, not data. */
function identifierOfWords(v: string): boolean {
  if (!/^[A-Za-z_$][\w$]*$/.test(v) || v.length > 80) return false;
  const words = splitWords(v.replace(/([a-z]{3,}|[a-z]{2,}V)\d(?=[A-Z_]|$)/g, '$1'));
  return (
    words.length >= 2 &&
    v.length / words.length >= 4.2 &&
    words.every((w) => plainWord(w) && !/^\d/.test(w))
  );
}

const VERSION = String.raw`[\^~<>=*v]{0,3}\d+(?:\.[\dx*]+){0,4}(?:-[a-z]+(?:\.\d+)?)?`;
const NUMBER_LIKE = new RegExp(
  `^${VERSION}(?:\\s{0,3}(?:\\|\\||-|,|\\s)\\s{0,3}${VERSION}){0,4}$`,
  'i',
);
const DURATION =
  /^\d+(?:\.\d+)?\s?(?:ms|s|m|h|d|w|y|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|weeks?|months?|years?)$/i;
const DATE = /^\d{4}-\d\d-\d\d(?:[T ][\d:.]+(?:Z|[+-]\d\d(?::?\d\d)?)?)?$/;
const SWITCH = /^(?:true|false|yes|no|on|off|null|nil|none|undefined|empty|inherit|~)$/i;
/** Every value of these is written in code all the time and is never a password anyone set. */
const CODE_WORDS = new Set(
  (
    'password passwd pwd pass passphrase secret token text string str hidden default required optional include omit same-origin bearer basic access refresh csrf jwt bcrypt scrypt argon2 plain plaintext hash hashed salt ' +
    'number boolean object username user email login signin signup current-password new-password one-time-code password-input invalid missing unknown error none null utf8 utf-8 hex base64 sha256 sha512 md5 varchar ' +
    'ascii latin1 binary utf-16le aes hmacsha256 hmacsha384 hmacsha512 confirmed nullable sometimes latest current'
  ).split(' '),
);
/** Words of a sentence that a list of words for passphrases does not hold. */
const SENTENCE_WORDS =
  /(?:^|[\s"'(])(?:is|are|was|be|must|should|can|cannot|can't|don't|the|a|an|your|you|my|our|to|at|not|and|or|for|of|in|on|too|has|have|with|please|this|that|these|every|after|before|when|if|than|by|from|per)(?=[\s"'.,;:!?)]|$)/i;

/** Text for a person: several words, one of them a small word, and no word that mixes letters and digits. */
function sentence(v: string, strict: boolean): boolean {
  if (!/\s/.test(v) || v.length > 1_000 || !SENTENCE_WORDS.test(v)) return false;
  if (
    v
      .split(/\s+/)
      .some((w) => mixesDigits(w) && !TECH.has(w.toLowerCase().replace(/^\W+|\W+$/g, '')))
  )
    return false;
  return (
    !strict ||
    (v.split(/\s+/).length > 5 && plainWords(v)) ||
    /^["'(]?\p{Lu}/u.test(v) ||
    /[.!?:]$/.test(v) ||
    /passw|secret|token|character|required|valid/i.test(v)
  );
}

function mixesDigits(v: string): boolean {
  return /[A-Za-z]/.test(v) && /\d/.test(v);
}

/** How often the kind of character (lower case, upper case, digit, other) changes along the text. */
function changes(v: string): number {
  let n = 0;
  let last = -1;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    const kind = c >= 97 && c <= 122 ? 0 : c >= 65 && c <= 90 ? 1 : c >= 48 && c <= 57 ? 2 : 3;
    if (kind !== last) n++;
    last = kind;
  }
  return n;
}

/**
 * Whether text looks drawn at random: upper case, lower case and digits change places far more often
 * than in any name made of words (about 0.6 changes a character in base64, under 0.45 in
 * `getEc2InstanceMetadataV2Token`).
 */
function random(v: string, least: number): boolean {
  if (v.length < least || v.length > 4_096 || !/^[A-Za-z0-9+/_=.~-]+$/.test(v)) return false;
  if (!/[a-z]/.test(v) || !/[A-Z]/.test(v)) return false;
  const rate = changes(v) / v.length;
  return (
    rate >= (/\d/.test(v) ? 0.44 : 0.42) &&
    (/\d/.test(v) || v.length >= 14) &&
    !plainWords(v) &&
    !partsAreWords(v) &&
    (rate >= 0.56 || !mostlyWords(v))
  );
}

/** An identifier with numbers between its words: `Convert_0_to_1_in_0_95003`. */
function partsAreWords(v: string): boolean {
  const parts = v.split(/[-_./]+/).filter((p) => p !== '');
  return (
    parts.length >= 4 &&
    parts.filter((p) => /^\d{1,6}$/.test(p) || plainSegment(p)).length >= parts.length * 0.75
  );
}

/** Written in words: `f2SetterIndexVictim`, `cw1-secret-path`. Chance puts less than half of a random text into runs like these. */
function mostlyWords(v: string): boolean {
  let inWords = 0;
  for (const m of v.matchAll(/[A-Z]?[a-z]{2,}/g)) if (m[0].length > 2) inWords += m[0].length;
  return inWords >= v.replace(/[-_./]/g, '').length * 0.6;
}

/** A long hexadecimal key, or lower case letters and digits drawn at random. */
function lowerKey(v: string): boolean {
  if (/^(?:0x)?[0-9a-f]{32,}$/i.test(v)) return mixesDigits(v);
  return (
    v.length >= 20 &&
    v.length <= 4_096 &&
    /^[a-z0-9]+$/.test(v) &&
    /\d/.test(v) &&
    changes(v) >= v.length * 0.3
  );
}

/** `us-west1` and `node20` are parts of paths; as a value of its own `hunter2` is a password. */
const pathPart = (s: string): boolean =>
  /^v\d{1,3}$|^\*{1,2}$/.test(s) ||
  plainWords(s) ||
  plainWords(s.replace(/([A-Za-z]{2,})\d{1,2}(?=$|[-_.])/g, '$1'));

/** A web address that carries no credentials: no user, no long random part in the path, plain parameters. */
function cleanUrl(v: string): boolean {
  const m =
    /^[a-z][a-z0-9+.-]{1,20}:\/\/([^\s/?#@]+)([^\s?#@]*)(?:\?([^\s#@]*))?(?:#[\w/-]*)?$/i.exec(v);
  if (!m) return false;
  if (
    !(m[2] as string)
      .split('/')
      .every((s) => s === '' || /^[:{$][\w}{]+$/.test(s) || pathPart(s) || /^\d{1,6}$/.test(s))
  )
    return false;
  return (m[3] ?? '').split('&').every((p) => {
    const eq = p.indexOf('=');
    const name = eq < 0 ? p : p.slice(0, eq);
    const value = eq < 0 ? '' : p.slice(eq + 1);
    return (
      value === '' || (classify(name) === null && (plainWords(value) || NUMBER_LIKE.test(value)))
    );
  });
}

function plainPath(v: string): boolean {
  return (
    /^(?:~|\.{1,2})?\/|^[\w.-]+\//.test(v) &&
    v.length <= 300 &&
    v
      .split('/')
      .every(
        (s) =>
          s === '' || s === '~' || s === '.' || s === '..' || pathPart(s) || /^\d{1,4}$/.test(s),
      )
  );
}

/** `PWD=/srv/app`, `password_file: ./secrets/db`. */
const rootedPath = (v: string): boolean => /^(?:~|\.{1,2})?\/\w/.test(v) && plainPath(v);

/** The value is plainly not a key: a number, a time, words, an address, a path or a sentence. */
function harmless(v: string): boolean {
  return (
    NUMBER_LIKE.test(v) ||
    DURATION.test(v) ||
    DATE.test(v) ||
    SWITCH.test(v) ||
    plainWords(v) ||
    cleanUrl(v) ||
    plainPath(v) ||
    sentence(v, false)
  );
}

const PLACEHOLDER =
  /^(?:your[-_ ][a-z_ -]+|[a-z_ -]+[-_ ]here|\[?(?:redacted|removed|masked|filtered)\]?|x{3,}|\*{3,}|\.{3,}|-{3,}|_{3,})$/i;
/** The first characters of a public key: it is made to be handed out. */
const PUBLIC_KEY =
  /^(?:(?:MFkwEwYHKoZIzj0|MHYwEAYHKoZIzj0|MI[IG][BCDfeg][\w/+]{1,3}(?:ANBgkqhkiG9w0BAQEF|jANBgkq)|MCowBQYDK2V|AAAA[BCDE])[\w+/=-]{20}|(?:sk-)?ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-)/;
/** A regular expression says what a text looks like. */
const PATTERN =
  /\[\^|\(\?[:=!<P]|\\{1,2}[dswbDSWB.-](?![a-z]{3})|\[[aA]-[zZfF]|\[0-9|\\u[\da-f]{4}-\\{1,2}u[\da-f]{4}(?!\w)|\{\d+,?\d*\}/;

/** The signs of a pattern: classes, repeats, groups, and what a backslash makes of the letter behind it. */
const PATTERN_PARTS =
  /\[(?:\\.|[^\]\\]){1,80}\]|\{\d+,?\d*\}|\(\?(?:[:=!]|<[=!]?|P?<\w{1,40}>)|\\{1,2}(?:u[\da-f]{4}|[^\d\s])|[\^$+*?()|]/g;
/** Whether the value is a pattern. In `tulip99\Dog47` the backslash is only one sign of a password. */
function isPattern(v: string): boolean {
  if (!PATTERN.test(v)) return false;
  const rest = v.replace(PATTERN_PARTS, '');
  return /[\^$+*?()[\]{}|]/.test(v) ? rest.length < 8 || !mixesDigits(rest) : rest.length < 4;
}

/**
 * How a value is written, which says what a mark at its start means. `code`: a text in source code or
 * in a sentence. `plain`: a setting without quotes, where YAML has tags, anchors and aliases.
 * `quoted`: a setting in quotes. `shell`: a word of a shell, where `$name` is always a variable.
 */
type Form = 'code' | 'plain' | 'quoted' | 'shell';

/** The name of a variable: `DB_PASSWORD`, `pgPass`, `password2`. `tr0ngTulip99` is a password. */
const variableName = (v: string): boolean =>
  /^[A-Z][A-Z0-9_]*$/.test(v) ||
  (v.length <= 80 &&
    /^[A-Za-z_]\w*$/.test(v) &&
    !/\d[\da-z]/.test(v) &&
    splitWords(v).every((w) => plainWord(w.replace(/\d$/, ''))));
/** In settings a mark and a word can be a password (`$ecret`), so the word has to say what it is the name of. */
const namesVariable = (v: string, form: Form): boolean =>
  form === 'shell' ||
  (variableName(v) && (form === 'code' || /^[A-Z]/.test(v) || NAME_HINT.test(v)));
/** The parts of a value that are filled in at run time: `${X}`, `${{ secrets.X }}`, `$(cmd)`, `$X`, `{{ x }}`, `{x}`, `%s`, `%(x)s`, `%X%`, `<token>`. */
const FILLED_IN =
  /[$#]?\{\{[^{}]*(?:\}\}|$)|[$#]?\{([^{}]*)(?:\}|$)|\$\([^()]*(?:\)|$)|(?<=^|[\s:/=,("'])\$(?!2[aby]\$)([A-Za-z_]\w*)(?:(?:->|[.:])[A-Za-z_]\w*)*(?:\[[^[\]]*\])?|\$\d(?![A-Za-z0-9])|%\(\w{1,60}\)[a-z]|%[A-Z_][A-Z0-9_]{1,60}%|%[sdvqx@](?![A-Za-z0-9])|<([^<>]*)>/g;
/** `${NAME:-value}`, and Spring's `${name:value}`. `${NAME:?text}` has no value, and `${env:NAME}` says where to look. */
const WITH_DEFAULT =
  /^(?!(?:env|ssm|self|opt|cf|s3|sys|sm|aws|vault|param|input|config|command|secrets?|secretsmanager|localEnv|containerEnv):)(?:[\w.-]{1,100}?(?::[-=]|:(?![?+]))|[A-Z][A-Z0-9_]{0,99}[-=])/;
/** What stands behind an open brace in a text and is no name or call that was cut off at a quote. */
const NO_EXPRESSION = /^[^\s{}]*[^\w\s.,:!'"()[\]{}-][^\s{}]*$/;
/** A longer value is judged as it stands. */
const MAX_FILLED = 4_096;
/** `$((PASS+1))`, also when it was cut off at a space or a bracket. */
const COUNTS =
  /^\$\(\(\s{0,4}(?:[A-Za-z_]+\d?|\d{1,6})?(?:\s{0,4}[-+*/%]\s{0,4}(?:[A-Za-z_]+\d?|\d{1,6})){0,8}\s{0,4}\)*$/;
/** YAML tags whose value names something: `!Ref X`, `!vault |`, `!secret wifi`. */
const TAG_OF_NAME =
  /^!(?:Ref|GetAtt|ImportValue|Join|FindInMap|Select|Split|If|Cidr|GetAZs|Transform|vault|secret|include\w*|env\w*|ENV|reference|config|lambda|input)(?=\s|$)/;

/**
 * Where a secret is kept, not the secret: an AWS name (`arn:aws:secretsmanager:...`), the alias of a
 * key, `vault:secret/data/orders#password`, `ssm:/prod/db/password`, `env:DB_PASSWORD`.
 */
const AWS_NAME =
  /^(?:arn:aws[a-z-]{0,12}:[a-z0-9-]{2,40}:[a-z0-9-]{0,30}:\d{0,12}:[\w+=,.@/:*#-]{1,400}|alias\/[a-z][a-z/_-]{0,200})$/;
/** `secretsmanager:` and `secret:` in such a name begin no setting. */
const IN_AWS_NAME = /\barn:aws[a-z-]{0,12}:(?:[^:\s"'`]{0,60}:){0,5}$/;
const STORE =
  /^(?:env|ssm|vault|sm|aws-?sm|gcp-?sm|azure-?kv|akv|kv|secrets?-?manager|keyring|file|op|doppler):(?::|\/\/)?([\w@/.#:-]{3,300})$/i;
function inStore(v: string): boolean {
  if (AWS_NAME.test(v)) return true;
  const at = STORE.exec(v)?.[1];
  if (at === undefined) return false;
  if (/^[A-Z][A-Z_]+$/.test(at) && at.includes('_')) return true;
  return (
    at.includes('/') &&
    at.split(/[/#.:@]+/).every((w) => w === '' || /^(?:[a-z]|v?\d{1,4})$/.test(w) || pathPart(w))
  );
}

/** The value without the parts filled in at run time, or null when nothing of its own is left. */
function ownText(value: string, form: Form): string | null {
  let v = value;
  if (v.startsWith('[redacted: ') || PLACEHOLDER.test(v) || PUBLIC_KEY.test(v) || inStore(v))
    return null;
  if (form === 'plain' && /^[*&!<]/.test(v)) {
    if (TAG_OF_NAME.test(v) || /^[*&][A-Za-z_-]+$/.test(v) || /^<[a-z][a-z -]*$/.test(v))
      return null;
    v = v.replace(/^(?:&[\w-]+|!{1,2}[A-Za-z][\w:/.-]*)\s+/, '');
  } else if (
    form === 'code' &&
    /^[!*&]{1,2}[A-Za-z_]\w*$/.test(v) &&
    variableName(v.replace(/^[!*&]+/, ''))
  )
    return null;
  // `@db.password@` is filled in by a build, `@password` by a database.
  if (
    v[0] === '@' &&
    (/^@{1,2}[A-Za-z_][\w.]*@{1,2}$/.test(v) ||
      (/^@\w+$/.test(v) && namesVariable(v.slice(1), form)))
  )
    return null;
  // `PASS=$((PASS+1))` counts.
  if (form !== 'quoted' && v.startsWith('$((') && COUNTS.test(v)) return null;
  if (v.length > MAX_FILLED || !/[{$%<]/.test(v)) return v;
  let own = v;
  let given = false;
  // A default can hold another one: `${A:-${B:-value}}`.
  for (let k = 0; k < 4; k++) {
    const before = own;
    own = own.replace(
      FILLED_IN,
      (
        part: string,
        inner: string | undefined,
        name: string | undefined,
        tag: string | undefined,
      ) => {
        if (inner !== undefined) {
          // `tulip{99&Dog;47`: a brace that nothing closes, before signs that no name has, is a sign of a password.
          if (part[0] === '{' && !part.endsWith('}') && NO_EXPRESSION.test(inner)) return part;
          const m = part[0] === '$' ? WITH_DEFAULT.exec(inner) : null;
          if (m && (form !== 'code' || m[0].includes(':'))) {
            given = true;
            return inner.slice(m[0].length);
          }
          return !mixesDigits(inner) ||
            inner
              .split(/\W+/)
              .every((w) => /^\d{0,2}$/.test(w) || variableName(w) || plainWord(w)) ||
            (part[0] !== '{' && form !== 'quoted')
            ? ''
            : part;
        }
        if (name !== undefined) return namesVariable(name, form) ? '' : part;
        return tag !== undefined && mixesDigits(tag) && !variableName(tag) ? part : '';
      },
    );
    if (own === before) break;
  }
  if (own.length === v.length && own === v) return v;
  if (given) return own.trim() === '' ? null : own;
  return own.replace(/[^\p{L}\p{N}]/gu, '').length < 4 ||
    (own.length < v.length / 2 && !/\d/.test(own))
    ? null
    : own;
}

/** Rules for a text somebody types, as frameworks write them: `required|string|min:12|confirmed`. */
const RULE = String.raw`(?:required(?:_\w+)?|nullable|sometimes|filled|present|prohibited|bail|trim|string|alpha(?:_\w+)?|numeric|integer|boolean|array|confirmed|password|current_password|valid_\w+|(?:min|max|size|between|digits|digits_between|same|different|matches|differs|in|not_in|exists|unique|regex|not_regex|min_length|max_length|exact_length|mimes|after|before)(?::[^|]*|\[[^\]|]*\]))`;
const RULE_LIST = new RegExp(
  `^${RULE}(?:\\|${RULE})+$|^(?:min|max|size|between|digits|min_length|max_length)(?::\\d{1,5}(?:,\\d{1,5})?|\\[\\d{1,5}\\])$`,
);

/** Letters and digits mixed, and not a dotted name or an identifier with a short number at its end (code). */
function keyLike(value: string): boolean {
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false;
  if (/^[A-Za-z_$][A-Za-z_$]*\d{0,3}$/.test(value)) return false;
  return mixesDigits(value);
}

const SAMPLE_WORDS = /super|\bmy|dev|test|top|very|change|prod/i;
/** A name for a secret, not the secret: `clientSecret`, `AWS_SECRET_KEY`, `proxy_config.secret_version`, `--password`, `Setting the Signing Key`. */
function namesSecret(v: string): boolean {
  if (/^--?[a-z][a-z-]+$/.test(v)) return true;
  // A list of the ways to hash: `django.contrib.auth.hashers.Argon2PasswordHasher`.
  if (/^(?:[a-z]{1,20}\.){2,6}[A-Z][A-Za-z\d]{0,20}PasswordHasher$/.test(v)) return true;
  if (SAMPLE_WORDS.test(v) || !NAME_HINT.test(v) || !/[-_.A-Z]/.test(v)) return false;
  if (/^[A-Z][a-z]+(?: [A-Za-z][a-z]+){2,}$/.test(v)) return true;
  const last = v.slice(v.lastIndexOf('.') + 1);
  return (
    identifierOfWords(last) &&
    (last.length < v.length ? plainWords(v.replace(/\*/g, '')) : /[a-z][A-Z]|^[A-Z_]+$/.test(v)) &&
    classify(last) !== null
  );
}

/** What a secret is looked up under: `db_password`, `oauth.client_secret`, `db/creds/readonly`. */
function namesEntry(v: string): boolean {
  if (mixesDigits(v) || SAMPLE_WORDS.test(v)) return false;
  return v.includes('/')
    ? plainPath(v)
    : /^[A-Za-z]+(?:[_.][A-Za-z]+)+$/.test(v) &&
        plainWords(v) &&
        classify(v.slice(v.lastIndexOf('.') + 1)) !== null;
}

/** A name of one version of something: `user:profile:v3`, `theme-mode-v1`. */
function versionedSlug(v: string): boolean {
  return (
    plainWords(v) &&
    (/(?:^|[-_:./])v\d{1,3}$/.test(v) ||
      v.includes(':') ||
      !v.split(/[-_:./ ]+/).some((p) => /^\d+$/.test(p)))
  );
}

type Place =
  /** The value given to the name, or a fallback for it. */
  | 'given'
  /** An argument of a call inside the value, most often the name of something to look up. */
  | 'argument'
  /** Compared with, not given to, the name. */
  | 'compared';

/** A text on a screen, in any language: no digits among its letters, and it has spaces or begins with a capital. */
const label = (v: string): boolean =>
  !mixesDigits(v) && (/\s/.test(v) || /^\p{Lu}/u.test(v) || !/^[\x20-\x7e]*$/.test(v));

/** Whether a quoted value in source code is hidden. `labels`: the file holds translations. */
function hideInCode(
  name: Name,
  value: string,
  place: Place,
  piece = false,
  labels = false,
): boolean {
  const v = ownText(value, 'code');
  if (v === null || v.length < 4 || cleanUrl(v) || isPattern(v) || RULE_LIST.test(v)) return false;
  if (random(v, 16) || lowerKey(v)) return true;
  if ((labels || (/\s/.test(v) && /[\u0080-\uffff]/.test(v))) && label(v)) return false;
  if (namesSecret(v)) return false;
  const strongLooks = v.length >= 12 && keyLike(v);
  if (place !== 'given' && /\s/.test(v)) return false;
  if (name.about)
    return (
      (name.known && strongLooks && !harmless(v) && (place === 'given' || !mostlyWords(v))) ||
      random(v, 12)
    );
  if (
    piece &&
    name.cls === 'token' &&
    place === 'given' &&
    v.length >= 6 &&
    !/\s/.test(v) &&
    mixesDigits(v) &&
    !harmless(v)
  )
    return true;
  if (name.cls === 'key')
    return name.known && place === 'given' && strongLooks && !versionedSlug(v);
  if (name.cls === 'loose') return place === 'given' && strongLooks;
  if (name.cls === 'token')
    return strongLooks && (place === 'given' || !(plainWords(v) || mostlyWords(v)));
  // A password or a secret.
  const low = v.toLowerCase();
  if (
    CODE_WORDS.has(low) ||
    SWITCH.test(v) ||
    (sentence(v, true) && !(name.signs && place === 'given') && !/\b(?:my|super)\b/i.test(v)) ||
    rootedPath(v) ||
    (/[:?]\s*$/.test(v) && !mixesDigits(v))
  )
    return false;
  // `checkPassword: 'Check it'` is a text; `getVaultPassword = () => 'tulip'` hands out the password.
  if (
    name.verb &&
    (/\s/.test(v) || name.verb === 'asks') &&
    !(v.length >= 6 && !/\s/.test(v) && mixesDigits(v) && !harmless(v))
  )
    return false;
  if (/^[A-Z][A-Z]*(?:_[A-Z]+)+$/.test(v) && /PASS|PWD|SECRET|TOKEN|KEY/.test(v)) return false;
  if (place !== 'given')
    return (
      v.length >= 6 &&
      !/\s/.test(v) &&
      mixesDigits(v) &&
      !TECH.has(low) &&
      !harmless(v) &&
      (!mostlyWords(v) || (place === 'compared' && !/[-_]/.test(v)))
    );
  if (name.weak)
    return (
      !/\s/.test(v) &&
      (mixesDigits(v) || /[^\w.,:/-]/.test(v) || (v.length >= 10 && !plainWords(v)))
    );
  return !/^[\s\W]*$/.test(v) || v.length >= 8;
}

/** Whether the value of a setting is hidden. `text` is a translation file. */
function hideInData(name: Name, value: string, form: Form, text: boolean): boolean {
  const v = ownText(value, form);
  if (v === null || cleanUrl(v) || RULE_LIST.test(v)) return false;
  if (name.about) {
    if (
      name.unsure &&
      !text &&
      plainWords(v) &&
      !SWITCH.test(v) &&
      !NUMBER_LIKE.test(v) &&
      !v.includes('/')
    )
      return (
        v.length >= 4 &&
        !v
          .toLowerCase()
          .split(/[-_:. ,]+/)
          .every(
            (w) => ABOUT_VALUES.has(w) || ACRONYMS.has(w) || TECH.has(w) || /^v?\d{1,4}$/.test(w),
          )
      );
    return v.length >= 6 && !harmless(v);
  }
  if (random(v, 16) || lowerKey(v)) return true;
  if (text && label(v)) return false;
  if (name.entry && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v) && plainWords(v)) return false;
  if (name.cls === 'password' || name.cls === 'secret') {
    // A sentence is shown only beside a name that is about one: many people sign with "This is my secret key".
    if (
      SWITCH.test(v) ||
      (/^\d+$/.test(v) && v.length < 5) ||
      (/\./.test(v) && NUMBER_LIKE.test(v)) ||
      rootedPath(v)
    )
      return false;
    if (name.weak) return v.length >= 6;
    return v.length >= 4;
  }
  // No key holds spaces, so a text with the marks or letters of a sentence is about one. `"Token": "This is my secret key"` signs with it.
  if (
    !(name.cls === 'token' && /\b(?:my|super|secret|key|phrase)\b/i.test(v)) &&
    /\S\s+\S/.test(v) &&
    !/\d/.test(v) &&
    /[\u0080-\uffff]|[.,;:!?'"`]|^[A-Z]/.test(v)
  )
    return false;
  if (name.cls === 'loose' || !name.known)
    return (
      v.length >= 12 &&
      keyLike(v) &&
      !(name.cls === 'key' && (harmless(v) || v.includes('='))) &&
      !(form !== 'quoted' && /^[\w$.!?]+(?:\?\?|\|\||&&)/.test(v))
    );
  return v.length >= 6 && !(NUMBER_LIKE.test(v) && !/\d\s+\d/.test(v)) && !SWITCH.test(v);
}

/** Whether an unquoted value in source code is hidden: most are identifiers and expressions, which are code. */
function hideUnquoted(
  name: Name,
  raw: string,
  v: string,
  after: string,
  spaced: boolean,
  inComment = false,
): boolean {
  if (/^\s*\(/.test(after) || ownText(v, 'code') === null || !mixesDigits(v)) return false;
  if (
    /^[\w$.!?]+(?:\?\?|\|\||&&|\?\.)/.test(v) ||
    identifierOfWords(v) ||
    v.includes('=>') ||
    v.includes('::')
  )
    return false;
  // `RegOpenKeyEx = win32api.RegOpenKeyEx`
  if (
    raw !== '' &&
    v.endsWith(`.${raw}`) &&
    !random(v.slice(0, -raw.length - 1), 12) &&
    !lowerKey(v.slice(0, -raw.length - 1))
  )
    return false;
  if (name.about && harmless(v)) return false;
  // `o.key=r.C0.ESC+r.C0.CR`: no part of it is long enough to be a key, none begins with a digit, and few hold one.
  if (
    v.includes('.') &&
    v.split('+').every((sum) => {
      const parts = sum.split('.');
      return (
        parts.length > 1 &&
        parts.filter((w) => /\d/.test(w)).length * 2 <= parts.length &&
        parts.every((w) => /^[A-Za-z_$][\w$]{0,2}$/.test(w) || (/^\D/.test(w) && plainSegment(w)))
      );
    })
  )
    return false;
  if (v.length >= 12 && (name.known || name.cls !== 'key') && keyLike(v)) return true;
  if (random(v, 16) || lowerKey(v)) return true;
  if (name.cls !== 'password' || name.about) return false;
  // `password: hunter2` at the end of a line or before a space, but not `password: password2,`.
  // `const pass = step1 && step2` goes on, but `PASSWORD=hunter2 && ./run` is a command.
  if (spaced && variableName(v) && /^\s*(?:[!=]==?|&&|\|\||\?)/.test(after)) return false;
  // In a comment (`// password=hunter2, user=me`) that is a sentence.
  return (
    v.length >= 6 &&
    (!/^\s*[,;)\].]/.test(after) || (inComment && /^[,;)]/.test(after) && looksPassword(v))) &&
    !/pass|pwd|hash|arg|param|0x/i.test(v) &&
    !TECH.has(v.toLowerCase()) &&
    !/^\d/.test(v) &&
    !/[.\]]/.test(v)
  );
}

/** `password: tulip` gives one away in a commit message; `password: allow 64 chars` starts a sentence. */
function hideInNote(name: Name, v: string, sentenceFollows: boolean): boolean {
  if (
    sentenceFollows ||
    name.cls === 'loose' ||
    name.cls === 'key' ||
    ownText(v, 'code') === null ||
    TECH.has(v.toLowerCase()) ||
    CODE_WORDS.has(v.toLowerCase())
  )
    return false;
  return hideInData(name, v.replace(/[.!?]+$/, ''), 'code', true);
}

// ---------------------------------------------------------------------------------------------
// From a name to its value

/** A name whose value is being read. `depth` is the bracket depth it stands at. */
interface Open {
  name: Name;
  depth: number;
  place: Place;
  /** Only the next quoted value belongs to the name. */
  once: boolean;
  /** The name is a call (`setPassword(...)`), so a comma does not end it. */
  call: boolean;
}

/** An open bracket: the call it belongs to, or `INDEX` for `config['...']`, and how many commas it has seen. */
interface Call {
  callee: string;
  index: number;
  /** Where in the list of open brackets the innermost named call stands that does more than convert its argument, or -1. */
  named: number;
}
const INDEX = '[]';

/** What the rest of a line leaves open for the next one. */
interface Carry {
  open: Open[];
  calls: Call[];
  depth: number;
  /** The value has to come (`apiKey =` at the end of a line), so the next line belongs to it whatever it starts with. */
  due: boolean;
  /** The next line may hold one piece of a value put together from several strings. */
  joins: boolean;
  /** The line begins a block (`if password:`). A comment on the next one is about the block. */
  block: boolean;
  /** A string that starts here and ends on a later line. */
  quote: string | null;
  lines: number;
}

/** `again`: the line reads differently once this is hidden, so it is read once more. */
type Cut = [start: number, end: number, kind: string, again?: boolean];
type Reading = 'code' | 'settings' | 'shell' | 'text' | 'note' | 'string';

const MAX_OPEN = 8;
/** How many lines a value may be spread over. */
const MAX_CARRY = 40;
/** How many strings a value may stand in: `sh -c "psql 'password=tulip'"` has two. */
const MAX_INSIDE = 3;
/** What is longer is no line that somebody wrote. */
const LONG_LINE = 2_000;
const MAX_PASSES = 4;
/** A longer line is read once: people do not write one, and each pass costs its whole length. */
const READ_AGAIN = 10_000;
/** A line that repeats secret names in one unbroken value (`token=token=...`) is judged this often, then hidden. */
const MAX_JUDGED = 32;

const isName = (c: number): boolean =>
  (c >= 97 && c <= 122) ||
  (c >= 65 && c <= 90) ||
  (c >= 48 && c <= 57) ||
  c === 95 ||
  c === 46 ||
  c === 45 ||
  c === 36;
const isQuote = (c: number): boolean => c === 34 || c === 39 || c === 96;

/** Every pattern below is anchored where it is tried and bounded in what it can scan. */
const TYPED =
  /[?!]?\s{0,4}:\s{0,4}(?:&'\w{1,20}\s)?[A-Za-z_&*][\w<>&|.[\]? *]{0,80}?=(?![=>~])\s*/y;
const TYPE_FIRST = /\s{1,4}(?:\*?string|String|str|\[\]byte|NSString\s?\*?)\s{0,4}=(?![=>])\s*/y;
const PROPERTY = /\s{0,4}\{[^{}"'`]{0,80}\}\s{0,4}=(?![=>])\s*/y;
const SIZED = /\s?\[\w{0,10}\]\s{0,4}=(?![=>])\s*/y;
const NOTE_BEHIND_NAME = /\s{0,4}\/\*(?:[^*]|\*(?!\/)){0,200}\*\/(?=\s{0,4}(?:=(?!=)|:))/y;
const OPERATOR =
  /\\?["'`]?(?:[\])]{0,2}\s{0,16}(?:\?\?=?|\?=(?!=)|\|\|=?|:=|=>|=(?![=~])|or\b(?=\s{1,4}["']))|\]?\s{0,16}:(?!:))\s*/y;
/** In settings nothing is compared: `password==x` gives the value `=x`. */
const EQUALS = /["']?\s{0,16}=/y;
const COMPARE = /\\?["'`]?[\])]{0,2}\s{0,4}(?:={2,3}|!={1,2}|\.(?:equals|eql|toBe|toEqual)\()\s*/y;
const BLOCK_RESULT = /\\?["'`]?\s{0,4}\)\s{0,4}\{\s{0,4}(?:return\s{1,4})?(?=["'`])/y;
/** `"name": "DB_PASSWORD", "value": "..."`, `key="DB_PASSWORD" value="..."`. */
const VALUE_NEXT = /\\?["'`]?\s{0,4},?\s{0,4}\\?["'`]?value\\?["'`]?\s{0,4}[:=]\s{0,4}/iy;
const VALUE_ELEMENT = /<\/(?:key|name)>\s{0,20}<(?:value|string)>([^<\n]*)/iy;
const ELEMENT = /[^<>]{0,200}>([^<\n]*)<\//y;
const SPACE_QUOTE = /\s{1,4}(?=["'`])/y;
const SPACE = /\s+/y;
/** `password is X`, `password to X`, `password X`. */
const PROSE =
  /\s{1,4}(?:(?:is|was|to|of|now|will be|set to|as|for \w{1,20} is|are|->)\s{1,4}){0,2}(["'`]?)([^\s"'`(){}[\]<>,;]{6,200})/y;
const BEHIND_BAR = /(?:\|[^\s;&"'`,(){}[\]\\|=:<>]{1,60}){1,4}(?=;|$)/y;
const HASHED = /([\w.]{1,40})\(\s{0,4}[bBnNeE]?(\\{0,3}["'`])/y;
const ESCAPED_QUOTE = /\s{1,8}(\\{1,3}["'])/y;
const HASH_CALL =
  /(?:^|\.)(?:md5|sha_?(?:1|2|224|256|384|512)|crypt|b?crypt\.hashpw|hash|hash_?(?:sync|pw|password)|password_hash|make_password|generate_password_hash)$/i;
/** Calls that only write their argument in another form, so it is still the value: `[]byte("...")`, `Buffer.from("...")`. */
const CONVERT_CALL =
  /(?:^|\.)(?:byte|bytes|bytearray|rune|from|of|String|string|str|Some|Ok|ref|useState|encode|decode|getBytes|GetBytes|toByteArray|toCharArray|CString|encodeToString|decodeString|DecodeString|EncodeToString|fromString|FromBase64String|ToBase64String|b64encode|b64decode|urlsafe_b64encode|encode64|decode64|strict_encode64|atob|btoa|hexlify|unhexlify|fromhex|base64_encode|base64_decode|hex2bin|utf8ToBytes|hexToBytes|stringToBytes|hmacShaKeyFor|SecretStr|SecretBytes|SecretString|NewSecret|SecureString)$/;
/** Calls that sign or check with a secret, which is their second argument: `jwt.sign(payload, '...')`. */
const SIGNS_WITH =
  /(?:^|\.)(?:(?:jwt|JWT|jsonwebtoken)\.(?:sign|verify|encode|decode)|createHmac)$/;
/** The same with their first: `Keys.hmacShaKeyFor(...)`, `cookieParser('...')`. */
const SIGNS_FIRST = /(?:^|\.)(?:hmacShaKeyFor|cookieParser|hmac\.new|SymmetricSecurityKey)$/;
const SIGNS = /jwt\.[a-z]|hmac|cookieParser|SymmetricSecurityKey/i;
/** Calls whose later argument is what to use when the first is not set. */
const FALLBACK_CALL =
  /(?:^|\.)(?:getenv|get|fetch|env|getOrDefault|getProperty|config|default|orElse|unwrap_or|or_else|withDefault)$/i;
/** Calls that give a value to the name in their first argument, or in the second (`buildConfigField("String", "API_KEY", "...")`). */
const GIVING_CALL =
  /(?:^|\.)(?:define|set\w*|put|add\w*|append|header|setdefault|field|property|with\w*|environment|env)$/i;
/** Calls that do something with a secret (look it up, check it, hide it): their argument is a name, a path or a text. */
const LOOKUP_CALL =
  /(?:^|\.)(?:get|read|load|fetch|find|lookup|resolve|has|is|delete|remove|verify|check|validate|parse|decode|encode|list|use|describe|access|require|need|expect|scrub|redact|hide|show|mask|clean|strip|hash|encrypt|decrypt|sign|make|create|build|generate|gen|new|render|log|print|warn|count|compare|match|test|assert|on|handle|invalid|missing|extract|sanitize|format|next|consume|skip|peek|emit|push|is_?valid|revoke|issue|refresh|open|store|save|clear|to|from)(?=[_A-Z]|$)[^.]*$/;
/** `secret.ts:12` names a file. */
const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|md|json|ya?ml|rb|java|kt|php|cs|swift|txt|html|css|sh|toml|sql|xml)$/i;
/** `**Password:** x`, `__Password__: x` in Markdown. */
const BOLD = /(?:\*\*|__)?\s{0,4}:\s{0,4}(?:\*\*|__)?\s*/y;
/** Keys inside a list of passwords whose value is none: `PASSWORDS = { minLength: 8, label: 'Login' }`. */
const NO_SECRET_KEY = new Set(
  'type label title message description documentation doc docs summary shape example hint placeholder help text error note comment user username login email mail host url uri path region name id role roles kind format policy min max length environment env target driver engine namespace project group owner rotation schedule'.split(
    ' ',
  ),
);
const noSecretKey = (key: string): boolean => {
  const last = nameWords(key).at(-1) ?? '';
  return NO_SECRET_KEY.has(last) || ABOUT_LAST.has(last);
};
/** A comment ends with its line, so nothing said in it is given a value on the next. */
const COMMENT = /^\s*(?:\/\/|\/?\*|#(?!define)|--)/;
const BLOCK_START =
  /^\s*(?:async\s+)?(?:if|elif|else|for|while|with|try|except|def|class|match|case|when|unless)\b/;
/** A line that holds nothing but a comment. It can stand between a name and its value. */
const ONLY_COMMENT = /^\s*(?:\/\/|\/?\*|#(?!define))(?!.*\*\/\s*\S)/;
const IN_COMMENT = /(?:^|[\s;{}])(?:\/\/|\/\*|\*\s|#\s)/;
/** Keys that hold the value itself: `password: { value: '...' }`. */
const HOLDS_VALUE = /^["']?(?:default_?)?(?:value|default|plain_?text|literal|raw|current)$/i;
/** Words of a sentence, not an expression. */
const WORDS = /[A-Za-z][a-z']* (?!(?:if|or|as|and|is|not|in)\b)[a-z']+ [a-z']+/y;
const CODE_START =
  /^(?:await|new|typeof|not|return|yield|lambda|async|await|function|def|raise|throw)\b/;
/** `getToken() { return "..." }` */
const CALL_RESULT = /\(\)\s{0,4}(?::\s?\w{1,30}\s?)?\{\s{0,4}return\s{1,4}(?=["'`])/y;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/**
 * Finds the values of secret names in one line. One pass, left to right: a name opens, everything
 * given to it is judged, and a comma, a semicolon or a closing bracket ends it. `cuts` gets the
 * ranges to hide, in order.
 */
const SIGNING_KEY = classify('jwt_secret') as Name;

function findValues(
  text: string,
  reading: Reading,
  carry: Carry | null,
  cuts: Cut[],
  base = 0,
  begin: { name: Name; at: number } | null = null,
  labels = false,
  inside = 0,
): Carry | null {
  const n = text.length;
  const strict = reading === 'settings' || reading === 'shell' || reading === 'text';
  let open: Open[] = carry ? carry.open.slice() : [];
  /** An object key inside the value has a value of its own (`{ message: '...' }`). */
  let masked = -1;
  /** That key says that its value is no secret, even in a list of secrets. */
  let harmlessKey = false;
  let depth = carry?.depth ?? 0;
  const calls: Call[] = carry ? carry.calls.map((c) => ({ ...c })) : [];
  let callee = '';
  /** Depth of an open `a ? b : c`, whose colon starts no key. */
  let question = -1;
  /** A quote with no partner further on is an apostrophe. */
  const lone = [false, false, false];
  let loneAt = -1;
  /** A `"""` that ends on a later line, and the names whose value begins there. Its text may hold quotes. */
  let long: { quote: string; start: number; open: Open[] } | null = null;
  /** The end of a pattern like `/["']/g`: a quote before it begins no string that ends behind it. */
  let patternEnd = -1;
  /** How many names were open where it began. */
  let patternOpen = 0;
  /** Up to where the quotes of each kind begin no string: only escaped ones stand there. */
  const passedTo = [-1, -1, -1];
  let i = 0;
  let comment = -2;
  let lastEnd = -1;
  let judged = 0;

  const cut = (from: number, to: number, kind = 'assignment', again = false): void => {
    // Of `${DB_PASSWORD:-value}` the name stays.
    const m =
      text.startsWith('${', from) && text[to - 1] === '}'
        ? WITH_DEFAULT.exec(text.slice(from + 2, Math.min(to, from + 120)))
        : null;
    cuts.push(
      m && kind === 'assignment'
        ? [base + from + 2 + m[0].length, base + to - 1, kind, again]
        : [base + from, base + to, kind, again],
    );
  };
  const push = (name: Name, place: Place, at: number, once = false, call = false): void => {
    if (open.length < MAX_OPEN) open.push({ name, depth: at, place, once, call });
  };
  /** Goes on after a match that passed over closing brackets. */
  const passed = (m: string, at: number): number => {
    for (const c of m) {
      if (c === ')' || c === ']') {
        depth--;
        calls.pop();
      }
    }
    return at + m.length;
  };
  const hides = (
    name: Name,
    value: string,
    place: Place,
    piece: boolean,
    quote: number,
  ): boolean =>
    strict && place !== 'compared'
      ? hideInData(
          name,
          value,
          reading === 'shell' && quote !== 39 ? 'shell' : 'quoted',
          reading === 'text',
        )
      : hideInCode(name, value, place, piece, labels);
  /** The depth the name itself stands at. */
  const outer = (o: Open): number => (o.call ? o.depth - 1 : o.depth);
  const isGiven = (o: Open, value: string): Place => {
    const at = calls.at(-1)?.named ?? -1;
    if (depth <= o.depth) return o.place;
    // The nearest call between the name and the value.
    const call = at >= calls.length - (depth - o.depth) ? calls[at] : undefined;
    // `createSecretKey(Buffer.from('...'))`: what is looked up is never turned into bytes.
    if (o.place !== 'given')
      return o.call &&
        o.place === 'argument' &&
        !call &&
        CONVERT_CALL.test(calls.at(-1)?.callee ?? '')
        ? 'given'
        : o.place;
    if (!call) return 'given';
    // `password: hashSync('...', 10)`: what is hashed is the password itself.
    if (
      call.index === 0 &&
      calls.at(-1) === call &&
      HASH_CALL.test(call.callee) &&
      !TECH.has(value.toLowerCase())
    )
      return 'given';
    if (
      FALLBACK_CALL.test(call.callee) &&
      (/default|orelse|or_else|unwrap_or/i.test(call.callee) ||
        (call.index > 0 && !namesEntry(value)))
    )
      return 'given';
    return 'argument';
  };

  const signing = !strict && SIGNS.test(text);
  /** Whether a text here is the secret something is signed with. */
  const signs = (): boolean => {
    for (let k = calls.length - 1; k >= 0 && k > calls.length - 4; k--) {
      const call = calls[k] as Call;
      if (SIGNS_WITH.test(call.callee)) return call.index === 1;
      if (SIGNS_FIRST.test(call.callee)) return call.index === 0;
      if (!CONVERT_CALL.test(call.callee)) return false;
    }
    return false;
  };

  /** The end of the value of a setting that starts at `at` without a quote. */
  const settingEnd = (at: number, spaced: boolean): number => {
    if (at < lastEnd) return lastEnd;
    const stop =
      reading === 'string'
        ? /[\s;&"'`,})\]\\|]/g
        : reading === 'shell'
          ? /[\s;&|"'`)]/g
          : depth > 0
            ? /[,}\]]/g
            : null;
    let e = n;
    if (stop) {
      stop.lastIndex = at;
      e = stop.exec(text)?.index ?? n;
    } else {
      if (comment === -2 || (comment >= 0 && comment < at)) comment = text.indexOf(' #', at);
      if (comment >= 0) e = comment;
      if (!spaced) {
        // `A=x B=y`: words of a command, each with its own value.
        const space = /\s/g;
        space.lastIndex = at;
        const m = space.exec(text);
        if (m && m.index < e && /^\s+(?:[\w.-]{1,80}=|-)/.test(text.slice(m.index, m.index + 100)))
          e = m.index;
      }
    }
    while (e > at && /[\s,;\\]/.test(text[e - 1] as string)) e--;
    lastEnd = e;
    judged = 0;
    return e;
  };

  let noteAt = -1;
  /** Whether a comment begins before `at`. The line is searched for one once. */
  const inComment = (at: number): boolean => {
    if (noteAt < 0) {
      const from = text.search(IN_COMMENT);
      noteAt = from < 0 ? n : from;
    }
    return noteAt < at;
  };

  /** What follows a name: returns where to go on, or -1 when nothing connects it to a value. */
  const connect = (
    name: Name,
    raw: string,
    start: number,
    nameEnd: number,
    quoted: boolean,
  ): number => {
    // `password /* the user's */ = '...'`
    const end =
      reading === 'code' && matchAt(NOTE_BEHIND_NAME, text, nameEnd)
        ? NOTE_BEHIND_NAME.lastIndex
        : nameEnd;
    // <password>value</password>
    if (
      !quoted &&
      (text[start - 1] === '<' ||
        (text[start - 1] === ':' &&
          /<[\w.-]{1,40}:$/.test(text.slice(Math.max(0, start - 42), start))))
    ) {
      const m = matchAt(ELEMENT, text, end);
      if (m) {
        const value = (m[1] as string).trim();
        const to = ELEMENT.lastIndex - 2;
        const from = to - (m[1] as string).length;
        if (
          value !== '' &&
          !/^\{/.test(value) &&
          hideInData(name, value, 'quoted', /\s/.test(value))
        )
          cut(from, to);
        return to;
      }
    }
    // The label of a switch, not `in this case password = '...'`.
    if (/(?:^|[;{}:,)/])\s{0,40}case\s["'`]?$/.test(text.slice(Math.max(0, start - 48), start)))
      return -1;
    if (text[end] === ':' && IN_AWS_NAME.test(text.slice(Math.max(0, start - 120), start)))
      return -1;
    if (quoted || strict) {
      const m = matchAt(VALUE_NEXT, text, end);
      if (m) return take(name, end + m[0].length, true);
    }
    if (text[start - 1] === '>') {
      const m = matchAt(VALUE_ELEMENT, text, end);
      if (m) {
        const value = m[1] as string;
        if (hideInData(name, value.trim(), 'quoted', /\s/.test(value.trim())))
          cut(VALUE_ELEMENT.lastIndex - value.length, VALUE_ELEMENT.lastIndex);
        return VALUE_ELEMENT.lastIndex;
      }
    }
    const fallback = text[start - 1] === '{' && text[start - 2] === '$';
    if (fallback) {
      // ${DB_PASSWORD:-value} and @Value("${jwt.secret:value}"). `${DB_PASSWORD:?text}` has no value: it stops when nothing is set.
      const m = /^:?[-=:?+]/.exec(text.slice(end, end + 2));
      const close = m ? text.slice(end, end + 500).indexOf('}') + end : -1;
      if (m && close > end) {
        const from = end + m[0].length;
        if (!/[?+]/.test(m[0]) && hideInData(name, text.slice(from, close), 'quoted', false))
          cut(from, close);
        return close;
      }
      return -1;
    }
    if (!quoted && text.charCodeAt(end) === 40) {
      const result = matchAt(CALL_RESULT, text, end);
      if (result) {
        push(name, 'given', depth, true);
        return end + result[0].length;
      }
      // `password.equals('...')` compares; the name has to be the call itself.
      const own = raw.slice(raw.lastIndexOf('.') + 1);
      push(
        name,
        classify(own) === null
          ? 'compared'
          : LOOKUP_CALL.test(raw) || name.verb
            ? 'argument'
            : 'given',
        depth + 1,
        false,
        true,
      );
      return -1;
    }
    // `a === 'secret' || b === '...'` and `hidden ? 'password' : '...'`: a text, not the key of a value.
    if (quoted) {
      const [ahead, behind] = [
        text.slice(end, end + 40),
        text.slice(Math.max(0, start - 12), start - 1),
      ];
      // `(type === 'text' || type === 'password') || tag === 'area'`
      if (/^[\])]{0,2}\s{0,16}(?:\|\||\?\?|or\b)/.test(ahead) && /[!=]==?\s{0,4}$/.test(behind))
        return -1;
      // `env "DB_PASSWORD" || "..."` has a fallback.
      if (/^\s{0,16}(?:\|\||\?\?|or\b)(?!=?\s{0,16}["'`])/.test(ahead)) return -1;
      // `Which one? "password": "..."` asks.
      if (question === depth && /^\s{0,16}:/.test(ahead) && /(?:\s\?\s{0,8}|\S\?)$/.test(behind))
        return -1;
    }
    let m = strict
      ? null
      : (matchAt(TYPED, text, end) ??
        matchAt(PROPERTY, text, end) ??
        matchAt(SIZED, text, end) ??
        (quoted ? null : matchAt(TYPE_FIRST, text, end)) ??
        matchAt(BLOCK_RESULT, text, end));
    if (m) return take(name, end + m[0].length, true, raw);
    if (
      reading !== 'string' &&
      !quoted &&
      /(?:\*\*|__)/.test(text.slice(Math.max(0, start - 2), end + 7))
    ) {
      m = matchAt(BOLD, text, end);
      if (m && m[0].includes(':')) {
        const after = end + m[0].length;
        const value = /^[^\s"'`<>|]{4,200}(?=\s*$)/.exec(text.slice(after, after + 260))?.[0];
        if (value !== undefined && hideInNote(name, value, false)) {
          cut(after, after + value.length);
          return after + value.length;
        }
        return take(name, after, true);
      }
    }
    m =
      matchAt(OPERATOR, text, end) ?? (reading === 'settings' ? matchAt(EQUALS, text, end) : null);
    if (m) {
      const after = passed(m[0], end);
      // `--password=x`, `?token=x`: a value given as text, whatever the file.
      if (
        reading === 'code' &&
        !quoted &&
        /=$/.test(m[0]) &&
        (/^--?\w/.test(raw) || /[?&;]/.test(text[start - 1] ?? ''))
      ) {
        let to = after;
        while (to < n && !/[\s"'`&;|)<>\]]/.test(text[to] as string)) to++;
        if (to > after) {
          const value = text.slice(after, to);
          if (
            /^--?\w/.test(raw) ||
            !isExpression(
              raw,
              value,
              text.slice(Math.max(0, start - 3), start),
              text.slice(to, to + 200),
            )
          ) {
            if (!saysWhat(value) && hideInString(name, value, false)) cut(after, to);
            return to;
          }
        }
      }
      return take(name, after, /\s$/.test(m[0]), raw);
    }
    m = matchAt(COMPARE, text, end);
    if (m) {
      const after = passed(m[0], end);
      push(name, 'compared', depth, true);
      return after;
    }
    if (quoted) {
      // define('DB_PASSWORD', '...'), headers.set("X-Api-Key", "...")
      const comma = /^\s{0,4},\s{0,8}/.exec(text.slice(end, end + 14));
      const call = calls.at(-1);
      const giving = call !== undefined && GIVING_CALL.test(call.callee);
      // The next argument is about something else when it has a name (`help="..."`).
      if (
        comma &&
        /^(?!value\b|default\b)\w{1,40}\s?[=:](?!=)/.test(
          text.slice(end + comma[0].length, end + comma[0].length + 44),
        )
      )
        return -1;
      if (
        comma &&
        call &&
        call.callee !== '' &&
        call.callee !== INDEX &&
        (call.index === 0 || (giving && call.index === 1))
      ) {
        // `vault.get('secret', 'db/creds/readonly')`: a shelf and the place on it.
        const next =
          /^["'`]([^"'`]{1,200})["'`]/.exec(
            text.slice(end + comma[0].length, end + comma[0].length + 202),
          )?.[1] ?? '';
        const shelf =
          !giving && /^(?:secrets?|kv|passwords?|credentials?)$/i.test(raw) && namesEntry(next);
        push(
          name,
          !shelf && (giving || FALLBACK_CALL.test(call.callee)) ? 'given' : 'argument',
          depth,
          true,
        );
        call.index++;
        return end + comma[0].length;
      }
      // `new Map([['password', '...']])`
      const pair =
        comma && call?.callee === '' && text[start - 2] === '['
          ? /^(["'`])([^"'`]{6,200})\1\s?\]/.exec(
              text.slice(end + comma[0].length, end + comma[0].length + 206),
            )
          : null;
      if (comma && call && pair && looksPassword(pair[2] as string)) {
        push(name, 'given', depth, true);
        call.index++;
        return end + comma[0].length;
      }
      return -1;
    }
    if (matchAt(SPACE_QUOTE, text, end) && name.cls !== 'loose') {
      // `CREATE ROLE x PASSWORD '...'` and `#define API_KEY "..."` give a value; other text only mentions one.
      push(name, raw === raw.toUpperCase() ? 'given' : 'compared', depth, true);
      return SPACE_QUOTE.lastIndex;
    }
    const escaped =
      reading === 'string' && raw === 'PASSWORD' ? matchAt(ESCAPED_QUOTE, text, end) : null;
    if (escaped) {
      // `'CREATE ROLE x PASSWORD \\'...\\''`
      const from = ESCAPED_QUOTE.lastIndex;
      const to = sqlTextEnd(text, from, escaped[1] as string);
      if (
        to > 0 &&
        hides(name, text.slice(from, to), 'given', false, 39) &&
        !SQL_JOINED.test(text.slice(from, to))
      )
        cut(from, to);
      return to > 0 ? to : from;
    }
    // --password value, ENV API_TOKEN value
    if (/^--?\w/.test(raw) || /^\s*ENV\s+$/.test(text.slice(Math.max(0, start - 12), start))) {
      const s = matchAt(SPACE, text, end);
      if (s && end + s[0].length < n) {
        const from = end + s[0].length;
        if (text.startsWith('[redacted: ', from)) return from;
        let to = from;
        while (to < n && !/[\s"'`;|&)]/.test(text[to] as string)) to++;
        const value = text.slice(from, to);
        if (matchAt(WORDS, text, from)) return -1;
        if (
          !/^[-<]/.test(value) &&
          !/^[A-Z][A-Z_]*$/.test(value) &&
          !/^(?:options?|flags?|arguments?|and|or|is|to)[.,:]?$/.test(value) &&
          hideInData(name, value, 'shell', false)
        )
          cut(from, to);
        return to;
      }
    }
    if (!strict || reading === 'text') {
      const p = matchAt(PROSE, text, end);
      if (p) {
        const value = (p[2] as string).replace(/[.:!?]+$/, '');
        const from = PROSE.lastIndex - (p[2] as string).length;
        const next = text[PROSE.lastIndex];
        if (
          next !== '(' &&
          !value.startsWith('[redacted') &&
          ((name.cls === 'password' && !name.about && !name.weak && looksPassword(value)) ||
            (name.cls !== 'loose' && random(value, 12)))
        ) {
          cut(from, from + value.length);
          return from + value.length;
        }
      }
      if (name.cls === 'password') {
        // `use X as the staging password`
        const words = text.slice(Math.max(0, start - 120), start).split(/\s+/);
        const as = words.lastIndexOf('as', words.length - 2);
        const value = (words[as - 1] ?? '').replace(/^["'`(]+|["'`),.;:]+$/g, '');
        if (
          as > 0 &&
          words.length - as <= 5 &&
          words.slice(as + 1, -1).every((w) => /^[("'`*_]{0,3}[\w./@'-]+[)"'`*_]{0,3}$/.test(w)) &&
          value.length >= 8 &&
          !value.startsWith('[redacted') &&
          looksPassword(value)
        ) {
          const from = text.lastIndexOf(value, start);
          if (from >= 0) cut(from, from + value.length);
        }
      }
    }
    return -1;
  };

  /** Reads the value at `at`; a quoted one is left to the main loop, which judges it. */
  const take = (name: Name, start: number, spaced: boolean, raw = ''): number => {
    let at = start;
    const quoted = reading === 'string' && /^\\["']/.test(text.slice(at, at + 2));
    if (quoted) at += 2;
    if (at >= n) {
      push(name, 'given', depth);
      return n;
    }
    const q = /^(?:[rRbBfFuUL@$]{0,2})(?=["'`])/.exec(text.slice(at, at + 3));
    if (q) {
      push(name, 'given', depth);
      return at + q[0].length;
    }
    if (text.startsWith('[redacted: ', at)) return at;
    // `  \"password\": \"tulip\",` in a text that began on an earlier line.
    if (reading !== 'string' && text[at] === '\\' && isQuote(text.charCodeAt(at + 1))) {
      if (text.startsWith('[redacted: ', at + 2)) return at + 2;
      const to = text.indexOf(text.slice(at, at + 2), at + 2);
      if (to > 0 && hides(name, text.slice(at + 2, to), 'given', false, 34)) {
        cut(at + 2, to);
        return to + 2;
      }
    }
    const hashed = reading === 'string' ? matchAt(HASHED, text, at) : null;
    if (
      hashed &&
      (HASH_CALL.test(hashed[1] as string) || /^(?:OLD_)?PASSWORD$/.test(hashed[1] as string))
    ) {
      // `"UPDATE users SET password = MD5('...')"`
      const from = HASHED.lastIndex;
      const to = sqlTextEnd(text, from, hashed[2] as string);
      if (
        to > 0 &&
        hides(name, text.slice(from, to), 'given', false, 39) &&
        !SQL_JOINED.test(text.slice(from, to))
      ) {
        cut(from, to);
        return to + (hashed[2] as string).length;
      }
      return at;
    }
    if (strict || reading === 'string') {
      const c = text[at] as string;
      if (c !== '{' && c !== '[' && c !== '(' && c !== '|' && c !== '>' && (c !== '#' || quoted)) {
        const to = settingEnd(at, spaced);
        const value = text.slice(at, to);
        // Behind a quote without a partner (`/'/g`, `it's`) code is read as the inside of a string.
        if (
          value !== '' &&
          (++judged > MAX_JUDGED ||
            (reading === 'string'
              ? hideInString(name, value, spaced) &&
                !isExpression('', value, '', text.slice(to, to + 200))
              : hideInData(
                  name,
                  value,
                  reading === 'shell' ? 'shell' : 'plain',
                  reading === 'text',
                )))
        ) {
          // The rest of `Password=Tulip|99;` goes with it.
          const end =
            reading === 'string' && matchAt(BEHIND_BAR, text, to) ? BEHIND_BAR.lastIndex : to;
          cut(at, end);
          return end;
        }
        if (value !== '') return at;
      } else if (strict && /[([{]/.test(c)) {
        // `(tulip)99` is no list and no block, but a value that begins with a bracket.
        const to = settingEnd(at, spaced);
        const value = text.slice(at, Math.min(to, at + 200));
        if (
          /^[^\s"'`:,=]{6,}$/.test(value) &&
          mixesDigits(value) &&
          !isPattern(value) &&
          to - at < 200 &&
          hideInData(name, value, 'plain', reading === 'text')
        ) {
          cut(at, to);
          return to;
        }
      }
    } else {
      let to = lastEnd;
      if (at >= lastEnd) {
        const stop = /[\s"'`,;#(){}[\]<>]/g;
        stop.lastIndex = at;
        to = stop.exec(text)?.index ?? n;
        lastEnd = to;
        judged = 0;
      }
      if (
        to > at &&
        !/^\s*\(/.test(text.slice(to, to + 32)) &&
        (++judged > MAX_JUDGED ||
          hideUnquoted(
            name,
            raw,
            text.slice(at, to),
            text.slice(to, to + 32),
            spaced,
            inComment(start),
          ))
      ) {
        cut(at, to);
        return to;
      }
      if (
        reading === 'note' &&
        to > at &&
        hideInNote(name, text.slice(at, to), spaced && /^\s+\S/.test(text.slice(to, to + 32)))
      ) {
        cut(at, to);
        return to;
      }
    }
    const words = matchAt(WORDS, text, at);
    if (words && !CODE_START.test(words[0])) return at;
    push(name, 'given', depth);
    return at;
  };

  if (begin) i = take(begin.name, begin.at, true);
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9) {
      i++;
      continue;
    }
    if (isName(c)) {
      let j = i + 1;
      while (j < n && isName(text.charCodeAt(j))) j++;
      let end = j;
      while (end > i + 1 && (text[end - 1] === '.' || (text[end - 1] === '-' && text[end] !== '>')))
        end--;
      const raw = text.slice(i, end);
      let next = -1;
      if (end - i >= 3 && NAME_HINT.test(raw) && (strict || !SOURCE_FILE.test(raw))) {
        const name = classify(raw.replace(/^[-$.]+/, ''), !strict);
        if (name) next = connect(name, raw, i, end, false);
      }
      if (
        next < 0 &&
        open.length > 0 &&
        masked < 0 &&
        depth > 0 &&
        question !== depth &&
        /^\s{0,4}(?::(?!:)|=(?![=>]))/.test(text.slice(end, end + 6)) &&
        open.some((o) => outer(o) < depth) &&
        !HOLDS_VALUE.test(raw)
      ) {
        masked = depth;
        harmlessKey = noSecretKey(raw);
      }
      if (text.charCodeAt(j) === 40) callee = raw;
      i = Math.max(next, end, next < 0 ? j : 0);
      continue;
    }
    if (
      c === 47 &&
      reading === 'code' &&
      i >= patternEnd &&
      PATTERN_NEXT.test(text.slice(Math.max(0, i - 16), i)) &&
      matchAt(PATTERN_LITERAL, text, i)
    ) {
      patternEnd = PATTERN_LITERAL.lastIndex;
      patternOpen = open.length;
    }
    if (isQuote(c)) {
      const which = c === 34 ? 0 : c === 39 ? 1 : 2;
      if (
        long === null &&
        open.length > 0 &&
        c !== 96 &&
        text.charCodeAt(i + 1) === c &&
        text.charCodeAt(i + 2) === c
      ) {
        const quote = text.slice(i, i + 3);
        if (text.indexOf(quote, i + 3) < 0) long = { quote, start: i + 3, open: open.slice() };
      }
      // The quote in `it's` and `&'a str` begins no string. Taken for one, it turns code and strings around.
      if (
        lone[which] ||
        i < (passedTo[which] as number) ||
        (c === 39 && (inShortForm(text, i) || isLifetime(text, i)))
      ) {
        i++;
        continue;
      }
      const j = closing(text, i);
      if (j < 0) {
        lone[which] = true;
        loneAt = i;
        i++;
        continue;
      }
      // Nor does the quote in `/'/g`, unless a name began in there: `--out=/data --password='a/b'` holds no pattern.
      if (i < patternEnd && j >= patternEnd && open.length <= patternOpen) {
        passedTo[which] = j;
        i++;
        continue;
      }
      const content = text.slice(i + 1, j);
      // `the users' list; password = '...`: the second quote begins a string, so the first has no partner.
      const unpaired = beginsString(text, i, j);
      const inIndex = calls.at(-1)?.callee === INDEX && /^\s?\]/.test(text.slice(j + 1, j + 3));
      // The key of an object inside the value (`{ type: 'string' }`) has a value of its own.
      if (
        !unpaired &&
        masked < 0 &&
        depth > 0 &&
        question !== depth &&
        /^\s{0,4}(?::(?!:)|=>)/.test(text.slice(j + 1, j + 8)) &&
        open.some((o) => outer(o) < depth) &&
        !HOLDS_VALUE.test(content)
      ) {
        masked = depth;
        harmlessKey = noSecretKey(content);
      }
      if (open.length > 0 && content !== '' && !inIndex) {
        // One piece of a value put together from several strings.
        const piece =
          carry?.joins === true ||
          /^\s{0,8}(?:[+.&\\]|<<)/.test(text.slice(j + 1, j + 12)) ||
          /(?:[+.&]|<<)\s{0,8}$/.test(text.slice(Math.max(0, i - 10), i)) ||
          (depth > 0 && calls.at(-1)?.callee === '' && /^\s*$/.test(text.slice(j + 1, j + 12)));
        const hide = open.some(
          (o) =>
            (masked < 0 || outer(o) >= masked || (o.name.many === true && !harmlessKey)) &&
            hides(o.name, content, isGiven(o, content), piece, c),
        );
        if (!unpaired) open = open.filter((o) => !o.once);
        if (hide) {
          cut(i + 1, j, 'assignment', unpaired);
          if (!unpaired) {
            i = j + 1;
            continue;
          }
        }
      }
      if (
        signing &&
        content !== '' &&
        signs() &&
        hideInCode(SIGNING_KEY, content, 'given', false, labels)
      ) {
        cut(i + 1, j);
        i = j + 1;
        continue;
      }
      let next = -1;
      if (content.length >= 3 && NAME_HINT.test(content)) {
        const name =
          content.length <= LONGEST_NAME && /^:?[\w.$-]+$/.test(content) ? classify(content) : null;
        if (name) next = connect(name, content, i + 1, j + 1, true);
        else if (inside < MAX_INSIDE && /[=:\s(]/.test(content) && !plainWords(content)) {
          findValues(content, 'string', null, cuts, base + i + 1, null, false, inside + 1);
          // `'secret = env.S ?? "tulip99"'` is a line of code. Once is enough: each reading in a reading doubles the work.
          if (inside === 0 && quotedCode(content))
            findValues(content, 'code', null, cuts, base + i + 1, null, false, inside + 1);
        }
      }
      if (unpaired) {
        passedTo[which] = j;
        i++;
        continue;
      }
      if (
        next < 0 &&
        content.length >= 24 &&
        content.length <= 256 &&
        loneKey(content) &&
        !/(?:integrity|digest|checksum|sha\d*|fingerprint|public|hash|etag|cursor|ssh-|ecdsa-)["'`]?[^"'`]{0,24}$/i.test(
          text.slice(Math.max(0, i - 40), i),
        )
      )
        cut(i + 1, j, 'key');
      i = Math.max(next, j + 1);
      continue;
    }
    if (c === 40 || c === 91 || c === 123) {
      if (c === 91 && text.startsWith('[redacted: ', i)) {
        const close = text.indexOf(']', i);
        open = open.filter((o) => !o.once);
        i = close < 0 ? n : close + 1;
        continue;
      }
      const called =
        c === 40 ? callee : c === 91 && /[\w$\])"'?.]/.test(text[i - 1] ?? '') ? INDEX : '';
      calls.push({
        callee: called,
        index: 0,
        named:
          called !== '' && !CONVERT_CALL.test(called) ? calls.length : (calls.at(-1)?.named ?? -1),
      });
      callee = '';
      depth++;
    } else if (c === 41 || c === 93 || c === 125) {
      depth--;
      calls.pop();
      if (masked > depth) masked = -1;
      if (question > depth) question = -1;
      if (open.length > 0) open = open.filter((o) => o.depth <= depth);
    } else if (c === 44) {
      if (masked === depth) masked = -1;
      question = -1;
      const call = calls.at(-1);
      if (call) call.index++;
      if (open.length > 0)
        open = open.filter((o) => o.depth < depth || (o.call && o.depth === depth));
    } else if (c === 63) {
      if (text[i + 1] !== '?' && text[i + 1] !== '.' && text[i - 1] !== '?') question = depth;
    } else if (c === 59) {
      open = [];
      masked = -1;
      question = -1;
    }
    i++;
  }
  if (long === null && (open.length === 0 || masked >= 0)) return null;
  if (COMMENT.test(text)) return null;
  const quote = long ? long.quote : text[loneAt] === '`' ? '`' : null;
  if (long) open = long.open;
  if (quote) {
    const start = long ? long.start : loneAt + 1;
    const value = text.slice(start).trimEnd();
    if (
      value.trim() !== '' &&
      open.some((o) => o.place === 'given' && hideLine(o.name, value.trim()))
    )
      cut(start, start + value.length);
  }
  const tail = text.trimEnd();
  const due =
    /(?:[=([+?:|&\\]|=>|\breturn|\bor)$/.test(tail) ||
    (tail.endsWith(',') && open.some((o) => o.depth < depth)) ||
    (tail.endsWith('{') && open.some((o) => o.name.many));
  return {
    open,
    calls,
    depth,
    due,
    joins: /[+.&\\(=]$/.test(tail),
    block: tail.endsWith(':') && BLOCK_START.test(tail),
    quote,
    lines: (carry?.lines ?? 0) + 1,
  };
}

/** A word that can be somebody's password in a sentence about one: letters and digits, and no version, time, address or name. */
function looksPassword(v: string): boolean {
  if (/^[A-Z][a-z]{3,}[-_.]?\d{2,4}$/.test(v)) return true;
  // `password *uint16`, `PasswordExpired uint32`: a type.
  if (/^\*{0,2}(?:u?int|float|complex)(?:8|16|32|64|128|256)(?:_t)?$/.test(v)) return false;
  return (
    mixesDigits(v) &&
    !TECH.has(v.toLowerCase()) &&
    !versionedSlug(v) &&
    !harmless(v) &&
    !identifierOfWords(v) &&
    !/^[\w$]+(?:\.[\w$]+)+$/.test(v) &&
    !/^\w*[({=]/.test(v)
  );
}

/** The heading of a column, or of a row, of passwords in a Markdown table. */
function passwordLabel(cell: string): boolean {
  const label = cell.replace(/[\s*_`]+/g, ' ').trim();
  if (label.length < 3 || label.length > 60 || !NAME_HINT.test(label) || !/^[\w .-]+$/.test(label))
    return false;
  const name = classify(label.replace(/ /g, '_'));
  return name !== null && name.cls === 'password' && !name.about;
}

/** One line of a string that runs over several lines. */
function hideLine(name: Name, line: string): boolean {
  const v = ownText(line, 'code');
  if (v === null || /[\s"'()[\],]/.test(v) || isPattern(v)) return false;
  return (
    random(v, 12) ||
    lowerKey(v) ||
    (name.cls !== 'loose' &&
      name.cls !== 'key' &&
      !name.about &&
      v.length >= 6 &&
      mixesDigits(v) &&
      !plainWords(v) &&
      !harmless(v))
  );
}

/** A quoted run of random characters with nothing nearby that says what it is. */
function loneKey(v: string): boolean {
  return (
    /^[A-Za-z0-9+/_-]+={0,2}$/.test(v) &&
    !/^sha\d{1,3}-/.test(v) &&
    !v.startsWith('AAAA') &&
    /\d/.test(v) &&
    random(v, 24) &&
    !plainPath(v) &&
    !plainWords(v) &&
    !wordsWithSizes(v)
  );
}

/** Words with sizes in them, as code names types and instructions: `ExtendLo8ToUint32Uint8x16`. */
function wordsWithSizes(v: string): boolean {
  const words = splitWords(v).map((w) => w.replace(/\d{1,3}(?:x\d{1,3})?$/, ''));
  return words.join('').length / words.length >= 3.2 && words.every(plainWord);
}

/** A value inside a quoted text (`Server=db;Pwd=...`, `?token=...`): data after `=`, prose after `: `. */
function hideInString(name: Name, value: string, spaced: boolean): boolean {
  const v = ownText(value, 'code');
  if (v === null || v.length < 4 || RULE_LIST.test(v)) return false;
  if (cleanUrl(v) || isPattern(v)) return false;
  if (random(v, 16) || lowerKey(v)) return true;
  if (name.about || name.cls === 'loose' || name.cls === 'key')
    return v.length >= 12 && keyLike(v) && !v.includes('=') && !harmless(v);
  if (name.cls === 'token') return v.length >= 8 && mixesDigits(v) && !harmless(v);
  if (
    SWITCH.test(v) ||
    CODE_WORDS.has(v.toLowerCase()) ||
    rootedPath(v) ||
    (name.cls === 'secret' && plainWords(v) && NAME_HINT.test(v))
  )
    return false;
  return spaced || name.weak ? v.length >= 6 && mixesDigits(v) : true;
}

/** `/["']/g`, and what stands before one. After a name or a number the slash divides. */
const PATTERN_LITERAL = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\]){0,80}\]|[^/\\[]){1,200}\//y;
const PATTERN_NEXT = /(?:^|[(,=:[!&|?{};+]|=>|\b(?:return|typeof|case))\s{0,8}$/;
/** `it's`, `don't`, `I'm`, but not the strings `rb's x'` and `f't'`. */
const inShortForm = (text: string, at: number): boolean =>
  /^(?:s|t|re|ll|ve|d|m)(?![\w'])/i.test(text.slice(at + 1, at + 5)) &&
  /(?:\bI|[A-Za-z](?<!\b(?:[Rr][Bb]|[Bb][Rr]|[Rr][Ff]|[Ff][Rr]|[A-Za-z])))$/.test(
    text.slice(Math.max(0, at - 4), at),
  );
/** `&'a str`, `Cookie<'c, Conn>` in Rust. */
const isLifetime = (text: string, at: number): boolean =>
  /[&<]/.test(text[at - 1] ?? '') &&
  /^[a-z_]\w{0,30}(?:>|,\s|\s[\w&*[(])/.test(text.slice(at + 1, at + 40));

/** Where the string that begins at `at` ends, or -1. */
function closing(text: string, at: number): number {
  const c = text.charCodeAt(at);
  // `'tulip99\'` in YAML or a shell: there the backslash is only a sign, and the quote behind it the end.
  let last = -1;
  for (let j = at + 1; j < text.length; j++) {
    const d = text.charCodeAt(j);
    if (d === 92) {
      j++;
      if (c !== 96 && text.charCodeAt(j) === c && /^[\s,;)\]}]?$/.test(text[j + 1] ?? '')) last = j;
    } else if (d === c && !(c === 39 && inShortForm(text, j))) {
      const on = JOINED.exec(text.slice(j, j + 5));
      if (on === null) return j;
      j += on[0].length - 1;
    }
  }
  return last;
}
/** `'tulip'\''99'` and `'tulip'"'"'99'`: the way to write a quote inside a text of a shell. */
const JOINED = /^(?:'\\''|'"'"'|"'"'")/;

/** What stands right before a quote that begins a string. A mark that can also end a password is not among these. */
const BEFORE_TEXT = /(?:^|[\s=([{,:+?|&<>"'`])$/;
/** A value begins behind these. */
const BEFORE_VALUE = /(?:[=([{,:]|=>)\s{0,8}$/;
/** What stands right behind a quote that ends one. */
const AFTER_TEXT = /^(?:$|[\s)\]},;:.+=?|&<>*%/-]|!=)/;
const AFTER_VALUE = /^(?:$|[\s)\]},;.])/;
const WORD_AFTER = /^(?:in|of|if|is|or|and|as|else|for|not|then|from|instanceof)\b/;

/**
 * Whether the quote at `j`, the next one after `i`, begins a string instead of ending one. Then the quote at `i` has
 * no partner: it is an apostrophe (`the users' list`, `l'heure`), a minute, a lifetime or stands in a pattern.
 */
function beginsString(text: string, i: number, j: number): boolean {
  const before = text.slice(Math.max(i + 1, j - 9), j);
  if (!/[\s=([{,:+?|&<>]$/.test(before)) return false;
  // `a ${b ? `c` : ''}`: a text inside a text.
  const content = text.slice(i, j);
  if (text[i] === '`' && content.lastIndexOf('${') > content.lastIndexOf('}')) return false;
  const after = text.slice(j + 1, j + 12);
  if (after[0] === text[j]) return BEFORE_VALUE.test(before) && AFTER_VALUE.test(after.slice(1));
  if (!AFTER_TEXT.test(after) && !/^["'`]/.test(after)) return !WORD_AFTER.test(after);
  if (!BEFORE_VALUE.test(before)) return false;
  // `= '(tulip)99';`: the quote after it ends a string, so this one begins it.
  const k = closing(text, j);
  if (k < 0 || !AFTER_VALUE.test(text.slice(k + 1, k + 2))) return false;
  const inner = text.slice(j + 1, k);
  // `+b+` between two strings is code, `/q8Zr==` is not.
  if (BEFORE_TEXT.test(inner))
    return !/\s/.test(inner) && !(inner.match(/[\w$]+/g) ?? []).every(ownName);
  return !STRING_PREFIX.test(inner.slice(-9));
}
/** `r'...'`, `return'...'` */
const STRING_PREFIX =
  /(?:^|[^\w$])(?:[rbufRBUFNLEX]|[rR][bBfF]|[bBfF][rR]|return|case|typeof|in|of|else|and|or|not)$/;

const EXPRESSION_LENGTH = 300;
/** The marks between the names of an expression. Its value was cut off at a closing bracket. */
const JOINS = /^(?:\??\.|(?:[,:?+*/%=-]|[=!]==?|=>|\?\?)?!{0,2}[([{]{0,3}!{0,2}|\?\.\()$/;
/** The first call with what its first argument begins with. */
const FIRST_CALL =
  /(?<![\w$.])([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)(?:\?\.)?\(([\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)/;
const CHAIN = /(?<![\w$.])[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+/g;
/** What the parts of a program that hold a value are called. */
const HOLDERS = new Set(
  'this self that req request res response body params query headers args opts options config conf cfg ctx context env process props state data form input event target user account session settings result record row'.split(
    ' ',
  ),
);
/** The name of a variable, a number that stands alone, or a name as short as a minifier makes them. */
const ownName = (w: string): boolean =>
  /^(?:\d{1,6}|[A-Za-z_$][\w$]{0,2})$/.test(w) ||
  variableName(w) ||
  plainWord(w.toLowerCase()) ||
  (/[a-z][A-Z]/.test(w) && wordsWithSizes(w));
/** `req.body.cmd`, `r.C0.ESC`, `form.dbPassword`, but not `correct.horse.battery`. */
const partOfSomething = (chain: string): boolean => {
  const parts = chain.split(/\??\./);
  if (parts.filter((p) => /\d/.test(p)).length * 2 > parts.length) return false;
  return (
    HOLDERS.has(parts[0] as string) ||
    NAME_HINT.test(chain) ||
    parts.some((p) => p.length <= 2 || /[a-z][A-Z]/.test(p))
  );
};

/** Whether the first call of `code` ends the way a call does: `run(a)9` is a password. */
function closes(code: string): boolean {
  let depth = 0;
  let block = false;
  for (let i = code.indexOf('('); i < code.length; i++) {
    const c = code[i];
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return !/[\w$@#~^]/.test(code[i + 1] ?? '');
    else if (c === '{') block = true;
    else if (c === ';' && !block) return false;
  }
  return code.includes(')');
}

/**
 * Whether what follows `;password=` or `?token=` is code without spaces (`audit();user.password=run(req.body)`), and
 * not the value in a connection string or an address. `before` and `rest` stand around it. A password can hold a
 * bracket or a dot too, so all of it has to read as code, and without a sign of code before the name only a call
 * with a part of something in it counts.
 */
function isExpression(raw: string, value: string, before: string, rest: string): boolean {
  if (
    value.length > EXPRESSION_LENGTH ||
    /(?:^|[^&])&$/.test(before) ||
    /[\w$]\.\d|(?<![\w$])\d+\.[A-Za-z_$]/.test(value)
  )
    return false;
  if (
    !(value.match(/[\w$]+/g) ?? []).every(ownName) ||
    !(value.match(/[^\w$]+/g) ?? []).every((m) => JOINS.test(m))
  )
    return false;
  // No expression ends in an operator, but a key in base64 ends in `==`.
  if (/[=+*/%.?:-]$/.test(value) && !/^(?:[([{]|["'`][^\s;,)\]}])/.test(rest)) return false;
  const call = FIRST_CALL.exec(value);
  const called = call !== null && closes(value + rest);
  if (call && !called) return false;
  if (called && [call[1] as string, call[2] as string].some((c) => c.includes('.'))) return true;
  if (!raw.includes('.') && !/[)\]}"'`];$|&&$/.test(before)) return false;
  // `next(16)` is as good a password as it is a call.
  if (called && !(/^\d/.test(call[2] as string) && plainWord(call[1] as string))) return true;
  const chains = value.match(CHAIN) ?? [];
  if (chains.length > 0 && chains.every(partOfSomething)) return true;
  // `this.onKeyLine=!0,this.stack[0]=r`
  return raw.includes('.') && /^!{1,2}[01]\b/.test(value);
}

/** `--key=PATH`, `?token=YOUR_TOKEN`: the capitals say what to put there. `SWORDFISH` is a password. */
const saysWhat = (v: string): boolean =>
  /^[A-Z][A-Z_]*$/.test(v) &&
  v
    .toLowerCase()
    .split('_')
    .every(
      (w) =>
        w === '' ||
        ABOUT_LAST.has(w) ||
        CODE_WORDS.has(w) ||
        NAME_HINT.test(w) ||
        /^(?:your|my|the|a|here|value|val|var|pem|cert|json|uri|db|api|app|admin|client|server)$/.test(
          w,
        ),
    );

// ---------------------------------------------------------------------------------------------
// Passwords given to commands and to databases

interface CommandRule {
  hint: RegExp;
  pattern: RegExp;
}

const COMMAND_RULES: readonly CommandRule[] = [
  {
    hint: /\s(?:-u|-U|--user|--proxy-user)[\s=]/,
    pattern:
      /(\s(?:-u|-U|--user|--proxy-user)(?:\s{1,4}|=)["']?[^\s:"'$/]{1,80}:)([^\s"'`]{3,200})/g,
  },
  { hint: /mysql|mariadb/, pattern: /(\s-p)([^\s"'`$<=:-][^\s"'`]{2,100})/g },
  {
    hint: /sshpass/,
    pattern: /(\bsshpass\s{1,4}-p\s{0,4})("[^"\n]{3,100}"|'[^'\n]{3,100}'|[^\s"'`]{3,100})/g,
  },
  { hint: /redis-cli/, pattern: /(\s-a\s{1,4}["']?)([^\s"'`]{3,100})/g },
  { hint: /\blogin\b/, pattern: /(\s-p\s{1,4}["']?)([^\s"'`]{3,100})/g },
  { hint: /\bpass:/, pattern: /(\s["']?pass:)([^\s"'`]{4,100})/g },
  {
    hint: /\bidentified\s{1,4}(?:with|by)\s/i,
    pattern:
      /(\bidentified\s{1,4}(?:with\s{1,4}\S{1,40}\s{1,4})?by\s{1,4}(?:password\s{1,4})?\\{0,3}["'])([^"'\n]{3,200}?)(?=\\{0,3}["']|$|(?<=[^"'\n]{200}))/gi,
  },
];

function redactCommands(line: string, kinds: string[]): string {
  let out = line;
  for (const rule of COMMAND_RULES) {
    if (!rule.hint.test(out)) continue;
    const curl = /\b(?:curl|wget|https?)\b/.test(out);
    // `-p 8080` beside a name with `login` in it is a port, unless there is a user too.
    const port = rule.hint.source.includes('login') && !/\s(?:-u|--username)[\s=]/.test(out);
    out = out.replace(rule.pattern, (whole: string, before: string, value: string) => {
      const v = ownText(value, 'shell');
      // `-p 127.0.0.1:3306:3306` is a port and `date -u +%H:%M:%S` a time.
      if (
        v === null ||
        /^\d{1,3}$|^\d+(?::\d+)+(?:\/(?:tcp|udp))?$|^\d{1,3}(?:\.\d{1,3}){3}:(?:\d*:)?\d+(?:\/(?:tcp|udp))?$/.test(
          v,
        ) ||
        /\s["']?\+%/.test(before) ||
        (port && /^\d+$/.test(v)) ||
        CODE_WORDS.has(v.toLowerCase()) ||
        value.includes('[redacted')
      )
        return whole;
      // `docker run --user node:node` names a group.
      if (/-(?:u|U|-user) ?/.test(before) && !curl && !mixesDigits(v)) return whole;
      kinds.push('assignment');
      return `${before}[redacted: assignment]`;
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The item after an option

/** `"--password"` as a whole text: an item of a list, or what a call is given. */
const OPTION_ITEM = /(\\{0,3}["'`])(-{1,2}[A-Za-z][\w.-]{0,60})\1/g;
/** What makes a text of another kind out of it, before and behind: `String::from("--password")`, `"--password".to_string()`. */
const MADE_OF = String.raw`(?:(?:String::from|OsStr::new|OsString::from|new\s{1,4}String|String|str)\(\s{0,4})`;
const MADE_TO = String.raw`(?:\.(?:to_string|into|to_owned|as_ref|as_str)\(\)|\s{1,4}as\s{1,4}(?:const|string))?`;
/** The ways to add one item: `.arg("--password").arg("...")`, `args.append("--password")`, `args+=("--password")`, `args = append(args, "--password")`. */
const ADDS = String.raw`(?:(?:[\w.$]|\(\)){0,80}\.(?:[aA]dd|[aA]rgs?|append|push|push_back|[aA]dd_?[aA]rg(?:ument)?s?|with_?[aA]rgs?)\(\s{0,8}\[?\s{0,8}|\w{1,60}\+=\(\s{0,4}|[\w.]{1,60}\s{0,4}(?:\+=\s{0,4}\[|:?=\s{0,4}append\(\s{0,4}[\w.]{1,60},)\s{0,4}|push\s{1,4}@\w{1,60},\s{0,4}|\$\w{1,60}\[\]\s{0,4}=\s{0,4})`;
/** What the text is a fallback for or put behind: `process.env.PW ?? "..."`, `prefix + "..."`, `os.getenv("PW", "...")`. */
const FALLBACK = String.raw`(?:[\w.$!]{1,80}(?:\(\s{0,4}["'][\w.-]{1,60}["']\s{0,4}\))?(?:\s{0,4}(?:\?\?|\|\||\+)|\s{1,4}or\s)\s{0,4}|[\w.$]{0,60}(?:getenv|get|fetch|env|getOrDefault)\(\s{0,4}["'][\w.-]{1,60}["'],\s{0,4})`;
/** Notes between the two. */
const NOTES = String.raw`(?:/\*[^*]{0,100}\*/\s{0,8}){0,3}`;
/** `<arg value="--password"/><arg value="..."/>` */
const NEXT_ATTRIBUTE = String.raw`<[A-Za-z][\w:-]{0,40}\s{1,8}(?:value|line)\s{0,4}=\s{0,4}`;
const TEXT_BEGINS = String.raw`[rbfuRBFU$@&]{0,2}#{0,2}(\\{0,3}["'\x60])`;
const NEXT_ITEM = new RegExp(
  String.raw`${MADE_TO}(?:\s{0,8}${NOTES},\s{0,40}${NOTES}(?:${MADE_OF}|${FALLBACK})?|\s{0,4}\)\s{0,4},\s{0,40}${MADE_OF}|\s{0,8}\)(?:\s{0,8}\))?\s{0,8}[;,]?\s{0,40}${ADDS}${MADE_OF}?|\s{0,8}/?>\s{0,40}${NEXT_ATTRIBUTE}|\s{1,40})${TEXT_BEGINS}`,
  'y',
);
/** The same where the option ended the line before. */
const NEXT_LINE_ITEM = new RegExp(
  String.raw`^\s{0,200},?\s{0,40}(?:${ADDS}|${NEXT_ATTRIBUTE})?(?:${MADE_OF}|${FALLBACK})?${TEXT_BEGINS}`,
);
/** What may stand behind an option that ends its line: the comma, the end of the call that added it, a comment. */
const LINE_ENDS = new RegExp(
  String.raw`${MADE_TO}\s{0,8}(?:\){0,2}\s{0,4}[,;]?|\];?|/?>)\s{0,40}(?:\\|(?://|#).*|/\*[^*]{0,200}\*/\s{0,8})?$`,
  'y',
);
/** An option without quotes in a command that goes on below: `--password \`, or in a folded text of YAML or a list of a shell. */
const BARE_OPTION_ENDS = /(?:^|\s)(-{1,2}[A-Za-z][\w.-]{0,60})\s{1,40}\\$/;
const BARE_OPTION_LINE = /^\s{1,200}(-{1,2}[A-Za-z][\w.-]{0,60})\s{0,40}(?:\s#.*)?$/;
const NEXT_WORD = /^(\s{0,200})(?:(["'])|([^\s"'\\][^\s\\]{0,399})(?=\s|$))/;
/** `--token "tulip"` as words of a command, also inside a text: `"app --token \"tulip\""`. */
const OPTION_THEN_TEXT = /(?<=[\s("'`])(-{1,2}[A-Za-z][\w.-]{0,60})(\s{1,8}(\\{0,3}["']))(?=\S)/g;
/** `"app --password '" + password + "'"`: here the quote ends or begins a text of the code. */
const PUT_TOGETHER = /^[+.,;:)&|%\]}<>=?]|["'`]|\\\(/;
/** `<string>--password</string>` in a launch file of a Mac, `<argument>` in a build file. */
const OPTION_ELEMENT = />\s{0,8}(-{1,2}[A-Za-z][\w.-]{0,60})\s{0,8}<\/([A-Za-z][\w:-]{0,40})>/g;
const NEXT_ELEMENT = /\s{0,200}<([A-Za-z][\w:-]{0,40})>([^<]{1,400})<\//y;
/** The rest of a line, or a line, with at most a note of XML on it. */
const XML_NOTE = /^\s{0,200}(?:<!--[^>]{0,200}-->\s{0,40})?$/;
/** `- --password` in a list of YAML, and `[app, --password, tulip]`. */
const OPTION_LINE =
  /^(\s{0,200}(?:-\s{1,40}){1,3})(?:&[\w-]{1,40}\s{1,4})?(["']?)(-{1,2}[A-Za-z][\w.-]{0,60})\2\s{0,40}(?:#.*)?$/;
const NEXT_LINE =
  /^(\s{0,200}-\s{1,40}(?:(?:&[\w-]{1,40}|!!\w{1,20})\s{1,4}){0,2})(?!#)(["']?)([^\s"'].{0,400}?)\2(\s{0,40}(?:\s#.*)?)$/;
/** `user: ann` is an entry with a name of its own. */
const NAMED_ENTRY = /^[^\s:]{1,80}:(?:\s|$)/;
/** `- |` and a lone `-`: the item stands on the line below. */
const NEXT_BELOW = /^\s{0,200}-(?:\s{1,40}[|>][-+\d]{0,2})?\s{0,40}(?:\s#.*)?$/;
const OPTION_IN_FLOW =
  /(?<=[\s[,])(["']?)(-{1,2}[A-Za-z][\w.-]{0,60})\1(\s{0,8},\s{0,40})(?:(["'])|([^\s,[\]"'][^\s,[\]]{0,299})(?=\s{0,8}[,\]]))/g;
/** Such a list that goes on below, and where it began on the line. */
const FLOW_OPTION_ENDS =
  /(?:^|[\s,[])(-{1,2}[A-Za-z][\w.-]{0,60})\s{0,8},\s{0,40}(?:#[^,]{0,200})?$/;
const NEXT_IN_FLOW = /^(\s{0,200})(?:(["'])|([^\s"',[\]#][^\s,[\]#]{0,299})\s{0,40}(?=[,\]#]|$))/;
const FLOW_SETTING = /^\s{0,200}(?:-\s{1,40})?[\w.-]{1,60}:\s{0,8}\[/;
/** Here an option is declared, and what follows says what it is: `add_argument("-p", "--password", ...)`. */
const DECLARES =
  /(?:^|[^A-Za-z])(?:add_?argument|add_?option|make_option|option|argument|flag|add_?flag|switch|opt|on|param|parameter)\s{0,4}\(?\s{0,40}$/i;
const OPTIONS_BEFORE = /(?:["'`]-{1,2}[A-Za-z][\w-]{0,60}["'`]\s{0,8},\s{0,40}){1,3}$/;
/** Such an option says where the secret is or which field holds it: `--password-command`, `--ssh-key-attribute`. */
const OPTION_ABOUT = new Set(
  'attribute attributes attr env environment var variable command cmd helper program prompt fd format length'.split(
    ' ',
  ),
);
/** Such an option is a switch, so what stands behind it is something else: `--ask-password`, `--must-change-password`. */
const OPTION_SWITCH = new Set(
  'ask no without prompt generate gen random use change must reset allow print save store enable disable force skip show hide require need want with rotate revoke create delete list'.split(
    ' ',
  ),
);
/** Of these a command is given the file. */
const KEY_FILE =
  /(?:^|[-_.])(?:tls|ssl|ssh|private|priv|host|identity|cert|certificate|server|client|ca)[-_]?key$/i;
const FILE_NAME =
  /^(?:[\w.@+-]{1,80}\/){0,12}[\w.@+-]{1,80}\.(?:pem|key|crt|cer|der|p12|pfx|jks|pub|asc|gpg|json|ya?ml|txt|env|ini|conf|toml|cfg)$/;
const SECRET_SOURCE =
  /^(?:[\w.-]{1,80},)?(?:id|type|src|source|env|target|uid|gid|mode)=[^\s,=]{0,200}(?:,(?:id|type|src|source|env|target|uid|gid|mode|required)(?:=[^\s,=]{0,200})?){0,8}$/;
const OBJECT_NAME =
  /^[\w@+=-]{1,80}(?:[./][\w@+=-]{1,80}){0,12}\.(?:csv|tsv|zip|tar|gz|tgz|jar|png|jpe?g|gif|svg|webp|mp[34]|pdf|html?|js|css|log|sql|bak|parquet|avro)$/;
const LONGEST_ITEM = 400;
/** How far back the program of a list is looked for. */
const COMMAND_BEFORE = 240;

/** The name of the secret that the item after this option is, or null. `before`: the text that leads to the option. */
function optionName(option: string, before: string): Name | null {
  // `-p` is a port or a folder as often. Only beside these programs it is a password.
  if (option === '-p' || option === '-a') {
    const program =
      option === '-p'
        ? /\b(?:sshpass|mysql\w{0,12}|mariadb(?:-\w{1,12})?)["'`\s]/
        : /\bredis-cli["'`\s]/;
    return program.test(before)
      ? { cls: 'password', about: false, weak: !/sshpass/.test(before), known: true }
      : null;
  }
  const name = classify(option.replace(/^-+/, ''));
  if (name === null || name.about || name.cls === 'loose') return null;
  const words = nameWords(option);
  if (OPTION_ABOUT.has(words.at(-1) as string)) return null;
  if (words.length > 1 && OPTION_SWITCH.has(words[0] as string)) name.verb = 'asks';
  else if (name.cls === 'secret' && KEY_FILE.test(option)) name.cls = 'key';
  return DECLARES.test(before.replace(OPTIONS_BEFORE, '')) ? null : name;
}

/** Whether the item after such an option is the secret itself. */
function hideItem(name: Name, value: string): boolean {
  const rest = value.replace(/\[redacted: [\w-]{1,20}\]/g, '').trim();
  // Words around a mark were judged with what stood there.
  if (rest !== value.trim() && /\s/.test(rest)) return false;
  const v = ownText(rest, 'code');
  if (
    v === null ||
    v.length < 3 ||
    /^-|^\W+$/.test(v) ||
    SWITCH.test(v) ||
    CODE_WORDS.has(v.toLowerCase()) ||
    namesSecret(v) ||
    rootedPath(v) ||
    cleanUrl(v) ||
    isPattern(v) ||
    (FILE_NAME.test(v) && (name.cls === 'key' || v.includes('/')) && !random(v, 16))
  )
    return false;
  // `docker build --secret id=npmrc,src=.npmrc` says where the secret is, and `--key exports/2026.csv` names an object.
  if (name.cls === 'secret' && SECRET_SOURCE.test(v)) return false;
  if (name.cls === 'key' && (OBJECT_NAME.test(v) || /^\{\s*"/.test(v))) return false;
  // `["--token", "YOUR_TOKEN"]`
  if (/^[A-Z][A-Z\d]*(?:_[A-Z\d]+)*$/.test(v) && (NAME_HINT.test(v) || /^YOUR_|_HERE$/.test(v)))
    return false;
  // What an option is for, in a list of them: `['--password', 'The password of the store']`.
  if (/\s/.test(v))
    return (
      !NAME_HINT.test(v) &&
      !sentence(v, false) &&
      ((name.cls !== 'token' && name.cls !== 'key') ||
        v.split(/\s+/).some((w) => /\d/.test(w) && !TECH.has(w.toLowerCase())))
    );
  if (random(v, 16) || lowerKey(v)) return true;
  if (name.cls === 'token')
    return v.length >= 6 && !harmless(v) && (mixesDigits(v) || (v.length >= 12 && keyLike(v)));
  if (name.cls === 'key') return v.length >= 12 && !harmless(v) && keyLike(v);
  if (name.weak || name.verb)
    return v.length >= 4 && !harmless(v) && (mixesDigits(v) || /[^\w.:/-]/.test(v));
  return true;
}

/** A bare line of a README or a note after such an option: most often it is about something. */
const plainItem = (v: string): boolean =>
  harmless(v) || (/\s/.test(v) && SENTENCE_WORDS.test(v)) || /^!?\[.*\]\(/.test(v);

/** An option whose item is on a line below. `loose`: the text is no list of settings, so plain words stay. */
interface Due {
  name: Name;
  /**
   * `text`: in quotes. `line`: an item of a YAML list. `below`: the text under a `- |`. `word`: a word of a command.
   * `alone`: such a word with nothing but options behind it. `flow`: an item of `[a, b]`. `element`: of XML.
   */
  how: 'text' | 'line' | 'below' | 'word' | 'alone' | 'flow' | 'element';
  left: number;
  /** Where the dash of a YAML list stands. */
  indent?: number;
  tag?: string;
  loose?: boolean;
}

/** Follows an option to the item after it, on its line or on the next one. */
class ItemAfterOption {
  /** The option that ended the line before. */
  private due: Due | null = null;

  get open(): boolean {
    return this.due !== null;
  }

  /** `before`: the text in front of the line. */
  line(text: string, reading: Reading, before: string, kinds: string[]): string {
    const cuts: Cut[] = [];
    const due = this.due;
    this.due = null;
    if (due !== null) {
      if (due.left > 0 && (ONLY_COMMENT.test(text) || XML_NOTE.test(text))) {
        // `// "tulip99",` is the value of before.
        const without = text.replace(/^\s*(?:\/\/|#)/, (mark) => ' '.repeat(mark.length));
        if (due.how === 'text' || due.how === 'line')
          this.begins(without, { ...due, indent: indentOf(without) }, cuts);
        this.due = { ...due, left: due.left - 1 };
        return hideCuts(text, cuts, kinds);
      }
      this.begins(text, due, cuts);
    }
    if (!text.includes('-')) return hideCuts(text, cuts, kinds);
    let last: { name: Name; end: number } | null = null;
    for (const m of text.matchAll(OPTION_ITEM)) {
      const end = m.index + m[0].length;
      last = null;
      const name = optionName(
        m[2] as string,
        `${before}\n${text.slice(Math.max(0, m.index - COMMAND_BEFORE), m.index)}`,
      );
      if (name === null) continue;
      last = { name, end };
      const next = matchAt(NEXT_ITEM, text, end);
      if (next) this.item(text, end + next[0].length, next[1] as string, name, cuts);
    }
    if (last !== null && matchAt(LINE_ENDS, text, last.end))
      this.due = { name: last.name, how: 'text', left: MAX_CARRY };
    if (text.includes('</')) {
      for (const m of text.matchAll(OPTION_ELEMENT)) {
        const end = m.index + m[0].length;
        const name = optionName(m[1] as string, '');
        if (name === null) continue;
        const next = matchAt(NEXT_ELEMENT, text, end);
        if (next && next[1] === m[2]) this.element(next, end, name, cuts);
        else if (XML_NOTE.test(text.slice(end, end + LONGEST_ITEM)))
          this.due = { name, how: 'element', tag: m[2] as string, left: MAX_CARRY };
      }
    }
    const settings = reading === 'settings' || reading === 'text';
    const command = settings || reading === 'shell';
    for (const m of text.matchAll(OPTION_THEN_TEXT)) {
      const quote = m[3] as string;
      const at = m.index + m[0].length;
      if ((!command || quote.length > 1) && PUT_TOGETHER.test(textUntil(text, at, quote))) continue;
      const given = optionName(m[1] as string, '');
      if (given) this.item(text, at, quote, given, cuts, !command);
    }
    if (settings || (text.includes('[') && FLOW_SETTING.test(text))) {
      for (const m of text.matchAll(OPTION_IN_FLOW)) {
        const name = optionName(
          m[2] as string,
          text.slice(Math.max(0, m.index - COMMAND_BEFORE), m.index),
        );
        if (name === null) continue;
        const end = m.index + m[0].length;
        const value = m[5];
        if (value === undefined) this.item(text, end, m[4] as string, name, cuts, !settings);
        else if (hideItem(name, value) && (settings || !harmless(value)))
          cuts.push([end - value.length, end, 'assignment']);
      }
    }
    if (text.length <= LONG_LINE)
      this.due = this.ends(text, settings, reading === 'shell', before) ?? this.due;
    return hideCuts(text, cuts, kinds);
  }

  /** An option without quotes, or one of a YAML list, that ends this line. */
  private ends(text: string, settings: boolean, shell: boolean, before: string): Due | null {
    const due = (
      option: string | undefined,
      how: Due['how'],
      loose: boolean,
      program = '',
      indent = 0,
    ): Due | null => {
      const name = option === undefined ? null : optionName(option, program);
      return name && { name, how, left: MAX_CARRY, indent, loose };
    };
    // The same list in a README, a template, a note or a script. There a line may also just be a word of a list.
    const own = OPTION_LINE.exec(text);
    if (own) return due(own[3], 'line', !settings, before, (own[1] as string).lastIndexOf('-'));
    const on = BARE_OPTION_ENDS.exec(text);
    if (on) return due(on[1], 'word', !settings && !shell);
    const alone = settings || shell ? BARE_OPTION_LINE.exec(text) : null;
    if (alone) return due(alone[1], 'alone', shell);
    const flow = settings ? FLOW_OPTION_ENDS.exec(text) : null;
    return flow && /^\s*$|\[/.test(text.slice(0, flow.index + 1))
      ? due(flow[1], 'flow', false)
      : null;
  }

  private begins(text: string, due: Due, cuts: Cut[]): void {
    const hide = (from: number, value: string): void => {
      // `$$PASSWORD` is a variable in a Makefile.
      if (due.how === 'word' && /^\$\$[A-Z_(]/.test(value)) return;
      if (hideItem(due.name, value) && !(due.loose && plainItem(value)))
        cuts.push([from, from + value.length, 'assignment']);
    };
    if (due.how === 'text') {
      const next = NEXT_LINE_ITEM.exec(text);
      if (next) this.item(text, next[0].length, next[1] as string, due.name, cuts);
    } else if (due.how === 'element') {
      const next = matchAt(NEXT_ELEMENT, text, 0);
      if (next && next[1] === due.tag) this.element(next, 0, due.name, cuts);
    } else if (text.length > LONG_LINE) return;
    else if (due.how === 'below') {
      if (indentOf(text) > (due.indent as number) && !NAMED_ENTRY.test(text.trim()))
        hide(indentOf(text), text.trim());
    } else if (due.how === 'line') {
      if (indentOf(text) !== due.indent) return;
      if (NEXT_BELOW.test(text)) this.due = { ...due, how: 'below' };
      const next = NEXT_LINE.exec(text);
      if (
        next &&
        (next[2] !== '' ||
          !(NAMED_ENTRY.test(next[3] as string) || TAG_OF_NAME.test(next[3] as string)))
      )
        hide((next[1] as string).length + (next[2] as string).length, next[3] as string);
    } else {
      const next = (due.how === 'flow' ? NEXT_IN_FLOW : NEXT_WORD).exec(text);
      if (next === null || (due.how === 'flow' && (next[3] ?? '').endsWith(':'))) return;
      const from = (next[1] as string).length + (next[2] ?? '').length;
      const value = next[3] ?? itemText(text, from, next[2] as string);
      const rest = text.slice(from + value.length + (next[2] ?? '').length);
      // `--password` above `Asks for it` is a help text.
      if (value !== '' && (due.how !== 'alone' || /^\s*(?:$|-|\\$|#)/.test(rest)))
        hide(from, value);
    }
  }

  private item(
    text: string,
    from: number,
    quote: string,
    name: Name,
    cuts: Cut[],
    loose = false,
  ): void {
    const value = itemText(text, from, quote);
    const end = from + value.length + quote.length;
    // `{ "flag": "--password", "help": "..." }`: this text is the name of the next entry.
    if (value === '' || /^\s{0,8}(?::(?!:)|=>)/.test(text.slice(end, end + 12))) return;
    if (!hideItem(name, value) || (loose && harmless(value))) return;
    cuts.push([from, from + value.length, 'assignment']);
    // `"tulip" + "99"`: the rest of the same secret.
    const more = matchAt(NEXT_PIECE, text, end);
    if (more) this.item(text, end + more[0].length, more[1] as string, REST, cuts);
  }

  private element(next: RegExpExecArray, at: number, name: Name, cuts: Cut[]): void {
    const value = next[2] as string;
    const to = at + next[0].length - 2;
    if (hideItem(name, value.trim())) cuts.push([to - value.length, to, 'assignment']);
  }
}

const NEXT_PIECE = new RegExp(String.raw`\s{0,8}\+\s{0,8}${TEXT_BEGINS}`, 'y');
const REST: Name = { cls: 'password', about: false, weak: false, known: true };

/**
 * The item that begins here. A quote inside it is written with a backslash, twice (`'tulip''99'`) or joined
 * (`'tulip'\''99'`). Half a secret beside a mark looks hidden and is not, so when no quote is sure to be the end,
 * the last one is taken.
 */
function itemText(text: string, from: number, quote: string): string {
  const near = text.slice(from, from + LONGEST_ITEM);
  const sign = quote.at(-1) as string;
  const depth = quote.length - 1;
  let last = -1;
  for (let j = near.indexOf(sign); j >= 0; j = near.indexOf(sign, j + 1)) {
    let slashes = 0;
    while (near[j - slashes - 1] === '\\') slashes++;
    if (slashes < depth) continue;
    last = j - depth;
    // In a text inside a text the quote itself has backslashes, and one that belongs to the item has more.
    if ((slashes - depth) % (2 * (depth + 1)) !== 0) continue;
    if (depth > 0) break;
    const on = near[j + 1] === sign ? 2 : (JOINED.exec(near.slice(j, j + 5))?.[0].length ?? 0);
    // Behind the end stands no letter: `'tulip\'99'` goes on, in a language where the backslash is only a sign.
    if (on === 0 && !/\w/.test(near[j + 1] ?? '')) break;
    j += Math.max(on, 1) - 1;
  }
  return near.slice(0, Math.max(0, last));
}

/** The text up to the next such quote, or nothing when it is far away. */
function textUntil(text: string, from: number, quote: string): string {
  const near = text.slice(from, from + LONGEST_ITEM);
  return near.slice(0, Math.max(0, near.indexOf(quote)));
}

// ---------------------------------------------------------------------------------------------
// Private keys

/** The mark of something hidden. */
const HIDDEN = /^\[redacted: [\w-]{1,20}\]/;
const PEM_BEGIN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----|-----BEGIN OpenVPN Static key V\d+-----/;
const PEM_END =
  /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|---- END SSH2 ENCRYPTED PRIVATE KEY ----|-----END OpenVPN Static key V\d+-----/;
const PEM_HINT = /PRIVATE KEY|Static key/;
/** What may stand before and after the text of a key on its line: quotes, comment marks, a list or diff mark, `\n`, a join. */
const KEY_LINE =
  /^[\s"'`>|*#+.;,\\/-]*(?:(?:\\[nrt])*)([A-Za-z0-9+/=]*)(?:\\[nrt])*[\s"'`,;+.&)\\*/-]*$/;
const KEY_HEADER =
  /^[\s"'`>|*#+/-]*(?:Proc-Type|DEK-Info|Version|Comment|Subject|Key-Type|Private-Lines|Private-MAC)\s?:/i;
/** Text that can only be key material: 40 or more base64 characters in a row. */
const LONG_KEY_TEXT = /[A-Za-z0-9+/]{40,}={0,2}/g;

/** One unbroken word on a line of its own: key text in the web alphabet, or with something typed into it. */
const KEY_WORD = /^[\s"'`>|*#+.;,\\/-]*([A-Za-z0-9+/=_-]{12,4096})[\s"'`,;+.\\]*$/;
function oddKeyLine(line: string): boolean {
  const word = KEY_WORD.exec(line)?.[1];
  if (word === undefined || !/[a-z]/.test(word) || !/[A-Z]/.test(word) || !/\d/.test(word))
    return false;
  return random(word, 12) || (word.length >= 32 && !mostlyWords(word));
}

/** Hides what follows a key header on its own line, and says whether the key goes on below. */
function redactKeyHeader(line: string): { text: string; open: boolean } {
  let out = '';
  let rest = line;
  for (let m = PEM_BEGIN.exec(rest); m; m = PEM_BEGIN.exec(rest)) {
    out += `${rest.slice(0, m.index)}[redacted: private-key]`;
    rest = rest.slice(m.index + m[0].length);
    const end = PEM_END.exec(rest);
    if (end) {
      const between = rest.slice(0, end.index);
      // Header, key and footer on one line are one key; two constants on one line are not.
      const whole = /[A-Za-z0-9+/=]{16,}/.test(between) || /^(?:\\[nr]|\s)*$/.test(between);
      out += whole ? '' : between;
      rest = rest.slice(end.index + end[0].length);
      if (!whole) out += '[redacted: private-key]';
      continue;
    }
    const text = /^(?:\\{1,2}[nr]|\s)*[A-Za-z0-9+/=]{16,}/.exec(rest);
    if (!text) return { text: out + rest, open: true };
    const close = /["'`]/.exec(rest)?.index ?? rest.length;
    return { text: out + rest.slice(close), open: true };
  }
  return { text: out + rest, open: false };
}

/** The state after a key header: `text` while every line can be key text, then `loose`, which hides only long key text and what goes on from it. */
interface KeyState {
  in: 'none' | 'text' | 'loose';
  /** What stood around the last key text, when each line of the key is a line of code (`sb.append("...\\n");`). */
  frame: string;
  /** How many more lines may pass before the frame is forgotten. */
  left: number;
}
const NO_KEY: KeyState = { in: 'none', frame: '', left: 0 };
const KEY_RUN = /[A-Za-z0-9+/]+={0,2}/g;
const FRAME_LINES = 3;
const FRAMED_LINE = 1_000;
/** A line without one run of key text and without its numbers, so that lines of one key are the same. */
const frameOf = (line: string, from: number, to: number): string =>
  `${line.slice(0, from).replace(/\d+/g, '0')}\n${line.slice(to).replace(/\d+/g, '0')}`;
/** The end of a key can be short, so little is asked of it. */
const keyEnd = (run: string): boolean =>
  /=$/.test(run) ||
  (run.length >= 8 &&
    /[a-z]/.test(run) &&
    /[A-Z]/.test(run) &&
    /\d/.test(run) &&
    !identifierOfWords(run) &&
    !plainSegment(run));

function redactKeyLine(
  line: string,
  state: KeyState,
): { text: string; hidden: boolean; next: KeyState } {
  const end = PEM_HINT.test(line) ? PEM_END.exec(line) : null;
  if (end) {
    const before = line.slice(0, end.index);
    const core = KEY_LINE.exec(before)?.[1] ?? '';
    const kept = core.length >= 4 || /[A-Za-z0-9+/=]{16,}/.test(before) ? '' : before;
    return {
      text: `${kept}[redacted: private-key]${line.slice(end.index + end[0].length)}`,
      hidden: true,
      next: NO_KEY,
    };
  }
  if (state.in === 'text') {
    if (line.trim() === '') return { text: line, hidden: false, next: state };
    const core = KEY_LINE.exec(line);
    if ((core && core[1] !== '') || KEY_HEADER.test(line) || oddKeyLine(line))
      return { text: '[redacted: private-key]', hidden: true, next: state };
  }
  let hidden = false;
  let { frame } = state;
  const isKey = (run: string): boolean =>
    !/^[0-9a-f]+$/i.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run) && !plainPath(run);
  let text = line.replace(LONG_KEY_TEXT, (run: string, at: number) => {
    if (!isKey(run)) return run;
    if (!hidden && line.length <= FRAMED_LINE) frame = frameOf(line, at, at + run.length);
    hidden = true;
    return '[redacted: private-key]';
  });
  if (!hidden && state.left > 0 && line.length <= FRAMED_LINE) {
    let runs = 0;
    text = line.replace(KEY_RUN, (run: string, at: number) => {
      // The last line of a key is as long as what is left of it.
      if (
        hidden ||
        run.length < 2 ||
        ++runs > 64 ||
        !(keyEnd(run) || (state.in === 'loose' && run.length >= 4 && !plainSegment(run))) ||
        frameOf(line, at, at + run.length) !== frame
      )
        return run;
      hidden = true;
      return '[redacted: private-key]';
    });
  }
  return {
    text,
    hidden,
    next: { in: 'loose', frame, left: hidden ? FRAME_LINES : Math.max(0, state.left - 1) },
  };
}

// ---------------------------------------------------------------------------------------------
// Rows of data

/** Columns with a fact about a person, by the whole words of their names: `credit_card`, but not `credits`. */
const PERSONAL =
  /(?:^|_)(?:e?mails?|e_mail|phones?|telephone|tel|cell_?phone|mobile_(?:phone|number|no|nr)|fax|ssn|dob|iban|cvv|cvc|pan|zip|ip|salary|social_(?:security|insurance)|passport|national_?id|tax_?id|credit_?card|card_?(?:no|nr|num|number|holder)|birth\w*|address\d?|addresses|street|postal|postcode|(?:first|last|full|middle|sur|family|given|maiden)_?name|surname|account_?(?:no|nr|num|number|name|holder))(?:_|$)/;
/** A last word that says the column is about it: `email_verified`, `phone_type`. Its values are still looked at. */
const PERSONAL_NOT =
  /_(?:type|kind|verified|enabled|count|limit|limits|status|template|format|required|optional|valid|sent|confirmed|max|min|length|provider|class|lib|version)$/;
const EMAIL_VALUE = /[^\s@]@[^\s@]+\.[a-z]{2,}/i;
/** Dates, times and ranges of them, in the common orders. */
const DATED = /(?:^|\D)(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{4})(?:\D|$)/;

/** A mail address, a telephone number, a social security number or the number of a card. A date, a plain number and a version are none. */
function personalValue(v: string): boolean {
  if (EMAIL_VALUE.test(v)) return true;
  if (v.length < 9 || v.length > 24 || !/^\+?[\d ()./-]+$/.test(v)) return false;
  const digits = v.replace(/\D/g, '').length;
  if (v.startsWith('+')) return digits >= 8 && digits <= 15;
  if (/^\d+$/.test(v))
    return (
      (digits === 15 || digits === 16) && /^(?:4|5[1-5]|2[2-7]|3[47]|6011|65)/.test(v) && luhn(v)
    );
  if (digits < 9 || digits > 19 || v.startsWith('-') || DATED.test(v)) return false;
  // A decimal number, an address of a computer, a number with its thousands apart.
  return !/^\d+\.\d+$|^\d{1,3}(?:\.\d{1,3}){3}$|^[1-9]\d{0,2}(?:[ .]\d{3})+$/.test(v);
}

/** The check digit of a card number. */
function luhn(v: string): boolean {
  let sum = 0;
  for (let i = v.length - 1, k = 0; i >= 0; i--, k++) {
    const d = v.charCodeAt(i) - 48;
    sum += k % 2 === 0 ? d : d > 4 ? d * 2 - 9 : d * 2;
  }
  return sum % 10 === 0;
}

/** A cell that names a secret, whose value stands in the next one: `('smtp_password', 'tulip')`. */
function namesNext(v: string): Name | null {
  const name = v.length <= LONGEST_NAME && /^[\w.-]+$/.test(v) ? classify(v) : null;
  return name &&
    !name.about &&
    !name.weak &&
    !name.many &&
    (name.cls === 'password' || name.cls === 'secret' || name.cls === 'token')
    ? name
    : null;
}

/** Which columns hold secrets or facts about a person, by their names. */
function privateColumns(names: string[]): Set<number> {
  const out = new Set<number>();
  names.forEach((raw, i) => {
    const name = raw.trim().replace(/^["'`]|["'`]$/g, '');
    const words = splitWords(name).join('_');
    const secret = classify(name);
    if (
      (PERSONAL.test(words) && !PERSONAL_NOT.test(words)) ||
      (secret &&
        !secret.about &&
        (secret.cls === 'password' || secret.cls === 'secret' || secret.cls === 'token')) ||
      holdsSecretNumbers(name) ||
      (/(?:^|_)(?:hash|salt|otp|pin)$/.test(words) &&
        !/(?:commit|content|file|blob|tree|git|block|tx|transaction|asset|build)_hash$/.test(words))
    )
      out.add(i);
  });
  return out;
}

/** CSV and TSV: the first line with its column names is shown, then every row without its private columns. */
function redactCsv(input: string): { text: string; redactions: Redaction[] } {
  const redactions: Redaction[] = [];
  const lines = input.split('\n');
  const head = lines[0] ?? '';
  const mark = head.includes('\t')
    ? '\t'
    : (head.match(/;/g)?.length ?? 0) > (head.match(/,/g)?.length ?? 0)
      ? ';'
      : ',';
  const names = head.replace(/\r$/, '').split(mark);
  const hasHeader = names.every(
    (name) => /^\s*["']?[A-Za-z_][\w ()/#.-]*["']?\s*$/.test(name) && !random(name.trim(), 16),
  );
  const hiddenColumns = hasHeader ? privateColumns(names) : new Set<number>();
  let column = 0;
  let quoted = false;
  /** The cell before this one names a secret. */
  let named: Name | null = null;
  for (let k = hasHeader ? 1 : 0; k < lines.length; k++) {
    const raw = lines[k] as string;
    const cr = raw.endsWith('\r');
    const line = cr ? raw.slice(0, -1) : raw;
    let out = '';
    let from = 0;
    let changed = false;
    const cell = (to: number): void => {
      const text = line.slice(from, to);
      const value = text.replace(/^\s*"?|"?\s*$/g, '');
      if (
        value !== '' &&
        (hiddenColumns.has(column) ||
          personalValue(value) ||
          random(value, 16) ||
          lowerKey(value) ||
          (named !== null && hideInData(named, value, 'quoted', true)))
      ) {
        out += '[redacted: personal]';
        changed = true;
      } else out += text;
      named = namesNext(value);
    };
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') quoted = !quoted;
      else if (c === mark && !quoted) {
        cell(i);
        out += mark;
        from = i + 1;
        column++;
      }
    }
    cell(line.length);
    if (!quoted) {
      column = 0;
      named = null;
    }
    const kinds: string[] = changed ? ['personal'] : [];
    out = redactTokens(out, kinds);
    if (kinds.length === 0) continue;
    lines[k] = cr ? `${out}\r` : out;
    for (const kind of kinds) redactions.push({ line: k + 1, kind });
  }
  return redactions.length === 0
    ? { text: input, redactions }
    : { text: lines.join('\n'), redactions: unique(redactions) };
}

/** Reads the rows of an SQL dump: `INSERT INTO t (...) VALUES (...)` and `COPY t (...) FROM stdin`. */
class SqlRows {
  private readonly columns = new Map<string, string[]>();
  private creating: string | null = null;
  /** The columns to hide in the rows being read; null: every text value, because the columns are not known. */
  private hidden: Set<number> | null = null;
  /** The same, when the names of the columns stand on a line of their own. */
  private listed: Set<number> | null = null;
  private inside: 'insert' | 'copy' | null = null;
  private depth = 0;
  private column = 0;
  private quoted = false;
  /** Inside a comment that began on an earlier line. */
  private comment = false;
  /** The cell before this one names a secret. */
  private named: Name | null = null;

  /** Whether the next line belongs to a statement that began before it. */
  get active(): boolean {
    return this.inside !== null || this.creating !== null;
  }

  line(text: string): { text: string; hidden: boolean } {
    if (this.inside === 'copy') return this.copyRow(text);
    if (this.inside === 'insert') {
      const names =
        this.hidden === null && this.listed === null && this.depth === 0
          ? /^\s*\(([\w\s,"`[\]]{1,4000})\)\s*(?:values\s*)?$/i.exec(text)?.[1]?.split(',')
          : undefined;
      if (names?.every((n) => /^\s*["`[]?[A-Za-z_]/.test(n))) this.listed = privateColumns(names);
      return this.values(text, 0);
    }
    if (this.creating !== null) {
      const column = /^\s*["`[]?([A-Za-z_]\w*)["`\]]?\s+["`[]?[A-Za-z]/.exec(text);
      if (
        column &&
        !/^(?:primary|constraint|unique|foreign|key|index|check|fulltext|exclude)$/i.test(
          column[1] as string,
        )
      )
        this.columns.get(this.creating)?.push(column[1] as string);
      if (/;\s*$/.test(text)) this.creating = null;
      return { text, hidden: false };
    }
    const create =
      /^\s*create\s+(?:\w+\s+){0,2}table\s+(?:if\s+not\s+exists\s+)?([\w."`[\]]+)/i.exec(text);
    if (create) {
      this.creating = tableName(create[1] as string);
      this.columns.set(this.creating, []);
      if (/;\s*$/.test(text)) this.creating = null;
      return { text, hidden: false };
    }
    const copy = /^\s*copy\s+([\w."`[\]]+)\s*(?:\(([^()]*)\))?\s+from\s+stdin/i.exec(text);
    if (copy) {
      this.inside = 'copy';
      this.hidden = this.hiddenFor(copy[1] as string, copy[2]);
      return { text, hidden: false };
    }
    const insert =
      /^\s*(?:insert|replace)\s+(?:\w+\s+){0,2}into\s+([\w."`[\]]+)\s*(?:\(([^()]*)\))?/i.exec(
        text,
      );
    if (insert) {
      this.inside = 'insert';
      this.depth = 0;
      this.column = 0;
      this.quoted = false;
      this.comment = false;
      this.named = null;
      this.hidden = this.hiddenFor(insert[1] as string, insert[2]);
      this.listed = null;
      return this.values(text, insert[0].length);
    }
    return { text, hidden: false };
  }

  private hiddenFor(table: string, list: string | undefined): Set<number> | null {
    const names = list !== undefined ? list.split(',') : this.columns.get(tableName(table));
    return names && names.length > 0 ? privateColumns(names) : null;
  }

  private hides(value: string): boolean {
    const { named } = this;
    this.named = namesNext(value);
    if (value === '' || /^null$|^\\N$/i.test(value)) return false;
    // Without the names of the columns any text can be private, but not a number, a date or a switch.
    const unknown =
      this.hidden === null &&
      !/^-?\d+(?:\.\d+)?$/.test(value) &&
      !DATE.test(value) &&
      !SWITCH.test(value);
    return (
      unknown ||
      this.hidden?.has(this.column) === true ||
      this.listed?.has(this.column) === true ||
      personalValue(value) ||
      random(value, 16) ||
      lowerKey(value) ||
      (named !== null && hideInData(named, value, 'quoted', true))
    );
  }

  private copyRow(text: string): { text: string; hidden: boolean } {
    if (text.startsWith('\\.')) {
      this.inside = null;
      return { text, hidden: false };
    }
    let hidden = false;
    this.named = null;
    const cells = text.split('\t').map((cell, i) => {
      this.column = i;
      if (!this.hides(cell)) return cell;
      hidden = true;
      return '[redacted: personal]';
    });
    return { text: cells.join('\t'), hidden };
  }

  private values(text: string, start: number): { text: string; hidden: boolean } {
    let out = text.slice(0, start);
    let hidden = false;
    let from = start;
    const cell = (to: number): void => {
      const raw = text.slice(from, to);
      const value = raw.trim().replace(/^[NnEe]?'|'$/g, '');
      if (this.depth > 0 && this.hides(value)) {
        out += raw.replace(raw.trim(), () => "'[redacted: personal]'");
        hidden = true;
      } else out += raw;
      from = to;
    };
    /** A comment is no part of a cell: an apostrophe or a comma in it says nothing about the row. */
    const skip = (at: number, to: number): number => {
      if (this.depth > 0 && text.slice(from, at).trim() === '') {
        out += text.slice(from, to);
        from = to;
      }
      return to - 1;
    };
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (this.comment) {
        const close = text.indexOf('*/', i);
        this.comment = close < 0;
        i = skip(i, close < 0 ? text.length : close + 2);
      } else if (
        !this.quoted &&
        ((c === '-' && text[i + 1] === '-') ||
          (c === '#' && (i === 0 || /\s/.test(text[i - 1] as string))))
      )
        i = skip(i, text.length);
      else if (!this.quoted && c === '/' && text[i + 1] === '*') {
        const close = text.indexOf('*/', i + 2);
        this.comment = close < 0;
        i = skip(i, close < 0 ? text.length : close + 2);
      } else if (this.quoted) {
        if (c === '\\') i++;
        else if (c === "'") this.quoted = false;
      } else if (c === "'") this.quoted = true;
      else if (c === '(') {
        if (this.depth === 0) {
          out += text.slice(from, i + 1);
          from = i + 1;
          this.column = 0;
          this.named = null;
        }
        this.depth++;
      } else if (c === ')') {
        if (this.depth === 1) cell(i);
        this.depth = Math.max(0, this.depth - 1);
      } else if (c === ',' && this.depth === 1) {
        cell(i);
        out += ',';
        from = i + 1;
        this.column++;
      } else if (c === ';' && this.depth === 0) this.inside = null;
    }
    if (this.depth > 0 && text.slice(from).trim() !== '') cell(text.length);
    else out += text.slice(from);
    return { text: out, hidden };
  }
}

function tableName(raw: string): string {
  return (
    raw
      .replace(/["`[\]]/g, '')
      .split('.')
      .at(-1) ?? ''
  ).toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// Environment files

/** `.env` files that are read at all: the names of the variables, and nothing else. */
function redactNames(input: string): { text: string; redactions: Redaction[] } {
  const redactions: Redaction[] = [];
  let quote: string | null = null;
  const lines = input.split('\n').map((raw, k) => {
    const cr = raw.endsWith('\r');
    const line = cr ? raw.slice(0, -1) : raw;
    let out = line;
    if (quote !== null) {
      if (line.includes(quote)) quote = null;
      out = line === '' ? '' : '[redacted: env]';
    } else {
      const m =
        /^(\s*(?:#\s{0,4})?(?:export\s{1,4})?)([A-Za-z_][A-Za-z0-9_.-]{0,79})(\s{0,4}[=:]\s{0,4})(.*)$/.exec(
          line,
        );
      if (
        m &&
        /[A-Z_]|^[a-z.-]{2,}$/.test(m[2] as string) &&
        !random(m[2] as string, 16) &&
        !lowerKey(m[2] as string) &&
        ((m[3] as string).includes('=') || !(m[1] as string).includes('#'))
      ) {
        const value = (m[4] as string).trim();
        const q = /^["'`]/.exec(value)?.[0];
        if (q && value.indexOf(q, 1) < 0) quote = q;
        out =
          value === '' || value === '""' || value === "''"
            ? line
            : `${m[1]}${m[2]}${m[3]}[redacted: env]`;
      } else if (line.trim() !== '' && !/^\s*#*\s*$/.test(line))
        out = line.trimStart().startsWith('#') ? '# [redacted: env]' : '[redacted: env]';
    }
    if (out === line) return raw;
    redactions.push({ line: k + 1, kind: 'env' });
    return cr ? `${out}\r` : out;
  });
  return redactions.length === 0
    ? { text: input, redactions }
    : { text: lines.join('\n'), redactions };
}

// ---------------------------------------------------------------------------------------------
// The file

/** `INSERT INTO shop.users` or `INSERT INTO ${table}`, up to the names of the columns. */
const INSERT_INTO =
  /\b(?:insert|replace)\s{1,8}(?:[a-z_]{1,14}\s{1,8}){0,2}into\b([\w."'`[\]\\${}+:\s-]{0,120})/gi;
const SQL_VALUES = /values?\b/iy;
const SQL_WORD = /[A-Za-z_$][\w$]*/y;
const SQL_QUOTE = /\\{0,3}["'`]/y;
/** Functions of a database that hash or encrypt their first argument. */
const SQL_HASH =
  /^(?:password|old_password|encrypt|aes_encrypt|des_encrypt|pgp_sym_encrypt|digest|unhex|to_base64|md5|sha_?(?:1|2|224|256|384|512)?|crypt)$/i;
/** `'" + name + "'`: what stands there is code between two strings. */
const SQL_JOINED = /["'`]\s{0,8}(?:[+.&]|\|\|)|^\s{0,8}(?:[+.&]|\|\|)\s/;
/** Longer texts and expressions in a row end the search, so its time stays in step with the line. */
const SQL_TEXT = 4_000;

/** Where the SQL text that begins at `from` ends, or -1. A quote in it is written twice or behind a backslash. */
function sqlTextEnd(text: string, from: number, quote: string): number {
  const part = text.slice(from, from + SQL_TEXT);
  for (let at = part.indexOf(quote); at >= 0; at = part.indexOf(quote, at)) {
    if (part.startsWith(quote, at + quote.length)) at += 2 * quote.length;
    else if (
      quote.length === 1 &&
      /(?<!\\)(?:\\\\){0,8}\\$/.test(part.slice(Math.max(0, at - 18), at))
    )
      at++;
    else return from + at;
  }
  return -1;
}

/** Where the `}` stands that closes the `{` at `at`, or -1. */
function closingBrace(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < Math.min(text.length, at + SQL_TEXT / 4); i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Finds the passwords in `INSERT INTO users (name, password) VALUES ('...', '...')` that stands in source code: the
 * value at the place of a column that is named after a secret. `SqlRows` reads files of SQL, where any value can be
 * private. The statement can run over several lines and strings; whatever does not belong to one ends it.
 */
class InsertInCode {
  private step: 'none' | 'open' | 'columns' | 'values' | 'row' | 'cells' | 'after' = 'none';
  private columns: (Name | null)[] = [];
  private column = 0;
  /** The brackets open in a cell: `MD5('...')`. */
  private calls: { name: string; index: number }[] = [];
  /** Behind the end of one string and before the next one. */
  private outside = false;

  /** Whether the next line belongs to a statement that began before it. */
  get active(): boolean {
    return this.step !== 'none';
  }

  line(text: string): Cut[] {
    const cuts: Cut[] = [];
    for (let i = 0; i < text.length; ) {
      if (this.step === 'none') {
        INSERT_INTO.lastIndex = i;
        const start = INSERT_INTO.exec(text);
        if (!start) break;
        i = INSERT_INTO.lastIndex;
        this.step = 'open';
        this.outside = ((start[1] as string).match(/["'`]/g) ?? []).length % 2 === 1;
      } else i = this.step === 'cells' ? this.cell(text, i, cuts) : this.between(text, i);
    }
    return cuts;
  }

  /** Reads one mark or word outside a row and returns where to go on. */
  private between(text: string, i: number): number {
    const c = text[i] as string;
    if (/["'`]/.test(c)) {
      // The name of a column has two of them, so they end no string.
      this.outside = !this.outside;
      return i + 1;
    }
    if (/[\s\\+.&]/.test(c)) return i + 1;
    const note = sqlNote(text, i, this.outside);
    if (note >= 0) return note;
    if (this.step === 'columns') {
      const word = matchAt(SQL_WORD, text, i)?.[0];
      // `(name, " + more + ")`: from there on nobody knows which column is which.
      if (word !== undefined && (!this.outside || /["'`]/.test(text[i - 1] ?? ''))) {
        this.columns[this.column] = classify(word);
        return i + word.length;
      }
      if (c === ',') this.column++;
      else if (c === ')')
        this.step = this.columns.some((name) => name && !name.about) ? 'values' : 'none';
      else if (c !== '[' && c !== ']') this.step = 'none';
      return i + 1;
    }
    if (c === '(' && (this.step === 'open' || this.step === 'row')) {
      if (this.step === 'open') this.columns = [];
      this.step = this.step === 'open' ? 'columns' : 'cells';
      this.column = 0;
      this.calls = [];
      return i + 1;
    }
    if (this.step === 'values' && matchAt(SQL_VALUES, text, i)) {
      this.step = 'row';
      return SQL_VALUES.lastIndex;
    }
    // `"... VALUES (?, ?)", [name, hash]`: the next argument is no row.
    if (this.step === 'after' && c === ',' && !this.outside) {
      this.step = 'row';
      return i + 1;
    }
    this.step = 'none';
    return i;
  }

  /** The same inside a row. */
  private cell(text: string, i: number, cuts: Cut[]): number {
    const c = text[i] as string;
    if (this.outside) {
      if (/["'`]/.test(c)) this.outside = false;
      else if (c === ';') this.step = 'none';
      return i + 1;
    }
    if (c === '$' && text[i + 1] === '{') {
      const end = closingBrace(text, i + 1);
      if (end < 0) this.step = 'none';
      return end < 0 ? i + 2 : end + 1;
    }
    const word = matchAt(SQL_WORD, text, i)?.[0];
    if (word !== undefined) {
      if (text[i + word.length] === '(') {
        this.calls.push({ name: word, index: 0 });
        return i + word.length + 1;
      }
      return i + word.length;
    }
    const note = sqlNote(text, i, false);
    if (note >= 0) return note;
    const quote = matchAt(SQL_QUOTE, text, i)?.[0];
    if (quote !== undefined) {
      const from = i + quote.length;
      const to = sqlTextEnd(text, from, quote);
      const call = this.calls.at(-1);
      if (to >= 0) {
        if (!call || (call.index === 0 && SQL_HASH.test(call.name)))
          this.judge(text, from, to, cuts);
        return to + quote.length;
      }
      // The string ends here, and the row goes on in the next one.
      if (/^\s*(?:[+.&\\]|\|\||$)/.test(text.slice(from, from + 40))) this.outside = true;
      else this.step = 'none';
      return from;
    }
    if (c === '(') this.calls.push({ name: '', index: 0 });
    else if (c === ')') {
      if (this.calls.length === 0) this.step = 'after';
      this.calls.pop();
    } else if (c === ',') {
      const call = this.calls.at(-1);
      if (call) call.index++;
      else this.column++;
    } else if (c === ';') this.step = 'none';
    return i + 1;
  }

  private judge(text: string, from: number, to: number, cuts: Cut[]): void {
    const name = this.columns[this.column];
    if (!name) return;
    const value = text.slice(from, to);
    const joined = value.search(SQL_JOINED);
    const own = joined < 0 ? value : value.slice(0, joined);
    if (own !== '' && !DATE.test(own) && hideInCode(name, own, 'given'))
      cuts.push([from, from + own.length, 'assignment']);
  }
}

/** Where a comment that begins at `at` ends on this line, or -1. Outside a string it is one of the language around it. */
function sqlNote(text: string, at: number, outside: boolean): number {
  if (text.startsWith('--', at) || (outside && (text.startsWith('//', at) || text[at] === '#')))
    return text.length;
  if (!text.startsWith('/*', at)) return -1;
  const end = text.indexOf('*/', at + 2);
  return end < 0 ? text.length : end + 2;
}

/**
 * A line in which none of these is found has nothing to hide, unless the lines before it left
 * something open. Most of a file is passed over here, so these are as few and as short as they can be.
 */
const CANDIDATES: readonly RegExp[] = [
  new RegExp(
    `${ANY_TOKEN}|PRIVATE KEY|Static key|Private-Lines|["'\`][A-Za-z0-9+/_-]{24}|[iI](?:dentified|DENTIFIED)|\\s-[uUpa]\\s?|--user|--proxy-user|["'\`]-[pa]["'\`]`,
    'g',
  ),
  // password, passphrase, passcode, pwd, secret, credential, token, key: the parts that all of `NAME_HINT` has.
  /ke[yn]|pass|pwd|cre[td]|jwt\.|hmac|cookiePa/gi,
  NUMBER_HINT,
  /"""|'''/g,
  /insert\s|replace\s{1,8}into/gi,
];
const SQL_CANDIDATES: readonly RegExp[] = [...CANDIDATES, /insert|replace\s|copy\s|create\s/gi];

/** `name: DB_PASSWORD`, `<key>MapsAPIKey</key>`, `variable "db_password" {`: the value is given on a line below. */
const PAIR_NAME =
  /^\s*(?:-\s+)?\{?\s*["']?(?:name|key|id|variable|parameterkey|parameter_key)["']?\s{0,40}[:=]\s{0,40}["']?([\w.$/-]{3,120})["']?\s*,?\s*$/i;
const PAIR_ELEMENT = /^\s*<(?:key|name)>([^<>]{3,120})<\/(?:key|name)>\s*$/i;
const PAIR_BLOCK = /^\s*variable\s+"([\w-]{3,120})"\s*\{\s*$/;
const PAIR_VALUE =
  /^\s*(?:-\s+)?["']?(?:value|default|default_?value|parameter_?value)["']?\s{0,40}[:=]\s{0,40}/i;
const PAIR_VALUE_ELEMENT = /^(\s*<(?:string|value)>)([^<]*)/i;
/** Whether a line gives only the name, or only the value, of a pair that is written on two lines. */
export function pairLine(line: string): 'name' | 'value' | null {
  if (line.length > 400) return null;
  if (PAIR_NAME.test(line) || PAIR_ELEMENT.test(line) || PAIR_BLOCK.test(line)) return 'name';
  return PAIR_VALUE.test(line) || PAIR_VALUE_ELEMENT.test(line) ? 'value' : null;
}

/** `function dbPassword() {`, `def get_password():`: what it hands out stands on a line below. */
const FUNCTION_START =
  /(?:^|[\s.])([A-Za-z_$][\w$]{2,80})(?:\s?[=:]\s?(?:async\s?|function\s?){0,2})?\s?\([^()]{0,200}\)[^(){}"'`;]{0,60}[{:]\s*$/;
const RETURN_TEXT = /^\s*return\s+(?=[rbfuRBFU]?["'`])/;

/** A key with nothing after it, or with a YAML block (`|`, `>`), whose value stands on the lines below. */
const EMPTY_SETTING =
  /^(\s*)(?:-\s+)?["']?([\w.$-]{3,200})["']?\s{0,8}:\s*(?:([|>])[-+]?\d*\s*|\{\s*)?(?:#.*)?$/;
/** One of several secrets below their common name: `ann: tulip`, `"ann": "tulip",`. */
const NAMED_ITEM =
  /^(\s*(?:-\s+)?(?:["']([\w.@$/ -]{1,120})["']\s{0,4}:\s*|([\w.@$/ -]{1,120}?)\s{0,4}:\s+))(["']?)([^\s"'{[|>].*?)\4(\s*,?\s*(?:\s#.*)?)$/;
/** `NPM_TOKEN=${{ secrets.NPM_TOKEN }}` in a block of text. */
const BLOCK_ENTRY = /^\s*(?:-\s+)?["']?[A-Za-z_][\w.-]{0,120}\s?[=:]\s?(.*?)["']?\s*$/;
/** Kubernetes: which secret of a store becomes which entry. Its `secretKey` is the name of the entry. */
const EXTERNAL_SECRET = /^kind:\s*["']?(?:Cluster)?ExternalSecret["']?\s*$/m;
const ENTRY_NAME = /^\s*(?:-\s+)?secretKey:\s*["']?([\w.-]{1,120})["']?\s*(?:#.*)?$/;

function countNewlines(s: string, from: number, to: number): number {
  let n = 0;
  for (let i = s.indexOf('\n', from); i >= 0 && i < to; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

function unique(redactions: Redaction[]): Redaction[] {
  return redactions.filter(
    (r, i) => i === 0 || r.line !== redactions[i - 1]?.line || r.kind !== redactions[i - 1]?.kind,
  );
}

const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;

/** The text with a mark in place of each cut. */
function hideCuts(text: string, cuts: Cut[], kinds: string[]): string {
  let shown = '';
  let from = 0;
  // What stands behind a quote without a partner was read twice.
  for (const [start, stop, kind] of cuts.sort((a, b) => a[0] - b[0])) {
    // A value that ends inside a mark (`--password=[redacted: assignment]`) is that mark, or goes on to the end of it.
    const mark = start + text.slice(start, stop).lastIndexOf('[redacted:');
    const end =
      mark < start
        ? stop
        : Math.max(stop, mark + (HIDDEN.exec(text.slice(mark, mark + 40))?.[0].length ?? 0));
    if (start < from) {
      from = Math.max(from, end);
      continue;
    }
    if (
      mark === start &&
      end - start <= 40 &&
      HIDDEN.exec(text.slice(start, end))?.[0].length === end - start
    )
      continue;
    shown += `${text.slice(from, start)}[redacted: ${kind}]`;
    from = end;
    kinds.push(kind);
  }
  return shown + text.slice(from);
}

/** `"""` and `'''` begin a text over several lines in Python, Java, Kotlin, Swift and others. */
const LONG_QUOTE = /"""|'''/;

/** The parts of a line that stand in such a text. `quote`: the marks of one that began on an earlier line, or of one that goes on. */
function longTexts(
  line: string,
  quote: string | null,
): { parts: [from: number, to: number][]; quote: string | null } {
  const parts: [number, number][] = [];
  const lone = new Set<number>();
  // A comment tells of quotes without opening a text for the lines below. `7 // 2` looks like one.
  let comment = false;
  let from = 0;
  for (let i = 0; quote !== null || i < line.length; ) {
    if (quote !== null) {
      const end = line.indexOf(quote, from);
      parts.push([from, end < 0 ? line.length : end]);
      if (end < 0) break;
      quote = null;
      i = end + 3;
      continue;
    }
    const c = line.charCodeAt(i);
    if (
      (c === 35 && /^\s?$/.test(line[i - 1] ?? '')) ||
      (c === 47 && line.charCodeAt(i + 1) === 47)
    )
      comment = true;
    if (c === 92) i += 2;
    else if (!isQuote(c) || lone.has(c) || (c === 39 && inShortForm(line, i))) i++;
    else if (c !== 96 && line.charCodeAt(i + 1) === c && line.charCodeAt(i + 2) === c) {
      quote = line.slice(i, i + 3);
      from = i + 3;
    } else {
      const end = closing(line, i);
      if (end < 0) lone.add(c);
      i = Math.max(i, end) + 1;
    }
  }
  return { parts, quote: comment ? null : quote };
}

/** `TOKEN=tulip99`, also behind `export` and in `a=1;TOKEN=tulip99`. */
const LONG_ENTRY = /([\w.$-]{3,120})(=|:\s{0,4})(?=([^;&\s]{4,200}))/g;

export function redact(
  input: string,
  options: RedactOptions = {},
): { text: string; redactions: Redaction[] } {
  const mode = options.data ?? false;
  if (mode === 'names') return redactNames(input);
  const sql =
    mode === 'table' && /^\s*(?:insert|copy|create|replace)\s/im.test(input) ? new SqlRows() : null;
  if (
    mode === 'table' &&
    !sql &&
    !/(?:^|\n)\s*(?:--|\/\*|select|alter|drop|grant|update|begin|set|with)\b/i.test(input)
  )
    return redactCsv(input);
  const inserts = sql ? null : new InsertInCode();
  const reading: Reading =
    mode === true
      ? 'settings'
      : mode === 'shell'
        ? 'shell'
        : mode === 'text' || mode === 'note'
          ? mode
          : 'code';
  const settings = reading === 'settings' || reading === 'text';
  const candidates = sql ? SQL_CANDIDATES : CANDIDATES;
  /** Where each candidate is found next. */
  const found = candidates.map(() => -1);

  const redactions: Redaction[] = [];
  let out = '';
  let copied = 0;
  let lineNo = 1;
  let counted = 0;

  let key: KeyState = NO_KEY;
  /** The lines of a YAML block or of a plain value below its key, more indented than the key. */
  let below: { name: Name; indent: number; block: boolean } | null = null;
  let carry: Carry | null = null;
  /** `inBlock`: the value stands somewhere before the closing bracket (`variable "db_password" {`). */
  let pair: { name: Name; left: number; inBlock: boolean } | null = null;
  /** Finds a PIN and its like. */
  const numbers = new NumberReader(input);
  /** The function a line stands in, when its name says that it hands out a secret. */
  let gives: { name: Name; left: number } | null = null;
  /** The password columns of a Markdown table. `ruled`: the line below its heading was seen. */
  let columns: { at: number[]; ruled: boolean } | null = null;
  /** A text of three quotes that began on an earlier line. `name`: the secret its first line began with, which a bare line goes on with. */
  let long = null as { quote: string; name: Name | null } | null;
  const items = new ItemAfterOption();
  /** The end of what was shown up to `copied`. The text that is shown, so that a second pass looks as far back as the first. */
  let recent = '';
  const textBefore = (start: number): string =>
    (recent + input.slice(Math.max(copied, start - COMMAND_BEFORE), start)).slice(-COMMAND_BEFORE);
  const external = mode === true && EXTERNAL_SECRET.test(input);

  /** One line, without its line break. */
  const read = (line: string, kinds: string[]): string => {
    if (below !== null) {
      const indent = indentOf(line);
      if (line.trim() === '') return line;
      if (
        indent > below.indent ||
        (!below.block && indent === below.indent && /^\s*-\s/.test(line))
      ) {
        const { name, block } = below;
        if (block) {
          const text = line.trim();
          if (
            (name.about && harmless(text)) ||
            ownText(text, 'quoted') === null ||
            ownText(BLOCK_ENTRY.exec(text)?.[1] ?? '-', 'quoted') === null
          )
            return line;
          kinds.push('assignment');
          return `${line.slice(0, indent)}[redacted: assignment]`;
        }
        const own = name.many ? NAMED_ITEM.exec(line) : null;
        if (own) {
          const quote = own[4] as string;
          if (
            noSecretKey(own[2] ?? own[3] ?? '') ||
            !hideInData(
              name,
              own[5] as string,
              quote !== '' ? 'quoted' : 'plain',
              reading === 'text',
            )
          )
            return readRest(line, kinds);
          kinds.push('assignment');
          return `${own[1]}${quote}[redacted: assignment]${quote}${own[6]}`;
        }
        const item = /^(\s*(?:-\s+)?)(["']?)([^\s"'].*?)\2\s*$/.exec(line);
        const isItem = /^\s*-\s/.test(line);
        if (!isItem && !name.many) below = null;
        const value = item?.[3] ?? '';
        if (
          item &&
          !/^["']?[\w.$/-]+(?:["']\s*:|\s*:(?:\s|$))|^[{[]/.test(value) &&
          (isItem
            ? hideInCode(name, value, 'compared')
            : hideInData(name, value, item[2] !== '' ? 'quoted' : 'plain', reading === 'text'))
        ) {
          kinds.push('assignment');
          return `${item[1]}${item[2]}[redacted: assignment]${item[2]}`;
        }
      } else below = null;
    }
    return readRest(line, kinds);
  };
  /** A secret of digits: the other rules take a bare number for a number. They have read the whole value before. */
  const hideNumbers = (
    text: string,
    kinds: string[],
    lineStart: number,
    lineEnd: number,
  ): string => {
    let out = '';
    let from = 0;
    for (const [start, end] of numbers.read(text, lineStart, lineEnd)) {
      out += `${text.slice(from, start)}[redacted: assignment]`;
      from = end;
      kinds.push('assignment');
    }
    return out + text.slice(from);
  };
  /** The same for a line that is not part of a list or a block of secrets. */
  const readRest = (line: string, kinds: string[]): string => {
    if (key.in !== 'none') {
      const k = redactKeyLine(line, key);
      key = k.next;
      if (k.hidden) {
        kinds.push('private-key');
        return k.text;
      }
    }
    let text = line;
    if (PEM_HINT.test(text) && PEM_BEGIN.test(text)) {
      const k = redactKeyHeader(text);
      const mark = text.length <= FRAMED_LINE ? PEM_BEGIN.exec(text) : null;
      key = k.open
        ? {
            in: 'text',
            frame: mark ? frameOf(text, mark.index, mark.index + mark[0].length) : '',
            left: mark ? FRAME_LINES : 0,
          }
        : NO_KEY;
      text = k.text;
      kinds.push('private-key');
    } else if (/^\s*Private-Lines: \d+\s*$/.test(text)) key = { in: 'text', frame: '', left: 0 };

    if (sql) {
      const s = sql.line(text);
      if (s.hidden) kinds.push('personal');
      text = s.text;
    }
    if (inserts) text = hideCuts(text, inserts.line(text), kinds);
    text = redactTokens(text, kinds);
    text = redactCommands(text, kinds);
    if (!settings && text.length < 4_000 && /^\s*\|/.test(text)) {
      const cells = text.split('|');
      if (columns && !columns.ruled)
        columns = /^[\s|:-]*-[\s|:-]*$/.test(text) ? { at: columns.at, ruled: true } : null;
      let hide = columns?.at ?? [];
      if (columns === null) {
        const at = cells.flatMap((c, k) => (passwordLabel(c) ? [k] : []));
        if (at.length > 0) columns = { at, ruled: false };
        // `| Password | tulip2024 |`: the label and what it is about stand side by side.
        hide = at.map((k) => k + 1);
      }
      for (const k of hide) {
        const value = (cells[k] ?? '').replace(/^[\s*_`]+|[\s*_`]+$/g, '');
        if (value.length < 4 || /\s/.test(value) || !looksPassword(value)) continue;
        cells[k] = (cells[k] as string).replace(value, () => '[redacted: assignment]');
        kinds.push('assignment');
      }
      text = cells.join('|');
    } else columns = null;

    const hinted = NAME_HINT.test(text);
    if (carry?.quote) {
      // Inside a string that began on an earlier line.
      const end = text.indexOf(carry.quote);
      const value = text.slice(0, end < 0 ? text.length : end);
      const { open } = carry;
      const trimmed = value.trim();
      carry = end >= 0 || carry.lines >= MAX_CARRY ? null : { ...carry, lines: carry.lines + 1 };
      if (trimmed !== '' && open.some((o) => hideLine(o.name, trimmed))) {
        kinds.push('assignment');
        return `${value.slice(0, value.length - value.trimStart().length)}[redacted: assignment]${text.slice(value.trimEnd().length)}`;
      }
      return text;
    }
    let before: Carry | null = null;
    if (carry !== null) {
      if (text.trim() === '' && carry.lines < MAX_CARRY) {
        carry.lines++;
        return text;
      }
      if (carry.lines < MAX_CARRY && (carry.due || /^\s*(?:["'`]|[.?:|+&=,]|or\b)/.test(text)))
        before = carry;
      carry = null;
    }

    let begin: { name: Name; at: number } | null = null;
    if (pair !== null) {
      const element = PAIR_VALUE_ELEMENT.exec(text);
      const value = element ? null : PAIR_VALUE.exec(text);
      const { name, inBlock } = pair;
      pair =
        pair.left > 1 && !element && !value && !(inBlock && /^\}/.test(text))
          ? { name, left: pair.left - 1, inBlock }
          : null;
      if (
        element &&
        hideInData(
          name,
          (element[2] as string).trim(),
          'quoted',
          /\s/.test((element[2] as string).trim()),
        )
      ) {
        kinds.push('assignment');
        return `${element[1]}[redacted: assignment]${text.slice(element[0].length)}`;
      }
      if (value) begin = { name, at: value[0].length };
    }
    if (gives !== null) {
      const returned = RETURN_TEXT.exec(text);
      if (returned) begin = { name: gives.name, at: returned[0].length };
      gives =
        gives.left > 1 && !returned && !/^\s*\}/.test(text)
          ? { name: gives.name, left: gives.left - 1 }
          : null;
    }
    if (hinted && !settings && text.length < 400) {
      const start = FUNCTION_START.exec(text);
      const name = start ? classify(start[1] as string, true) : null;
      if (name && !name.about) gives = { name, left: 4 };
    }
    if (hinted && text.length < 400) {
      const m = PAIR_NAME.exec(text) ?? PAIR_ELEMENT.exec(text) ?? PAIR_BLOCK.exec(text);
      const name = m ? classify((m[1] as string).split('/').at(-1) as string) : null;
      if (name) {
        const inBlock = PAIR_BLOCK.test(text);
        pair = { name, left: inBlock ? MAX_CARRY : 3, inBlock };
        return text;
      }
      if (
        external &&
        ENTRY_NAME.test(text) &&
        !random(ENTRY_NAME.exec(text)?.[1] ?? '', 16) &&
        !lowerKey(ENTRY_NAME.exec(text)?.[1] ?? '')
      )
        return text;
      if (settings) {
        const empty = EMPTY_SETTING.exec(text);
        const own = empty ? classify(empty[2] as string) : null;
        if (empty && own && !own.weak && (own.many || !/\{\s*$/.test(text))) {
          if (empty[3] !== undefined || !own.about)
            below = {
              name: own,
              indent: (empty[1] as string).length,
              block: empty[3] !== undefined,
            };
          return text;
        }
      }
    }
    if (
      !hinted &&
      before === null &&
      begin === null &&
      (settings || !SIGNS.test(text)) &&
      !/["'`][A-Za-z0-9+/_-]{24}/.test(text)
    )
      return text;

    // A second pass over the result has to change nothing, so a line whose quotes stand otherwise by then is read until it does.
    for (let pass = 0; pass < (line.length > READ_AGAIN ? 1 : MAX_PASSES); pass++) {
      const cuts: Cut[] = [];
      const left = findValues(text, reading, before, cuts, 0, begin, mode === 'labels');
      if (!settings) carry = left;
      const shown = hideCuts(text, cuts, kinds);
      if (shown === text) break;
      text = shown;
      if (!cuts.some((c) => c[3])) break;
    }
    return text;
  };

  /** A comment between a name and its value is read by itself, and the value is still due after it. */
  const readNext = (line: string, kinds: string[]): string => {
    const held = carry;
    if (
      held === null ||
      held.quote !== null ||
      held.block ||
      held.lines >= MAX_CARRY ||
      !ONLY_COMMENT.test(line)
    )
      return read(line, kinds);
    carry = null;
    const text = read(line, kinds);
    carry = { ...held, lines: held.lines + 1 };
    return text;
  };

  /**
   * A text of three quotes holds settings, an example or an explanation. Its first line is read as the inside of a
   * string: as code, `"""TOKEN=tulip99` gives one variable the value of another. On the lines below only
   * `TOKEN=tulip99` is a setting, as `token: OAuth2 token to use` explains a parameter.
   */
  const readLong = (line: string, kinds: string[]): string => {
    const text = readNext(line, kinds);
    if (reading !== 'code' || (long === null && !LONG_QUOTE.test(line))) return text;
    const before = long;
    const cuts: Cut[] = [];
    let name = before?.name ?? null;
    for (const [from, to] of longTexts(text, before?.quote ?? null).parts) {
      const part = text.slice(from, to);
      const first = before === null || from > 0;
      if (first) {
        name = null;
        findValues(part, 'string', null, cuts, from, null, false, 1);
      }
      const entry = part.trim().replace(/^export\s+/, '');
      if (entry === '' || entry.length > LONG_LINE) continue;
      const at = from + part.indexOf(entry);
      // What goes on below `TOKEN=tulip99` without a name of its own belongs to it.
      if (!first && name !== null && !/^[\w.$-]+[=:](?!=*$)/.test(entry) && hideLine(name, entry))
        cuts.push([at, at + entry.length, 'assignment']);
      for (const m of entry.matchAll(LONG_ENTRY)) {
        const own = classify(m[1] as string);
        // `["TOKEN=tulip99"]` ends at its own quote.
        const mark = entry[m.index - 1] ?? '';
        const value =
          '"\'`'.includes(mark) && mark !== ''
            ? ((m[3] as string).split(mark, 1)[0] as string)
            : (m[3] as string);
        if (!own || own.about || value.length < 4 || ownText(value, 'code') === null) continue;
        if (first) name = own;
        const start = at + m.index + m[0].length;
        // The name of a variable, or a value right before the closing marks: as good as quoted.
        const quoted =
          /^[A-Z][A-Z\d_]*$/.test(m[1] as string) ||
          (start + value.length === to && to < text.length);
        const given =
          m[2] === '='
            ? hideLine(own, value) ||
              (quoted && !saysWhat(value) && hideInString(own, value, false))
            : random(value, 12) || lowerKey(value);
        if (given || (first && (hideLine(own, value) || hideLine(own, entry))))
          cuts.push([start, start + value.length, 'assignment']);
      }
    }
    const { quote } = longTexts(line, before?.quote ?? null);
    long = quote === null ? null : { quote, name };
    return hideCuts(text, cuts, kinds);
  };

  for (let at = 0; at < input.length; ) {
    let start = at;
    if (
      key.in === 'none' &&
      below === null &&
      carry === null &&
      pair === null &&
      !numbers.open &&
      gives === null &&
      columns === null &&
      !sql?.active &&
      !long?.name &&
      !inserts?.active &&
      !items.open
    ) {
      let next = input.length;
      for (let k = 0; k < candidates.length; k++) {
        if ((found[k] as number) < at) {
          const pattern = candidates[k] as RegExp;
          pattern.lastIndex = at;
          found[k] = pattern.exec(input)?.index ?? input.length;
        }
        next = Math.min(next, found[k] as number);
      }
      if (next === input.length) break;
      // A match that begins with a line break (`\s-p`) belongs to the line after it.
      start =
        input[next] === '\n' ? next + 1 : next === 0 ? 0 : input.lastIndexOf('\n', next - 1) + 1;
    }
    let end = input.indexOf('\n', start);
    if (end < 0) end = input.length;
    at = end + 1;
    const cr = end > start && input.charCodeAt(end - 1) === 13;
    const line = input.slice(start, cr ? end - 1 : end);
    const kinds: string[] = [];
    // The items come last: what the other rules read as a name (`"--password", "pin": 4829`) must still stand there for them.
    const text = items.line(
      hideNumbers(readLong(line, kinds), kinds, start, end),
      reading,
      textBefore(start),
      kinds,
    );
    if (kinds.length === 0) continue;
    lineNo += countNewlines(input, counted, start);
    counted = start;
    out += input.slice(copied, start) + text + (cr ? '\r' : '');
    recent = (textBefore(start) + text.slice(-COMMAND_BEFORE)).slice(-COMMAND_BEFORE);
    copied = end;
    for (const kind of kinds) redactions.push({ line: lineNo, kind });
  }
  if (redactions.length === 0) return { text: input, redactions: [] };
  return { text: out + input.slice(copied), redactions: unique(redactions) };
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

// ---------------------------------------------------------------------------------------------
// Code that was hidden with a secret

/**
 * What the hidden text held besides the secret, so that whoever lists the calls of a repository can
 * say that one may be missing. The text itself is never kept. From least to most:
 * - `read`: a value is filled in (`${user}`);
 * - `call`: something is called (`${encode(user)}`), by a name that the rest of the file also holds,
 *   as it has to be imported or declared there;
 * - `member`: a call on something (`vault.open(id)`): that name need not stand anywhere else;
 * - `import`: a module is loaded.
 */
export const HIDDEN_CODE = ['read', 'call', 'member', 'import'] as const;
export type HiddenCode = (typeof HIDDEN_CODE)[number];

const MARKER = /\[redacted: [\w-]+\]/;
const KEY_MARKS = /-{4,5} ?(?:BEGIN|END) [\w ]{0,60}-{4,5}/g;
const KEY_FIELD =
  /^[\s"'`>|*#+/-]*(?:Proc-Type|DEK-Info|Version|Comment|Subject|Key-Type|Private-Lines|Private-MAC)\s?:/i;
/** What a line of key text never holds, whatever quotes, joins and list marks stand around it. */
const NOT_KEY_TEXT = /[^A-Za-z0-9+/=\s"'`>|*#.;,\\&)-]|[A-Za-z0-9]\s+[A-Za-z0-9]/;
/** Functions of the language that nobody declares again, and the one method every value has. */
const OF_THE_LANGUAGE =
  /(?<![\w$.])(?:encodeURIComponent|encodeURI|String|JSON\.stringify|Buffer\.from)\s{0,8}\(|\.toString\(/g;
const LOADS = /\bimport\b|\brequire\s{0,8}\(|\bfrom\s{0,8}["']/;
const MEMBER_CALL =
  /(?:\.\s{0,8}[\p{ID_Start}$_#][\p{ID_Continue}$]*|\])\s{0,8}(?:<[^<>()]{0,100}>\s{0,8})?(?:\?\.\s{0,8})?\(/u;
const UNSURE_CODE =
  /(?<![\w$])[A-Za-z_$][\w$]*(?:\?\.)?\(|^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*){2,}/;

function codeIn(text: string): HiddenCode {
  if (LOADS.test(text)) return 'import';
  const own = text.replace(OF_THE_LANGUAGE, ' ');
  if (MEMBER_CALL.test(own)) return 'member';
  // A tag right before a template is a call too.
  return /\(|[\w$]`|\bnew\s/.test(own) ? 'call' : 'read';
}

/** The parts of a line that were hidden: what stands between the parts that were kept. */
function hiddenParts(raw: string, shown: string): string[] {
  const kept = shown.split(MARKER);
  const last = kept.at(-1) as string;
  if (kept.length < 2 || !raw.startsWith(kept[0] as string) || !raw.endsWith(last)) return [raw];
  const out: string[] = [];
  let from = (kept[0] as string).length;
  const end = raw.length - last.length;
  for (let i = 1; i < kept.length - 1; i++) {
    const at = raw.indexOf(kept[i] as string, from);
    if (at < 0 || at > end) return [raw];
    out.push(raw.slice(from, at));
    from = at + (kept[i] as string).length;
  }
  out.push(raw.slice(from, Math.max(from, end)));
  return out;
}

/** Where code begins in a text: `${run(a)}`, `#{run(a)}` in Ruby, `\(run(a))` in Swift, `{$a->run()}` in PHP. Python and C# mark the text. */
const CODE_IN_TEXT = /[$#]\{|\\\(|\{(?=\$)/;

function hiddenCode(raw: string, shown: string, isKey: boolean): HiddenCode | null {
  let most = -1;
  const note = (code: HiddenCode | null): void => {
    if (code !== null) most = Math.max(most, HIDDEN_CODE.indexOf(code));
  };
  const kept = shown.split(MARKER);
  for (const [at, part] of hiddenParts(raw, shown).entries()) {
    if (!isKey) {
      // In a string only what is filled in is code.
      const filled =
        CODE_IN_TEXT.exec(part) ??
        (/(?<![\w$])(?:[rR]?[fF][rR]?|\$@?)["']{1,3}$/.test(kept[at] ?? '')
          ? /\{/.exec(part)
          : null);
      if (filled) note(codeIn(part.slice(filled.index + filled[0].length)));
      // Outside one a call or a chain of names (`password=run(req.body`) can be a password as well as code.
      else if (!/["'`]$/.test(kept[at] ?? '') && UNSURE_CODE.test(part)) note(codeIn(part));
      continue;
    }
    const rest = part.replace(KEY_MARKS, '');
    if (!NOT_KEY_TEXT.test(rest) || KEY_FIELD.test(rest) || /^\s*(?:\/\/|\/?\*)/.test(rest))
      continue;
    const code = codeIn(rest);
    // `const KEY = "-----BEGIN` holds no call. A line of code below a header can hand on any name of the file.
    if (code !== 'read' || rest === part) note(code === 'read' ? 'call' : code);
  }
  return most < 0 ? null : (HIDDEN_CODE[most] as HiddenCode);
}

/** `redact` for a file that is kept: it also notes on each redaction whether code was hidden with the secret. */
export function redactFile(
  input: string,
  options: RedactOptions = {},
): { text: string; redactions: Redaction[] } {
  const out = redact(input, options);
  const mode: unknown = options.data ?? false;
  if (out.redactions.length === 0 || (mode !== false && mode !== 'labels')) return out;
  const keys = new Set(out.redactions.filter((r) => r.kind === 'private-key').map((r) => r.line));
  const codes = new Map<number, HiddenCode>();
  let line = 1;
  let rawAt = 0;
  let shownAt = 0;
  const lineFrom = (text: string, at: number): number => {
    const end = text.indexOf('\n', at);
    return end < 0 ? text.length : end;
  };
  for (const r of out.redactions) {
    if (r.line < line) continue;
    for (; line < r.line; line++) {
      rawAt = lineFrom(input, rawAt) + 1;
      shownAt = lineFrom(out.text, shownAt) + 1;
    }
    const rawEnd = lineFrom(input, rawAt);
    const shownEnd = lineFrom(out.text, shownAt);
    const code = hiddenCode(
      input.slice(rawAt, rawEnd),
      out.text.slice(shownAt, shownEnd),
      keys.has(line),
    );
    if (code !== null) codes.set(line, code);
    line++;
    rawAt = rawEnd + 1;
    shownAt = shownEnd + 1;
  }
  if (codes.size === 0) return out;
  return {
    text: out.text,
    redactions: out.redactions.map((r) =>
      codes.has(r.line) ? { ...r, code: codes.get(r.line) as HiddenCode } : r,
    ),
  };
}
