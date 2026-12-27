import { saysEnough } from '../redaction/writtenValues.ts';

/*
 * What was hidden once is hidden in every later entry of its session. So of two accounts of one
 * thing the earlier can show the words and the later a placeholder, and nothing in the store says
 * which words they were. Here one is laid over the other: a placeholder stands for words of one line
 * that can have been a secret, and everything around it has to be the same. Words alone never make
 * two things one: they have to be told by the hook and by the record, and at one moment.
 */

const PLACEHOLDER = /\[[A-Z_]+#\d+\]/;
const PLACEHOLDERS = /\[[A-Z_]+#\d+\]/g;
export const withoutPlaceholders = (text: string): string => text.replace(PLACEHOLDERS, '');
/** White space, and a picture, which only the record marks. */
const GAPS = /(?:\s|\[image\])+/g;

/** A word without the end of its sentence. */
const WORD = /^\S+?(?=[.,:;!?]*(?:\s|$))/;

/** So long a secret can be. */
export const LONGEST = 1_000;

/** Each value with the placeholder that stands for it. */
export type Values = ReadonlyArray<readonly [value: string, placeholder: string]>;

/** What is hidden in a text can stand again in another one. */
export const withoutValues = (text: string, values: Values): string =>
  values.reduce((left, [value, placeholder]) => left.replaceAll(value, placeholder), text);

/**
 * Two accounts of the same words as one, with what either of them hides. Undefined when they are not
 * the same, and when neither hides anything. `goesOn`: one of them can stop earlier.
 */
export function joinedWords(
  a: string,
  b: string,
  goesOn = false,
): { text: string; values: Values } | undefined {
  for (const [hiding, open] of [
    [a, b],
    [b, a],
  ] as const) {
    const values = valuesIn(hiding, open, goesOn);
    if (!values) continue;
    const hidden = goesOn ? withoutValues(open, values) : '';
    // Without the placeholders, or a longer number would be more words.
    const [other, own] = [hidden, hiding].map((text) => inLines(withoutPlaceholders(text)).length);
    return { text: (other ?? 0) > (own ?? 0) ? hidden : hiding, values };
  }
  return undefined;
}

/** What the placeholders of a text hide that another account of the same words shows. */
export function valuesIn(hiding: string, open: string, goesOn = false): Values | undefined {
  const placeholders = hiding.match(PLACEHOLDERS);
  if (!placeholders) return undefined;
  const [first = '', ...parts] = inLines(hiding).replaceAll('\n', ' ').split(PLACEHOLDERS);
  const lines = inLines(open);
  const words = lines.replaceAll('\n', ' ');
  if (!words.startsWith(first)) return undefined;
  const values: Array<[string, string]> = [];
  let at = first.length;
  for (const [i, part] of parts.entries()) {
    if (goesOn && at === words.length) break;
    const end = endOfValue(words, at, part, i === parts.length - 1, goesOn);
    const value = lines.slice(at, end);
    if (end < at || !canBeHidden(value)) return undefined;
    if (!PLACEHOLDER.test(value)) values.push([value, placeholders[i] ?? '']);
    at = Math.min(words.length, end + part.length);
  }
  return goesOn || at === words.length ? values : undefined;
}

/** Whether a text says all that this one does around its placeholders, whatever they stand for. */
export function fits(hiding: string, open: string): boolean {
  const parts = hiding.split(PLACEHOLDERS);
  let at = 0;
  return (
    parts.length > 1 &&
    open.startsWith(parts[0] ?? '') &&
    open.endsWith(parts.at(-1) ?? '') &&
    parts.every((part) => {
      const from = open.indexOf(part, at);
      at = from + part.length;
      return from >= 0;
    })
  );
}

/** Whether a placeholder can stand for these words. */
export const canBeHidden = (value: string) =>
  value.length <= LONGEST &&
  !value.includes('\n') &&
  (saysEnough(value) || (PLACEHOLDER.test(value) && !/\s/.test(value)));

/** Where the words end that a placeholder stands for, or -1. `part`: what is told behind it. */
function endOfValue(
  words: string,
  at: number,
  part: string,
  isLast: boolean,
  goesOn: boolean,
): number {
  if (isLast && !goesOn) return words.endsWith(part) ? words.length - part.length : -1;
  const end = part ? words.indexOf(part, at + 1) : -1;
  if (end >= 0 || (part && !goesOn)) return end;
  // Else only one word can be meant. The other text can stop within the part behind it, or before.
  const [run = ''] = words.slice(at, at + LONGEST).split(' ', 1);
  for (let to = at + 1; to <= at + run.length && to < words.length; to++)
    if (part.startsWith(words.slice(to))) return to;
  const word = at + (WORD.exec(run)?.[0].length ?? 0);
  return part && word < words.length ? -1 : word;
}

/** With one blank or one line break for each gap. */
const inLines = (text: string): string =>
  text.replace(GAPS, (gap) => (gap.includes('\n') ? '\n' : ' ')).trim();
