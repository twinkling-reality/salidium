import type { ChangedFile, SessionPage, Words } from '@salidium/protocol';

/**
 * Reads the marks an agent writes its answer with, so that the page can set headings, lists, tables
 * and code. Nothing is left out: a mark this does not know stays in the text as it was written.
 */
export type TextBlock =
  | { kind: 'heading' | 'text' | 'quote'; text: string }
  | { kind: 'item'; mark: string; depth: number; text: string }
  | { kind: 'code'; text: string; name?: string }
  | { kind: 'table'; head?: string[]; rows: string[][] }
  | { kind: 'rule' };

/** Three marks that close on the same line are code inside a sentence. */
const FENCE = /^(\s*)(`{3,}(?!.*`)|~{3,})(.*)$/;
/** Stands where the middle of a long answer was left out. */
const CUT = /^… \[\d+ chars omitted by Salidium\] …$/;
const HEADING = /^\s{0,3}#{1,6}\s+(\S.*)$/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ROW = /^\s*\|/;
/** So many steps a list goes in. What stands further in stays at the last one. */
const DEEPEST = 3;

const BAR = /(?<!\\)\|/;
const BAR_OUTSIDE_CODE = /(?<!\\)\|(?=(?:[^`]*`[^`]*`)*[^`]*$)/;

/** The cells of a row. One with more than the head has is split again, without the bars in code. */
function cells(line: string, most = Number.POSITIVE_INFINITY): string[] {
  const inner = line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '');
  const all = inner.split(BAR);
  return (all.length > most ? inner.split(BAR_OUTSIDE_CODE) : all).map((cell) =>
    cell.trim().replaceAll('\\|', '|'),
  );
}

/**
 * A text with the marks that turn the direction of writing shown as text. One of them makes the rest
 * of its line read backwards, so a file name could pass for another one.
 */
export function withVisibleTurns(text: string): string {
  return text.replace(/\p{Bidi_Control}/gu, (mark) => {
    const code = mark.charCodeAt(0);
    return code < 0x202a ? mark : `[U+${code.toString(16).toUpperCase()}]`;
  });
}

/**
 * Signs that nobody sees: controls, signs without width, and those that turn the direction of
 * writing. A line break and a tab stay, and so does one sign that belongs to an emoji or joins two
 * letters, as Persian and Hindi need it.
 */
const HIDDEN =
  /((?<=[^\p{ASCII}\p{DI}])\p{VS}|\p{VS}(?=\p{Me})|(?<=[^\p{ASCII}\p{DI}]\p{VS}?)\p{Join_C}(?=[^\p{ASCII}\p{DI}])|[\n\t])|[\p{Cc}\p{DI}\p{Zl}\p{Zp}]/gu;

/**
 * A recorded text with its hidden signs shown. A folder can be hostile: such a sign makes a name pass
 * for another one, or puts something into a command that nobody sees. For all that is shown or copied.
 */
export function visible(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .replace(
      HIDDEN,
      (sign, kept?: string) =>
        kept ?? `[U+${(sign.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`,
    );
}

/** The same in one line, with each line break as a sign: a command, or a name inside a line. */
export const inOneLine = (text: string): string => visible(text).replace(/(?<!\s)\s*\n\s*/g, ' ⏎ ');

export function textBlocks(text: string): TextBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: TextBlock[] = [];
  /** The block that a next line without a mark goes on with. Line breaks are kept as written. */
  let open: { kind: string; text: string } | undefined;
  /** How far in the points stand to which a next one can belong, the outermost first. */
  let steps: number[] = [];
  /** Whether the text goes on inside code behind this line: then one mark more closes than opens. */
  const insideCode = (at: number) =>
    lines.slice(at + 1).filter((line) => FENCE.test(line)).length % 2 === 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fence = FENCE.exec(line);
    const item = ITEM.exec(line);
    const quote = QUOTE.exec(line);
    const heading = HEADING.exec(line)?.[1];
    /** What begins at the edge ends the list before it. What stands further in is a part of it. */
    const put = (block: TextBlock) => {
      if (/^\S/.test(line)) steps = [];
      blocks.push(block);
    };
    if (CUT.test(line)) {
      open = { kind: 'text', text: line };
      put(open as TextBlock);
      if (insideCode(i)) {
        const from = i + 1;
        while (++i < lines.length && !FENCE.test(lines[i] ?? ''));
        put({ kind: 'code', text: lines.slice(from, i).join('\n') });
        open = undefined;
      }
    } else if (fence) {
      const [, indent = '', mark = '', behind = ''] = fence;
      const code: string[] = [];
      const end = (at: string) => {
        const words = at.trim();
        return words.length >= mark.length && words === (mark[0] ?? '').repeat(words.length);
      };
      const left = (at: number) => CUT.test(lines[at] ?? '') && !insideCode(at);
      while (++i < lines.length && !end(lines[i] ?? '') && !left(i)) {
        const inside = lines[i] ?? '';
        code.push(inside.startsWith(indent) ? inside.slice(indent.length) : inside);
      }
      // The name of a language alone says nothing to a reader. More than that is mostly a file.
      const name = /[^\w+#-]/.test(behind.trim()) ? { name: behind.trim() } : {};
      put({ kind: 'code', text: code.join('\n'), ...name });
      if (left(i)) i--;
      open = undefined;
    } else if (!line.trim()) {
      open = undefined;
    } else if (ROW.test(line)) {
      const rows = [cells(line)];
      while (ROW.test(lines[i + 1] ?? '')) rows.push(cells(lines[++i] ?? '', rows[0]?.length));
      const headed = rows[1]?.every((cell) => /^:?-+:?$/.test(cell)) ?? false;
      put(headed ? { kind: 'table', head: rows[0], rows: rows.slice(2) } : { kind: 'table', rows });
      open = undefined;
    } else if (heading) {
      put({ kind: 'heading', text: heading.trimEnd().replace(/\s#+$/, '').trimEnd() });
      open = undefined;
    } else if (RULE.test(line)) {
      put({ kind: 'rule' });
      open = undefined;
    } else if (item) {
      const [, indent = '', mark = '', words = ''] = item;
      // One agent sets a list in a list two spaces further in, another one four.
      const far = indent.replaceAll('\t', '    ').length;
      steps = steps.filter((step) => step < far - 1);
      const depth = Math.min(DEEPEST, steps.length);
      steps.push(far);
      const block = { kind: 'item' as const, mark, depth, text: words };
      blocks.push(block);
      open = block;
    } else if (quote && open?.kind !== 'quote') {
      const block = { kind: 'quote' as const, text: quote[1] ?? '' };
      put(block);
      open = block;
    } else if (open) {
      open.text += `\n${open.kind === 'quote' && quote ? quote[1] : line.trim()}`;
    } else {
      const block = { kind: 'text' as const, text: line.trim() };
      put(block);
      open = block;
    }
  }
  return blocks;
}

export type TextPart =
  | { kind: 'plain' | 'code'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'link'; text: string; to: string };

/** Right behind a letter, a digit or a bracket, `[name](event)` is code and no link. */
const INLINE =
  /(`+)(?!`)(.+?)(?<!`)\1(?!`)|(?<![\w/])\*\*(?=\S)(.+?)(?<=\S)\*\*(?![\w/])|(?<![\w)\]])\[([^\]\n]+)\]\(([^()\s]+)\)/gs;

/** The parts of one passage: code, bold words and links, and what stands between them. */
export function textParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let from = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > from) parts.push({ kind: 'plain', text: text.slice(from, match.index) });
    const [, , code, bold, label, to] = match;
    if (code !== undefined) parts.push({ kind: 'code', text: code });
    else if (bold !== undefined) parts.push({ kind: 'bold', text: bold });
    else if (label !== undefined && to !== undefined) parts.push({ kind: 'link', text: label, to });
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push({ kind: 'plain', text: text.slice(from) });
  return parts;
}

// ---- For the page of a session: the same marks, and what they say about the form of an answer.
// It decides by form alone: headings, lists, line breaks, question marks. It looks for no word of
// any language, adds none and takes none away.

/** Japanese, Chinese and Korean put no spaces between words. */
const EAST = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Hangul}]/u;
let cutter: Intl.Segmenter | undefined;

export function countWords(text: string): number {
  if (!EAST.test(text)) return text.match(/\S+/g)?.length ?? 0;
  cutter ??= new Intl.Segmenter('ja', { granularity: 'word' });
  return [...cutter.segment(text)].filter((one) => one.isWordLike).length;
}

export type Piece =
  | { kind: 'text' | 'code'; text: string }
  /** `href` only for an address of the web. An agent also links files: then `to` is what it wrote. */
  | { kind: 'link'; text: string; href?: string; to: string }
  | { kind: 'bold' | 'slanted' | 'struck'; inside: Piece[] };

/** Code, **bold**, ~~struck~~, *slanted*, links and bare addresses. A star or a low line inside a name is none. */
const PIECE =
  /(`+)(?!`)(.+?)(?<!`)\1(?!`)|(?<![\w/*])\*\*(?=[^\s*/])(.+?)(?<=[^\s*])\*\*|~~(?=\S)(.+?)(?<=\S)~~|(?<=^|[\s(["“])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?=$|[\s.,;:!?)\]"”])|(?<=^|[\s(["“])_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?=$|[\s.,;:!?)\]"”])|(?<![\w)\]])\[([^\]\n]+)\]\(([^()\s]+)\)|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<>"“”„`]+)/g;

/** What stands in one passage, in its order. */
export function pieces(passage: string): Piece[] {
  const text = visible(passage);
  const out: Piece[] = [];
  let from = 0;
  for (const match of text.matchAll(PIECE)) {
    const [all, , code, bold, struck, star, low, label, to, angle, bare] = match;
    // A full stop or a bracket behind an address belongs to the sentence.
    let address = bare ?? '';
    while (/[.,;:!?'’*]$/.test(address) || (address.endsWith(')') && !address.includes('(')))
      address = address.slice(0, -1);
    const end = match.index + (bare === undefined ? all.length : address.length);
    if (match.index > from) out.push({ kind: 'text', text: text.slice(from, match.index) });
    if (code !== undefined) out.push({ kind: 'code', text: code });
    else if (bold !== undefined) out.push({ kind: 'bold', inside: pieces(bold) });
    else if (struck !== undefined) out.push({ kind: 'struck', inside: pieces(struck) });
    else if (label !== undefined && to !== undefined)
      out.push({
        kind: 'link',
        text: plain(label),
        to,
        ...(/^https?:/.test(to) ? { href: to } : {}),
      });
    else if (star !== undefined || low !== undefined)
      out.push({ kind: 'slanted', inside: pieces(star ?? low ?? '') });
    else {
      const href = angle ?? address;
      out.push({ kind: 'link', text: href, to: href, href });
    }
    from = end;
  }
  if (from < text.length) out.push({ kind: 'text', text: text.slice(from) });
  return out;
}

const flat = (list: readonly Piece[]): string =>
  list.map((one) => ('inside' in one ? flat(one.inside) : one.text)).join('');
/** The same words without the marks that only say how to set them. */
export const plain = (text: string): string => flat(pieces(text));

/** A sentence ends at . ! ? before a space and a new beginning. In Japanese and Chinese it needs no space. */
const ENDS =
  /(?<=[.!?؟](?:\*\*|["”)])?)\s+(?=[-"“(`*]*(?:\p{Lu}|\p{Lo}|[0-9`"“]|\p{Ll}[\w-]*[./(_]\w*))|(?<=[。！？]["”）」』]?)\s*(?=[^\s"”）」』])/u;

/** Cut at the ends of sentences, never inside **bold** or `code`. */
export function sentences(text: string): string[] {
  const out: Array<[from: number, to: number]> = [];
  let from = 0;
  for (const part of text.split(ENDS)) {
    const begin = text.indexOf(part, from);
    const last = out.at(-1);
    from = begin + part.length;
    const before = last ? text.slice(...last) : '';
    const goesOn =
      before.split('**').length % 2 === 0 ||
      before.split('`').length % 2 === 0 ||
      /\b(?:e\.g|i\.e|vs|ca|no|z\.B)\.$/i.test(before);
    if (last && goesOn) last[1] = from;
    else out.push([begin, from]);
  }
  return out.map((one) => text.slice(...one));
}

/** The beginning of a text: its first sentence, or more when that is only a word or two. */
export function opening(words: string): string {
  const text = words.replace(/\s+/g, ' ').trim();
  let end = 0;
  for (const one of sentences(text)) {
    end = text.indexOf(one, end) + one.length;
    if (countWords(text.slice(0, end)) > 4) break;
  }
  return text.slice(0, end);
}

/** So many words of a request stand open. */
export const LONG_REQUEST = 160;
/** A longer one keeps its beginning in sight and opens as a whole. Undefined for a shorter one. */
export function beginning(text: string): string | undefined {
  if (countWords(text) <= LONG_REQUEST) return undefined;
  let start = '';
  for (const one of sentences(text)) if (countWords(start) <= 60) start = `${start} ${one}`.trim();
  return start;
}

/** Cut words end in three dots. */
export const cut = (text: string, most: number): string =>
  text.length > most + 4 ? `${text.slice(0, most).replace(/[\s,;(]+\S*$/, '')}…` : text;

/** On the page only a file outside of the project has the whole of its path. */
export const isAbsolute = (path: string): boolean => /^(?:[\\/]|[A-Za-z]:)/.test(path);

/** Where a session took place, so that its own folder can be left out of the paths. */
export type Here = Pick<SessionPage, 'cwd' | 'home' | 'project'>;
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Quoted words with two things made shorter: the folder of the project, and the home folder, which every terminal knows as ~. */
export function near(text: string, { cwd, home, project }: Here): string {
  let out = text;
  // macOS writes the same folder with and without /private.
  for (const root of new Set([cwd, cwd.replace(/^\/private(?=\/tmp\/)/, '')])) {
    if (root.length < 2) continue;
    out = out
      .replace(new RegExp(`${literal(root)}/(?=[\\w@[({*-]|\\.\\w)`, 'g'), '')
      .replace(new RegExp(`${literal(root)}(?![\\w-]|\\.\\w)`, 'g'), () => `…/${project}`);
  }
  return home ? out.replace(new RegExp(`${literal(home)}(?=/)`, 'g'), '~') : out;
}

type Item = Extract<TextBlock, { kind: 'item' }>;
type Table = Extract<TextBlock, { kind: 'table' }>;
export type AnswerBlock =
  | Exclude<TextBlock, Item | Table>
  /** `done`: it stands behind a box to tick off. */
  | (Item & { done?: boolean })
  /** `right`: the columns that hold numbers. */
  | (Table & { right: boolean[] })
  /** Words were cut out here when the answer was recorded. */
  | { kind: 'gap' };

/** The recorder never writes a 0. */
const GAP = '… [0 chars omitted by Salidium] …';
const NUMBER = /^[-+−]?[\d.,\s%€$]+$/;

/**
 * An answer as blocks. A line that is bold as a whole is a title, and so is a short line that stands
 * alone over a list or a table. Its words and its colon stay.
 */
export function blocks(words: Pick<Words, 'text' | 'gap'>): AnswerBlock[] {
  const { text, gap } = words;
  const whole = gap
    ? `${text.slice(0, gap.at)}\n${GAP}\n${text.slice(gap.at).replace(/^\n/, '')}`
    : text;
  const all = textBlocks(visible(whole));
  return all.flatMap((block, index): AnswerBlock[] => {
    if (block.kind === 'item') {
      const box = /^\[([ xX])\]\s+/.exec(block.text);
      return [
        box ? { ...block, text: block.text.slice(box[0].length), done: box[1] !== ' ' } : block,
      ];
    }
    if (block.kind === 'table') {
      const columns = Math.max(0, ...[block.head ?? [], ...block.rows].map((row) => row.length));
      const right = Array.from({ length: columns }, (_, at) => {
        const cells = block.rows.map((row) => row[at] ?? '');
        return cells.length > 0 && cells.every((cell) => NUMBER.test(plain(cell)));
      });
      return [{ ...block, right }];
    }
    if (gap && (block.kind === 'text' || block.kind === 'code') && block.text.includes(GAP)) {
      const [before = '', behind = ''] = block.text
        .split(GAP)
        .map((one) => one.replace(/^\n|\n$/g, ''));
      const around = (one: string) => (one ? [{ ...block, text: one }] : []);
      return [...around(before), { kind: 'gap' }, ...around(behind)];
    }
    if (block.kind !== 'text') return [block];
    if (block.text.includes('\n')) return [block];
    const bold = /^\*\*([^*]+)\*\*(:?)$/.exec(block.text);
    if (bold) return [{ kind: 'heading', text: `${bold[1]}${bold[2]}` }];
    const next = all[index + 1]?.kind;
    const alone = next === 'item' || next === 'table';
    return alone && countWords(block.text) < 14 && !/[.!?。！？](?:\s|$)/.test(block.text)
      ? [{ kind: 'heading', text: block.text }]
      : [block];
  });
}

export interface AnswerPart {
  head?: string;
  body: AnswerBlock[];
  words: number;
  /** Points of the outermost list in it. */
  points: number;
}

const isPoint = (block: AnswerBlock) => block.kind === 'item' && block.depth === 0;
const wordsOf = (block: AnswerBlock): string =>
  block.kind === 'table' ? block.rows.flat().join(' ') : 'text' in block ? block.text : '';

/**
 * An answer along its own headings. Without a heading each paragraph begins a new part, and a list
 * belongs to the paragraph before it only when that one ends in a colon.
 */
export function parts(list: readonly AnswerBlock[]): AnswerPart[] {
  const out: Array<{ head?: string; body: AnswerBlock[] }> = [{ body: [] }];
  for (const block of list) {
    const part = out.at(-1);
    if (block.kind === 'heading') {
      out.push({ head: block.text, body: [] });
      continue;
    }
    const before = part?.body.at(-1);
    const alone =
      before?.kind === 'text' &&
      !part?.head &&
      !/[:：]$/.test(before.text) &&
      block.kind !== 'code' &&
      block.kind !== 'gap';
    if (block.kind === 'text' ? before : alone) out.push({ body: [block] });
    else part?.body.push(block);
  }
  return out
    .filter((part) => part.head || part.body.length)
    .map((part) => ({
      ...part,
      words: countWords(part.body.map(wordsOf).join(' ')),
      points: part.body.filter(isPoint).length,
    }));
}

/**
 * The questions of an answer: sentences of its paragraphs and points that end with a question mark.
 * What stands in quotation marks, in code or in an address is no question to the person.
 */
export function questions(list: readonly AnswerBlock[]): string[] {
  const bare = (text: string) =>
    text
      .replace(/`[^`]*`|https?:\S+/g, 'x')
      .replace(/"[^"]*"|“[^”]*”|„[^“”]*[“”]|«[^»]*»|「[^」]*」/g, 'x');
  return list
    .flatMap((block) => (block.kind === 'text' || block.kind === 'item' ? [block.text] : []))
    .flatMap(sentences)
    .filter((one) => /[?？؟][)*]*$/.test(bare(one).trim()))
    .map((one) => plain(one).trim());
}

/** The title that the agent gave to a part: its heading, the bold words with which it begins, or its first words before a colon. */
function titleOf(part: AnswerPart): string {
  const first = part.body[0]?.kind === 'text' ? part.body[0].text : '';
  const colon = part.points
    ? /(?:^|[.!?] )([^.!?\n]{6,70}):$/
    : /^((?:(?![.!?](?:\*\*)? )[^:?!|\n]){6,70}):(?:\s|\*\*)/;
  const title =
    part.head ??
    /^\*\*([^*\n]{3,70})\*\*(?=[:.]?\s)/.exec(first)?.[1] ??
    colon.exec(first)?.[1] ??
    '';
  return plain(title.replaceAll('**', ''))
    .replace(/[:：.]$/, '')
    .trim();
}

/**
 * The way through an answer in the agent's own words: the titles of its parts, and a question that
 * stands in a part without one. `part` is the place in the list. Empty when there is nothing to lead to.
 */
export function contents(
  all: readonly AnswerPart[],
): Array<{ part: number; text: string; points: number }> {
  const named = all
    .map((part, index) => {
      const text = titleOf(part);
      if (text || !index || all.length < 3) return { part: index, text, points: part.points };
      return { part: index, text: questions(part.body).at(-1) ?? '', points: 0 };
    })
    .filter((one) => one.text);
  return named.length > 1 || named.some((one) => one.part > 0) ? named : [];
}

/** The title over the end of an answer, when the end has one. */
export function lastTitle(
  all: readonly AnswerPart[],
): { text: string; points: number } | undefined {
  const [before, last] = [all.at(-2), all.at(-1)];
  if (all.length < 3 || !before || !last) return undefined;
  const part = titleOf(last)
    ? last
    : last.words <= 40 && before.points && titleOf(before)
      ? before
      : undefined;
  return part && { text: titleOf(part), points: part.points };
}

/** What differs between an old line and the new one beside it: where it begins, and how much behind it is the same again. */
export function change(old: string, now: string) {
  let from = 0;
  while (from < old.length && old[from] === now[from]) from += 1;
  let end = 0;
  const most = Math.min(old.length, now.length) - from;
  while (end < most && old.at(-1 - end) === now.at(-1 - end)) end += 1;
  /** The whole words around that place, with their dots or without. */
  const grown = (line: string, sign: RegExp) => {
    let [a, b] = [from, line.length - end];
    while (a > 0 && sign.test(line[a - 1] ?? '')) a -= 1;
    while (b < line.length && sign.test(line[b] ?? '')) b += 1;
    return line.slice(a, b);
  };
  const words = [/[\w.]/, /\w/].map((sign) => ({ old: grown(old, sign), now: grown(now, sign) }));
  return { from, end, words };
}

export interface Replaced {
  /** The places of the old and of the new line in the hunk. */
  at: number;
  to: number;
  old: string;
  now: string;
}

/** The replaced lines of a hunk: an old line and the new one in its place, where as many came as went. */
export function replaced(lines: readonly string[]): Replaced[] {
  const out: Replaced[] = [];
  for (let first = 0; first < lines.length; first += 1) {
    if (lines[first]?.[0] !== '-') continue;
    let middle = first;
    while (lines[middle]?.[0] === '-') middle += 1;
    let last = middle;
    while (lines[last]?.[0] === '+') last += 1;
    if (last - middle === middle - first)
      for (let at = first; at < middle; at += 1) {
        const to = at + middle - first;
        out.push({ at, to, old: lines[at]?.slice(1) ?? '', now: lines[to]?.slice(1) ?? '' });
      }
    first = middle - 1;
  }
  return out;
}

/**
 * The replaced lines whose old and new word both stand in a passage. A passage that names what was
 * and what is now gets them right under it.
 */
export function pairs(text: string, files: readonly ChangedFile[]) {
  const holds = (word: string) =>
    word.length > 3 && new RegExp(`(?<![\\w])${literal(word)}(?![\\w]|\\.\\w)`).test(text);
  const told = (one: Replaced) =>
    change(one.old, one.now).words.some(
      ({ old, now }) => old !== now && !/\s/.test(old + now) && holds(old) && holds(now),
    );
  return files
    .flatMap((file) =>
      (file.hunks ?? []).map((hunk) => ({ file, hunk, hits: replaced(hunk.lines).filter(told) })),
    )
    .filter((one) => one.hits.length)
    .toSorted(
      (a, b) => b.hits.length - a.hits.length || a.hunk.lines.length - b.hunk.lines.length,
    )[0];
}
