import {
  asObject,
  asString,
  type Kept,
  labelsOf,
  NOT_KEPT,
  withoutSecrets,
} from '@salidium/adapter-kit';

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
): Kept | undefined {
  const questions = (Array.isArray(input.questions) ? input.questions : []).map(asObject);
  const secrets: string[] = [];
  const answers = Object.entries(asObject(s?.answers) ?? {}).flatMap(([question, answer]) => {
    const words = asString(answer);
    if (!words) return [];
    const asked = questions.find((one) => one?.question === question);
    const isTyped = !labelsOf(asked).includes(words);
    const inAnswer = isTyped ? withoutSecrets(words, { ...asked, question }) : undefined;
    // The page says nothing of what stands beside an answer, but the original line has it.
    const note = asString(asObject(asObject(s?.annotations)?.[question])?.notes);
    const inNote = note?.trim() ? withoutSecrets(note, { ...asked, question }) : undefined;
    secrets.push(...(inAnswer?.secrets ?? []), ...(inNote?.secrets ?? []));
    const said = [inAnswer?.text ?? words, ...(inNote && !inAnswer ? [NOT_KEPT] : [])];
    return [[...(asked && asked === questions[0] ? [] : [question]), ...said].join(' ')];
  });
  if (answers.length) return { text: `Your answer: ${answers.join('; ')}`, secrets };
  return questions.map((asked) => withoutSecrets(sentence, asked)).find(Boolean);
}

/**
 * What the person wrote while they refused a call, or answered before they asked back, as the
 * sentences of the program have it.
 */
const REFUSED_WITH =
  /^((?:Error: )?The user (?:doesn't want [\s\S]*?\bthe user said:|wants to clarify [\s\S]*?\n *Answer:)\s*)([\s\S]+)$/;

/** Such a sentence without words that can be a secret. `questions`: those that were refused. */
export function withoutTypedSecret(sentence: string, questions: unknown): Kept {
  const [, before, words] = REFUSED_WITH.exec(sentence) ?? [];
  if (words === undefined) return { text: sentence };
  const all = [undefined, ...(Array.isArray(questions) ? questions : []).map(asObject)];
  const found = all.flatMap((asked) => withoutSecrets(words, asked) ?? []);
  // Where one of the questions asks for a secret, none of the words stay.
  const kept = found.find(({ text }) => text === NOT_KEPT) ?? found[0];
  return kept ? { text: `${before}${kept.text}`, secrets: kept.secrets } : { text: sentence };
}
