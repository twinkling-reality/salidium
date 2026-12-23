/**
 * A small lexer for the engine's symbol index (engine-unit-1): identifiers, punctuation, strings
 * and numbers with their lines, comments skipped. One pass, no regular expressions over the whole
 * file, no recursion, so a hostile file costs time linear in its size and nothing else. It never
 * runs or evaluates what it reads.
 *
 * Languages: the JavaScript family (with template literals and regular expression literals),
 * Python (hash comments, prefixed and triple-quoted strings), and the C family (Go, Rust, Swift,
 * Java, Kotlin, C#, C and C++), whose differences that matter here are raw strings, nested block
 * comments and Rust lifetimes.
 */

export type Lang = 'js' | 'py' | 'go' | 'rust' | 'swift' | 'java' | 'kotlin' | 'csharp' | 'c';

export function langOf(path: string): Lang | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  const ext = m?.[1]?.toLowerCase() ?? '';
  if (['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].includes(ext))
    return path.endsWith('.d.ts') ? null : 'js';
  if (ext === 'py') return 'py';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rust';
  if (ext === 'swift') return 'swift';
  if (ext === 'java') return 'java';
  if (ext === 'kt' || ext === 'kts') return 'kotlin';
  if (ext === 'cs') return 'csharp';
  if (['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm'].includes(ext)) return 'c';
  return null;
}

/** Token kinds. `str` holds the string's contents (escapes left as written); `tpl` is a template chunk. */
export const T = { Ident: 1, Punct: 2, Str: 3, Num: 4, Tpl: 5 } as const;
export type T = (typeof T)[keyof typeof T];

export interface Tokens {
  n: number;
  kind: Uint8Array;
  /** Offsets into the text: [start, end). */
  start: Uint32Array;
  end: Uint32Array;
  line: Uint32Array;
  /** First token of a line (the token is the first on its line). */
  bol: Uint8Array;
  text: string;
}

/** Most tokens kept from one file, so a generated file cannot exhaust memory. */
export const MAX_TOKENS_PER_FILE = 400_000;

function isIdStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}

function isIdPart(c: number): boolean {
  return isIdStart(c) || (c >= 48 && c <= 57);
}

/** Words after which a `/` starts a regular expression in the JavaScript family. */
const REGEX_AFTER_WORD = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

function punctWidth(text: string, i: number, c: number, len: number): number {
  if (i + 1 >= len) return 1;
  const c1 = text.charCodeAt(i + 1);
  const c2 = i + 2 < len ? text.charCodeAt(i + 2) : -1;
  switch (c) {
    case 46: // .
      return c1 === 46 && c2 === 46 ? 3 : 1;
    case 61: // =
      if (c1 === 61) return c2 === 61 ? 3 : 2;
      return c1 === 62 ? 2 : 1;
    case 33: // !
      return c1 === 61 ? (c2 === 61 ? 3 : 2) : 1;
    case 60: // <
      if (c1 === 60) return c2 === 61 ? 3 : 2;
      return c1 === 61 ? 2 : 1;
    case 62: // >
      if (c1 === 62) return c2 === 61 || c2 === 62 ? 3 : 2;
      return c1 === 61 ? 2 : 1;
    case 38: // &
      if (c1 === 38) return c2 === 61 ? 3 : 2;
      return c1 === 61 ? 2 : 1;
    case 124: // |
      if (c1 === 124) return c2 === 61 ? 3 : 2;
      return c1 === 61 ? 2 : 1;
    case 63: // ?
      if (c1 === 63) return c2 === 61 ? 3 : 2;
      return c1 === 46 ? 2 : 1;
    case 43: // +
      return c1 === 43 || c1 === 61 ? 2 : 1;
    case 45: // -
      return c1 === 45 || c1 === 61 || c1 === 62 ? 2 : 1;
    case 42: // *
      if (c1 === 42) return c2 === 61 ? 3 : 2;
      return c1 === 61 ? 2 : 1;
    case 47: // /
    case 37: // %
    case 94: // ^
      return c1 === 61 ? 2 : 1;
    case 58: // :
      return c1 === 58 ? 2 : 1;
    default:
      return 1;
  }
}

