import { questionsOf } from '../state/didWrite.ts';
import { type Facts, mostThatKeeps, sameFacts } from './facts.ts';
import { isSensitivePath, SUPPRESSED, withoutValues } from './sensitivePaths.ts';

/** For a part of a line. In the longer mark the judge would read `sed:`, as if that complained. */
const PART = '[contents suppressed]';
const PARTS = /\[contents suppressed\](?:\s*\[contents suppressed\])+/g;

/**
 * What programs say in the lines that tell how a command ended. All other words can come out of the
 * file: a shell quotes the word that it could not use, and a failed test the value it compared.
 */
const USUAL_WORDS = new Set(
  `a able all already an and any are arguments as assignable at bad bash be by cannot cd change
  changed changes character code command commit contents context cp create dash deletes deletion
  deletions did directory does doesn duration empty end error errors eval exist exists exit
  expected fail failed failing failure failures fatal file files filtered finished for found from
  git has have identifier ignored in info insertion insertions into invalid is it known ksh line
  lines long main many master match matches measured missing mode move moved mv name near no not
  number of ok on only operand operation option or other out overwrite parse pass passed passing
  path paths pathspec pending permission permitted problem problems ran read regular remove
  removing rename repository result results rm root run running s same seconds sh skipped
  snapshots source start stat such suite suites syntax t test tests that the there this time to
  todo too total tsc type under unexpected unknown unmatched usage use valid version warning
  warnings was were with xcrun zsh`.split(/\s+/),
);

/** Whether a word can stay in a line, since it says nothing of what a sensitive file holds. */
type IsUsual = (chunk: string) => boolean;

function usualIn(command: string): IsUsual {
  const said = new Set(command.split(/[^\p{L}\p{N}_]+/u).filter((word) => !/^\d/.test(word)));
  // Programs count, measure and name lines. A longer number can be a code from the file.
  return (chunk) =>
    chunk
      .split(/[^\p{L}\p{N}_]+/u)
      .every(
        (word) =>
          said.has(word) ||
          USUAL_WORDS.has(word.toLowerCase()) ||
          /^(?:\d{0,3}|\d+(?:ms|s))$/.test(word),
      );
}

/**
 * An output that is withheld. What says how a check or a change of the command ended stays, as little
 * as it takes, or a failed test would be one whose result nobody knows. Where no part of it tells the
 * same, nothing stays.
 */
export function withheld(
  /** Without what it writes into a sensitive file. */
  command: string,
  output: string,
  read: (output: string) => Facts,
  redact: (text: string) => string,
  /** Hides less, for where a value is also a part of what tells a fact. */
  redactLess: (text: string) => string,
): string {
  const facts = read(output);
  const keeps = (one: string) => sameFacts(facts, read(one));
  if (keeps(SUPPRESSED)) return SUPPRESSED;
  const isUsual = usualIn(command);
  const given = output.replace(SUPPRESSED, '');
  // Last as it was printed: a token that is glued to `rm:` takes this word with it.
  const texts = [redact(given), redactLess(given)].flatMap((text) => [withoutValues(text), text]);
  texts.push(given);
  for (const text of new Set(texts)) {
    const lines = text.split('\n').filter((line) => line !== '' && line !== SUPPRESSED);
    if (!keeps(joined(lines))) continue;
    const told = joined(shortened(needed(lines, read), read, isUsual));
    for (const kept of [redact(told), redactLess(told)]) if (keeps(kept)) return kept;
  }
  return SUPPRESSED;
}

/** `.env: line 3: `, `.env:3: ` and `.env:source:3: `, as a shell that reads a file complains of it. */
const LINE_OF_A_FILE = /(?:^|\s)([^\s:]{1,1000}):(?:source:)?(?: line )?\d+: /;

/**
 * What a command printed, without what is quoted from a sensitive file that it read line by line, as
 * `source .env` does. It prints nothing of the file but the words that it could not use.
 */
export function withoutQuotedLines(command: string, output: string): string {
  let isUsual: IsUsual | undefined;
  return output
    .split('\n')
    .map((line) => {
      const [found, path = ''] = LINE_OF_A_FILE.exec(line) ?? [];
      if (found === undefined || !isSensitivePath(path)) return line;
      isUsual ??= usualIn(command);
      const from = line.indexOf(found) + found.length;
      return hide(
        line,
        unusual(line, isUsual).filter(({ at }) => at >= from),
      );
    })
    .join('\n');
}

const joined = (lines: readonly string[]) =>
  [SUPPRESSED, ...lines.filter((line) => line !== '')].join('\n');

/** The lines without which the facts are not the same. */
function needed(lines: readonly string[], read: (output: string) => Facts): string[] {
  const [facts, nothing] = [read(joined(lines)), read(SUPPRESSED)];
  const keeps = (output: string) => sameFacts(facts, read(output));
  const telling = lines.filter((line) => !sameFacts(nothing, read(joined([line]))));
  for (let left = keeps(joined(telling)) ? telling : [...lines]; ; ) {
    const hidden = new Set(
      most([...left.keys()], (some) => {
        const without = new Set(some);
        return keeps(joined(left.filter((_, i) => !without.has(i))));
      }),
    );
    if (hidden.size === 0) return left;
    left = left.filter((_, i) => !hidden.has(i));
  }
}

