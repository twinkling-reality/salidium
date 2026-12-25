import { ASKS } from '../state/didWrite.ts';
import { type Facts, mostThatKeeps, sameFacts } from './facts.ts';
import { SUPPRESSED, withoutValues } from './sensitivePaths.ts';

/** How often the facts may be read again to shorten the lines of one output. */
const TRIES = 1000;

/** For a part of a line. In the longer mark the judge would read `sed:`, as if that complained. */
const PART = '[contents suppressed]';

/** Words that programs begin such a line with. They stay, so that a person can read it. */
const FIRST_WORDS =
  /^(?:tests?|files?|suites?|results?|run|ran|ok|pass|passed|fail|failed|failures|errors?|fatal|warning|info|usage|xcrun|eval|line|bash|zsh|sh|dash|ksh|git|rm|mv|cp|cd|tsc)$/i;

/**
 * An output that is withheld. What says how a check or a change of the command ended stays, as little
 * as it takes, or a failed test would be one whose result nobody knows.
 */
export function withheld(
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
  const given = output.replace(SUPPRESSED, '');
  // Last as it was printed: a token that is glued to `rm:` takes this word with it.
  const texts = [redact(given), redactLess(given)].flatMap((text) => [withoutValues(text), text]);
  texts.push(given);
  for (const lines of texts.map((text) => text.split('\n'))) {
    const without = (hidden: readonly number[]) => {
      const left = new Set(hidden);
      return [SUPPRESSED, ...lines.filter((line, i) => line !== '' && !left.has(i))].join('\n');
    };
    if (!keeps(without([]))) continue;
    let hidden: number[] = [];
    for (let before = -1; before < hidden.length; ) {
      before = hidden.length;
      const taken = hidden;
      const shown = [...lines.keys()].filter((i) => !taken.includes(i));
      hidden = [
        ...taken,
        ...mostThatKeeps(shown, (some) => keeps(without([...taken, ...some])), TRIES),
      ];
    }
    let told = without(hidden);
    // Until nothing more goes, since what is stored is redacted again by a later version.
    for (let before = ''; before !== told; ) {
      before = told;
      told = onlyWhatTells(told.split('\n'), read, command);
    }
    return keeps(redact(told)) ? redact(told) : redactLess(told);
  }
  return SUPPRESSED;
}

/**
 * Shortens each line to the part that tells a fact. A file without a line end, or a question that
 * waits for its answer, has the text of another program on the same line.
 */
function onlyWhatTells(lines: string[], read: (output: string) => Facts, command: string): string {
  const words = new Set(command.split(/\W+/));
  const isKnown = (chunk: string) =>
    /\w/.test(chunk) &&
    chunk
      .split(/\W+/)
      .every(
        (word) => word === '' || FIRST_WORDS.test(word) || (words.has(word) && !/^\d/.test(word)),
      );
  let tries = TRIES;
  for (const [i, line] of lines.entries()) {
    if (line === SUPPRESSED) continue;
    const facts = read(lines.join('\n'));
    const keeps = (part: string) => {
      tries -= 1;
      return sameFacts(facts, read(lines.with(i, part).join('\n')));
    };
    const question = ASKS.exec(line)?.[0] ?? '';
    const asked = `${question}${PART}`;
    if (question && (line === asked || keeps(asked))) {
      lines[i] = asked;
      continue;
    }
    const told = line.slice(question.length);
    const from = beginOf(told, isKnown, (at) => tries > 0 && keeps(`${question}${cut(told, at)}`));
    lines[i] = from === undefined ? '' : `${question}${cut(told, from)}`;
  }
  return lines.filter((line) => line !== '').join('\n');
}

const cut = (text: string, from: number) => {
  const before = text.slice(0, from);
  return before.trim() === '' ? text : `${PART}${/\s$/.test(before) ? ' ' : ''}${text.slice(from)}`;
};

/** Where the part of a line begins that tells what the whole line does. */
function beginOf(
  text: string,
  isKnown: (chunk: string) => boolean,
  tells: (from: number) => boolean,
): number | undefined {
  const chunks = [...text.matchAll(/\S+/g)].map(({ index, 0: chunk }) => ({ index, chunk }));
  let nth = chunks.findLastIndex(({ index }) => tells(index));
  if (nth < 0) return undefined;
  const { index, chunk } = chunks[nth] as (typeof chunks)[number];
  if (!isKnown(chunk))
    for (let at = index + chunk.length - 1; at > index; at -= 1) {
      if (!tells(at)) continue;
      if (!/\d/.test(text[at] ?? '')) return at;
      // A number that is glued to a value is not the one that the program printed.
      if (!isKnown(text.slice(index, at))) return undefined;
      break;
    }
  while (nth > 0 && isKnown(chunks[nth - 1]?.chunk ?? '')) nth -= 1;
  const begin = chunks[nth]?.index ?? index;
  return begin === index || tells(begin) ? begin : index;
}
