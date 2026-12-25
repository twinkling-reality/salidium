import type { Words } from '@salidium/protocol';

// How much of a session is in one answer. What is left out has its number.

/** The first entries of a list, and how many were left out. */
export const most = <T>(list: readonly T[], n: number) => ({
  list: list.slice(0, n),
  left: Math.max(0, list.length - n),
});

/**
 * The beginning and the end of a text that is longer than this: what a command does at last, and what
 * a program says at its end, is worth as much as how it begins.
 */
export function endsOf(
  text: string,
  longest: number,
  start = Math.ceil((longest * 3) / 4),
): [start: string, end: string] {
  // Half of a pair is no sign.
  return [
    text.slice(0, start).replace(/[\uD800-\uDBFF]$/, ''),
    text.slice(start - longest).replace(/^[\uDC00-\uDFFF]/, ''),
  ];
}

/** The numbers of what was left out, without the lists that are whole. */
export function lessOf<List extends string>(left: Record<List, number>) {
  const some = Object.entries<number>(left).filter(([, n]) => n > 0);
  return some.length ? { less: Object.fromEntries(some) as Partial<Record<List, number>> } : {};
}

/** The size of a text in UTF-8, without the tools of a browser or of Node. */
export function bytesOf(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // Half of a pair counts two of the four bytes that the pair has.
    bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code < 0xe000) ? 2 : 3;
  }
  return bytes;
}

/** Takes as much of each text as there is room for, and says how much is left. `longest`: whole words up to there. */
export function room(bytes: number) {
  let free = bytes;
  return <T extends Words>(words: T, longest = Number.POSITIVE_INFINITY): T => {
    const isLong = words.text.length > longest;
    const wanted = isLong ? words.text.slice(0, longest).replace(/\s+\S*$/, '') : words.text;
    let text =
      bytesOf(wanted) <= free ? wanted : wanted.slice(0, Math.floor(Math.max(0, free) / 4));
    // Half of a pair is no sign.
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    free -= bytesOf(text);
    const left = words.text.length - text.length;
    if (!left) return words;
    const { gap, ...rest } = words;
    return { ...rest, text, left, ...(gap && gap.at <= text.length ? { gap } : {}) } as T;
  };
}