/** The lines with only that part of each which tells a fact. */
function shortened(
  lines: readonly string[],
  read: (output: string) => Facts,
  isUsual: IsUsual,
): string[] {
  const facts = read(joined(lines));
  const keeps = (some: readonly string[]) => sameFacts(facts, read(joined(some)));
  const nothing = read(SUPPRESSED);
  const alone = lines.map((line) => {
    const own = read(joined([line]));
    const tells = (part: string) => sameFacts(own, read(joined([part])));
    return sameFacts(own, nothing) ? undefined : shorten(line, tells, isUsual);
  });
  // Most lines tell the same alone. The others are read among all of them.
  const taken = new Set(
    most(
      [...lines.keys()].filter((i) => alone[i] !== undefined),
      (some) => {
        const now = new Set(some);
        return keeps(lines.map((line, i) => (now.has(i) ? (alone[i] ?? line) : line)));
      },
    ),
  );
  const out = lines.map((line, i) => (taken.has(i) ? (alone[i] ?? line) : line));
  for (const [i, line] of out.entries())
    if (!taken.has(i)) out[i] = shorten(line, (part) => keeps(out.with(i, part)), isUsual);
  // What a line needs alone, another one may tell as well.
  const chunks = out.flatMap((line, i) => unusual(line, isUsual).map((chunk) => ({ i, chunk })));
  const without = (some: typeof chunks) =>
    out.map((line, i) =>
      hide(
        line,
        some.filter((one) => one.i === i).map(({ chunk }) => chunk),
      ),
    );
  return without(most(chunks, (some) => keeps(without(some))));
}

/** The most that can go, found by halves. Only the steps of the whole command bound it. */
const most = <T>(items: readonly T[], keeps: (some: T[]) => boolean) =>
  mostThatKeeps(items, keeps, Number.POSITIVE_INFINITY);

/**
 * The part of a line that tells what the whole line does. A file without a line end, or a question
 * that waits for its answer, has the text of another program on the same line.
 */
function shorten(line: string, tells: (part: string) => boolean, isUsual: IsUsual): string {
  const question = questionsOf(line);
  const rest = line.slice(question.length);
  const from =
    question !== '' && rest.trim() !== '' && tells(`${question}${PART}`)
      ? rest.length
      : beginOf(rest, (at) => tells(`${question}${cut(rest, at)}`), isUsual);
  if (from === undefined) return '';
  const short = `${question}${cut(rest, from)}`;
  const chunks = unusual(short, isUsual);
  const hidden = most(chunks, (some) => tells(hide(short, some)));
  // Of a word that has to stay, what is glued to its end can go.
  const ends = chunks.flatMap((chunk) => {
    if (hidden.includes(chunk)) return [];
    const isNeeded = (at: number) => !tells(hide(short, [...hidden, { at, end: chunk.end }]));
    const at = last(chunk.at, chunk.end, isNeeded) + 1;
    return at < chunk.end ? [{ at, end: chunk.end }] : [];
  });
  const all = hide(short, [...hidden, ...ends]);
  return tells(all) ? all : hide(short, hidden);
}

interface Chunk {
  at: number;
  end: number;
}

/** The words of a line that may be from a sensitive file. */
function unusual(line: string, isUsual: IsUsual): Chunk[] {
  return [...line.matchAll(/\[contents suppressed\]|(?:(?!\[contents suppressed\])\S)+/g)].flatMap(
    ({ 0: chunk, index }) =>
      chunk === PART || isUsual(chunk) ? [] : [{ at: index, end: index + chunk.length }],
  );
}

const hide = (line: string, chunks: readonly Chunk[]) =>
  chunks
    .toSorted((a, b) => b.at - a.at)
    .reduce((text, { at, end }) => `${text.slice(0, at)}${PART}${text.slice(end)}`, line)
    .replace(PARTS, PART)
    .replace(/(?<=\[contents suppressed\])\s+$/, '');

const cut = (text: string, from: number) => {
  const before = text.slice(0, from);
  return before.trim() === '' ? text : `${PART}${/\s$/.test(before) ? ' ' : ''}${text.slice(from)}`;
};

/** The last place at which something holds, found by halves. It holds at `from`, and not at `to`. */
function last(from: number, to: number, holds: (at: number) => boolean): number {
  let [yes, no] = [from, to];
  while (no - yes > 1) {
    const at = (yes + no) >> 1;
    if (holds(at)) yes = at;
    else no = at;
  }
  return yes;
}

/** Where the part of a line begins that tells what the whole line does. */
function beginOf(
  text: string,
  tells: (from: number) => boolean,
  isUsual: IsUsual,
): number | undefined {
  const chunks = [...text.matchAll(/\S+/g)].map(({ index, 0: chunk }) => ({ index, chunk }));
  const place = (nth: number) => chunks[nth]?.index ?? text.length;
  let nth = last(0, chunks.length, (at) => tells(place(at)));
  const { index, chunk } = chunks[nth] ?? { index: 0, chunk: '' };
  if (!isUsual(chunk)) {
    const at = last(index, index + chunk.length, tells);
    // A number that is glued to a value is not the one that the program printed.
    if (at > index && /\d/.test(text[at] ?? '') && !isUsual(text.slice(index, at)))
      return undefined;
    if (at > index) return at;
  }
  while (nth > 0 && isUsual(chunks[nth - 1]?.chunk ?? '')) nth -= 1;
  return place(nth) === index || tells(place(nth)) ? place(nth) : index;
}
