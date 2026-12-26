/** The message as one word of the shell: in quotes, out of a here-document, or as it is. */
const HERE = /^"\$\(\s*cat\s*<<-?\s*(['"\\]?)(\w+)['"]?[^\n]*\n([\s\S]*)/;
const SINGLE = /^'([^']*)'(?=[\s;&|)]|$)/;
const DOUBLE = /^"((?:[^"\\]|\\[\s\S])*)"(?=[\s;&|)]|$)/;
const BARE = /^([^\s'"$`\\;&|()<>]+)(?=[\s;&|)]|$)/;
/** What only the shell can tell: a variable, or what another command prints. */
const FILLED_IN = /(?<!\\)[$`]/;

function messageIn(word: string): string | undefined {
  const [, quote, end = '', body = ''] = HERE.exec(word) ?? [];
  if (end) {
    const text = body.split(new RegExp(`^[\\t ]*${end}[\\t ]*$`, 'm'))[0] ?? '';
    return quote ? text : literal(text);
  }
  const plain = SINGLE.exec(word)?.[1] ?? BARE.exec(word)?.[1];
  return plain ?? literal(DOUBLE.exec(word)?.[1]);
}

const literal = (text: string | undefined) =>
  text === undefined || FILLED_IN.test(text) ? undefined : text.replace(/\\(["\\$`])/g, '$1');

/** The command from the word on that holds the message. */
function messageOf(words: string, masked: string): string {
  const option = /\s(?:-[a-ln-z]*m|--message)/.exec(masked);
  if (!option) return '';
  return words.slice(option.index + option[0].length).replace(/^(?:=|\s+)/, '');
}

/**
 * What Git prints of a commit behind its id, as far as the command tells it: the first paragraph of
 * the message in one line. By it the line of a commit is known among the lines of other programs.
 * `masked`: the same words with blanks for what stands in quotes, so that only an option is one.
 */
export function subjectOf(words: string, masked: string): string | undefined {
  const [first = ''] = (messageIn(messageOf(words, masked)) ?? '').trim().split(/\n[^\S\n]*\n/);
  const subject = first.split(/\s*\n\s*/).join(' ');
  // A value that is hidden in both can have been hidden in two ways.
  return subject && !/\bredacted\b/i.test(subject) ? subject : undefined;
}

/** The first words of such a message, up to what only the shell can tell: `Change ` of `Change $f`. */
export function beginOf(words: string, masked: string): string | undefined {
  const text = DOUBLE.exec(messageOf(words, masked))?.[1] ?? '';
  const begin = text.slice(0, Math.max(0, text.search(FILLED_IN))).trimStart();
  return /\w{3}/.test(begin) && !begin.includes('\n') ? begin : undefined;
}
