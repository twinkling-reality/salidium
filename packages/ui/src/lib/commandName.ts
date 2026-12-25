/** Commands that only prepare what follows. */
const PREPARES = new Set(['cd', 'mkdir', 'export', 'set', 'echo']);
/** Words around commands, as in `if npm test; then`. */
const AROUND = new Set(['if', 'elif', 'while', 'until', 'then', 'else', 'do', 'time', '!', '{']);
/** Words behind which no command stands. */
const NO_COMMAND = new Set(['for', 'case', 'done', 'fi', 'esac', '}']);
const SETS_NAME = /^\w+\+?=/;

/** Programs that can take their text from the command itself, and the options that bring it. */
const TAKES_TEXT: ReadonlyArray<[program: RegExp, option: RegExp]> = [
  [/^(?:python[\d.]*|bash|sh|zsh)$/, /^-\w*c$/],
  [/^(?:node|bun|deno|ruby|perl)$/, /^(?:-\w*e|-p|--eval|--print|eval)$/],
  [/^php$/, /^-r$/],
];

interface Part {
  words: string[];
  /** The sign between it and the part before. */
  after: string;
}

/** The commands of a script that stand behind each other, each in its words. */
function partsOf(script: string): Part[] {
  const parts: Part[] = [];
  let words: string[] = [];
  let after = '';
  /** Where the word begins that is being read. */
  let from = -1;
  /** What closes the quoted text or the bracket that is open, the last one first. */
  const open: string[] = [];
  /** The words that end the texts which the next lines hold. */
  const ends: string[] = [];
  const endWord = (at: number) => {
    if (from >= 0) words.push(script.slice(from, at).replace(/\s+/g, ' '));
    from = -1;
  };
  const endPart = (at: number, sign: string) => {
    endWord(at);
    if (words.length) parts.push({ words, after });
    if (words.length || sign !== '\n') after = sign;
    words = [];
  };
  for (let at = 0; at < script.length; at++) {
    const sign = script[at] ?? '';
    const inside = open.at(-1);
    if (inside === "'") {
      if (sign === "'") open.pop();
      continue;
    }
    if (sign === '\\') {
      if (script[at + 1] === '\n') endWord(at);
      else if (from < 0) from = at;
      at++;
      continue;
    }
    if (sign === '\n' && ends.length && inside !== '"') {
      let line = at + 1;
      while (ends.length && line < script.length) {
        const end = script.indexOf('\n', line);
        const to = end < 0 ? script.length : end;
        if (script.slice(line, to).trim() === ends[0]) ends.shift();
        line = to + 1;
      }
      ends.length = 0;
      if (!inside) endPart(at, sign);
      at = line - 1;
      continue;
    }
    if (inside && sign === inside) open.pop();
    else if (inside === '"') {
      if (sign === '$' && script[at + 1] === '(') {
        open.push(')');
        at++;
      } else if (sign === '`') open.push(sign);
    } else if (!inside && /\s/.test(sign)) {
      if (sign === '\n') endPart(at, sign);
      else endWord(at);
    } else if (!inside && /[;&|()]/.test(sign)) {
      const isTwo = (sign === '&' || sign === '|') && script[at + 1] === sign;
      if (sign === ';' || isTwo) {
        endPart(at, sign);
        if (isTwo) at++;
      } else if (sign === ')' || (sign === '(' && from < 0)) endPart(at, after);
      else {
        // `2>&1` and `$(...)` belong to their word, a pipe is a word of its own.
        if (sign === '(') open.push(')');
        if (sign === '|') endWord(at);
        if (from < 0) from = at;
        if (sign === '|') endWord(at + 1);
      }
    } else if (!inside && sign === '#' && from < 0) {
      const end = script.indexOf('\n', at);
      at = (end < 0 ? script.length : end) - 1;
    } else {
      if (from < 0) from = at;
      if (sign === '"' || sign === "'" || sign === '`') open.push(sign);
      else if (sign === '(') open.push(')');
      else if (sign === '<' && script[at + 1] === '<') {
        const [all, word] = /^<<-?[ \t]*["']?([\w.]+)["']?/.exec(script.slice(at, at + 80)) ?? [];
        if (word) ends.push(word);
        at += (all?.length ?? (script[at + 2] === '<' ? 3 : 2)) - 1;
      }
    }
  }
  endPart(script.length, '');
  return parts;
}

/** Whether a program gets its text here, so that no name of a file says what it does. */
function takesText(words: readonly string[]): boolean {
  const pipe = words.indexOf('|');
  const own = pipe < 0 ? words : words.slice(0, pipe);
  for (const [at, word] of own.slice(0, 4).entries()) {
    const name = word.slice(word.lastIndexOf('/') + 1);
    const [, option] = TAKES_TEXT.find(([program]) => program.test(name)) ?? [];
    if (!option) continue;
    for (const next of own.slice(at + 1)) {
      if (next === '-' || next.startsWith('<<') || option.test(next)) return true;
      if (!next.startsWith('-')) return false;
    }
  }
  return false;
}

/**
 * The first command of a script that does something, on one line. Undefined when there is none, or
 * when it runs a program whose text stands in the command itself.
 */
export function commandName(script: string): string | undefined {
  let first: string | undefined;
  let hasPrepared = false;
  for (const { words, after } of partsOf(script)) {
    // `|| exit 1` belongs to the command before it.
    if (after === '|' && hasPrepared) continue;
    const from = words.findIndex((word) => !AROUND.has(word) && !SETS_NAME.test(word));
    const command = from < 0 ? [] : words.slice(from);
    const [program = ''] = command;
    if (NO_COMMAND.has(program)) continue;
    hasPrepared = !command.length || PREPARES.has(program);
    if (!hasPrepared) return takesText(command) ? undefined : command.join(' ');
    if (command.length) first ??= command.join(' ');
  }
  return first;
}
