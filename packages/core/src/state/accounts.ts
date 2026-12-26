import { unnumbered } from './changeLog.ts';
import { joinedWords, LONGEST, type Values, withoutValues } from './hiddenWords.ts';

/*
 * An answer can come in more than once: from the hook and from the record, and from the record again
 * with each block of its last message. One that was cut at its limit comes in pieces, cut in the
 * middle of a word, so that half of a password can stand at the end of one. Only the whole hides it.
 * All that shows an answer asks here whether two accounts are of one.
 */

/** With what the agent ended a turn. */
export interface Account {
  text: string;
  parts?: Parts | undefined;
}

/** The messages that make up an answer, because it was cut at its limit and went on. */
export interface Parts {
  /** So many. */
  n: number;
  /** The entry of the first one, which tells the answer from others. */
  first?: string | undefined;
  /** The words of the last one. A hook knows no others. */
  last?: string | undefined;
}

/** The newest message of the agent, with all of its blocks so far. Of a long one only both ends. */
export interface Message {
  id?: string | undefined;
  /** The entry of its newest block, and when that was written. */
  entry: string;
  at: string;
  text: string;
}

/** The recorder cuts the middle out of a longer text, so no more of a message is compared. */
const [WHOLE, BEGIN, END] = [8_000, 6_000, 2_000];
const bothEnds = (text: string): string =>
  text.length > WHOLE ? text.slice(0, BEGIN) + text.slice(-END) : text;

/** The newest message after one more entry. The record writes down each block of it as its own. */
export const messageAfter = (
  before: Message | undefined,
  {
    id: entry,
    messageId: id,
    ts: at,
    text,
  }: { id: string; messageId?: string | undefined; ts: string; text: string },
): Message => ({
  id,
  entry,
  at,
  text: id !== undefined && before?.id === id ? bothEnds(`${before.text}\n\n${text}`) : text,
});

/** The messages that the end of a turn names. `newest`: the one that was told before it. */
export function partsOf(ids: readonly string[] | undefined, newest?: Message): Parts | undefined {
  if (!ids) return undefined;
  const last = newest && newest.entry === ids.at(-1) ? newest.text : undefined;
  return { n: ids.length, first: ids[0], last };
}

/**
 * The two halves of the word in which an answer was cut between two of its pieces. Each can be half
 * of a password, which is hidden only where both stand together. Empty when it was cut between words.
 */
export function cutWord(before: string, after: string): [end: string, begin: string] {
  const [, end = ''] = /(?:^|\s)(\S+)$/.exec(before.slice(-LONGEST - 1)) ?? [];
  const [begin = ''] = /^\S+/.exec(after.slice(0, LONGEST + 1)) ?? [];
  const isWord = end && begin && end.length + begin.length <= LONGEST;
  return isWord ? [end, begin] : ['', ''];
}

/** So much of a text is compared. Of a longer one the recorder can have cut out the middle. */
const ENOUGH = 1_000;

/** What the one who told the other account can know of this one. */
const knownWith = ({ text, parts }: Account, other: Account): string =>
  other.parts ? text : (parts?.last ?? text);

/**
 * Whether one account came in twice. The program and its record both tell the end, and a long
 * message is written down in pieces, each with all that was said so far. Of an answer that was cut
 * at its limit and went on, a hook knows the last part alone. `isNumbered`: placeholders with other
 * numbers stand for other values.
 */
export function isSameAccount(a: Account, b: Account, isNumbered = false): boolean {
  if (a.parts?.first !== undefined && a.parts.first === b.parts?.first) return true;
  const oneLine = (text: string) =>
    (isNumbered ? text : unnumbered(text)).replace(/\s+/g, ' ').trim();
  const [x, y] = [oneLine(knownWith(a, b)), oneLine(knownWith(b, a))];
  const [p, q] = [x.slice(0, ENOUGH), y.slice(0, ENOUGH)];
  if (p.startsWith(q) || q.startsWith(p)) return true;
  const [whole, part] = a.parts ? [oneLine(a.text), y] : [oneLine(b.text), x];
  return Boolean(a.parts || b.parts) && whole.endsWith(part.slice(-ENOUGH));
}

/**
 * Whether the hook of Codex can have told this message as the end at that time. Its record ends a
 * turn once, so when a hook sent the agent back, only the message says it again. It belongs to the
 * first end behind it.
 */
export const isEndOf = (
  said: string,
  end: string,
  ends: ReadonlyArray<string | undefined> = [],
): boolean => said <= end && !ends.some((at) => at !== undefined && at >= said && at < end);

/** What only one of two accounts of the same words hides. Undefined when the words are others. */
export const hiddenInOne = (a: Account, b: Account): Values | undefined =>
  joinedWords(knownWith(a, b), knownWith(b, a), true)?.values;

/** The messages of an answer with what another account of it hides. */
export const partsHiding = (parts: Parts | undefined, values: Values): Parts | undefined =>
  parts?.last === undefined ? parts : { ...parts, last: withoutValues(parts.last, values) };

/** Whether the first of two such accounts tells more than the other. A longer number is not more. */
export const tellsMore = (a: Account, b: Account): boolean =>
  ((a.parts?.n ?? 1) - (b.parts?.n ?? 1) || unnumbered(a.text).length - unnumbered(b.text).length) >
  0;
