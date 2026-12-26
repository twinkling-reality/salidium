import { asObject, asString } from './recordHelpers.ts';

/*
 * What a person types into a question of the agent can be the very password that somebody asked for.
 */

/** Stands for such words. By its begin the daemon knows that the original line may not be shown. */
export const NOT_KEPT = '[contents suppressed: these words can be a secret]';

/** What nobody else may know, in the languages in which it is asked for most. */
const SECRET =
  /passw(?:or)?[dt]|pass[- ]?(?:phrase|code|key)|secret|credential|token|bearer|connection (?:string|ur[il])|mnemonic|\b(?:pin|otp|totp|dsn)\b|(?:\b|_)(?:pwd|pw|pass)\b|\b(?:recovery|seed|backup) (?:phrase|words?|codes?|keys?)|\b(?:contents?|values?) of [^?\n]{0,40}\.env\b|(?:api|access|private|encryption|signing|master|account|licen[cs]e)[ _-]?key|kennwort|geheim|zugangsdaten|contrase|mot de passe|wachtwoord|\bsenha\b|парол|密码|密碼|パスワード|비밀번호/i;
/** A code that somebody was sent, and not the code of a program. */
const CODE =
  /\b(?:verification|authori[sz]ation|auth\w*|security|confirmation|activation|access|login|one[- ]time|\d+[- ]digit|sms|e-?mail|device|pairing|2fa|mfa)[- ]codes?\b|\bcodes?\b[^?\n]{0,40}\b(?:phone|app|sms|e-?mail|sent|received?|got|shown)\b|\b(?:sent|received?|got)\b[^?\n]{0,40}\bcodes?\b/i;
/** What can be said of a secret and as well of the work on a program. */
const PERHAPS =
  /\b(?:codes?|keys?|log ?in|sign[- ]?in|webhook|pat|2fa|mfa|auth\w*)\b|_keys?\b|\.env\b|\benv(?:ironment)?\b|schl(?:ü|ue)ssel/i;
/** Whether a piece has letters and digits, or a length, as no word has them. */
const isValue = (piece: string) =>
  /\d{6}|[\w+/=]{24}/.test(piece) ||
  (piece.length >= 8 && /\d/.test(piece) && /[a-z]/i.test(piece));

/** What the agent offered to choose from. */
export const labelsOf = (asked: Record<string, unknown> | undefined) =>
  (Array.isArray(asked?.options) ? asked.options : []).map((one) => asObject(one)?.label);

/** Whether words can be a secret. `asked`: the question behind which they stand. */
export function canBeSecret(words: string, asked?: Record<string, unknown>): boolean {
  const question = [asked?.question, asked?.header].map((one) => asString(one) ?? '').join('\n');
  if (SECRET.test(question) || CODE.test(question)) return true;
  if (!words.split(/\s+/).some(isValue)) return false;
  return PERHAPS.test(question) || SECRET.test([words, ...labelsOf(asked)].join('\n'));
}
