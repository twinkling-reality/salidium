import { givenIn, inParts, isSecretName } from './givenSecrets.ts';
import type { KnownValues } from './knownValues.ts';
import { inOpenPath, inOpenPaths } from './openPaths.ts';
import { OWN_KEY, ownKeys, qrCodes } from './ownKeys.ts';
import { PEM_MARK, privateKeys } from './privateKeys.ts';

/**
 * Deterministic, zero-network secret redaction. Seeded from gitleaks' high-signal vendor rules
 * (regexes normalized for JS) plus a conservative keyword+value+entropy rule. Applied at ingest
 * to everything Salidium persists or broadcasts. Redacts spans only, keeps a type-identifying
 * prefix and a short tail so a reader still understands *what* was there, and numbers repeated
 * secrets consistently within a session so co-reference survives.
 */

export interface RedactionFinding {
  ruleId: string;
  start: number;
  end: number;
  /** Where the secret stood in the text that was given. */
  from: number;
  to: number;
}

export interface RedactionResult {
  text: string;
  findings: RedactionFinding[];
}

interface Rule {
  id: string;
  label: string;
  pattern: RegExp;
  /** Capture group index holding the secret; 0 = whole match. */
  group: number;
  entropy?: number;
  keywords: string[];
  /**
   * Reads the value after a credential key instead of taking a capture group: `pattern` then
   * matches only the key and its separator, and the value is scanned by `keyedValue`.
   */
  keyed?: 'header' | 'generic';
  /**
   * Judges a whole run of token characters. `pattern` then matches the run to its end, so a run is
   * read once: a pattern that has to find its own end inside the run starts again at every prefix
   * the run repeats, which is quadratic, or cubic with a marker in the middle.
   */
  wholeRun?: (run: string) => boolean;
  /** Finds its own spans instead of matching `pattern`. */
  scan?: (text: string) => Candidate[];
}

interface Span {
  start: number;
  end: number;
  ruleId: string;
  label: string;
  secret: string;
}

/** A secret found in the text: the span replaced, and the value it is numbered and judged by. */
interface Candidate {
  start: number;
  end: number;
  secret: string;
  entropy?: number;
  /** The value proved itself a credential, so no allowlist or entropy bar applies. */
  certain?: boolean;
  /** The key names a credential, so an identifier such as a UUID is one too. */
  named?: boolean;
  /** Letters alone are enough here, because no code would stand in this place. */
  wordsCount?: boolean;
  /** The value of the key after an empty one: whatever is not a plain setting is a secret. */
  listed?: boolean;
}

/**
 * A token ends where token characters stop.
 *
 * This was a list of the characters a secret was expected to be followed by — a quote, a bracket,
 * whitespace, an escaped newline, end of input. A URL query string is none of those: a JWT in one
 * is followed by `&`, and the rule that exists to catch exactly that never fired. Enumerating the
 * terminators means every delimiter nobody thought of is a hole.
 *
 * Stated the other way round it is closed by construction, and still does the job the enumeration
 * was for: refusing to match a prefix of a longer token. A full stop belongs to the token only when
 * more of it follows, since it also ends a sentence.
 */
const TERM = String.raw`(?!\.*[A-Za-z0-9_~+/=-])`;
const TOKEN_GOES_ON = /\.*[A-Za-z0-9_~+/=-]/y;

/** The marker inside every OpenAI key, with at least twenty characters on each side of it. */
function isOpenAiKey(run: string): boolean {
  const prefix = /^sk-(?:proj|svcacct|admin)-/.exec(run)?.[0];
  if (prefix === undefined) return true; // the older form, whose length the pattern fixes
  const marker = run.indexOf('T3BlbkFJ', prefix.length + 20);
  return marker >= 0 && run.length - (marker + 8) >= 20;
}

/** A whole key has a fixed ending. One that was cut has not, and still shows by its randomness. */
function isAnthropicKey(run: string): boolean {
  if (/^sk-ant-(?:api|admin)\d{2}-[a-zA-Z0-9_-]{80,}AA$/.test(run)) return true;
  const body = run.replace(/^sk-ant-[a-z]+\d{2}-/, '');
  return body.length >= 20 && shannonEntropy(body) >= 3.6;
}

/**
 * Where a credential key may begin: the start of the text, whitespace, a quote, an opening bracket,
 * a list separator, or an escaped line break or tab, because a raw provider record carries tool
 * output as a JSON string and each of its lines starts after a literal `\n`. The `+` or `-` that opens
 * a line of a diff is not part of the line, so a key may begin after it, and in the diff of a merge
 * after a space and the mark of the second parent. A `?` or `&` opens a
 * parameter in a web address, and `#` the part after it that a sign-in link carries
 * its token in, where a value follows at once.
 */
