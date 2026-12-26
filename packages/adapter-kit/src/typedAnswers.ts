import { KnownValues } from '@salidium/core';
import { asObject, asString } from './recordHelpers.ts';

/*
 * What a person types into a question of the agent can be the very password that somebody asked for.
 */

/** Stands for such words. By its begin the daemon knows that the original line may not be shown. */
export const NOT_KEPT = '[contents suppressed: these words can be a secret]';

/** What nobody else may know. */
const SECRET =
  /pas+w(?:or|ro|r)?[dt]|pass[- ]?(?:phrase|code|key)|secret|credential|token|bearer|connection (?:string|ur[il])|mnemonic|\b(?:pins?|otps?|totp|dsn|psk|jwt|sudo|unlock|authenticator)\b|\bsession cookies?\b|(?:\b|_)(?:pwds?|pws?|pass)\b|\b(?:recovery|seed|backup) (?:phrase|words?|codes?|keys?)|\b(?:contents?|values?) of [^?\n]{0,40}\.env\b|(?:api|access|private|encryption|signing|master|account|licen[cs]e)[ _-]?key/i;
/** The same in other languages, by the part that most forms of the word have. */
const SECRET_ELSEWHERE = new RegExp(
  [
    'kennw[oö]rt|geheim|zugangs(?:daten|schl)|\\blosung|wachtwoord|lösenord|passord|adgangskode|lykilor',
    'contrase|\\bclaves?\\b|senha|palavras?[- ]passe|mots? de passe|jeton|\\bcl[ée]s? d|identifiants|paroo?l|chiav[ei]\\b',
    'has[łl][oa]|hase[łl]|hes(?:l[oa]|el\\b)|gesl[oa]|lozink|zapork|jelsz|salasan|slaptaž|şifre|\\bsifre|kata sandi|mật khẩu|nenosiri',
    'парол|ключ|лозинк|κωδικ|συνθηματικ|סיסמ|كلم(?:ة|ات) (?:ال)?(?:مرور|سر)|الرقم السري|رمز|گذرواژه|पासवर्ड|পাসওয়ার্ড|รหัส',
    '密码|密碼|口令|密钥|密鑰|令牌|秘密|暗証|パスワード|パスフレーズ|トークン|비밀|암호|토큰',
  ].join('|'),
  'i',
);
/** A code that somebody was sent, and not the code of a program. */
const CODE =
  /\b(?:verification|authori[sz]ation|auth\w*|security|confirmation|activation|access|login|one[- ]time|\d+[- ]digit|sms|e-?mail|device|pairing|2fa|mfa)[- ]codes?\b|\b\d+ digits\b|\bcodes?\b[^?\n]{0,40}\b(?:phone|app|sms|e-?mail|sent|received?|got|shown)\b|\b(?:sent|received?|got)\b[^?\n]{0,40}\bcodes?\b/i;
/** What can be said of a secret and as well of the work on a program. */
const PERHAPS =
  /\b(?:codes?|keys?|log ?in|sign[- ]?in|webhook|pat|2fa|mfa|auth\w*)\b|_keys?\b|\.env\b|\benv(?:ironment)?\b|schl(?:ü|ue)ssel/i;
/** Whether a word can be a value where something was said of one: `hunter-2`, a number, a length. */
const canBeValue = (word: string) =>
  /\d{6}|[\w+/=]{24}/.test(word) || (word.length >= 8 && /\d/.test(word) && /[a-z]/i.test(word));

