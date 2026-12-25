/*
 * The texts that a script writes out, for the rules about sensitive files. In what language it is
 * written is not always known, so what looks like a text in any of them is one.
 */

/** An escaped character outside a text is stepped over, or each one would begin a text. */
export const TEXT_LITERAL =
  /\\[\s\S]|"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`/g;
/** Also over several lines, as Python writes it. */
const TEXT = new RegExp(`"""[\\s\\S]*?"""|'''[\\s\\S]*?'''|${TEXT_LITERAL.source}`, 'g');
/** As above, past the comments, since a quote in one of them hides the texts after it. */
const TEXT_OUTSIDE_COMMENTS = new RegExp(`//[^\\n]*|/\\*[\\s\\S]*?\\*/|${TEXT.source}`, 'g');

/** The value of every text of a script. */
export function scriptTexts(script: string): string[] {
  const texts = new Set<string>();
  for (const pattern of [TEXT, TEXT_OUTSIDE_COMMENTS])
    for (const [text] of script.matchAll(pattern)) {
      const quotes = /^(?:"""|'''|["'`])/.exec(text)?.[0].length;
      if (quotes) texts.add(unescaped(text.slice(quotes, -quotes)));
    }
  return [...texts];
}

const ESCAPE = /\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2})|(\r\n|[\s\S]))/gi;
const NAMED_ESCAPE: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  0: '\0',
  '\n': '',
  '\r\n': '',
};

/** The value of a text as a script writes it, quotes included. */
export const literalValue = (text: string): string => unescaped(text.slice(1, -1));

const unescaped = (text: string): string =>
  text.replace(ESCAPE, (all, braced?: string, four?: string, two?: string, one = '') => {
    const code = Number.parseInt(braced ?? four ?? two ?? '', 16);
    if (Number.isNaN(code)) return NAMED_ESCAPE[one] ?? one;
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
