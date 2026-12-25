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

export function textBlocks(text: string): TextBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: TextBlock[] = [];
  /** The block that a next line without a mark goes on with. Line breaks are kept as written. */
  let open: { kind: string; text: string } | undefined;
  /** Whether the text goes on inside code behind this line: then one mark more closes than opens. */
  const insideCode = (at: number) =>
    lines.slice(at + 1).filter((line) => FENCE.test(line)).length % 2 === 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fence = FENCE.exec(line);
    const item = ITEM.exec(line);
    const quote = QUOTE.exec(line);
    const heading = HEADING.exec(line)?.[1];
    if (CUT.test(line)) {
      open = { kind: 'text', text: line };
      blocks.push(open as TextBlock);
      if (insideCode(i)) {
        const from = i + 1;
        while (++i < lines.length && !FENCE.test(lines[i] ?? ''));
        blocks.push({ kind: 'code', text: lines.slice(from, i).join('\n') });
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
      blocks.push({ kind: 'code', text: code.join('\n'), ...name });
      if (left(i)) i--;
      open = undefined;
    } else if (!line.trim()) {
      open = undefined;
    } else if (ROW.test(line)) {
      const rows = [cells(line)];
      while (ROW.test(lines[i + 1] ?? '')) rows.push(cells(lines[++i] ?? '', rows[0]?.length));
      const headed = rows[1]?.every((cell) => /^:?-+:?$/.test(cell)) ?? false;
      blocks.push(
        headed ? { kind: 'table', head: rows[0], rows: rows.slice(2) } : { kind: 'table', rows },
      );
      open = undefined;
    } else if (heading) {
      blocks.push({ kind: 'heading', text: heading.trimEnd().replace(/\s#+$/, '').trimEnd() });
      open = undefined;
    } else if (RULE.test(line)) {
      blocks.push({ kind: 'rule' });
      open = undefined;
    } else if (item) {
      const [, indent = '', mark = '', words = ''] = item;
      const depth = Math.min(DEEPEST, Math.floor(indent.replaceAll('\t', '    ').length / 2));
      const block = { kind: 'item' as const, mark, depth, text: words };
      blocks.push(block);
      open = block;
    } else if (quote && open?.kind !== 'quote') {
      const block = { kind: 'quote' as const, text: quote[1] ?? '' };
      blocks.push(block);
      open = block;
    } else if (open) {
      open.text += `\n${open.kind === 'quote' && quote ? quote[1] : line.trim()}`;
    } else {
      const block = { kind: 'text' as const, text: line.trim() };
      blocks.push(block);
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