/** What stands between the parts of a path, an address, a setting or a list. */
const BETWEEN = /[\s"'`\\/:=@,;&?#|<>()[\]{}]+/;
/** `v2.4.1`, `node20-alpine3`, `myAppName`, `2026-12-26T09`: words, short numbers and years. */
const WORDS =
  /^(?:(?:(?:[a-z]*(?:[A-Z][a-z]+)*|[A-Z]+)\d{0,3}|(?:19|20)\d\d|\d\dT\d\d)(?:[-_.+~*%]|$))+$/;
const ORDINARY = new RegExp(String.raw`${WORDS.source}|^[\w.-]+\.[a-z]{1,5}\d?$`);
/** A longer word is a text of another kind, and none that a person types. */
const LONGEST = 1000;

/** Letters and digits as no name of a thing has them, or a sign inside of a word. */
const isValue = (piece: string) =>
  piece.length >= 8 &&
  (/[A-Za-z\d][!^][A-Za-z\d]/.test(piece) ||
    (/\d/.test(piece) && /[a-z]/i.test(piece) && !ORDINARY.test(piece)));
/** A key as it is written in letters. The signs between its parts are also those of a path. */
const isKey = (word: string) =>
  word.length >= 20 &&
  [/[a-z]/, /[A-Z]/, /\d/].every((one) => one.test(word)) &&
  !word.split('/').every((part) => ORDINARY.test(part));

/**
 * The words of a text that look like a password or a key, whatever stands beside them. A password
 * that is made of words alone looks like any other text. `isKnownName` lets a word stay.
 */
export function likelySecrets(text: string, isKnownName = (_: string) => false): string[] {
  const words = text
    .split(/\s+/)
    .filter((word) => word.length <= LONGEST && !isKnownName(bare(word)));
  const parts = [
    ...words.flatMap((word) => word.split(/[^\w+/-]+/)).filter(isKey),
    ...words.flatMap((word) => word.split(BETWEEN)).filter(isValue),
  ];
  return [...new Set(parts)].filter((part) => !isKnownName(part));
}

/*
 * Many names look like a value because of their digits. Where nothing speaks of a secret they are what
 * somebody works on, and stay.
 */

/** A word without the quotes, the brackets and the signs of a sentence around it. */
const bare = (word: string) => word.replace(/^["'`([<]+/, '').replace(/[\])>"'`.,;:!?]{1,9}$/, '');

/** A ticket, a size in pixels and a short commit id: `JIRA-4821`, `1920x1080`, `e8ac0e56`. */
const NAMES_THING =
  /^(?:(?:[A-Z]{2,10}|[a-z]{2,10})-\d{1,6}|\d{1,5}x\d{1,5}|(?=\d*[a-f])[\da-f]{7,12})$/;
/** How a version, a model and a branch begin: `v1.2.3-4-g9fceb02`, `Qwen2.5-Coder-7B`, `fix/4821-cart`. */
const BEGINS_NAME = [
  /^v?\d{1,4}\.\d/,
  /^(?:[\w-]+\/)?(?:claude|(?:chat)?gpt|gem(?:ini|ma)|qw(?:en|q)|(?:code-?)?llama|mi(?:s|x|nis)tral|codestral|devstral|deepseek|phi|grok|kimi|glm|o\d)(?=[-_.:\d])/i,
  /^(?:origin\/)?(?:feat(?:ure)?|(?:bug|hot)?fix|bug|release|chore|docs|refactor|perf|test|task|issue|dependabot|renovate|claude|codex|copilot|cursor)\//,
];
/** What stands in such a name: `login`, `Coder`, `4821`, `7B`, `8x7b`, `a22b`, `0rc1`, `20250929`, a commit. */
const PART =
  /^(?:[a-z]*(?:[A-Z][a-z]+)*\d{0,3}|[A-Z]+\d{0,3}|\d{1,6}|20\d{6}|[a-z]?\d{1,3}(?:x\d{1,3})?[a-zA-Z]|\d{1,3}(?:a|b|rc)\d{1,3}|g?[\da-f]{6,12})$/;
/** A branch without such a begin, as `cart-4821-login`, behind a question that asks for one. */
const ASKS_BRANCH = /\b(?:branch(?:es)?|tickets?|issues?)\b/i;
const BRANCH = /^(?=.*[a-z]{3})(?:(?:[a-z]+\d{0,3}|\d{1,6}|[A-Z]{2,10}-\d{1,6})(?:[-_./]|$))+$/;
/** A whole commit id looks like a key, so somebody has to ask for one. */
const ASKS_COMMIT = /\b(?:commits?|revisions?|hash(?:es)?|sha)\b/i;
const COMMIT = /^[\da-f]{40}$/;

/** What tells whether a word is the name of something, behind a question and the choices of it. */
function namesBehind(about: string): (word: string) => boolean {
  const asksBranch = ASKS_BRANCH.test(about);
  const asksCommit = ASKS_COMMIT.test(about);
  return (word) =>
    NAMES_THING.test(word) ||
    (BEGINS_NAME.some((one) => one.test(word)) &&
      word.split(/[-_.+:/]/).every((part) => PART.test(part))) ||
    (asksBranch && BRANCH.test(word)) ||
    (asksCommit && COMMIT.test(word));
}

/** `src/auth/session.ts`: a file, where every part of its path is an ordinary word. */
function isFile(words: string): boolean {
  const [, path] = /^([\w~@./-]*\/[\w.-]+)\.[a-z]{1,5}\d?$/.exec(words.trim()) ?? [];
  return !!path && path.length <= LONGEST && path.split('/').every((part) => WORDS.test(part));
}

/** `TokenPanel58`, `qaUser01`: of a component or a user that is called so, the session goes on to speak. */
const NUMBERED = /^(?:[a-z]*(?:[A-Z][a-z]+)*|[A-Z]+)\d{1,2}$/;
/** What stands before a word that is something else than the secret beside it: `in LoginForm12`. */
const ELSE_BEFORE =
  /\b(?:in|into|inside|on|onto|of|for|from|at|by|like|user(?:name)?|account|component|class|page|panel|file|branch|called|named)\s+["'`(]?$/i;
const ONE = `(?:${SECRET.source})(?:e?s)?`;
/** Up to the secrets of its clause. One behind an `and` can be asked for itself: `and its password`. */
const TO_SECRET = String.raw`(?:(?!\b(?:and|or)\b)[^,;.?\n]){0,80}${ONE}(?: (?:and|or) (?!(?:what|which|who|how|its) )(?:[\w-]{1,30} ){0,2}${ONE}){0,3}`;
/**
 * What speaks of a secret and means something else: a thing that has its name from one, as the `token
 * file`, `token.json` or `TokenPanel58`, how one is called, who has it, and where to put it.
 */
const OF_ANOTHER = new RegExp(
  [
    String.raw`${ONE}(?:\.[a-z]|[a-z]{2,40}\d{1,2}\b)`,
    String.raw`${ONE}[ -](?:file|folder|panel|page|component|module|class|function|table|column|test|check|service|store|manager|endpoint|route)(?:e?s)?\b`,
    String.raw`${ONE}\w{0,30}(?: [\w-]{1,30}){0,3} (?:called|named)\s{0,5}(?:\?|$)`,
    String.raw`\bnames? (?:of|for) (?:(?:the|this|an?) )?(?:[\w-]{1,30} )?${ONE}`,
    String.raw`\b(?:(?:who(?:se)?|when|why|how (?:long|many|much|often))\b|where (?!(?:is|are|can|could|do (?:i|we|you) (?:find|get))\b))${TO_SECRET}`,
  ].join('|'),
  'gi',
);
/** What asks for the place of a secret. A path is a good answer to it. */
const FOR_ITS_PLACE = new RegExp(
  String.raw`\b(?:where|(?:which|what) (?:file|folder|path|module|component|script|place)|(?:file|folder|path|place) (?:of|to|for|with|that))\b${TO_SECRET}`,
  'gi',
);

/** Whether a text says that somebody is asked for a secret, or names one. */
const speaksOfSecret = (text: string) =>
  [SECRET, SECRET_ELSEWHERE, CODE].some((one) => one.test(text));

/** What the agent offered to choose from. */
export const labelsOf = (asked: Record<string, unknown> | undefined) =>
  (Array.isArray(asked?.options) ? asked.options : []).map((one) => asObject(one)?.label);

/** Whether a word was made to be random. One that nobody called a secret is told apart by that alone. */
export function isRandom(word: string): boolean {
  const known = new KnownValues();
  known.learn(word, 'SECRET', false);
  return known.size > 0;
}

/** Words of a person as they may be kept, and the secrets that were left out of them. */
export interface Kept {
  text: string;
  secrets?: string[];
}

/**
 * The words of a person without what can be a secret, or undefined where they can stay. `asked`: the
 * question behind which they stand. Where nothing says that it asks for a secret, only the words
 * that look like one go.
 */
export function withoutSecrets(
  words: string,
  asked?: Record<string, unknown>,
): Required<Kept> | undefined {
  const [header = '', question = ''] = [asked?.header, asked?.question].map((one) =>
    (asString(one) ?? '').normalize(),
  );
  // The header is often the begin of the question: `API` and `Key for the payment service?`.
  const both = `${header} ${question}`;
  const labels = labelsOf(asked).join('\n');
  const isAsked = speaksOfSecret(both);
  const isOffered = SECRET.test(labels);
  const isSaid = SECRET.test(words);
  // Beside a question that speaks of one the header says nothing more.
  const inOrder = [question, `${question.replace(/[\s?]{1,9}$/, '')} ${header}`, both];
  const asking = (inOrder.find(speaksOfSecret) ?? '').replace(OF_ANOTHER, '; ');
  if (isFile(words) && !speaksOfSecret(asking.replace(FOR_ITS_PLACE, '; '))) return undefined;

  const isFree = !(isAsked || isOffered || isSaid || PERHAPS.test(both));
  const likely = likelySecrets(words, isFree ? namesBehind(`${both}\n${labels}`) : undefined);
  const each = words.split(/\s+/);
  if (isAsked || (!isFree && (likely.length > 0 || each.some(canBeValue)))) {
    const isSure = isOffered || speaksOfSecret(asking);
    const isCalledOne = speaksOfSecret(words.replace(OF_ANOTHER, '; '));
    const isKnown = (word: string) =>
      isSure ||
      !NUMBERED.test(word) ||
      (isCalledOne && !ELSE_BEFORE.test(words.slice(0, words.indexOf(word))));
    const parts = [words, ...each, ...each.map(bare), ...likely];
    return { text: NOT_KEPT, secrets: [...new Set(parts)].filter(isKnown) };
  }
  if (!likely.length) return undefined;
  // The longest first: a shorter one can be a part of it.
  const text = [...likely]
    .sort((a, b) => b.length - a.length)
    .reduce((left, one) => left.replaceAll(one, NOT_KEPT), words);
  return { text, secrets: likely.filter(isRandom) };
}
