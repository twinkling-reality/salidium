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
export const USUAL_WORDS = new Set(
  `a able after all already an and any applied are arguments as assertion assertionerror assertions
  assignable at available bad bash be before bin biome build built but by cancelled cannot cd
  change changed changes character checked code command commit compiling complete contents context
  could couldn coverage cp create created dash deletes deletion deletions denied deselected
  destination determine did directory does doesn duration e404 elifecycle empty end enotcached
  enotfound eof err_pnpm_no_script err_pnpm_recursive_exec_first_fail
  err_pnpm_recursive_run_first_fail error errors eval example examples executable executed exist
  exists exit exited expected fail failed failing failure failures fatal file files filtered
  finding finished first fix fixed fixes flaky following for found from git gmake has have head
  identifier ignored in info insertion insertions into invalid is issue issues it known ksh
  lifecycle line lines local long main make many master match matches measured meet met missing
  mode modifications module move moved mv name named near no not nothing npm number of ok on only
  operand operation option or other out override overwrite package parse pass passed passing path
  paths pathspec pending permission permitted pnpm problem problems protected python python3 ran
  read recursive regular remove removing rename renaming replace repository required result
  results rm root rule run running s same script seconds sh skip skipped snapshots source spawn
  specification staged start stat succeeded successes such suite suites syntax t target targets task test tests
  that the there this threshold time to todo too total ts tsc type under unexpected unknown
  unmatched usage use usr valid version warning warnings was were while with write xcrun xfailed
  xpassed yarn zsh ℹ`.split(/\s+/),
);

/** Which words can stay in a line, since they say nothing of what a sensitive file holds. */
interface Usual {
  is: (chunk: string) => boolean;
  /** A longer number: a count when a fact is made of it, else it can be a code from the file. */
  isCount: (chunk: string) => boolean;
}

const ESCAPE = String.fromCharCode(27);