export function lex(text: string, lang: Lang, maxTokens = MAX_TOKENS_PER_FILE): Tokens {
  const hardCap = Math.min(maxTokens, Math.max(16, text.length + 1));
  let cap = Math.min(hardCap, Math.max(64, (text.length >> 2) + 64));
  let kind = new Uint8Array(cap);
  let start = new Uint32Array(cap);
  let end = new Uint32Array(cap);
  let lineOf = new Uint32Array(cap);
  let bol = new Uint8Array(cap);
  let n = 0;
  let line = 1;
  let lastLine = 0;
  const len = text.length;
  // Template literal nesting (JavaScript): for each open `${`, the brace depth it opened at.
  const tplStack: number[] = [];
  let braceDepth = 0;
  const grow = (): void => {
    const nextCap = Math.min(hardCap, cap * 2);
    const nKind = new Uint8Array(nextCap);
    nKind.set(kind);
    kind = nKind;
    const nStart = new Uint32Array(nextCap);
    nStart.set(start);
    start = nStart;
    const nEnd = new Uint32Array(nextCap);
    nEnd.set(end);
    end = nEnd;
    const nLine = new Uint32Array(nextCap);
    nLine.set(lineOf);
    lineOf = nLine;
    const nBol = new Uint8Array(nextCap);
    nBol.set(bol);
    bol = nBol;
    cap = nextCap;
  };
  const push = (k: T, s: number, e: number, l: number): boolean => {
    if (n >= hardCap) return false;
    if (n >= cap) grow();
    kind[n] = k;
    start[n] = s;
    end[n] = e;
    lineOf[n] = l;
    bol[n] = l !== lastLine ? 1 : 0;
    lastLine = l;
    n++;
    return true;
  };
  const countLines = (s: number, e: number): void => {
    for (let k = s; k < e; k++) if (text.charCodeAt(k) === 10) line++;
  };
  /** Scans a template literal body from `i` (just after a backtick or a closing `}`) to its end or `${`. */
  const templateChunk = (i: number): number => {
    const s = i;
    const l = line;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 92) {
        if (text.charCodeAt(i + 1) === 10) line++;
        i += 2;
        continue;
      }
      if (c === 96) {
        push(T.Tpl, s, i, l);
        return i + 1;
      }
      if (c === 36 && text.charCodeAt(i + 1) === 123) {
        push(T.Tpl, s, i, l);
        tplStack.push(braceDepth);
        braceDepth++;
        return i + 2;
      }
      if (c === 10) line++;
      i++;
    }
    push(T.Tpl, s, len, l);
    return len;
  };

  // Where a regular expression scan last failed: a `/` before that line end is division (unit 1f, F1b).
  let regexFailUntil = -1;
  let i = 0;
  while (i < len && n < hardCap) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      line++;
      i++;
      continue;
    }
    if (c === 32 || c === 9 || c === 13 || c === 12 || c === 11) {
      i++;
      continue;
    }
    // Comments.
    if (lang === 'py' && c === 35) {
      while (i < len && text.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (lang !== 'py' && c === 47 && text.charCodeAt(i + 1) === 47) {
      while (i < len && text.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (lang !== 'py' && c === 47 && text.charCodeAt(i + 1) === 42) {
      const nested = lang === 'rust' || lang === 'swift' || lang === 'kotlin';
      let depth = 1;
      let k = i + 2;
      while (k < len && depth > 0) {
        const d = text.charCodeAt(k);
        if (d === 10) line++;
        if (d === 42 && text.charCodeAt(k + 1) === 47) {
          depth--;
          k += 2;
        } else if (nested && d === 47 && text.charCodeAt(k + 1) === 42) {
          depth++;
          k += 2;
        } else k++;
      }
      i = k;
      continue;
    }
    // Identifiers, with string prefixes and raw strings.
    if (isIdStart(c)) {
      let k = i + 1;
      while (k < len && isIdPart(text.charCodeAt(k))) k++;
      if (lang === 'py' || lang === 'rust') {
        const q = text.charCodeAt(k);
        if (lang === 'py' && (q === 34 || q === 39) && k - i <= 3) {
          const word = text.slice(i, k);
          if (/^[rRbBuUfF]+$/.test(word)) {
            i = pyString(k);
            continue;
          }
        } else if (lang === 'rust' && k - i <= 2 && (q === 34 || q === 35 || q === 39)) {
          const word = text.slice(i, k);
          if ((word === 'r' || word === 'br') && (q === 34 || q === 35)) {
            let hashes = 0;
            let m = k;
            while (text.charCodeAt(m) === 35) {
              hashes++;
              m++;
            }
            if (text.charCodeAt(m) === 34) {
              const close = `"${'#'.repeat(hashes)}`;
              const e = text.indexOf(close, m + 1);
              const stop = e < 0 ? len : e;
              const l = line;
              countLines(m + 1, stop);
              push(T.Str, m + 1, stop, l);
              i = e < 0 ? len : e + close.length;
              continue;
            }
          }
          if (word === 'b' && q === 39) {
            // A byte literal b'x'.
            i = quoted(k + 1, 39);
            continue;
          }
        }
      }
      push(T.Ident, i, k, line);
      i = k;
      continue;
    }
    if (c >= 48 && c <= 57) {
      let k = i + 1;
      while (k < len) {
        const d = text.charCodeAt(k);
        if (isIdPart(d) || d === 46) k++;
        else if (
          (d === 43 || d === 45) &&
          (text.charCodeAt(k - 1) | 32) === 101 &&
          !/^0[xX]/.test(text.slice(i, k))
        )
          k++;
        else break;
      }
      push(T.Num, i, k, line);
      i = k;
      continue;
    }
    // Strings.
    if (c === 34 || c === 39) {
      if (lang === 'py') {
        i = pyString(i);
        continue;
      }
      if (lang === 'rust' && c === 39) {
        // A char literal 'x' or '\n', or a lifetime 'a (no closing quote right after).
        const close =
          text.charCodeAt(i + 1) === 92
            ? text.indexOf("'", i + 2)
            : text.charCodeAt(i + 2) === 39
              ? i + 2
              : -1;
        if (close < 0 || close - i > 12) {
          i++;
          continue;
        }
        push(T.Str, i + 1, close, line);
        i = close + 1;
        continue;
      }
      if (lang === 'swift' && c === 34 && text.startsWith('"""', i)) {
        const e = text.indexOf('"""', i + 3);
        const stop = e < 0 ? len : e;
        const l = line;
        countLines(i + 3, stop);
        push(T.Str, i + 3, stop, l);
        i = e < 0 ? len : e + 3;
        continue;
      }
      i = quoted(i + 1, c);
      continue;
    }
    if (c === 96) {
      if (lang === 'js') {
        i = templateChunk(i + 1);
        continue;
      }
      if (lang === 'go' || lang === 'kotlin') {
        const e = text.indexOf('`', i + 1);
        const stop = e < 0 ? len : e;
        const l = line;
        countLines(i + 1, stop);
        push(T.Str, i + 1, stop, l);
        i = e < 0 ? len : e + 1;
        continue;
      }
    }
    // Regular expression literal (JavaScript family only).
    if (lang === 'js' && c === 47 && i > regexFailUntil && regexAllowed()) {
      let k = i + 1;
      let inClass = false;
      while (k < len) {
        const d = text.charCodeAt(k);
        if (d === 10) break;
        if (d === 92) {
          k += 2;
          continue;
        }
        if (d === 91) inClass = true;
        else if (d === 93) inClass = false;
        else if (d === 47 && !inClass) break;
        k++;
      }
      if (k < len && text.charCodeAt(k) === 47) {
        k++;
        while (k < len && isIdPart(text.charCodeAt(k))) k++;
        push(T.Str, i, k, line);
        i = k;
        continue;
      }
      regexFailUntil = k;
    }
    // Punctuation.
    if (c === 123) braceDepth++;
    if (c === 125) {
      if (
        lang === 'js' &&
        tplStack.length > 0 &&
        tplStack[tplStack.length - 1] === braceDepth - 1
      ) {
        // The `}` closing a template expression is not a bracket token (its `${` was not one either).
        tplStack.pop();
        braceDepth--;
        i = templateChunk(i + 1);
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
    }
    const w = punctWidth(text, i, c, len);
    push(T.Punct, i, i + w, line);
    i += w;
  }
  return { n, kind, start, end, line: lineOf, bol, text };

  function regexAllowed(): boolean {
    if (n === 0) return true;
    const k = kind[n - 1] as number;
    if (k === T.Num || k === T.Str || k === T.Tpl) return false;
    if (k === T.Ident) return REGEX_AFTER_WORD.has(text.slice(start[n - 1], end[n - 1]));
    const p = text.slice(start[n - 1], end[n - 1]);
    return p !== ')' && p !== ']' && p !== '}' && p !== '++' && p !== '--';
  }

  function quoted(from: number, q: number): number {
    let k = from;
    const l = line;
    while (k < len) {
      const d = text.charCodeAt(k);
      if (d === 92) {
        if (text.charCodeAt(k + 1) === 10) line++;
        k += 2;
        continue;
      }
      if (d === q) break;
      // An unclosed quote ends at the line end (C family, JavaScript).
      if (d === 10 && lang !== 'rust' && lang !== 'go') break;
      if (d === 10) line++;
      k++;
    }
    push(T.Str, from, Math.min(k, len), l);
    return k < len && text.charCodeAt(k) === q ? k + 1 : k;
  }

  function pyString(at: number): number {
    const q = text.charCodeAt(at);
    const triple = text.charCodeAt(at + 1) === q && text.charCodeAt(at + 2) === q;
    if (!triple) return quoted(at + 1, q);
    const close = String.fromCharCode(q).repeat(3);
    let k = at + 3;
    const l = line;
    while (k < len) {
      const d = text.charCodeAt(k);
      if (d === 92) {
        if (text.charCodeAt(k + 1) === 10) line++;
        k += 2;
        continue;
      }
      if (text.startsWith(close, k)) break;
      if (d === 10) line++;
      k++;
    }
    push(T.Str, at + 3, Math.min(k, len), l);
    return Math.min(len, k + 3);
  }
}

/** The text of token `i`. */
export function tok(t: Tokens, i: number): string {
  return i >= 0 && i < t.n ? t.text.slice(t.start[i], t.end[i]) : '';
}

/** For each `(`, `[` and `{` token, the index of its matching closer (or n when unclosed); -1 elsewhere. */
/** How far back a closer looks for its opener past openers of other kinds (unit 1f, F1a). */
const MATCH_LOOKBACK = 64;

export function matchBrackets(t: Tokens): Int32Array {
  const out = new Int32Array(t.n).fill(-1);
  // One stack of open brackets, and per kind the stack positions of its openers, so a closer finds
  // its nearest opener in constant time. A closer whose opener is more than MATCH_LOOKBACK openers
  // down, or that has none, is ignored; the openers above a matched one are left unclosed. Each
  // opener is pushed and popped once: linear in the tokens.
  const stack: number[] = [];
  const kindOf: number[] = [];
  const byKind: number[][] = [[], [], []];
  const kindIndex = (c: number): number =>
    c === 40 || c === 41 ? 0 : c === 91 || c === 93 ? 1 : 2;
  for (let i = 0; i < t.n; i++) {
    const start = t.start[i] ?? 0;
    const end = t.end[i] ?? 0;
    if (t.kind[i] !== T.Punct || end - start !== 1) continue;
    const c = t.text.charCodeAt(start);
    if (c === 40 || c === 91 || c === 123) {
      const k = kindIndex(c);
      (byKind[k] as number[]).push(stack.length);
      stack.push(i);
      kindOf.push(k);
    } else if (c === 41 || c === 93 || c === 125) {
      const k = kindIndex(c);
      const mine = byKind[k] as number[];
      if (mine.length === 0) continue;
      const pos = mine[mine.length - 1] as number;
      if (stack.length - 1 - pos > MATCH_LOOKBACK) continue;
      while (stack.length > pos + 1) {
        (byKind[kindOf.pop() as number] as number[]).pop();
        out[stack.pop() as number] = t.n;
      }
      mine.pop();
      kindOf.pop();
      out[stack.pop() as number] = i;
    }
  }
  while (stack.length > 0) out[stack.pop() as number] = t.n;
  return out;
}
