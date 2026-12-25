export interface KeySpan {
  start: number;
  end: number;
  secret: string;
}

const PEM_SPACE = '(?:[ +_]|%20)';
/**
 * The first or last line of a private key, as written or percent-encoded in a web address. It does
 * not run on past its own dashes, or the last line of a certificate would take in the first line of a
 * key beside it.
 */
export const PEM_MARK = new RegExp(
  `-----(BEGIN|END)(?:(?!-----)[ A-Z0-9_+-]|%20){0,100}?PRIVATE${PEM_SPACE}KEY(?:${PEM_SPACE}BLOCK)?-----`,
  'g',
);
/** The farthest apart the two lines may be with anything at all between them. */
const PEM_ANY_BODY = 4000;
/** What stands between the lines of a key: breaks, real or escaped, and quotes or diff marks. */
const PEM_BREAK = /(?:\\+[nrt]?|%0[AD]|[\s"'`,|>#*+-])+/iy;
const PEM_HEADER =
  /(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID): ?(?:(?!\\+[nr]|%0)[^\n]){0,200}/y;
const PEM_BODY = /(?:[A-Za-z0-9+/=]|%2[BF]|%3D)+/iy;

function isKeyLine(piece: string): boolean {
  return piece.length >= 16 && /[A-Z]/.test(piece) && /[a-z0-9+/]/.test(piece);
}

function isLineEnd(text: string, at: number): boolean {
  return /^(?:$|[\n\r\\%"'`,])/.test(text.slice(at, at + 1));
}

/** What stands before a mark on its line: a line number, or the name of a file, as `grep -rn` does. */
const LINE_START = /(?:^|\n|(?<!\\)\\+[nr]|%0[AD])((?:(?!\\+[nr]|%0[AD])[^\n]){1,300})$/i;

/** The same before the other lines of the key, with other numbers. */
function linePrefix(text: string, mark: number): RegExp | undefined {
  const prefix = LINE_START.exec(text.slice(Math.max(0, mark - 302), mark))?.[1];
  if (!prefix || !/[A-Za-z0-9]/.test(prefix)) return undefined;
  const [, before = '', number = '', after = ''] = /^(.*?)(\d{0,7})(\D*)$/s.exec(prefix) ?? [];
  // `grep` writes `:` behind the number of a line that it found, and `-` on the ones around it.
  const literal = (part: string) =>
    part.replace(/[^A-Za-z0-9\s]/g, '\\$&').replace(/\\[:-]$/, '[:-]');
  const name = literal(before.trimStart());
  return new RegExp(`[ \\t]*${name}${number && '[ \\t]*\\d{1,7}'}${literal(after)}`, 'y');
}

/**
 * Where the lines of a key that begins at `from` stop, or `from` when none follow, and whether
 * there is nothing but such lines up to `limit`.
 */
function keyLinesEnd(
  text: string,
  from: number,
  limit: number,
  prefix?: RegExp,
): { end: number; reached: boolean } {
  let at = from;
  let end = from;
  let full = false;
  while (at < limit) {
    PEM_BREAK.lastIndex = at;
    at = Math.min(limit, at + (PEM_BREAK.exec(text)?.[0].length ?? 0));
    if (prefix && at > from) {
      prefix.lastIndex = at;
      at += prefix.exec(text)?.[0].length ?? 0;
    }
    if (at >= limit) break;
    PEM_HEADER.lastIndex = at;
    const header = PEM_HEADER.exec(text)?.[0];
    if (header) {
      at += header.length;
      continue;
    }
    PEM_BODY.lastIndex = at;
    const piece = PEM_BODY.exec(text)?.[0].slice(0, limit - at) ?? '';
    if (isKeyLine(piece)) full = true;
    else {
      // The last line of a key is short, and so is a checksum line after it.
      const last = full && isLineEnd(text, at + piece.length);
      if (!piece || !(last || /^=[A-Za-z0-9+/]{4}$/.test(piece))) return { end, reached: false };
      full = false;
    }
    at += piece.length;
    end = at;
  }
  return { end, reached: true };
}

/** The end of a line without the marks and spaces that close it, read once from the back. */
function endWithout(line: string, from: number): number {
  let end = line.length;
  while (end > from && /[\s"'`,\\]/.test(line[end - 1] ?? '')) end--;
  return end;
}

/** Where the lines of a key that ends at `to` start, looking back no farther than `from`. */
function keyLinesStart(text: string, from: number, to: number, prefix?: RegExp): number {
  // Cut out first, so that a search for a break never runs on past `to`.
  const region = text.slice(from, to);
  const lines: Array<{ at: number; line: string }> = [];
  let last = 0;
  // From the first of its backslashes only: from each of them a long run takes quadratic time.
  for (const m of region.matchAll(/(?<!\\)\\+[nr]|%0[AD]|\n/gi)) {
    lines.push({ at: from + last, line: region.slice(last, m.index) });
    last = m.index + m[0].length;
  }
  lines.push({ at: from + last, line: region.slice(last) });
  let start = to;
  for (let i = lines.length - 1; i >= 0; i--) {
    const { at, line } = lines[i] as { at: number; line: string };
    let mark = /^[\s"'`,|>#*+-]*/.exec(line)?.[0].length ?? 0;
    if (prefix) {
      prefix.lastIndex = mark;
      mark += prefix.exec(line)?.[0].length ?? 0;
    }
    const body = line.slice(mark, endWithout(line, mark));
    if (/^(?:[A-Za-z0-9+/=]|%2[BF]|%3D)*$/i.test(body)) {
      // The first line may be the rest of one that was cut.
      const cut = body !== '' && (i === 0 || (lines[i - 1]?.line ?? '').startsWith('…'));
      if (isKeyLine(body) || (cut && start < to)) start = at + mark;
      else if (start < to && body !== '') break;
    } else if (/^[A-Z][A-Za-z-]+: /.test(body)) start = start < to ? at + mark : start;
    else break;
  }
  return start;
}

/**
 * Private keys, whole or cut. The two lines and all between them are one secret. When one of them
 * is missing, because an excerpt or a clipped record cut it off, the lines of key material next to
 * the other are the secret: text that only mentions the line has none and stays.
 */
export function privateKeys(text: string): KeySpan[] {
  const out: KeySpan[] = [];
  const marks = [...text.matchAll(PEM_MARK)];
  let from = 0;
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i] as RegExpExecArray;
    const after = mark.index + mark[0].length;
    let start = mark.index;
    let end = after;
    const prefix = linePrefix(text, mark.index);
    if (mark[1] === 'BEGIN') {
      const next = marks[i + 1];
      const limit = next?.index ?? text.length;
      const pair = next?.[1] === 'END' ? next : undefined;
      // Another first line in between, as of a key that was cut, does not end the search.
      let close = i + 1;
      const near = () => (marks[close]?.index ?? Number.POSITIVE_INFINITY) - after <= PEM_ANY_BODY;
      while (near() && marks[close]?.[1] === 'BEGIN') close++;
      const last = near() ? marks[close] : undefined;
      const lines = last ? undefined : keyLinesEnd(text, after, limit, prefix);
      if (last) {
        end = last.index + last[0].length;
        i = close;
      } else if (pair && lines?.reached) {
        end = limit + pair[0].length;
        i++;
      } else if (lines) end = lines.end;
    } else start = keyLinesStart(text, from, mark.index, prefix);
    from = Math.max(after, end);
    if (end > after || start < mark.index) out.push({ start, end, secret: text.slice(start, end) });
  }
  return out;
}
