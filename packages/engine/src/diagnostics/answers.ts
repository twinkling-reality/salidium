/**
 * Whether an expression still holds the text of a request, or only what something answered to it.
 *
 * `getPost(params.slug)` gives back a post, and its HTML was not written by who asks for it. Only
 * what is known to hand a text on keeps it: a method of the text itself, a formatted text, a path that
 * is put together. A function of the project is asked for its own summary before this.
 */

import { extractCallArgs, findMatchingDelim } from './call-text.ts';

/** Packages and classes whose functions hand their text on. */
const KEEPING_OWNER =
  /(?:^|\.)(?:strings|fmt|filepath|path|url|html|bytes|os\.path|posixpath|base64|zlib|gzip|bz2|lzma|JSON|json|Buffer|String|Path|PathBuf|urllib\.parse)$/;
const KEEPING_NAME =
  /^(?:String|string|str|byte|bytes|format!?|join|resolve|normalize|decodeURI|decodeURIComponent|encodeURI|encodeURIComponent|decode|unquote|unescape|use|URL|Path|concat)$/;
const ONLY_ASKS =
  /(?:^|\.)(?:HasPrefix|HasSuffix|Contains\w*|Index\w*|Count|EqualFold|isAbsolute|exists|isfile|isdir)$/;

const CALL =
  /^(?:await\s+|new\s+|&\s*|\*\s*|\[\])*([A-Za-z_$][\w$]*(?:(?:\?\.|\.|::)[A-Za-z_$][\w$]*)*!?)\s*(?:<[^()]*>)?\(/;

const CHOICE = /^(.+?)\s\?\s(.+?)\s:\s(.+)$/s;
/** `tab === 'all'`, after which `tab` is one of the texts in the code. */
const IS_ONE_TEXT = /^(?!typeof\b)[^'"`]*?([!=])==?\s*(['"`])[^'"`]+\2$/;

const count = (text: string, sign: string): number => text.split(sign).length;

/** `isInput` says whether a part of the expression holds the text of the request. */
export function isAnswer(expr: string, isInput: (part: string) => boolean): boolean {
  const text = expr.trim();
  const [, asked = '', yes = '', no = ''] = CHOICE.exec(text) ?? [];
  if (asked && count(asked, '(') === count(asked, ')')) {
    const same = IS_ONE_TEXT.exec(asked.trim())?.[1];
    const isFixed = (part: string): boolean => !isInput(part) || isAnswer(part, isInput);
    return (same === '=' || isFixed(yes)) && (same === '!' || isFixed(no));
  }
  // A question that is only answered with yes or no.
  if (/^[^'"`(]*[!=]==?[^&|?]*$/.test(text)) return true;
  const call = CALL.exec(text);
  if (!call?.[1]) return false;
  // `params.slug.trim()` and `c.Param("id")` are the text itself.
  const open = call[0].length - 1;
  if (!extractCallArgs(text, open).some(isInput)) return false;
  // `getName(id) || id`
  const close = findMatchingDelim(text, open, '(', ')');
  if (close > 0 && isInput(text.slice(close + 1))) return false;
  const callee = call[1].replaceAll('?.', '.').replaceAll('::', '.');
  if (ONLY_ASKS.test(callee)) return true;
  const at = callee.lastIndexOf('.');
  return (
    !KEEPING_OWNER.test(callee.slice(0, Math.max(0, at))) &&
    !KEEPING_NAME.test(callee.slice(at + 1))
  );
}
