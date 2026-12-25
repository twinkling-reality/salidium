import {
  beginning,
  blocks,
  inOneLine,
  LABELS,
  near,
  plain,
  questions,
  recordedLines,
  type Say,
  visible,
  wordsIn,
} from '@salidium/core/facts';
import type { PageTurn, SessionPage, Words } from '@salidium/protocol';
import { chunks, columns, explained, plainLine, widthOf } from './render.ts';

/*
 * A session as text, with the sentences of its page. This file judges nothing: it decides how much
 * of a quoted text a terminal bears, and says how much is missing and where the whole stands.
 */

/** Where all of a session can be read. */
const WHOLE = 'npx salidium open';
/** Words that stand in a session are set in, so that none of them looks like a line of Salidium. */
const IN = '  ';
/** So many rows of one quoted text are shown: with --detail=summary, without it, and at source. */
const ROWS = [8, 40, Number.POSITIVE_INFINITY] as const;
/** A rest of so few rows is shown too. */
const NEARLY = 5;
/** A piece without a blank stays whole up to here. A path or an address can then be copied. */
const LONGEST_PIECE = 400;
/** So many questions of the part that is not shown are named. */
const QUESTIONS = 2;

export interface PageTextOptions {
  width?: number;
  /** 0 = summary, 1 = detail, 2 = source. */
  detail?: 0 | 1 | 2;
  /** When it is read, and in which time zone. Both as on this computer when they are not given. */
  now?: number;
  zone?: string;
}

/**
 * Breaks a line at blanks, and inside a word only when nobody would copy that. The next row begins
 * under the first words, or `hang` further in.
 */
function fold(text: string, width: number, hang = ''): string[] {
  const line = plainLine(text.replaceAll('\t', '    ')).trimEnd();
  if (columns(line) <= width) return [line];
  const [, before = '', mark = ''] = /^( *)([-*+] |\d+[.)] )?/.exec(line) ?? [];
  const indent = before.slice(0, width >> 1);
  const out: string[] = [];
  let row = indent;
  let isEmpty = true;
  const end = () => {
    out.push(row);
    row = indent + (hang || ' '.repeat(mark.length));
    isEmpty = true;
  };
  const room = () => width - columns(row);
  for (const word of line.split(' ').filter(Boolean)) {
    if (!isEmpty && columns(word) + 1 > room()) end();
    const isWide = columns(word) > word.length || word.length > LONGEST_PIECE;
    const pieces = isWide && columns(word) > room() ? chunks(word, room()) : [word];
    for (const [at, piece] of pieces.entries()) {
      if (at > 0) end();
      row += isEmpty ? piece : ` ${piece}`;
      isEmpty = false;
    }
  }
  return [...out, row];
}

/** A line of recorded facts. The space that a page never breaks would hide the word from a search. */
const searchable = (line: string) => line.replace(/(?<=\d)\u00a0(?=\p{L})/gu, ' ');

/**
 * What was recorded, line by line, as the page says it. For a terminal and for an agent. What a
 * failed test printed is set in, like all words that stand in a session. Whoever prints the lines
 * takes the signs out that a terminal acts on.
 */
export function factLines(say: Say, page: SessionPage): string[] {
  const printed = new Set(
    page.facts.runs.flatMap((run) => run.failed ?? []).flatMap((test) => test.reason?.split('\n')),
  );
  return recordedLines(say, page).map((line) => (printed.has(line) ? IN : '') + searchable(line));
}

const missing = (characters: number) =>
  `${characters.toLocaleString('en-GB')} more ${characters === 1 ? 'character' : 'characters'}: ${WHOLE}`;

/**
 * One that is not said is left out. A sentence is broken to the width of the terminal. A command is
 * not, so that a copy of it has no line break that was not there. The command of a check can be a
 * part of the one that ran.
 */
type Lines = Array<string | { command: string } | undefined>;

/** Quoted words with their lines as they were written, as far as so many rows go. */
function quoted(say: Say, words: Words, width: number, most: number) {
  const { gap, left = 0 } = words;
  const [before, behind] = [words.text.slice(0, gap?.at), gap ? words.text.slice(gap.at) : ''];
  const hole = gap && `[${say.gap(gap)}]`;
  const text = visible(
    hole ? `${before.trimEnd()}\n\n${hole}\n\n${behind.trimStart()}` : before,
  ).trim();
  const inner = width - IN.length;
  const written = text.split('\n');
  const rows = written.flatMap((line, at) =>
    fold(line, inner).map((row, part) => ({ at, part, row })),
  );
  const isWhole = rows.length <= most + NEARLY;
  const shown = isWhole ? rows : rows.slice(0, most);
  const hidden = rows.slice(shown.length);
  const unshown = hidden.filter(({ at }) => written[at] !== hole);
  const rest = unshown.reduce((sum, { row }) => sum + row.trim().length, left);
  const lines = shown.map(({ row }) => (row ? IN + row : ''));
  return {
    rows: lines,
    /** With what is missing below them. */
    lines: [
      ...lines,
      ...(rest > 0 ? [IN + missing(rest)] : []),
      ...(gap && unshown.length < hidden.length ? [IN + say.gap(gap)] : []),
    ],
    /** The same words in the lines in which they were written. */
    shown: shown
      .map(({ at, part, row }) => (part ? ` ${row.trim()}` : at ? `\n${row}` : row))
      .join(''),
  };
}

