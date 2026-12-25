import { spend } from '../shell/readingSteps.ts';
import { isSensitivePath } from './sensitivePaths.ts';

/*
 * The texts that a script writes out, for the rules about sensitive files. In what language it is
 * written is not always known, so what looks like a text in any of them is one.
 */

/** An escaped character outside a text is stepped over, or each one would begin a text. */
export const TEXT_LITERAL =
  /\\[\s\S]|"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`/g;
/** Also over several lines, as Python writes it. */
const TEXT = new RegExp(`"""[\\s\\S]*?"""|'''[\\s\\S]*?'''|${TEXT_LITERAL.source}`, 'g');
/** A comment, the beginning of one over several lines, or a text. */
const COMMENT_OR_TEXT = new RegExp(`//[^\\n]*|/\\*|${TEXT.source}`, 'g');

/** Where a command sends its output, also in a part of one: `"echo A=" + value + "' >> .env"`. */
const SENT_TO = /(?:>\|?|\btee\b(?:[ \t]+-\w+)*)[ \t]*["']?([^\s"'`;&|<>()]+)/g;

/** A script with a line break for each comment. A `/*` that nothing closes is none: `ls src/*`. */
export function withoutComments(script: string): string {
  spend(script.length);
  const pattern = new RegExp(COMMENT_OR_TEXT);
  // Asked once: looking for the end of each one that has none would read the rest every time.
  const lastEnd = script.lastIndexOf('*/');
  let kept = '';
  let from = 0;
  for (let found = pattern.exec(script); found; found = pattern.exec(script)) {
    const [part] = found;
    if (part === '/*' && pattern.lastIndex <= lastEnd)
      pattern.lastIndex = script.indexOf('*/', pattern.lastIndex) + 2;
    else if (!part.startsWith('//')) continue;
    kept += `${script.slice(from, found.index)}\n`;
    from = pattern.lastIndex;
  }
  return kept + script.slice(from);
}

/** The value of every text of a script, and the sensitive files to which one sends something. */
export function scriptTexts(script: string): string[] {
  const texts = new Set<string>();
  // Also past the comments, since a quote in one of them hides the texts after it.
  for (const read of [script, withoutComments(script)])
    for (const [text] of read.matchAll(TEXT)) {
      const quotes = /^(?:"""|'''|["'`])/.exec(text)?.[0].length;
      if (quotes) texts.add(unescaped(text.slice(quotes, -quotes)));
    }
  for (const text of [...texts])
    for (const [, file = ''] of text.matchAll(SENT_TO)) if (isSensitivePath(file)) texts.add(file);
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