/** A number alone, a time, and a place in a file or a script, as programs print them. */
const PRINTED_NUMBER =
  /^[^\p{L}\p{N}'"`]*\d{1,3}(?:\.\d{1,2}|(?:\.\d{1,3})?(?:ms|s|m|h|%))?[^\p{L}\p{N}'"`]*$/u;
/** Behind the name of a file or a shell, or `test:48213:` could be a login. */
const PLACE =
  /^(.*?(?:[./].*|(?:\b(?:ba|da|k|z)?sh|\(eval\))(?::\w+)?))(?:(?::\d{1,5}){1,2}|\(\d{1,5},\d{1,5}\)):$/;
const NAMED_ERROR = /^TS\d{4,5}:$/;
/** `FAILED (failures=1, errors=2)`. In a `.env` no such line has a bracket. */
const NAMED_COUNT = /^\(?(?:errors|failures|skipped|successes)=\d{1,4}[,)]+$/;
const COUNT = /^[^\p{L}\p{N}'"`]*(?:\d{4,5}|\d{4}(?:\.\d{1,3})?m?s)[^\p{L}\p{N}'"`]*$/u;
/** No program prints a longer word of its own. */
const LONGEST = 200;

/** How a program colours its words, which hides nothing and says nothing. */
const COLOURS = new RegExp(`${ESCAPE}\\[(?:\\d{1,3};?){0,5}m`, 'g');

function usualIn(command: string): Usual {
  const said = new Set(command.split(/[^\p{L}\p{N}_]+/u));
  const bare = (chunk: string) => chunk.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, '');
  const named = new Set(command.split(/\s+/).map(bare));
  const isWord = (word: string) =>
    USUAL_WORDS.has(word.toLowerCase()) || (said.has(word) && !/^\d/.test(word));
  const isUsual = (given: string): boolean => {
    const chunk = given.replace(COLOURS, '');
    const words = chunk.split(/[^\p{L}\p{N}_]+/u).filter((word) => word !== '');
    // Only signs: a line of them, or a mark such as `✓` or `>>>`.
    if (words.length === 0) return chunk.length < 4 || new Set(chunk).size === 1;
    if (named.has(bare(chunk))) return true;
    if (chunk.length > LONGEST) return false;
    if (
      words.every(isWord) ||
      [PRINTED_NUMBER, NAMED_COUNT, NAMED_ERROR].some((form) => form.test(chunk))
    )
      return true;
    const [, name] = PLACE.exec(chunk) ?? [];
    return name !== undefined && isUsual(name);
  };
  return { is: isUsual, isCount: (chunk) => COUNT.test(chunk.replace(COLOURS, '')) };
}

/**
 * An output that is withheld. What says how a check or a change of the command ended stays, as little
 * as it takes, or a failed test would be one whose result nobody knows. A word that can be from the
 * file never stays, whatever it tells. Where the rest does not tell the same, nothing stays.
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
  const usual = usualIn(command);
  const left = output.replace(SUPPRESSED, '');
  // The mark alone would not say that no step complained.
  const given = left.trim() === '' ? PART : left;
  // Last as it was printed: a token that is glued to `rm:` takes this word with it.
  const texts = [redact(given), redactLess(given)].flatMap((text) => [withoutValues(text), text]);
  texts.push(given);
  for (const text of new Set(texts)) {
    let lines: string[] | undefined = text
      .split('\n')
      .filter((line) => line !== '' && line !== SUPPRESSED);
    if (!keeps(joined(lines))) continue;
    // What one line loses, another one may be needed for no longer.
    for (let before = ''; lines && before !== joined(lines); ) {
      before = joined(lines);
      lines = shortened(needed(lines, read), read, usual);
    }
    if (!lines) continue;
    const told = joined(lines);
    for (const kept of [redact(told), redactLess(told)]) if (keeps(kept)) return kept;
  }
  return SUPPRESSED;
}

/** `.env: line 3: `, `.env:3: ` and `.env:source:3: `, as a shell that reads a file complains of it. */
const LINE_OF_A_FILE = /(?:^|[\s"'`])([^\s:"'`]{1,1000}):(?:source:)?(?: line )?\d+: /;
/** The end of a line, also in a text that is written in quotes, as in JSON. */
const LINE_END = /(\n|(?<!\\)\\n)/;

/**
 * What a command printed, without what is quoted from a sensitive file that it read line by line, as
 * `source .env` does. It prints nothing of the file but the words that it could not use.
 */
export function withoutQuotedLines(command: string, output: string): string {
  let usual: Usual | undefined;
  return output
    .split(LINE_END)
    .map((line) => {
      const [found, path = ''] = LINE_OF_A_FILE.exec(line) ?? [];
      if (found === undefined || !isSensitivePath(path)) return line;
      usual ??= usualIn(command);
      const from = line.indexOf(found) + found.length;
      return hide(
        line,
        unusual(line, usual).filter(({ at }) => at >= from),
      );
    })
    .join('');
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

/**
 * The lines with only that part of each which tells a fact, and without what can be from the file.
 * Nothing when they do not tell the same without that.
 */
function shortened(
  lines: readonly string[],
  read: (output: string) => Facts,
  usual: Usual,
): string[] | undefined {
  const facts = read(joined(lines));
  const keeps = (some: readonly string[]) => sameFacts(facts, read(joined(some)));
  const nothing = read(SUPPRESSED);
  const alone = lines.map((line) => {
    const own = read(joined([line]));
    return sameFacts(own, nothing)
      ? hide(line, unusual(line, usual))
      : shorten(line, (part) => sameFacts(own, read(joined([part]))), usual);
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
  for (const [i, line] of out.entries()) {
    if (taken.has(i)) continue;
    const short = shorten(line, (part) => keeps(out.with(i, part)), usual);
    if (short === undefined) return undefined;
    out[i] = short;
  }
  return out;
}

/** The most that can go, found by halves. Only the steps of the whole command bound it. */
const most = <T>(items: readonly T[], keeps: (some: T[]) => boolean) =>
  mostThatKeeps(items, keeps, Number.POSITIVE_INFINITY);

/** How far before its end the message of a program is looked for in a line. */
const MESSAGE_WORDS = 60;

/**
 * The part of a line that tells what the whole line does, or nothing when only words tell it that
 * can be from the file. A file without a line end, or a question that waits for its answer, has the
 * text of another program on the same line.
 */
function shorten(line: string, tells: (part: string) => boolean, usual: Usual): string | undefined {
  const question = questionsOf(line);
  const asked = hide(question, unusual(question, usual));
  const rest = line.slice(question.length);
  if (question !== '' && tells(asked)) return rest.trim() === '' ? asked : `${asked}${PART}`;
  for (const isCount of [() => false, usual.isCount]) {
    const hidden = hide(
      rest,
      unusual(rest, usual).filter(({ at, end }) => !isCount(rest.slice(at, end))),
    );
    const chunks = [...hidden.matchAll(CHUNK)].map(({ index, 0: chunk }) => ({ index, chunk }));
    const isWord = (nth: number) =>
      /\p{L}/u.test(chunks[nth]?.chunk ?? '') && chunks[nth]?.chunk !== PART;
    const place = (nth: number) => chunks[nth]?.index ?? hidden.length;
    if (tells(`${asked}${hidden}`)) {
      let nth = last(0, chunks.length, (at) => tells(`${asked}${cut(hidden, place(at))}`));
      while (nth > 0 && isWord(nth - 1) && tells(`${asked}${cut(hidden, place(nth - 1))}`))
        nth -= 1;
      return `${asked}${cut(hidden, place(nth))}`;
    }
    // Here the message is glued to the end of the file, or a rule looks at how the line begins.
    const begins = [...rest.matchAll(/\S+/g)].slice(-MESSAGE_WORDS).reverse();
    for (const { index, 0: chunk } of begins) {
      const from = usual.is(chunk) || isCount(chunk) ? 0 : messageIn(chunk, usual);
      if (from === undefined) continue;
      const message = rest.slice(index + from);
      const part = hide(
        message,
        unusual(message, usual).filter(({ at, end }) => !isCount(message.slice(at, end))),
      );
      for (const before of index + from > 0 ? [PART, ''] : [''])
        if (tells(`${asked}${before}${part}`)) return `${asked}${before}${part}`;
    }
  }
  return undefined;
}

/** `zsh:`, `make[1]:`, `(eval):1:`, `/usr/bin/python3:`, `✖`, and a word in colour. */
const BEGINS_A_MESSAGE = new RegExp(
  `(?=[(/✓✔✖✗×${ESCAPE}](?!\\d)|\\p{L}[\\p{L}\\p{N}_]*(?:[:[!]|$))`,
  'gu',
);

/** Where in a word that is glued together the part begins that a program printed. */
function messageIn(chunk: string, usual: Usual): number | undefined {
  const from = Math.max(0, chunk.length - LONGEST);
  for (const { index } of chunk.slice(from).matchAll(BEGINS_A_MESSAGE))
    if (from + index > 0 && usual.is(chunk.slice(from + index))) return from + index;
  return undefined;
}

interface Chunk {
  at: number;
  end: number;
}

const CHUNK = /\[contents suppressed\]|(?:(?!\[contents suppressed\])\S)+/g;

/** The words of a line that may be from a sensitive file. */
function unusual(line: string, usual: Usual): Chunk[] {
  return [...line.matchAll(CHUNK)].flatMap(({ 0: chunk, index }) =>
    chunk === PART || usual.is(chunk) ? [] : [{ at: index, end: index + chunk.length }],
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
  return before.trim() === ''
    ? text
    : `${PART}${/\s$/.test(before) ? ' ' : ''}${text.slice(from)}`.replace(PARTS, PART);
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