/** What the agent is at, as it stands over everything else on the page. */
function stateLines(say: Say, page: SessionPage, turn: PageTurn | undefined, width: number): Lines {
  const inside = (text = '') =>
    text ? quoted(say, { text }, width, Number.POSITIVE_INFINITY).lines : [];
  const { waits } = page;
  if (waits)
    return [
      say.waits(page),
      ...inside(waits.words),
      ...(waits.command
        ? visible(near(waits.command, page))
            .split('\n')
            .map((line) => ({ command: IN + line }))
        : []),
      say.notAll(waits),
      say.andMore(waits.more ?? 0, 'question'),
      say.there(page),
      say.paused(page, say.shown(page)),
    ];
  const works = say.paused(page, say.shown(page)) ?? say.works(page);
  if (works) return [works];
  if (!turn?.end) return [];
  const { error } = turn.end;
  return [say.silent(turn), say.ended(page, turn), ...inside(error && near(error, page))];
}

/** The request, and what the person added to it. A long one has its beginning, as on the page. */
function requestLines(
  say: Say,
  page: SessionPage,
  turn: PageTurn,
  width: number,
  most: number,
): Lines {
  const who = [say.asked(page, turn), say.nth(page, turn)].filter(Boolean).join(' · ');
  const said = (words: Words) => {
    const start = most === Number.POSITIVE_INFINITY ? undefined : beginning(words.text);
    if (!start) return quoted(say, words, width, most).lines;
    const text = near(plain(start), page).replace(/\s+/g, ' ');
    return [
      ...quoted(say, { text }, width, most).rows,
      `${IN}${say.whole(words)}: ${WHOLE}`,
      words.gap && IN + say.gap(words.gap),
    ];
  };
  return [
    who || undefined,
    ...(turn.asked ? said(turn.asked) : [say.noRequest(undefined)]),
    ...turn.added.flatMap((one) => ['', say.added(turn, one), ...said(one)]),
    say.andMore(turn.less?.added ?? 0, 'message'),
  ];
}

/** What another agent answered about the request, with the limits of that. */
function heardLines(say: Say, turn: PageTurn, width: number, most: number): Lines {
  const { heard } = turn;
  if (!heard) return [];
  return [say.came(turn), say.limit(turn), ...quoted(say, heard, width, most).lines];
}

/** The answer with what was added to it, and the last words of the agent when it went on. */
function answerLines(
  say: Say,
  page: SessionPage,
  turn: PageTurn,
  width: number,
  most: number,
): Lines {
  const { answer, spoke, later } = turn;
  const told: Array<{ who: string | undefined; words: Words }> = [];
  if (answer) told.push({ who: say.answered(turn), words: answer });
  for (const one of later) told.push({ who: say.addedLater(turn, one), words: one });
  if (spoke) told.push({ who: say.spoke(turn), words: spoke });
  const hidden: string[] = [];
  const lines = told.flatMap(({ who, words }, at) => {
    const { lines, shown } = quoted(say, words, width, most);
    const seen = questions(blocks({ text: shown }));
    if (page.state === 'answered')
      hidden.push(...questions(blocks(words)).filter((one) => !seen.includes(one)));
    return [...(at ? [''] : []), who, ...lines];
  });
  const holds = hidden.slice(-QUESTIONS).map((one) => `${say.group('holds')}: “${inOneLine(one)}”`);
  return [
    ...lines,
    say.andMore(turn.less?.later ?? 0, 'message'),
    ...holds,
    say.andMore(hidden.length - holds.length, 'question'),
  ];
}

/** What was recorded, without the line that stands at the top. */
function recordLines(say: Say, page: SessionPage, top: string): Lines {
  const { runs, started } = page.facts;
  const typed = [...runs.map((run) => run.command), ...started.map((one) => one.label)]
    .map(inOneLine)
    .filter(Boolean);
  return factLines(say, page)
    .filter((line) => line !== top)
    .map((line) => (typed.some((command) => line.startsWith(command)) ? { command: line } : line));
}

function explanationLines(say: Say, page: SessionPage, width: number): string[] {
  const { written } = page;
  const by = say.explained(page);
  if (!by) return [];
  const isOlder = (page.last ?? '') > (written.at ?? '');
  const [dropped, chosen] = [say.dropped(page), say.chosen(page)];
  return explained(
    written,
    {
      top: [by],
      now: isOlder ? LABELS.atThatTime : 'Now',
      ...(dropped && chosen ? { approach: { dropped, chosen } } : {}),
    },
    width,
  );
}

/** What `salidium show` prints, in the order of the page. */
export function pageText(page: SessionPage, options: PageTextOptions = {}): string {
  const say = wordsIn(options.zone, options.now ?? Date.now());
  const width = widthOf(options.width);
  const most = ROWS[options.detail ?? 1];
  const turn = page.turns.at(-1);
  const title = page.name ?? page.first;
  const name = title ? near(title, page) : say.noRequest(undefined);
  const agent = `${LABELS.agent}: ${say.agent(page)}`;
  /** The times below leave out the day of the last request, so it stands at the top. */
  const day = turn?.asked && turn.at ? say.day(turn.at) : undefined;
  const sections: Lines[] = [
    [inOneLine(`${page.project}: ${name}`), agent, day],
    stateLines(say, page, turn, width),
    turn ? requestLines(say, page, turn, width, most) : [],
    turn ? heardLines(say, turn, width, most) : [],
    turn ? answerLines(say, page, turn, width, most) : [],
    recordLines(say, page, agent),
    explanationLines(say, page, width),
  ];
  const text = sections
    .map((lines) =>
      lines.flatMap((line) =>
        typeof line === 'string' ? fold(line, width, IN) : (line?.command ?? []),
      ),
    )
    .filter((lines) => lines.length > 0)
    .map((lines) => lines.map((line) => line.trimEnd()).join('\n'))
    .join('\n\n');
  return `${text}\n`;
}
