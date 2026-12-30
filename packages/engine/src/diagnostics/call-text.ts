/** Reading a call in one line of code: its arguments, and which delimiters are still open. */

/** Splits balanced top-level arguments inside `fn(arg0, arg1, ...)` starting at index of `(`. */
export function extractCallArgs(line: string, openParenIdx: number): string[] {
  if (openParenIdx < 0 || line[openParenIdx] !== '(') return [];
  const args: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let argStart = openParenIdx + 1;

  for (let i = openParenIdx + 1; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0 && ch === ')') {
          const piece = line.slice(argStart, i).trim();
          if (piece.length > 0) args.push(piece);
          return args;
        }
        depth = Math.max(0, depth - 1);
      } else if (ch === ',' && depth === 0) {
        args.push(line.slice(argStart, i).trim());
        argStart = i + 1;
        if (args.length >= 12) return args;
      }
    }
  }
  const tail = line.slice(argStart).trim();
  if (tail.length > 0 && args.length < 12) args.push(tail);
  return args;
}

/** Finds matching closing delimiter index (`)` or `}`) starting at `openIdx`, or -1. */
export function findMatchingDelim(
  s: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  if (openIdx < 0 || s[openIdx] !== openCh) return -1;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

export function countDelimBalance(s: string): { paren: number; brace: number; bracket: number } {
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      else if (ch === '{') brace++;
      else if (ch === '}') brace--;
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket--;
    }
  }
  return { paren, brace, bracket };
}

/** The statements on one line. The spaces before the first one stay, and so does a `for (;;)`. */
export function splitStatements(line: string): string[] {
  const out: string[] = [];
  let from = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote !== '') {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === '/' && line[i + 1] === '/') break;
    else if (c === ';' && depth === 0) {
      out.push(line.slice(from, i + 1));
      from = i + 1;
    }
  }
  if (line.slice(from).trim() !== '') out.push(line.slice(from));
  return out;
}

/**
 * What stands behind the signature of `name` on the line where the signature ends, up to the end of
 * the function when that is there too: ` return 1; ` of `function f() { return 1; }`.
 */
export function bodyBehind(head: string, name: string, isPython: boolean): string {
  // Most signatures end with what opens the body.
  const last = head.trimEnd().length - 1;
  if (isPython ? head[last] === ':' : [-1, last].includes(head.indexOf('{'))) return '';
  const at = new RegExp(
    `(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*(?:<[^()]{0,200}>)?\\s*\\(`,
  ).exec(head);
  if (!at) return '';
  const close = findMatchingDelim(head, at.index + at[0].length - 1, '(', ')');
  if (close < 0) return '';
  if (isPython) return /^[^:]*:(.*)$/s.exec(head.slice(close + 1))?.[1]?.trim() ?? '';
  for (let i = head.indexOf('{', close); i >= 0; i = head.indexOf('{', i)) {
    const end = findMatchingDelim(head, i, '{', '}');
    // The braces of a type: `f(): { a: string } {`, `func f() interface{} {`.
    if (/(?:[:|&<,=(]|\b(?:interface|struct))\s*$/.test(head.slice(close + 1, i)) && end >= 0) {
      i = end + 1;
      continue;
    }
    return head.slice(i + 1, end < 0 ? head.length : end).trim();
  }
  return '';
}
