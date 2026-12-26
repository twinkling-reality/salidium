import { asObject, asString } from '@salidium/adapter-kit';

/*
 * What a person types into a question of the agent, beside an answer, or while they refuse a call.
 * These words can be the very password that somebody asked for. What the agent offered is none.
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

const labelsOf = (asked: Record<string, unknown> | undefined) =>
  (Array.isArray(asked?.options) ? asked.options : []).map((one) => asObject(one)?.label);

/** Whether words can be a secret. `asked`: the question behind which they stand. */
export function canBeSecret(words: string, asked?: Record<string, unknown>): boolean {
  const question = [asked?.question, asked?.header].map((one) => asString(one) ?? '').join('\n');
  if (SECRET.test(question) || CODE.test(question)) return true;
  if (!words.split(/\s+/).some(isValue)) return false;
  return PERHAPS.test(question) || SECRET.test([words, ...labelsOf(asked)].join('\n'));
}

/**
 * What the person answered. The step is named after the first question, so only others are named.
 * `sentence`: all of it as the agent got it, for a record that has nothing else.
 */
export function answersIn(
  input: Record<string, unknown>,
  s: Record<string, unknown> | undefined,
  sentence = '',
): string | undefined {
  const questions = (Array.isArray(input.questions) ? input.questions : []).map(asObject);
  const answers = Object.entries(asObject(s?.answers) ?? {}).flatMap(([question, answer]) => {
    const words = asString(answer);
    if (!words) return [];
    const asked = questions.find((one) => one?.question === question);
    const isTyped = !labelsOf(asked).includes(words);
    const isHidden = isTyped && canBeSecret(words, { ...asked, question });
    // The page says nothing of what stands beside an answer, but the original line has it.
    const note = asString(asObject(asObject(s?.annotations)?.[question])?.notes);
    const isNoteHidden = Boolean(note?.trim()) && canBeSecret(note ?? '', { ...asked, question });
    const said = [isHidden ? NOT_KEPT : words, ...(isNoteHidden && !isHidden ? [NOT_KEPT] : [])];
    return [[...(asked && asked === questions[0] ? [] : [question]), ...said].join(' ')];
  });
  if (answers.length) return `Your answer: ${answers.join('; ')}`;
  return questions.some((asked) => canBeSecret(sentence, asked)) ? NOT_KEPT : undefined;
}

/** What the person wrote while they refused a call, as the sentence of the program has it. */
const REFUSED_WITH = /^((?:Error: )?The user doesn't want [\s\S]*?\bthe user said:\s*)([\s\S]+)$/;

/** Such a sentence without words that can be a secret. `questions`: those that were refused. */
export function withoutTypedSecret(sentence: string, questions: unknown): string {
  const [, , words] = REFUSED_WITH.exec(sentence) ?? [];
  if (words === undefined) return sentence;
  const all = (Array.isArray(questions) ? questions : []).map(asObject);
  const isSecret = [undefined, ...all].some((asked) => canBeSecret(words, asked));
  return isSecret ? sentence.replace(REFUSED_WITH, (_, before) => before + NOT_KEPT) : sentence;
}
