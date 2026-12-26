import { asObject, asString, canBeSecret, labelsOf, NOT_KEPT } from '@salidium/adapter-kit';

/*
 * What a person types into a question of the agent, beside an answer, or while they refuse a call.
 * These words can be the very password that somebody asked for. What the agent offered is none.
 */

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
