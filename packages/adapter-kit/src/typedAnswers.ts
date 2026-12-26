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
const ORDINARY =
  /^(?:(?:(?:[a-z]*(?:[A-Z][a-z]+)*|[A-Z]+)\d{0,3}|(?:19|20)\d\d|\d\dT\d\d)(?:[-_.+~*%]|$))+$|^[\w.-]+\.[a-z]{1,5}\d?$/;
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
 * that is made of words alone looks like any other text.
 */
export function likelySecrets(text: string): string[] {
  const words = text.split(/\s+/).filter((word) => word.length <= LONGEST);
  return [
    ...new Set([
      ...words.flatMap((word) => word.split(/[^\w+/-]+/)).filter(isKey),
      ...words.flatMap((word) => word.split(BETWEEN)).filter(isValue),
    ]),
  ];
}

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
  // The header is often the begin of the question: `API` and `Key for the payment service?`.
  const question = [asked?.header, asked?.question]
    .map((one) => asString(one) ?? '')
    .join(' ')
    .normalize();
  const likely = likelySecrets(words);
  const isSaid = PERHAPS.test(question) || SECRET.test([words, ...labelsOf(asked)].join('\n'));
  if (
    [SECRET, SECRET_ELSEWHERE, CODE].some((one) => one.test(question)) ||
    (isSaid && (likely.length || words.split(/\s+/).some(canBeValue)))
  )
    return { text: NOT_KEPT, secrets: [...new Set([words, ...words.split(/\s+/), ...likely])] };
  if (!likely.length) return undefined;
  // The longest first: a shorter one can be a part of it.
  const text = [...likely]
    .sort((a, b) => b.length - a.length)
    .reduce((left, one) => left.replaceAll(one, NOT_KEPT), words);
  return { text, secrets: likely.filter(isRandom) };
}