const KEY_START = String.raw`(?:(?<=^|[\s"'${'`'}{(\[,;?&]|\\[nrt]|(?:^|[\n"]|\\n)(?:[+-]{1,2}| [+-]))|(?<=<bash-(?:input|stdout|stderr)>)|(?<=#)(?=[\w-]{1,64}=[^\s&#]))`;
/** The same mark where the key pattern has read it as part of the name, since a name may hold `-`. */
const DIFF_MARK = /(?<=(?:^|[\n"]|\\n) ?)-{1,2}(?=[A-Z])/y;
/**
 * A header name starts where a name starts: after anything that cannot be part of one, or after an
 * escaped line break or tab. It may carry a prefix (`HTTP_AUTHORIZATION`, `X-Authorization`,
 * `requestAuthorization`), because the header rule never had a left anchor. Allowing a prefix but
 * no start inside a name keeps the match linear: each name has one start, from which the prefix is
 * read once. A boundary that let every `-` or `_` start a match made it quadratic.
 */
const HEADER_START = String.raw`(?:(?<![\w.-])|(?<=\\[nrt]))`;

/**
 * A key, bare or quoted, then its separator. The quote may be escaped to any depth, since a JSON
 * document inside a JSON string writes `\"key\"`, and must close the way it opened. Groups: 1 the
 * quote's backslashes, 2 the quote, 3 the key name, 4 the separator with its whitespace.
 */
function keyPattern(start: string, name: string): RegExp {
  // Thirty-one backslashes is five levels of nesting. Without a bound, a long run of them is read
  // again from each of its characters.
  return new RegExp(
    String.raw`${start}(?:(\\{0,31})(["'${'`'}]))?(${name})\1\2\]?(\s*(?:=>|:=|=|:)\s*)`,
    'gi',
  );
}

/** Words that make a key a credential's. A key that ends in one names the credential itself. */
const CREDENTIAL_WORD =
  'passw(?:or)?d|passphrase|[_-]pass|[_-]pwd|secret(?:[_-]?key)?|token|credentials?|client[_-]?secret|auth[_-]?token|(?:api|access|private|encryption|signing|master|account)[_-]?key';
const NAMES_CREDENTIAL = new RegExp(`(?:${CREDENTIAL_WORD})$`, 'i');
/** Keys whose value is one half of a login, also where it is a UUID and the key is not quoted. */
const NAMES_LOGIN = /(?:secret[_-]?id|password|passwd|client[_-]?secret)$/i;
/** An environment variable's name, as in `.env` files, `export`, and compose `environment:` maps. */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
/** Header names whose value is a credential. `Authorization` alone may also carry a scheme. */
const CREDENTIAL_HEADER =
  '(?:proxy-)?authorization|x-api-key|api-key|x-auth-token|x-access-token|private-token|x-goog-api-key';
const AUTH_SCHEME = /^(?:bearer|token|basic)\s+/i;
/** The characters of an unquoted value, as each rule has always read them. */
const HEADER_VALUE = /[A-Za-z0-9._~+/=-]*/y;
const GENERIC_VALUE = /[A-Za-z0-9_+/=.~!#$%^&*-]*/y;
/**
 * An environment variable's unquoted value runs to whitespace, so `@` or `?` in a password does not
 * cut it short. It stops at a quote or backslash, which in a raw record ends or escapes the JSON
 * string around it, at shell punctuation that ends a word, and at the `,`, `}` or unopened `]`
 * that ends a pair in a list or an object. A bracketed part is read whole, so one of our own
 * placeholders is read as one.
 */
const ENV_VALUE = /(?:[^\s"'`\\;|()<>,}[\]]|\[[^\s"'`\\[\]]*\])*/y;
/** The same two for a parameter in a web address, which ends where the next one begins. */
const GENERIC_PARAMETER = /[A-Za-z0-9_+/=.~!$%^*-]*/y;
const ENV_PARAMETER = /(?:[^\s"'`\\;|()<>,}[\]&#]|\[[^\s"'`\\[\]]*\])*/y;
/**
 * The next key, where the value of an empty one was looked for on the next line. A name has words
 * and digits where names have them, so that a password with a `:` or `=` in it, or base32 and base64
 * with their `=` at the end, is still read as a value. A list may stand in a comment or in a diff.
 */
const NEXT_KEY =
  /[#+-]{0,2}(?:(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z]+\d{0,3}(?:[_.-][a-z]+\d{0,3})+|[A-Z]{2,12}|[A-Z]?[a-z]{3,15})(?:[ \t]{1,3}=(?!=)|(=)(?!=)|[ \t]{0,3}:(?=\s|$))|[A-Za-z]{1,30}[ \t]{0,3}:(?=\s|$))/y;
/**
 * What makes the name of a key after an empty one a credential's, wherever it stands: people glue it
 * to another word and add an environment or a number (`DBPASS`, `DB_PASSWORD_TEST`, `API_KEY_2`).
 * The short ones count only where a word ends, and not in the words that happen to end in them.
 */
const CREDENTIAL_IN_NAME = new RegExp(
  `${[
    '(?<!com|by)pass(?!ive|enger|thr)|p(?:as)?sw|pw|psk|secret|credential|token(?!i[sz])|phrase|mnemonic',
    'contrasen|kennwort|senha',
    '(?:(?<!s)pin|(?<!com|ex)pat|(?<!mon|tur|hoc|joc|don|whis)key|auth|salt|seed|otp|mfa|2fa|tfa|cvv|cvc|cred)s?(?![a-z])',
    '(?<!(?:error|exit|status|return|response|country|lang|language|locale|region|area|zip|post|postal|currency|source)[_.-]?|bar|vs|uni|en|de|op|(?<![a-z])x)codes?(?![a-z])',
  ].join('|')}`,
  'i',
);
/**
 * The end of a name that is about a credential and holds none, and a number of model tokens. The
 * secret id of a Vault role is one half of its login.
 */
const ABOUT_CREDENTIAL =
  /(?:^|[_.-])(?:limit|length|len|size|count|ttl|expir(?:y|es|ation)(?:[_.-]in)?|timeout|url|uri|endpoint|path|file|dir|name|(?<!secret[_.-]?)id|type|mode|method|provider|enabled|disabled|required|algorithm|alg|policy|issuer|audience|rounds|interval|days|hours|minutes|seconds|format|prefix|header|scopes?)$/i;
/** Whether a name says that its setting is only about something: `PRICE_ID`, `APP_NAME`. */
export const isAbout = (name: string): boolean => ABOUT_CREDENTIAL.test(name);
const TOKEN_COUNT = /(?:^|[_.-])(?:max|min|num|total|input|output|context|prompt|completion)[_.-]/i;

/** Whether the name of the key after an empty one says that its value is a credential. */
export function namesCredential(name: string, value: string): boolean {
  if (NAMES_CREDENTIAL.test(name)) return true;
  if (!CREDENTIAL_IN_NAME.test(name) || ABOUT_CREDENTIAL.test(name)) return false;
  if (/tokens$/i.test(name) && TOKEN_COUNT.test(name) && /^\d{1,7}$/.test(value)) return false;
  // The folder a shell is in, which `env` prints.
  return !(/^(?:old)?pwd$/i.test(name) && value.startsWith('/'));
}
/** A password, or a key with what it opens. Behind such a name ordinary words are one too. */
const NAMES_SURELY =
  /(?:^|[^a-z])(?:pass(?:w(?:or)?d|phrase|code)|(?:src|dest|trust|new|old)?(?:store|key)pass|(?:api|app|access|auth|client|refresh)[-_]?(?:key|secret)|token|bearer|jwt|psk|secret[-_](?:access[-_])?key)$|[a-z0-9][-_]pass$/;
/** What has other values than a secret: `--secret my-app`, `--pwd /app`, `user.signingkey`. */
const NAMES_PERHAPS = /(?:^|[^a-z])(?:secret|credentials?|pwd|pin|signing[-_]?key)$|^-+pass$/;
/** An option with such a name that says what to do, or that means another kind of token. */
const NAMES_OTHER =
  /(?:^|[-_./])(?:ask|no|prompt|show|with|use|enable|disable|allow|random|forgot|hash|low|high|first|generate|reset|verify|skip|print|max|min|num|pad|eos|bos|unk|sep|cls|mask|stop|special|next|page|start|starting|continue|continuation|csrf|require|list|get|create|revoke)[-_]|^scripts\./;
const TOGGLE_VALUE = /^(?:yes|no|on|off|true|false|[01])$/i;
/**
 * Whether the word behind a name in a command is a secret: `--password X`, `--api-key=X`. Any program
 * can have an option of such a name, so what stands there mostly for something else stays.
 */
function isBehindName(name: string, value: string): boolean {
  const key = inParts(name.replace(/^-D(?=[A-Z])/, ''));
  if (!isSecretName(name) || NAMES_OTHER.test(key)) return false;
  if (/(?:^|[-_./])change[-_]/.test(key) && TOGGLE_VALUE.test(value)) return false;
  const isFileRef = value.startsWith('@')
    ? !isRandom(value.slice(1)) || /[./]/.test(value)
    : NAMES_PLACE.test(value) &&
      (!isRandom(value) ||
        /\.[a-z]{2,8}$/i.test(value) ||
        /^(?:\.{0,2}|~)\/|^[a-z][\w+.-]*:\/\//i.test(value));
  if (EXAMPLE_WORDS.test(value) || isFileRef) return false;
  if (/pass(?:w(?:or)?d|phrase|code)$/.test(key)) return true;
  if (/[\s\\]/.test(value) || isPlainSetting(value)) return false;
  if (NAMES_SURELY.test(key)) return true;
  return NAMES_PERHAPS.test(key) ? isRandom(value) : !WORDS_ONLY.test(value);
}
const MODEL =
  'claude|gpt|o\\d|gemini|gemma|llama\\d?|mistral|mixtral|qwen\\d?|deepseek|grok|whisper|dall-e|text-embedding';
/**
 * The values of a setting that are known to hold no secret: a number, a size, a version, a date, a
 * time, one word or two, a time zone, a cloud region and a model. Words with digits, capitals in the
 * middle or more of them are what people choose as a password, so they are none of these.
 */
const PLAIN_SETTING = new RegExp(
  `^(?:${[
    String.raw`\d[\d_]*(?:ms|[smhdw%]|[kmgt]i?b?|px)?`,
    String.raw`v?\d{1,5}(?:\.\d{1,5}){1,3}(?:-[a-z]{1,10}(?:\.\d{1,3})?)?`,
    String.raw`\d{4}-\d\d-\d\d(?:[T_]\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:?\d\d)?)?`,
    String.raw`\d\d:\d\d(?::\d\d)?`,
    '[A-Z]?[a-z]{1,14}(?:[-_.][a-z]{1,14})?',
    '[A-Z]{1,12}(?:_[A-Z]{1,12})?',
    '(?:Africa|America|Asia|Atlantic|Australia|Etc|Europe|Pacific)/[A-Z][A-Za-z_]{1,20}',
    String.raw`(?:us|eu|ap|sa|ca|me|af|il|cn|mx|asia|europe|(?:north|south)america|australia)-(?:gov-)?(?:north|south)?(?:east|west|central|north|south)-?\d{0,2}(?:-?[a-d])?`,
    String.raw`(?:[a-z]{1,15}/)?(?:${MODEL})(?:[-.:_](?:[a-z]{1,12}|v?\d{1,3}[a-z]{0,2}|\d{4}|\d{8}))*`,
  ].join('|')})$`,
);
const NAME = '[a-z]{1,15}(?:-[a-z]{1,15}){0,2}';
const IP = String.raw`\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:]{2,39}\]`;
/** The host after a scheme. */
const HOST = new RegExp(
  String.raw`^(?:${NAME}\d{0,2}(?:\.${NAME}\d{0,2}){0,5}|${IP})(?::\d{1,5})?$`,
);
/** A host or a mail address on its own. A name and a password, or words joined by dots, are none. */
const BARE_HOST = new RegExp(
  `^(?:(?:localhost|db|redis|postgres|mysql|mariadb|mongo|kafka|rabbitmq|elasticsearch|minio)|(?:[a-z]{1,15}(?:[._+-][a-z]{1,15}){0,2}@)?(?:${NAME}\\.){1,5}(?:[a-z]{2,3}|cloud|example|info|internal|local|test)|${IP})(?::\\d{1,5})?$`,
);
/** One name in a path. A long run, or a name with capitals and digits, may be a key to an address. */
const PATH_NAME =
  /^(?:~|\$[A-Z_]{1,20}|\.{0,2}|\d{1,4}|v\d{1,3}(?:\.\d{1,3})?|\.?[A-Za-z]?[a-z]{0,14}(?:[-_.][A-Za-z]?[a-z]{1,14}){0,2}\d{0,2}|[A-Z]{1,12}(?:\.[a-z]{1,4})?)$/;

/** Five consonants in a row, which random letters have and a word has not. */
const NO_WORD = /[b-df-hj-np-tv-xz]{5}/i;

/** Whether the value of a setting is of a form that holds no secret. */
export function isPlainSetting(value: string): boolean {
  if (NO_WORD.test(value.replace(/^https?:/, ''))) return false;
  if (PLAIN_SETTING.test(value) || BARE_HOST.test(value)) return true;
  const [, scheme, host = '', path = ''] =
    /^([a-z][a-z0-9+]{1,14}:\/\/)?([^/]*)(\/.*)?$/.exec(value) ?? [];
  if (!scheme && !path) return false;
  const known = scheme
    ? host === '' || HOST.test(host)
    : BARE_HOST.test(host) || PATH_NAME.test(host);
  return known && path.split('/').every((name) => PATH_NAME.test(name));
}

/** A placeholder already in the text, whose number a fresh redactor must not hand out again. */
const PLACEHOLDER_NUMBER = /\[[A-Z_]+#(\d+)\]/g;
const numbersIn = (text: string): { label: string; n: number }[] =>
  [...text.matchAll(/\[([A-Z_]+)#(\d+)\]/g)].map(([, label = '', n]) => ({ label, n: Number(n) }));
const withoutNumbers = (text: string): string => text.replace(/(\[[A-Z_]+#)\d+\]/g, '$1]');

/** The texts that stand at the same place of two accounts of one entry. */
function* textsIn(a: unknown, b: unknown): Generator<[string, string]> {
  if (typeof a === 'string' && typeof b === 'string') yield [a, b];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return;
  for (const [key, one] of Object.entries(a))
    yield* textsIn(one, (b as Record<string, unknown>)[key]);
}

/**
 * The highest number a placeholder is taken to hold. Ours count the secrets in one session and
 * never come near it. A larger one is not ours, and reserving it would carry the counter past
 * 2^53, where `++counter` stops changing and every new secret shares one number, or to 1e21,
 * where the number prints as `1e+21`.
 */
const MAX_PLACEHOLDER_NUMBER = 1e9;

/** The highest number that a placeholder has in a text, or 0. */
export function highestNumber(text: string): number {
  let highest = 0;
  if (text.includes('#'))
    for (const placeholder of text.matchAll(PLACEHOLDER_NUMBER)) {
      const n = Number(placeholder[1]);
      if (n <= MAX_PLACEHOLDER_NUMBER) highest = Math.max(highest, n);
    }
  return highest;
}

/**
 * A token begins at a word boundary, or after an escaped line break or tab: a raw record is JSON
 * text, where the `n` of `\\n` would join the token that opens the next line.
 */
const TOKEN_START = String.raw`(?:\b|(?<=\\[nrt]))`;
/** What stands for a port in the text of a program or in an example, where digits come later. */
const PORT_NAME = String.raw`(?:[$#%]?\{{1,2}[^{}\s/]{1,60}\}{1,2}|\$\w{1,60}|%\w{1,60}%|(?:\w{0,30}[_-])?port|\*)`;
/**
 * An unquoted word of a command, as a shell ends it: at a space, a quote or a sign that begins the
 * next command. A comma, a full stop or a bracket at its end belongs to the text around the command.
 * One of our own placeholders is read whole.
 */
const IN_WORD = String.raw`[^\s"'${'`'}\\$;|&()<>,.\]}]`;
const WORD_SIGN = String.raw`[^\s"'${'`'}\\$;|&()<>]`;
const WORD = String.raw`(?:\[[A-Z_]+#\d+\]|${IN_WORD}|[,.\]}]{1,20}(?=${IN_WORD}))`;
/** The end of such a word. */
const WORD_END = String.raw`(?![,.\]}]*${IN_WORD})`;
const startsToken = (rule: Rule): Rule =>
  rule.pattern.source.startsWith(String.raw`\b(`)
    ? {
        ...rule,
        pattern: new RegExp(TOKEN_START + rule.pattern.source.slice(2), rule.pattern.flags),
      }
    : rule;

const RULES: Rule[] = (
  [
    {
      id: 'aws-access-key',
      label: 'AWS_KEY',
      pattern: /\b((?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16})\b/g,
      group: 1,
      entropy: 3,
      keywords: ['akia', 'asia', 'abia', 'acca', 'a3t'],
    },
    {
      id: 'aws-secret-key',
      label: 'AWS_SECRET',
      pattern:
        /(?:aws|secret)[\w.-]{0,24}?(?:secret|access)[\w.-]{0,16}?(?:\\*['"])?\s*[:=]\s*(?:\\*['"])?([A-Za-z0-9/+=]{40})\b/gi,
      group: 1,
      entropy: 3.5,
      keywords: ['aws', 'secret'],
    },
    {
      id: 'github-token',
      label: 'GITHUB_TOKEN',
      pattern:
        /\b((?:ghp|gho|ghu|ghs|ghr)_[0-9a-zA-Z_]{20,255}|github_pat_[0-9a-zA-Z_]{22,255})\b/g,
      group: 1,
      keywords: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'],
    },
    {
      id: 'gitlab-token',
      label: 'GITLAB_TOKEN',
      pattern: /\b(gl(?:pat|rt|dt|cbt|ptt|ft|soat|agent|imt|ffct)-[0-9a-zA-Z_-]{20,300})\b/g,
      group: 1,
      keywords: ['gl'],
    },
    {
      id: 'openai-key',
      label: 'OPENAI_KEY',
      pattern: new RegExp(
        String.raw`\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]+|sk-[a-zA-Z0-9]{20}T3BlbkFJ[a-zA-Z0-9]{20}${TERM})`,
        'g',
      ),
      group: 1,
      wholeRun: isOpenAiKey,
      keywords: ['t3blbkfj'],
    },
    {
      id: 'anthropic-key',
      label: 'ANTHROPIC_KEY',
      // `api` and `admin` are API keys, `oat` and `ort` the tokens Claude Code itself signs in with.
      pattern: /\b(sk-ant-[a-z]{2,8}\d{2}-[a-zA-Z0-9_-]+)/g,
      group: 1,
      wholeRun: isAnthropicKey,
      keywords: ['sk-ant-'],
    },
    {
      id: 'slack-token',
      label: 'SLACK_TOKEN',
      pattern:
        /\b(xox[abpers]-[0-9]{8,13}-[0-9A-Za-z-]{8,}|xox[abpers](?:\.xox[bp])?-(?=[A-Za-z-]{0,40}\d)[0-9A-Za-z-]{20,}|xapp-\d-[0-9A-Za-z-]{20,})\b/g,
      group: 1,
      keywords: ['xox', 'xapp-'],
    },
    {
      id: 'slack-webhook',
      label: 'SLACK_WEBHOOK',
      pattern:
        /(https?:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{20,})/g,
      group: 1,
      keywords: ['hooks.slack.com'],
    },
    {
      id: 'discord-webhook',
      label: 'DISCORD_WEBHOOK',
      pattern: /\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/(\d+\/[\w-]{20,})/g,
      group: 1,
      keywords: ['discord'],
    },
    {
      id: 'telegram-token',
      label: 'TELEGRAM_TOKEN',
      pattern: /(?:(?<![\w-])|(?<=\\[nrt]))(?:bot)?(\d{8,10}:AA[\w-]{33})(?![\w-])/g,
      group: 1,
      keywords: [':aa'],
    },
    {
      id: 'stripe-key',
      label: 'STRIPE_KEY',
      pattern: new RegExp(
        String.raw`\b((?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99}|whsec_[a-zA-Z0-9+/=]{24,99})${TERM}`,
        'g',
      ),
      group: 1,
      keywords: ['whsec_', 'sk_test', 'sk_live', 'sk_prod', 'rk_test', 'rk_live', 'rk_prod'],
    },
    {
      id: 'google-api-key',
      label: 'GOOGLE_KEY',
      pattern: new RegExp(String.raw`\b(AIza[\w-]{35})${TERM}`, 'g'),
      group: 1,
      entropy: 4,
      keywords: ['aiza'],
    },
    {
      id: 'google-oauth',
      label: 'GOOGLE_OAUTH',
      pattern: /\b(ya29\.[\w.-]{20,}|GOCSPX-[\w-]{20,})/g,
      group: 1,
      keywords: ['ya29.', 'gocspx-'],
    },
    {
      // Services whose tokens are a fixed prefix and one long run.
      id: 'service-token',
      label: 'SERVICE_TOKEN',
      pattern: new RegExp(
        String.raw`\b(sk-or-v1-[a-f0-9]{40,64}|sk-[a-f0-9]{32}|gsk_[A-Za-z0-9]{40,80}|xai-[A-Za-z0-9]{40,120}|r8_[A-Za-z0-9]{30,50}|sb[ps]_[a-f0-9]{40}|lin_(?:api|oauth)_[A-Za-z0-9]{32,80}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}|AGE-SECRET-KEY-1[0-9A-Z]{58})${TERM}`,
        'g',
      ),
      group: 1,
      keywords: ['sk-', 'gsk_', 'xai-', 'r8_', 'sbp_', 'sbs_', 'lin_', 'shp', 'age-secret-key-'],
    },
    {
      id: 'azure-key',
      label: 'AZURE_KEY',
      pattern: /(?:AccountKey|SharedAccessKey)=([A-Za-z0-9+/]{20,100}={0,2})/gi,
      group: 1,
      keywords: ['accountkey=', 'sharedaccesskey='],
    },
    {
      id: 'npmrc-auth',
      label: 'NPM_TOKEN',
      // A sign at the end that belongs to the text around it stays, unless it closes a placeholder.
      pattern:
        /:_(?:authToken|auth|password)\s{0,3}=\s{0,3}((?=[^\s"'`\\$]{8})[^\s"'`\\$]{0,499}(?:[^\s"'`\\$),.;|&\]}]|(?<=\[[A-Z_]{1,30}#\d{1,10})\]))/g,
      group: 1,
      keywords: [':_auth', ':_password'],
    },
    {
      // `curl -u name:password` and `mysql -ppassword`, which name no key.
      id: 'command-password',
      label: 'PASSWORD',
      // In quotes the password goes to the quote.
      pattern: new RegExp(
        String.raw`\bcurl\s[^\n|;&]{0,300}?(?<=\s)(?:-u|--user|--proxy-user)[ =]?["']?[^\s:"'$\\]{1,100}:((?:(?<=["'][^\s:"'$\\]{1,100}:)[^\s"'$\\]{3,200}|(?=${WORD_SIGN}{3})${WORD}{1,200}))`,
        'g',
      ),
      group: 1,
      keywords: ['curl'],
    },
    {
      id: 'mysql-password',
      label: 'PASSWORD',
      // Two ports or ranges of them, as in `-p3306:3306`, are what a container publishes. A folder
      // can be called mysql too, and `-print` belongs to `find`.
      pattern: new RegExp(
        String.raw`\b(?:mysql|mysqldump|mysqladmin|mariadb)\s[^\n|;&]{0,300}?(?<=\s)-p(?!(?:rint[0f]?|rune|erm|ath)(?=[\s)'\"]|$)|(?:[\d.]{7,15}:)?\d{1,5}(?:-\d{1,5})?:(?:\d{1,5}(?:-\d{1,5})?|\$\{?\w{1,40}\}?)(?:\/(?:tcp|udp))?${WORD_END})((?=${WORD_SIGN}{3})${WORD}{1,200})`,
        'g',
      ),
      group: 1,
      keywords: ['mysql', 'mariadb'],
    },
    {
      id: 'cookie-header',
      label: 'COOKIE',
      // Pairs are kept apart by `;`, so the match has one way to read any text.
      pattern:
        /\bcookie["']?\s{0,3}:\s{0,3}\\{0,3}["']?((?:__(?:Host|Secure)-)?[\w.$-]{1,80}=[^\s;"'\\]{0,4000}(?:;\s?[\w.$-]{1,80}=[^\s;"'\\]{0,4000}){0,100})/gi,
      group: 1,
      wholeRun: (run) => run.length >= 20,
      entropy: 3.5,
      keywords: ['cookie'],
    },
    {
      id: 'npm-token',
      label: 'NPM_TOKEN',
      pattern: new RegExp(String.raw`\b(npm_[a-zA-Z0-9]{36})${TERM}`, 'g'),
      group: 1,
      keywords: ['npm_'],
    },
    {
      id: 'pypi-token',
      label: 'PYPI_TOKEN',
      pattern: /\b(pypi-AgEIcHlwaS5vcmc[\w-]{50,1000})\b/g,
      group: 1,
      keywords: ['pypi-ageicHlwas5vcmc'.toLowerCase()],
    },
    {
      id: 'huggingface-token',
      label: 'HF_TOKEN',
      pattern: new RegExp(String.raw`\b(hf_[a-zA-Z0-9]{30,})${TERM}`, 'g'),
      group: 1,
      keywords: ['hf_'],
    },
    {
      id: 'sendgrid-key',
      label: 'SENDGRID_KEY',
      pattern: new RegExp(String.raw`\b(SG\.[a-zA-Z0-9=_.-]{66})${TERM}`, 'g'),
      group: 1,
      keywords: ['sg.'],
    },
    {
      id: 'digitalocean-token',
      label: 'DO_TOKEN',
      pattern: /\b(do[opr]_v1_[a-f0-9]{64})\b/g,
      group: 1,
      keywords: ['_v1_'],
    },
    {
      id: 'vault-token',
      label: 'VAULT_TOKEN',
      // A root token has 24 characters after the prefix, others about 95; `b` and `r` are the
      // batch and recovery kinds.
      pattern: /\b(hv[sbr]\.[\w-]{24,})(?![\w-])/g,
      group: 1,
      entropy: 3,
      keywords: ['hvs.', 'hvb.', 'hvr.'],
    },
    {
      // What pairs a phone or tablet with this Salidium, or lets a local tool read it.
      id: 'salidium-token',
      label: 'SALIDIUM_TOKEN',
      pattern: OWN_KEY,
      group: 0,
      scan: ownKeys,
      keywords: ['salv_', 'salc_', 'salidium_consumer_'],
    },
    {
      id: 'qr-code',
      label: 'QR_CODE',
      pattern: /▀/g,
      group: 0,
      scan: qrCodes,
      keywords: ['▀'],
    },
    {
      id: 'jwt',
      label: 'JWT',
      pattern: new RegExp(
        String.raw`\b(ey[a-zA-Z0-9]{17,}\.ey[a-zA-Z0-9/\\_-]{17,}\.[a-zA-Z0-9/\\_-]{10,}={0,2})${TERM}`,
        'g',
      ),
      group: 1,
      entropy: 3,
      keywords: ['ey'],
    },
    {
      id: 'private-key',
      label: 'PRIVATE_KEY',
      pattern: PEM_MARK,
      group: 0,
      scan: privateKeys,
      keywords: ['-----begin', '-----end'],
    },
    {
      id: 'bearer-header',
      label: 'BEARER_TOKEN',
      pattern: keyPattern(HEADER_START, String.raw`[\w.-]*?(?:${CREDENTIAL_HEADER})`),
      group: 0,
      keywords: ['authorization', 'api-key', '-token'],
      keyed: 'header',
    },
    {
      id: 'url-credentials',
      label: 'URL_PASSWORD',
      // Anchored on the separator. Reading the scheme from its first letter would start again at each
      // word in a long dotted or hyphenated run. A name may be missing (`redis://:password@`). The
      // password goes to its last `@`, and may hold a `/`, unless it begins like a port or is the
      // rest of an IPv6 address: `http://localhost:${port}/@vite/client`, `http://[::1]:3000/@fs/a`.
      pattern: new RegExp(
        String.raw`(?<=[a-z0-9+.-]):\/\/[^/\s:@]*:((?!\d{1,5}\/)(?:[^@\s/]+|(?!\/|${PORT_NAME}\/|[\da-f:.]*\])[^@\s"'${'`'}<>\\,;)]{3,256}(?=@[\w[-]))(?:@[^@\s/"'${'`'}\\,;?&]+)*)@`,
        'gi',
      ),
      group: 1,
      wholeRun: (run) => run.length >= 3,
      keywords: ['://'],
    },
    {
      id: 'generic-secret',
      label: 'SECRET',
      pattern: keyPattern(KEY_START, String.raw`[\w.-]{0,30}?(?:${CREDENTIAL_WORD})[\w.-]{0,10}`),
      group: 0,
      keywords: ['pass', 'pwd', 'secret', 'token', 'credential', 'key'],
      keyed: 'generic',
    },
  ] satisfies Rule[]
).map(startsToken);

/** Letters without a digit read as words or as a name in code, not as a secret. */
const WORDS_ONLY = /^[a-zA-Z_.-]+$/;
const UUID = /^[0-9a-f-]{36}$/i;
/** What people write where a password goes in an example. */
const EXAMPLE_WORD =
  /^(?:(?:your|my|some|the|change|replace|insert|enter|put|set|add|example|sample|dummy|fake|todo)(?:[_.-]|me|this|it|$).*|.*(?:password|passwd|secret|token|key|value|here)|user(?:name)?|pass|pwd|postgres|root|admin|test(?:ing)?|guest|local(?:host)?|default|(?:development|production|staging))$/i;
/** Nothing but such words. One of them beside another word may be a password: `my-dog`, `monkey`. */
export const EXAMPLE_WORDS =
  /^(?:(?:your|my|some|the|change|me|replace|insert|enter|put|set|add|example|sample|dummy|fake|todo|this|it|with|real|api|auth|password|passwd|secret|token|key|value|here|user|name|pass|pwd|postgres|root|admin|test|testing|guest|local|localhost|default|development|production|staging)[_.-]?){1,8}$/i;
const ALLOW_VALUE = [
  /^(true|false|null|none|undefined|changeme|example|placeholder|your[_-]?(api[_-]?)?key|xxx+|<[^>]+>|\$\{?[A-Z_]+\}?|%[A-Z_]+%)$/i,
  /^\d+(\.\d+){1,3}$/, // versions / ips
  /^(?:\*+|•+|\[?redacted\]?|<redacted>)$/i, // already masked
  /^(?:\$\{[^}]*\}|\{\{[^}]*\}\}|\{\w[\w.]*\})$/, // a template that is filled in later
];
/** A placeholder of ours with what stood in front of it: text that crosses is redacted twice. */
export const ENDS_IN_PLACEHOLDER = /^[\w.-]*\[[A-Z_]+(?:#\d+)?\]$/;
/** A path or a web address, which after a key of its own names where the secret is. */
const ALLOW_PLACE = /^\.{0,2}\/|^https?:\/\//i;
/** Letters that stand as in a word. Without a vowel among them they are none. */
const LETTERS_OF_WORD = /[A-Z]?[a-z]{2,}|[A-Z]{3,}/g;

/**
 * Whether a part of a value can only have been made at random: `Wq8821k`. Most of its letters stand
 * in no word, or digits stand between them again and again. A name of a person, a program, a model
 * or a flag has words with a number: `checkoutV2Page`, `utf8mb4`, `Web3Wallet`, `1920x1080`.
 */
export function isRandom(value: string): boolean {
  if (!/\d/.test(value)) return false;
  return value.split(/[^A-Za-z\d]+/).some((part) => {
    if (part.length < 6 || /^(?:0x)?[\da-f]+$/i.test(part)) return false;
    if (part.length >= 8 && (part.match(/\d+/g) ?? []).length >= 3) return true;
    let inWords = 0;
    for (const [word] of part.matchAll(LETTERS_OF_WORD))
      if (/[aeiouy]/i.test(word)) inWords += word.length;
    const loose = part.replace(/\d+/g, '').length - inWords;
    return loose >= 3 && loose > inWords;
  });
}

/**
 * What the setting of a secret holds in its place: an address, a file or a folder, or a setting of
 * its own. A password can begin with a `/` or a `$` and can hold a `=`.
 */
export const NAMES_PLACE = new RegExp(
  [
    '^[a-z][\\w+.-]*://',
    String.raw`^(?:\.{1,2}|~)/`,
    '(?:^|/)[a-z]{3,}(?:[-_.][a-z]+)*/',
    String.raw`\.(?:json|ya?ml|toml|ini|conf|cfg|env|txt|xml|key|pem|pub|crt|cer|cert|der|csr|p8|p12|pfx|jks|keystore|gpg|asc)$`,
    '^id_(?:rsa|dsa|ecdsa|ed25519)',
    '(?:^|[/;&,])(?:[a-z_]{3,}|[A-Z_]{3,})=[^=]',
  ].join('|'),
);

/** Whether a value is a path or an address. A key made at random begins with a `/` now and then. */
const isPlace = (value: string): boolean =>
  ALLOW_PLACE.test(value) && (NAMES_PLACE.test(value) || !isRandom(value));
/** The same with more than one name in it. One name behind a `/` may be a password. */
const LONG_PLACE = /^(?:\.{1,2}|\/[^/]+)\/|^https?:\/\//i;
/** Where code reads a value (`process.env.TOKEN`), and the name of a file (`key.json`). */
const PLACE_IN_CODE =
  /^(?:(?:(?:process|import\.meta)\.env|os\.environ|config|settings|env|self|this|options|args|props|ctx|req)(?:\.(?:[A-Z_]{1,40}|[a-z]{1,14}(?:[A-Z][a-z]{1,14}){0,3}))+|[a-z]{1,15}(?:[-_.][a-z]{1,15}){0,3}\.(?:json|ya?ml|toml|env|pem|key|crt|cert|txt|ini|conf|cfg|[jt]s|py|sh))$/;
/** Bare 40/64-hex values are usually git SHAs or content hashes — unless the surrounding keyword says otherwise. */
const HEX_HASH = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;
const HASH_KEYWORD = /\b(sha|hash|commit|digest|checksum|integrity|rev|revision|blob|tree|oid)\b/i;

export function shannonEntropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Where the content of a quoted value ends, or -1 when a line break or the end of the text comes
 * first.
 *
 * The opening delimiter was `depth` backslashes and a quote: 0 in a JSON or YAML document, 1 in a
 * JSON document inside a JSON string, 3 one level further in. At that depth an escaped quote in
 * the value, or any quote of a string nested deeper, is preceded by 2 * depth + 1 backslashes
 * modulo 2 * depth + 2, and the closing quote by `depth`. Any other count belongs to a string
 * this one sits inside, which ended first, so the value has no end here. The scan stops at the
 * next quote of its own kind, so keys that each open a value cannot make it quadratic.
 */
function quotedValueEnd(text: string, from: number, quote: string, depth: number): number {
  let i = from;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' && quote !== '"' && closesJsonString(text, i + 1)) return -1;
    if (c === '\\') {
      let j = i;
      while (text[j] === '\\') j++;
      if (text[j] === '"' && quote !== '"' && closesJsonString(text, j + 1)) return -1;
      if (text[j] === quote) {
        const run = (j - i) % (2 * depth + 2);
        if (run === depth) return j - depth;
        if (run !== 2 * depth + 1) return -1;
        i = j + 1;
      } else i = j;
      continue;
    }
    if (c === quote) return depth === 0 ? i : -1;
    if ((c === '\n' || c === '\r') && quote !== '`') return -1;
    i++;
  }
  return -1;
}

/**
 * Inside a raw record, a single-quoted or backtick value sits inside a JSON string, and a double
 * quote followed by JSON punctuation ends that string; reading past it would redact across a JSON
 * boundary. Any other double quote is part of the value, as in `PGPASSWORD='ab"cd'`.
 */
function closesJsonString(text: string, after: number): boolean {
  let i = after;
  while (text[i] === ' ') i++;
  return i >= text.length || /[,:}\]]/.test(text[i] ?? '');
}

/**
 * Basic credentials are `user:password` in base64, which may be all letters and so pass for a word.
 * Decoding them settles it.
 */
function isBasicCredential(value: string): boolean {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    return /^[\x20-\x7e]+:[\x20-\x7e]*$/.test(atob(value));
  } catch {
    return false;
  }
}

const ESCAPED: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

/**
 * The value a reader means, with one level of JSON escaping removed for each level the delimiter
 * had, so a secret is numbered the same however deeply it was quoted.
 */
function unescapeValue(raw: string, depth: number): string {
  let value = raw;
  for (let level = depth + 1; level >= 1; level /= 2)
    value = value.replace(/\\(u[0-9a-fA-F]{4}|.)/gs, (_, c: string) =>
      c.length === 5 ? String.fromCharCode(Number.parseInt(c.slice(1), 16)) : (ESCAPED[c] ?? c),
    );
  return value;
}

/**
 * Reads the value after a credential key and decides how much evidence it needs.
 *
 * A key that names a credential (`password`, `"api_key"`, `DB_TOKEN`) with a quoted value, or an
 * environment variable's name, is evidence enough for a short value: six characters that are not
 * a word, a placeholder, or a template. So is a header that names a credential or an
 * `Authorization` value with a scheme. Everything else keeps the original bar: an unquoted value
 * after a key that merely mentions a credential (`tokenizer = ...`) needs twelve characters and
 * real entropy, and a bare `Authorization:` value sixteen.
 *
 * A quoted value is read to its closing quote, escapes included, and replaced whole, so the
 * placeholder never splits an escape and a redacted JSON document still parses. A quoted value
 * with whitespace in it is usually prose, so only its leading run is read, at the original bar,
 * as the rules always did. So is a quote that never closes, as in a clipped excerpt.
 */
function keyedValue(
  text: string,
  from: number,
  key: RegExpExecArray,
  kind: 'header' | 'generic',
): Candidate | undefined {
  let i = from;
  // A list of one quoted value, as `{"Authorization": ["Bearer ..."]}` in a Go header map.
  const listed = /^\[ *\\*["'`]/.exec(text.slice(i, i + 64));
  if (listed) i += listed[0].replace(/\\*["'`]$/, '').length;
  let depth = 0;
  while (text[i + depth] === '\\') depth++;
  const quote = text[i + depth];
  const quoted = quote === '"' || quote === "'" || quote === '`';
  if (!quoted && depth > 0) return undefined;
  const start = quoted ? i + depth + 1 : i;
  let end = quoted ? quotedValueEnd(text, start, quote, depth) : -1;
  // A "value" that opens with `,` `]` or `}` may be the gap between two JSON strings, read from the
  // closing quote of one (`["password: ",1234567,"x"]`). It is a value only if its own closing quote
  // ends a JSON string too.
  if (end >= 0 && /[,\]}]/.test(text[start] ?? '') && !closesJsonString(text, end + depth + 1))
    end = -1;
  let raw = end >= 0 ? text.slice(start, end) : undefined;
  let weak = false;
  let name = key[3] ?? '';
  if (key[2] === undefined && name.startsWith('-')) {
    DIFF_MARK.lastIndex = key.index;
    name = name.slice(DIFF_MARK.exec(text)?.[0].length ?? 0);
  }
  const envStyle = key[2] === undefined && ENV_NAME.test(name) && /^\s*[:=]/.test(key[4] ?? '');
  if (!quoted && /[:=]\s*[\n\r]/.test(key[4] ?? '')) {
    NEXT_KEY.lastIndex = i;
    const next = NEXT_KEY.exec(text);
    if (next && !next[1]) return undefined;
    if (next) {
      const sure =
        kind === 'header' ? !/authorization$/i.test(name) : envStyle && NAMES_CREDENTIAL.test(name);
      return nextKeyValue(text, i, NEXT_KEY.lastIndex, sure);
    }
  }

  if (kind === 'header') {
    let scheme = raw === undefined ? '' : (AUTH_SCHEME.exec(raw)?.[0] ?? '');
    let secretStart = start + scheme.length;
    let secretRaw = raw?.slice(scheme.length);
    if (secretRaw !== undefined && /\s/.test(secretRaw)) {
      secretRaw = undefined;
      weak = true;
    }
    if (secretRaw === undefined) {
      scheme = AUTH_SCHEME.exec(text.slice(start, start + 16))?.[0] ?? '';
      secretStart = start + scheme.length;
      // `Authorization: Bearer "..."` quotes the credential rather than the whole value.
      if (scheme && /['"]/.test(text[secretStart] ?? '')) secretStart++;
      HEADER_VALUE.lastIndex = secretStart;
      secretRaw = HEADER_VALUE.exec(text)?.[0] ?? '';
      depth = 0;
    }
    const named = !weak && (scheme !== '' || !/authorization$/i.test(name));
    const secret = unescapeValue(secretRaw, depth);
    if (secret.length < (named ? 6 : 16)) return undefined;
    return {
      start: secretStart,
      end: secretStart + secretRaw.length,
      secret,
      entropy: named ? 2 : 3,
      certain: /^basic/i.test(scheme) && isBasicCredential(secret),
      // Twenty letters in both cases and no separator: a token, where a word would have an end.
      wordsCount: scheme !== '' && /^[A-Za-z]{20,}$/.test(secret) && /[a-z][A-Z]/.test(secret),
    };
  }

  if (raw !== undefined && /\s/.test(raw)) {
    raw = undefined;
    weak = true;
  }
  const strong = !weak && NAMES_CREDENTIAL.test(name) && (quoted || envStyle);
  if (raw === undefined) {
    const env = envStyle && !quoted;
    const parameter = /[?&#]/.test(text[key.index - 1] ?? '');
    const unquoted = parameter
      ? env
        ? ENV_PARAMETER
        : GENERIC_PARAMETER
      : env
        ? ENV_VALUE
        : GENERIC_VALUE;
    unquoted.lastIndex = start;
    raw = unquoted.exec(text)?.[0] ?? '';
    depth = 0;
  }
  const secret = unescapeValue(raw, depth);
  if (secret.length < (strong ? 6 : 12)) return undefined;
  // Some random UUIDs are under the bar for randomness, since they have few different characters.
  const login = UUID.test(secret) && NAMES_LOGIN.test(name);
  return {
    start,
    end: start + raw.length,
    secret,
    entropy: strong || login ? 2 : 3.5,
    named: strong || login,
    wordsCount:
      strong && envStyle && key[4] === '=' && isEnvLine(text, key.index, start + raw.length),
  };
}

/**
 * The value of a key that follows an empty credential key, from `start` on; its name begins at
 * `from`. Name and value together are what an empty key was always taken to hold, so together they
 * need the length and the randomness of its value. The name is no secret and stays, and so does a
 * value of a plain form, unless the name says that a password follows.
 */
function nextKeyValue(
  text: string,
  from: number,
  start: number,
  sure: boolean,
): Candidate | undefined {
  ENV_VALUE.lastIndex = start;
  const secret = ENV_VALUE.exec(text)?.[0] ?? '';
  const end = start + secret.length;
  const whole = text.slice(from, end);
  if (whole.length < (sure ? 6 : 12) || shannonEntropy(whole) < (sure ? 2 : 3.5)) return undefined;
  const name = text.slice(from, start - 1).replace(/^[#+-]+/, '');
  const named = namesCredential(name, secret);
  if (secret.length < (named ? 3 : 6)) return undefined;
  return { start, end, secret, entropy: 0, named, listed: true };
}

/**
 * Whether an assignment stands as in a `.env` file or an `export`: at the start of a line, with
 * nothing after the value. A constant in code has spaces around its `=`, or a call or a separator
 * after it. What a person typed after `!` stands in Claude Code's record between two tags.
 */
function isEnvLine(text: string, from: number, end: number): boolean {
  if (!/^(?:$|[\s"'`\\]|<\/bash-)/.test(text.slice(end, end + 7))) return false;
  return /(?:^|\n|\\n|["']|^! |<bash-input>)[+-]?\s{0,8}(?:export\s{1,4})?$/.test(
    text.slice(Math.max(0, from - 24), from),
  );
}

export interface Redactor {
  /** What was hidden in this session, which is hidden wherever it stands. */
  known?: KnownValues | undefined;
  redact(text: string): RedactionResult;
  /**
   * Redacts lines as the one text they are, so a secret that spans several is seen whole, and each
   * line alone. Returns the same number of lines. One that lies inside such a secret holds its
   * placeholder.
   */
  redactLines(lines: readonly string[]): { lines: string[]; findings: number };
  /** Learns the values of a text of which nothing is stored, as the `.env` that a command printed. */
  learnFrom(text: string, command?: string): void;
  /**
   * Gives the secrets of an entry that was read again the numbers that they have in the stored one,
   * where nobody remembered them. Without it one file would get a second name after a restart.
   * Whether any number is another one now.
   */
  numberAs(event: unknown, stored: () => unknown): boolean;
  /**
   * Gives a value the placeholder that stands for it in the store, also before it is known again. In
   * the name of a file it has the label under which it was known.
   */
  remember(value: string, placeholder: string, isName: boolean): void;
  /** The name of a file without the values that are known. No rule reads one. */
  redactName(name: string): string;
  /** As `redact`, for a command, which can name a file that the session has stored open. */
  redactCommand(command: string, folder?: string): RedactionResult;
  /**
   * Takes every placeholder number already in `text`, so this redactor never hands one of them out
   * for a different secret, and returns the highest, or 0. `redact` does this for its own text; a
   * caller redacting several texts into one document reserves the later ones first.
   */
  reserve(text: string): number;
  readonly findingsCount: number;
}

/**
 * A terminal escape sequence, as it is or as a raw provider record or a script writes it, with the
 * choice of letters that `tput sgr0` prints before a color. A color in front of a token ends in a
 * letter, which would make the token look like the rest of a longer word.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape character is what this finds.
const COLOR = /(?:\x1b|\\(?:u001b|u\{1b\}|x1b|0?33|e))(?:\[[0-9;:?]{0,40}[A-Za-z]|\([A-Z0-9])/gi;
const WRITTEN_COLOR = /\\(?:u001b|u\{1b\}|x1b|0?33|e)[[(]/i;

interface PlainText {
  text: string;
  /** Where a position in it was in the text with those signs. */
  original: (position: number) => number;
  /** Where a position in the text with those signs is in it. Inside of one, the place of it. */
  plain: (position: number) => number;
}

/** The text with what each of some signs means in its place; undefined without any. */
function readAs(
  text: string,
  signs: RegExp,
  meant: (sign: string) => string,
): PlainText | undefined {
  const pieces: Array<{ at: number; from: number }> = [];
  let plain = '';
  let from = 0;
  for (const { 0: sign, index } of text.matchAll(signs)) {
    pieces.push({ at: plain.length, from });
    plain += text.slice(from, index);
    pieces.push({ at: plain.length, from: index });
    plain += meant(sign);
    from = index + sign.length;
  }
  if (from === 0) return undefined;
  pieces.push({ at: plain.length, from });
  plain += text.slice(from);
  /** The last piece that begins at or before a position, in the one text or in the other. */
  const pieceAt = (side: 'at' | 'from', position: number): number => {
    let low = 0;
    let high = pieces.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((pieces[middle]?.[side] ?? 0) <= position) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  return {
    text: plain,
    original: (position) => {
      const piece = pieces[pieceAt('at', position)] ?? { at: 0, from: 0 };
      return piece.from + position - piece.at;
    },
    plain: (position) => {
      const index = pieceAt('from', position);
      const piece = pieces[index] ?? { at: 0, from: 0 };
      return Math.min(piece.at + position - piece.from, pieces[index + 1]?.at ?? plain.length);
    },
  };
}

/** The text without its colors; undefined without any. */
const withoutColors = (text: string): PlainText | undefined =>
  text.includes('\x1b') || WRITTEN_COLOR.test(text) ? readAs(text, COLOR, () => '') : undefined;

/** A sign as JSON or a program writes it in quotes, as an address has it, and as HTML has it. */
const WRITTEN_SIGN =
  /\\(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|[nrtbf"'`\\/])|%(?:[0-7][\da-fA-F]|[c-dC-D][\da-fA-F]%[89abAB][\da-fA-F]|[eE][\da-fA-F](?:%[89abAB][\da-fA-F]){2}|[fF][0-7](?:%[89abAB][\da-fA-F]){3})|&(?:amp|lt|gt|quot|apos|#39|#x27);/g;
const IN_HTML: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' };
/** So often a text is written within another: JSON in JSON, or an address in it. */
const MAX_WRITTEN = 4;

/** A text as it was before it became a part of an address. */
export const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

function meantBySign(sign: string): string {
  if (sign.startsWith('%')) return decoded(sign);
  if (sign.startsWith('&')) return IN_HTML[sign.slice(1, -1)] ?? "'";
  if (sign.length > 2) return String.fromCharCode(Number.parseInt(sign.slice(2), 16));
  return ESCAPED[sign.slice(1)] ?? sign.slice(1);
}

/** Of so many secrets of a session the numbers are remembered, those of the newest. */
const MOST_NUMBERS = 10_000;

/** The rule of a finding that no rule made: the value was hidden before in the same session. */
const KNOWN_VALUE = 'known-value';

/** Where a program shall take the secret from: `file://db.json`, `env:PASS`, `./db.json`. */
const SAYS_WHERE = /^(?:(?:fileb?|env|fd|pass|https?):|(?:\.\.?|~)\/)/;
/** The secrets that a command gives to a program, where only the program or an option says so. */
const givenTo = (command: string): Span[] =>
  givenIn(command, (value, name) => {
    // No letter and no digit: a pattern, or stars in the place of one.
    if (!/[^\W_]/.test(value) || isOwnPlaceholder(value)) return false;
    if (ALLOW_VALUE.some((one) => one.test(value)) || SAYS_WHERE.test(value)) return false;
    return name === undefined || isBehindName(name, value);
  }).map((one) => ({ ...one, ruleId: 'given-secret', label: 'SECRET' }));

/** The values in a finding that can stand alone later. */
function secretsIn(text: string, { ruleId, secret, start, end }: Span): string[] {
  if (ruleId === 'cookie-header')
    return secret.split(/;\s?/).map((pair) => pair.slice(pair.indexOf('=') + 1));
  if (ruleId === 'url-credentials') return [secret, decoded(secret)];
  // As it was meant, as it stands there, since a shell takes no `\\` out of single quotes, and
  // without the end of a sentence.
  const values = [secret, text.slice(start, end), secret.replace(/(?<![.,:;!?])[.,:;!?]+$/, '')];
  if (ruleId === 'bearer-header' && isBasicCredential(secret))
    values.push(atob(secret).replace(/^[^:]*:/, ''));
  return values;
}

const NAMES =
  /(?:user(?:name)?|login|name|db|database|schema|project|app|role)["']?[ \t]*[=:][ \t]*["']?(?![a-z][\w+.-]*:\/\/)([^\s"'`,;&|)}\]]+)|:\/\/([^\s/:@]+):|@[^\s/@"'`]+\/([\w-]+)/gi;
/**
 * What a text calls a user, a database or a project. On the machine of a developer the password is
 * often the same, and then it stands in many places that have nothing to do with it.
 */
export function namesIn(text: string): Set<string> {
  return new Set([...text.matchAll(NAMES)].flatMap((match) => match.slice(1)).filter(Boolean));
}

/** Values this process knows to be secret, whatever stands around them. */
const KNOWN_SECRETS = new Map<string, { label: string; pattern: RegExp }>();
/** Where a terminal broke a line, as it is or as a raw record writes it, with the next indent. */
const BREAK = String.raw`(?:(?:\\{1,31}r)?(?:\r?\n|\\{1,31}n)[ \t]{0,16})?`;

/**
 * Has every redactor of this process replace a value wherever it stands. For Salidium's own access
 * token, which a rule cannot tell from a hash when a command prints it bare. Returns the way back.
 */
export function redactAlways(value: string, label: string): () => void {
  if (value.length < 16) throw new Error('a value this short would be replaced in ordinary text');
  const letters = [...value].map((letter) => letter.replace(/[^A-Za-z0-9]/, '\\$&'));
  KNOWN_SECRETS.set(value, { label, pattern: new RegExp(letters.join(BREAK), 'g') });
  return () => void KNOWN_SECRETS.delete(value);
}

/**
 * Creates a redactor whose placeholder numbering is stable per session: the same secret text
 * always maps to the same label number, without storing the plaintext. `used` is how many numbers a
 * session that is loaded again has already, so that a new secret does not get one of them. What it
 * finds it adds to the `known` values, if it is given them.
 */
export function createRedactor(used = 0, known?: KnownValues): Redactor {
  const labels = known?.numbers ?? new Map<string, number>();
  let counter = Math.max(used, ...labels.values());
  let findingsCount = 0;
  const numberFor = (label: string, secret: string): number => {
    const key = `${label} ${fnv1a(secret)}`;
    let n = labels.get(key);
    if (n === undefined) {
      n = ++counter;
      labels.set(key, n);
      const [oldest = ''] = labels.keys();
      if (labels.size > MOST_NUMBERS) labels.delete(oldest);
    }
    return n;
  };
  const reserve = (text: string): number => {
    const highest = highestNumber(text);
    counter = Math.max(counter, highest);
    return highest;
  };
  /** Where known values stand, also as JSON, an address or HTML has them. */
  const knownIn = (whole: string): Span[] => {
    const spans: Span[] = [];
    if (!known || known.size === 0) return spans;
    let text = whole;
    let inWhole = (position: number) => position;
    for (let depth = 0; ; depth++) {
      for (const { start, end, ...found } of known.placesIn(text))
        spans.push({ ...found, start: inWhole(start), end: inWhole(end), ruleId: KNOWN_VALUE });
      const read = depth < MAX_WRITTEN ? readAs(text, WRITTEN_SIGN, meantBySign) : undefined;
      if (!read) return spans;
      const outer = inWhole;
      inWhole = (position) => outer(read.original(position));
      text = read.text;
    }
  };
  /**
   * The secrets in a text, whatever colors a terminal gave it. It is searched without them, since a
   * color can stand inside a secret, with a space for each, since a color can be all that parts a
   * secret from the text beside it, and as it is, so that neither can lose what stands there. A
   * color at the end of a find is no part of the secret and stays, or it would never be switched off.
   */
  const search = (text: string): Span[] => {
    const plain = withoutColors(text);
    if (!plain) return searchPlain(text);
    const colored = (span: Span): Span => {
      const start = plain.original(span.start);
      // The end is after the last character of the secret, not after the color that follows it.
      let end = plain.original(span.end - 1) + 1;
      if (text.slice(end, end + 9).search(WRITTEN_COLOR) !== 0) return { ...span, start, end };
      // A command in a record writes a color with two backslashes or more. All of them are the
      // color's: with one of them gone, the record would no longer be JSON.
      while (end > start + 1 && text[end - 1] === '\\') end--;
      return { ...span, start, end, secret: span.secret.replace(/\\+$/, '') };
    };
    const spans = searchPlain(plain.text).map(colored);
    const apart = text.replace(COLOR, (color) => ' '.repeat(color.length));
    for (const span of [...searchPlain(apart, plain), ...searchPlain(text, plain)]) {
      const start = plain.plain(span.start);
      const end = plain.plain(span.end);
      if (end > start) spans.push(colored({ ...span, start, end }));
    }
    return spans;
  };
  /**
   * One rule never takes text away from its own next match: the search goes on inside a value after a
   * key, which may be the next key (`credentials:` at the end of a line), and inside a match that was
   * refused. Only so many characters are read again, since keys that each open a value to the end of
   * a long run would take quadratic time.
   *
   * With colors in the text, `plain` is the same text without them. A color inside a value or at its
   * end says nothing about the value: a word, a template or one of our own placeholders stays one.
   */
  const searchPlain = (text: string, plain?: PlainText): Span[] => {
    if (!text) return [];
    const lower = text.toLowerCase();
    const spans: Span[] = [];
    for (const [secret, { label, pattern }] of KNOWN_SECRETS)
      for (const { index, 0: found } of text.matchAll(pattern))
        spans.push({
          start: index,
          end: index + found.length,
          ruleId: 'known-secret',
          label,
          secret,
        });
    // Without a color in it, the secret is the one the rule read, which may have been unescaped.
    const uncolored = ({ start, end, secret }: Candidate): string => {
      if (!plain) return secret;
      const from = plain.plain(start);
      const to = plain.plain(end);
      return to - from === end - start ? secret : plain.text.slice(from, to);
    };
    for (const rule of RULES) {
      if (!rule.keywords.some((k) => lower.includes(k))) continue;
      if (rule.scan) {
        for (const found of rule.scan(text))
          spans.push({
            start: found.start,
            end: found.end,
            ruleId: rule.id,
            label: rule.label,
            secret: uncolored(found),
          });
        continue;
      }
      rule.pattern.lastIndex = 0;
      let readAgain = 4 * text.length + 10_000;
      let m: RegExpExecArray | null;
      // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic global-regex iteration
      while ((m = rule.pattern.exec(text)) !== null) {
        const after = Math.max(rule.pattern.lastIndex, m.index + 1);
        let found: Candidate | undefined;
        if (rule.keyed) {
          found = keyedValue(text, m.index + m[0].length, m, rule.keyed);
          if (found) readAgain -= found.end - found.start;
          if (found && readAgain < 0) rule.pattern.lastIndex = Math.max(after, found.end);
        } else {
          readAgain -= m[0].length;
          if (readAgain >= 0) rule.pattern.lastIndex = m.index + 1;
          const value = m[rule.group] ?? m[0];
          // The value stands at the end of what a rule matches. The same text may come before it,
          // as when a name and a password are equal.
          const start = m.index + m[0].lastIndexOf(value);
          const end = start + value.length;
          TOKEN_GOES_ON.lastIndex = end;
          const whole = !rule.wholeRun || (!TOKEN_GOES_ON.test(text) && rule.wholeRun(value));
          if (value && whole) found = { start, end, secret: value };
        }
        if (!found) continue;
        const { start, end } = found;
        const secret = uncolored(found);
        if (isOwnPlaceholder(secret)) continue;
        // A color beside or inside a value is no reason to show letters or an identifier there. Only
        // a parameter in a web address was always read without it.
        const parameter =
          rule.keyed === 'generic' && m[2] === undefined && /[?&]/.test(text[m.index - 1] ?? '');
        const colored = secret !== found.secret && !parameter;
        if (found.certain) {
          // Proven by its content; the bars below are for values that are only probably secrets.
        } else if (
          rule.id === 'generic-secret' ||
          rule.id === 'bearer-header' ||
          rule.id === 'aws-secret-key' ||
          rule.id === 'url-credentials'
        ) {
          if (ALLOW_VALUE.some((a) => a.test(secret))) continue;
          // What stands in front of it may be the rest of a secret.
          if (!found.listed && !colored && ENDS_IN_PLACEHOLDER.test(secret)) continue;
          if (found.listed) {
            if (EXAMPLE_WORDS.test(secret)) continue;
            if (!found.named && isPlainSetting(secret)) continue;
          } else if (colored) {
            // Only what is known to be no secret stays, so that a color brings nothing out.
            if (EXAMPLE_WORDS.test(secret) || PLACE_IN_CODE.test(secret)) continue;
            if (isPlace(found.secret)) continue;
            if (LONG_PLACE.test(secret) && isPlainSetting(secret)) continue;
          } else if (isPlace(secret)) continue;
          else if (WORDS_ONLY.test(secret)) {
            const words = found.wordsCount || rule.id === 'url-credentials';
            if (!words || EXAMPLE_WORD.test(secret) || /^[A-Z_]+$|\./.test(secret)) continue;
          }
          if (UUID.test(secret) && !found.named && !colored) continue;
          // A hex hash is allowed only for the generic rule when its line talks about hashes;
          // "token=<64 hex>" or "Authorization: Bearer <64 hex>" is a credential.
          if (HEX_HASH.test(secret) && !colored) {
            const key = found.listed ? start : m.index;
            const before = text.slice(Math.max(0, key - 40), key);
            const context =
              before.replace(/^.*(?:[\n\r]|\\(?=[nr]))/s, '') +
              text.slice(key, Math.max(end, m.index + m[0].length));
            if (rule.id === 'generic-secret' && HASH_KEYWORD.test(context)) continue;
            if (
              rule.id !== 'generic-secret' &&
              rule.id !== 'bearer-header' &&
              rule.id !== 'url-credentials'
            )
              continue;
          }
        }
        const entropy = found.certain ? undefined : (found.entropy ?? rule.entropy);
        if (entropy !== undefined && shannonEntropy(found.secret) < entropy) continue;
        spans.push({ start, end, ruleId: rule.id, label: rule.label, secret });
        if (!rule.keyed) rule.pattern.lastIndex = after;
      }
    }
    // Behind the rules, whose label tells more where both find the same.
    return spans.concat(knownIn(text));
  };
  /** The secrets found in a text, in order and without overlap. */
  const merge = (text: string, spans: Span[]): Span[] => {
    if (spans.length === 0) return [];
    // Text redacted at ingest is redacted again where it crosses a boundary, by a fresh redactor.
    // A number already in the text is taken, or two different secrets would share a placeholder.
    reserve(text);
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: typeof spans = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (!last || s.start >= last.end) merged.push(s);
      else if (s.end > last.end) {
        // Two that overlap are one secret, so that neither leaves the rest of the other.
        const longer = s.end - s.start > last.end - last.start ? s : last;
        const { start } = last;
        merged[merged.length - 1] = {
          ...longer,
          start,
          end: s.end,
          secret: text.slice(start, s.end),
        };
      }
    }
    return merged;
  };
  const replaced = (text: string, spans: Span[]): RedactionResult => {
    if (spans.length === 0) return { text, findings: [] };
    let out = '';
    let cursor = 0;
    const findings: RedactionFinding[] = [];
    for (const s of spans) {
      out += text.slice(cursor, s.start);
      const n = numberFor(s.label, s.secret);
      const placeholder = placeholderFor(s.secret, s.label, n, s.ruleId);
      findings.push({
        ruleId: s.ruleId,
        start: out.length,
        end: out.length + placeholder.length,
        from: s.start,
        to: s.end,
      });
      out += placeholder;
      cursor = s.end;
    }
    out += text.slice(cursor);
    findingsCount += findings.length;
    return { text: out, findings };
  };
  /** What is known in a path stays open where the session has stored that path with it. */
  const outsideOpenPaths = (
    text: string,
    spans: Span[],
    find: typeof inOpenPaths,
    folder = known?.where ?? '',
  ): Span[] => {
    const isKnown = ({ ruleId }: Span) => ruleId === KNOWN_VALUE;
    if (!known || !spans.some((span) => isKnown(span) && known.isNamed(span.secret))) return spans;
    const isOpen = (path: string, value: string, isKnownPath?: boolean) => {
      const { label = '' } = spans.find(({ secret }) => secret === value) ?? {};
      const hidden = `[${label}#${labels.get(`${label}\0${fnv1a(value)}`)}]`;
      // Hooks that came after a start can have told a file open that was hidden before.
      const isHidden = known.isStored(path.replaceAll(value, hidden), hidden);
      return !isHidden && known.isOpenPath(path, value, isKnownPath);
    };
    const open = find(text, spans.filter(isKnown), folder, isOpen);
    return spans.filter((span) => !open.includes(span));
  };
  /** What `find` finds in a text, also where a value that it finds stands alone there. */
  const learning = (text: string, find: () => Span[]): Span[] => {
    const spans = find();
    if (!known) return spans;
    const found = spans.filter(({ ruleId }) => ruleId !== KNOWN_VALUE);
    if (found.length === 0) return spans;
    const before = known.learned;
    const names = namesIn(text);
    for (const span of found)
      for (const value of secretsIn(text, span)) known.learn(value, span.label, !names.has(value));
    return known.learned === before ? spans : find();
  };
  return {
    known,
    get findingsCount() {
      return findingsCount;
    },
    reserve,
    redactLines(lines) {
      const whole = lines.join('\n');
      const spans = learning(whole, () => {
        const found = search(whole);
        let from = 0;
        // Each line is searched alone too: what the next one holds must not change what it hides.
        for (const line of lines) {
          for (const span of search(line))
            found.push({ ...span, start: from + span.start, end: from + span.end });
          from += line.length + 1;
        }
        return merge(whole, found);
      });
      // Once for each, since one that goes over all lines would be read again for every line.
      const marks = spans.map((s) =>
        placeholderFor(s.secret, s.label, numberFor(s.label, s.secret), s.ruleId),
      );
      const out: string[] = [];
      let lineStart = 0;
      let next = 0;
      for (const line of lines) {
        const lineEnd = lineStart + line.length;
        let text = '';
        let cursor = lineStart;
        while ((spans[next]?.end ?? Number.POSITIVE_INFINITY) <= lineStart) next++;
        for (let i = next; i < spans.length; i++) {
          const s = spans[i] as Span;
          if (s.start >= lineEnd) break;
          const start = Math.max(s.start, lineStart);
          text += line.slice(cursor - lineStart, start - lineStart);
          text += marks[i];
          cursor = Math.min(s.end, lineEnd);
        }
        out.push(text + line.slice(cursor - lineStart));
        lineStart = lineEnd + 1;
      }
      findingsCount += spans.length;
      return { lines: out, findings: spans.length };
    },
    learnFrom(text, command) {
      if (!known) return;
      if (text.length <= 262_144) {
        learning(text, () => merge(text, search(text)));
        known.learnFrom(text, command);
        return;
      }
      const before = known.learned;
      const rawTail = text.slice(-16_384);
      const nl = rawTail.indexOf('\n');
      const tail = nl >= 0 && nl < rawTail.length / 2 ? rawTail.slice(nl + 1) : rawTail;
      learning(tail, () => merge(tail, search(tail)));
      if (known.learned - before < 300) {
        const head = text.slice(0, 65_536);
        learning(head, () => merge(head, search(head)));
      }
      if (known.learned - before < 300) known.learnFrom(text, command);
    },
    numberAs(event, stored) {
      const isNew = ({ n }: { n: number }) => n > used;
      if (counter <= used || !numbersIn(JSON.stringify(event)).some(isNew)) return false;
      let isOther = false;
      for (const [now, then] of textsIn(event, stored())) {
        // Another number of placeholders, or other words around them, and they stand for others.
        if (now === then || withoutNumbers(now) !== withoutNumbers(then)) continue;
        const before = numbersIn(then);
        for (const [i, { label, n }] of numbersIn(now).entries()) {
          const number = before[i]?.n ?? n;
          if (n <= used || n === number) continue;
          for (const [key, known] of labels)
            if (known === n && key.startsWith(`${label}\0`)) {
              labels.set(key, number);
              isOther = true;
            }
        }
      }
      return isOther;
    },
    remember(value, placeholder, isName) {
      const [, label = '', n] = /\[([A-Z_]+)#(\d+)\]$/.exec(placeholder) ?? [];
      if (!label || reserve(placeholder) === 0) return;
      labels.set(`${label}\0${fnv1a(value)}`, Number(n));
      if (isName) known?.labelAs(value, label);
    },
    redactName: (name) =>
      replaced(name, outsideOpenPaths(name, merge(name, knownIn(name)), inOpenPath)).text,
    redactCommand(text, folder) {
      const given = givenTo(text);
      const spans = learning(text, () => merge(text, [...search(text), ...given]));
      return replaced(text, outsideOpenPaths(text, spans, inOpenPaths, folder));
    },
    redact: (text) =>
      replaced(
        text,
        learning(text, () => merge(text, search(text))),
      ),
  };
}

/** Vendor tokens whose prefix is a fixed public literal; only that literal is preserved. */
const LITERAL_PREFIX: Record<string, RegExp> = {
  'aws-access-key': /^(A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)/,
  'github-token': /^(gh[posur]_|github_pat_)/,
  'gitlab-token': /^gl[a-z]+-/,
  'openai-key': /^sk-(?:proj-|svcacct-|admin-)?/,
  'anthropic-key': /^sk-ant-[a-z]+\d{2}-/,
  'slack-token': /^(?:xox[abpers]|xapp)-/,
  'slack-webhook': /^https?:\/\/hooks\.slack\.com\//,
  'stripe-key': /^(?:(sk|rk)_(test|live|prod)_|whsec_)/,
  'google-api-key': /^AIza/,
  'google-oauth': /^(?:ya29\.|GOCSPX-)/,
  'service-token':
    /^(?:sk-or-v1-|sk-|gsk_|xai-|r8_|sb[ps]_|lin_[a-z]+_|shp[a-z]+_|AGE-SECRET-KEY-)/,
  'npm-token': /^npm_/,
  'pypi-token': /^pypi-/,
  'huggingface-token': /^hf_/,
  'sendgrid-key': /^SG\./,
  'digitalocean-token': /^do[opr]_v1_/,
  'vault-token': /^hvs\./,
};

/**
 * Whether a value is one of our own placeholders, with the prefix it kept and the sign that ended a
 * sentence. Any other text in front of it may be the rest of a secret.
 */
function isOwnPlaceholder(value: string): boolean {
  const prefix = /^([\w.:/-]*)\[[A-Z_]+#\d+\][^\w[]{0,3}$/.exec(value)?.[1];
  if (prefix === undefined) return false;
  return (
    prefix === '' || Object.values(LITERAL_PREFIX).some((form) => form.exec(prefix)?.[0] === prefix)
  );
}

/**
 * Only the type-identifying literal prefix of a vendor token survives; generic secrets, bearer
 * tokens, URL passwords, JWTs and AWS secret keys reveal nothing at all.
 */
function placeholderFor(secret: string, label: string, n: number, ruleId: string): string {
  const literal = LITERAL_PREFIX[ruleId]?.exec(secret)?.[0];
  return literal ? `${literal}[${label}#${n}]` : `[${label}#${n}]`;
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

export const REDACTION_RULE_IDS = RULES.map((r) => r.id);

const LABELS: ReadonlySet<string> = new Set(RULES.map((rule) => rule.label));

/**
 * A text whose hidden values are counted from 1, as they come in it. In a session they are counted
 * over all of it, and anew when the daemon starts. A person's own `[BUG#12]` keeps its number.
 */
export function countedAlone(text: string): string {
  const numbers = new Map<string, number>();
  return text.replace(/\[([A-Z_]+)#\d+\]/g, (mark, label: string) => {
    if (!LABELS.has(label)) return mark;
    const n = numbers.get(mark) ?? numbers.size + 1;
    numbers.set(mark, n);
    return `[${label}#${n}]`;
  });
}

/** One of our own placeholders. `[PR#482]` is a text of somebody else. */
export const OWN_PLACEHOLDER = new RegExp(
  `\\[(?:${[...new Set(RULES.map(({ label }) => label))].join('|')})#\\d+\\]`,
);

/** Whether something was hidden in a stored text. */
export const holdsHidden = (text: string): boolean =>
  text.includes('[contents suppressed') || OWN_PLACEHOLDER.test(text);
