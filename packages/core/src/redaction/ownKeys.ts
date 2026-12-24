/**
 * The keys Salidium itself hands out: `salv_` pairs a device, `salc_` and `salidium_consumer_` let a
 * local tool read. Each is a prefix, an id of 12 hex digits, `_`, and a secret of 64.
 */
export const OWN_KEY = /(?:salv|salc|salidium_consumer)_/gi;
const ID = 12;
const SECRET = 64;
/** So much of the secret shows that this is a key somebody cut short, not the id of one. */
const CUT_SECRET = 8;
const HEX = /[0-9a-f]*/iy;
/** Where a terminal broke the line, as it is or as a raw record writes it, with the next indent. */
const BREAK = /(?:\\{1,31}r)?(?:\r?\n|\\{1,31}n)[ \t]{0,16}/y;

interface OwnSpan {
  start: number;
  end: number;
  secret: string;
}

const readAt = (pattern: RegExp, text: string, at: number): string => {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? '';
};

/** Finds the keys wherever they stand, since nothing else is written like one. */
export function ownKeys(text: string): OwnSpan[] {
  const found: OwnSpan[] = [];
  for (const prefix of text.matchAll(OWN_KEY)) {
    let at = prefix.index + prefix[0].length;
    let end = at;
    let digits = '';
    let named = false;
    while (digits.length < ID + SECRET) {
      const limit = named ? ID + SECRET : ID;
      const piece = readAt(HEX, text, at).slice(0, limit - digits.length);
      digits += piece;
      at += piece.length;
      if (piece) end = at;
      if (digits.length === ID && !named) {
        if (text[at] === '_') {
          named = true;
          at += 1;
          continue;
        }
      }
      if (digits.length === ID + SECRET) break;
      const broken = readAt(BREAK, text, at);
      if (!broken) break;
      // Only digits that go on for as long as a key does belong to it, not the word of a next line.
      const next = at + broken.length;
      const rest = readAt(HEX, text, next).length;
      const closes = !named && text[next + rest] === '_' && digits.length + rest === ID;
      const needed = ID + SECRET - digits.length;
      if (!closes && !(named && (rest >= needed || rest >= 16))) break;
      at = next;
    }
    if (named && digits.length >= ID + CUT_SECRET)
      found.push({ start: prefix.index, end, secret: digits.toLowerCase() });
  }
  return found;
}

/** The backslashes are read from the first one only, and so many levels of nesting at most. */
const LINE_BREAK = /(?:(?<!\\)\\{1,31}r)?(?:\r?\n|(?<!\\)\\{1,31}n)/g;
/** A row of a code drawn in half blocks, after a line number or the mark of a diff. */
const QR_ROW = /^[\d\s|│+>:→-]{0,12}[█▀▄▌▐\s]*$/;
const QR_ROWS = 8;

/**
 * QR codes drawn with block characters. One of Salidium's holds a pairing key, and what another one
 * holds cannot be read here, so all of them go.
 */
export function qrCodes(text: string): OwnSpan[] {
  const found: OwnSpan[] = [];
  let rows = 0;
  let start = 0;
  let end = 0;
  const close = () => {
    const code = text.slice(start, end);
    // A chart is drawn in whole blocks or in lower ones; only a code needs both halves.
    if (rows >= QR_ROWS && code.includes('▀') && code.includes('▄'))
      found.push({ start, end, secret: code });
    rows = 0;
  };
  const line = (from: number, to: number) => {
    const row = text.slice(from, to);
    if (!QR_ROW.test(row)) return close();
    // An empty row, or the short rest of one the terminal broke, neither ends nor makes a code.
    if (!/[█▀▄▌▐]\s+[█▀▄▌▐]/.test(row)) return;
    if (rows === 0) start = from;
    rows += 1;
    end = to;
  };
  let from = 0;
  for (const found of text.matchAll(LINE_BREAK)) {
    line(from, found.index);
    from = found.index + found[0].length;
  }
  line(from, text.length);
  close();
  return found;
}
