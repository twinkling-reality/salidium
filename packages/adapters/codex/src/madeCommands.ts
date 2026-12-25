import {
  literalValue,
  SUPPRESSED,
  scriptTexts,
  TEXT_LITERAL,
  touchesSensitiveText,
  withoutComments,
} from '@salidium/core';
import { codeCellTexts, extractCodeCellCommands } from './toolMapping.ts';

/*
 * The commands that the script of a code cell makes. Versions of Codex before 0.149 record the
 * script and none of its commands, and a script can put one together: `"cat " + file`. Only its
 * texts are joined, and the names that it gives a value once. Nothing of it is run. A command that
 * is told wrong could show a secret, so whatever is in doubt is not told.
 */

type Names = ReadonlyMap<string, string>;

/** Names can double a text again and again, and no command is as long as this. */
const MAX_CHARS = 65_536;

/** One part of an expression: a text, a template or a name. */
const PART =
  /\s*(?:("(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*')|`((?:[^`\\]|\\[\s\S])*)`|([A-Za-z_$][\w$]*))/y;
const PLUS = /\s*\+(?![+=])/y;
/** What stands behind an expression that is over. A word on the next line begins another one. */
const END = /\s*(?:[,;)}\]]|$)|[ \t]*\n\s*[\w$]/y;

/** The text that an expression makes, or nothing where a part of it has to be run to be known. */
function textAt(script: string, from: number, names: Names): string | undefined {
  let text = '';
  for (let at = from; ; at = PLUS.lastIndex) {
    PART.lastIndex = at;
    const [whole, quoted, template, name = ''] = PART.exec(script) ?? [];
    if (whole === undefined) return undefined;
    const part = quoted
      ? literalValue(quoted)
      : template === undefined
        ? names.get(name)
        : filled(template, names);
    if (part === undefined || text.length + part.length > MAX_CHARS) return undefined;
    text += part;
    const end = at + whole.length;
    PLUS.lastIndex = end;
    if (PLUS.test(script)) continue;
    END.lastIndex = end;
    return END.test(script) ? text : undefined;
  }
}

/** The text of a template with its gaps filled. */
function filled(template: string, names: Names): string | undefined {
  let text = '';
  let from = 0;
  for (const { 0: whole, 1: gap, index } of template.matchAll(/\\[\s\S]|\$\{(?:([^{}]*)\})?/g)) {
    if (whole.startsWith('\\')) continue;
    const value = gap === undefined ? undefined : textAt(gap, 0, names);
    if (value === undefined || text.length > MAX_CHARS) return undefined;
    text += literalValue(`\`${template.slice(from, index)}\``) + value;
    from = index + whole.length;
  }
  return text + literalValue(`\`${template.slice(from)}\``);
}

/** A text, a template whose gaps hold no other template and no block, or what could begin more. */
const NO_CODE =
  /"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`(?:[^`\\$]|\\[\s\S]|\$(?!\{)|\$\{(?:[^`'"{}]|"[^"{}\n]*"|'[^'{}\n]*')*\})*`|["'`/\\]/g;
const blank = (text: string) => ' '.repeat(text.length);

/**
 * A script with its texts left blank and all else in its place. Nothing for one in which a pattern
 * between slashes, or a template within another, could hold what looks like the end of a text.
 */
function codeOf(script: string): string | undefined {
  let isClear = true;
  const code = script.replace(NO_CODE, (part) => {
    if (part.length === 1) isClear = false;
    if (!part.startsWith('`')) return blank(part);
    return part.replace(/\\[\s\S]|\$\{([^{}]*)\}|[\s\S]/g, (one, gap?: string) =>
      gap === undefined ? blank(one) : ` (${gap.replace(NO_CODE, blank)})`,
    );
  });
  return isClear ? code : undefined;
}

/** A name that is given a value: `name =`, `name +=`, `name =>`, `name of`. */
const GIVEN =
  /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:(=(?![=>]))|=>|[-+*%&|^?<>]{1,3}=|\b(?:of|in)\b)/g;
/** Behind brackets whose names are given values: a function's, or of what is taken apart. */
const GIVES_ALL = /(?<=\))\s*(?:=>|\{)|(?<=[\]}])\s*(?:=(?![=>])|(?:of|in)\b)/y;

/** Every word in brackets that give their names a value: `(name) =>`, `const { name } =`. */
function givenInBrackets(code: string): Set<string> {
  const opened: number[] = [];
  const found: Array<[from: number, to: number]> = [];
  for (const { 0: bracket, index } of code.matchAll(/[()[\]{}]/g)) {
    if ('([{'.includes(bracket)) opened.push(index);
    else {
      GIVES_ALL.lastIndex = index + 1;
      const from = opened.pop() ?? 0;
      if (GIVES_ALL.test(code)) found.push([from, index]);
    }
  }
  const words = new Set<string>();
  let read = code.length;
  // The outer ones come last, and hold the inner ones.
  for (const [from, to] of found.reverse()) {
    if (from >= read) continue;
    for (const [word] of code.slice(from, to).matchAll(/[\w$]+/g)) words.add(word);
    read = from;
  }
  return words;
}

/** The names that a script gives one text, and nothing else anywhere in it. */
function namesOf(script: string, code: string): Names {
  const names = new Map<string, string>();
  const others = givenInBrackets(code);
  const given = [...code.matchAll(GIVEN)];
  const seen = new Set<string>();
  for (const [, name = ''] of given) (seen.has(name) ? others : seen).add(name);
  for (const { 0: whole, 1: name = '', 2: gives, index } of given) {
    if (!gives || others.has(name)) continue;
    const text = textAt(script, index + whole.length, names);
    if (text !== undefined) names.set(name, text);
  }
  return names;
}

/** The key of the command with the brace or the comma before it, or what a key can stand in. */
const KEY = new RegExp(
  String.raw`([{,]\s*(?:cmd|"cmd"|'cmd')\s*(?::|(?=[,}])))|[{}/]|\.{3}|${TEXT_LITERAL.source}`,
  'g',
);

/** The command in an object. The last one counts, and `...` can hold another. */
function commandIn(object: string, names: Names): string | undefined {
  let command: string | undefined;
  let depth = 0;
  for (const { 0: whole, 1: key, index } of object.matchAll(KEY)) {
    // A comment, or a pattern, which could hold what looks like a text.
    if (whole === '/') return undefined;
    if (whole.startsWith('{')) depth += 1;
    else if (whole === '}') depth -= 1;
    if (depth === 0) return command;
    if (depth > 1) continue;
    if (whole === '...') command = undefined;
    else if (key)
      command = key.endsWith(':') ? textAt(object, index + key.length, names) : names.get('cmd');
  }
  return undefined;
}

/** A call that starts a command, or one that patches a file, whose lines are no command. */
const CALL = /\bexec_command\b(\s*\(\s*(?=\{))?|\btools\s*\.\s*apply_patch\b/g;

/** The command of each call in turn, or undefined for one that nobody can tell, and for a patch. */
export function madeCommands(script: string): Array<string | undefined> {
  const plain = withoutComments(script);
  const code = codeOf(plain);
  // In doubt, what was taken for a comment could hold a call.
  const read = code === undefined ? script : plain;
  const names = code === undefined ? new Map<string, string>() : namesOf(plain, code);
  const calls = [...read.matchAll(CALL)];
  // The tool can be reached in another way.
  if (calls.length === 0) return [undefined];
  return calls.map(({ 0: whole, 1: opens, index }, i) =>
    opens ? commandIn(read.slice(index + whole.length, calls[i + 1]?.index), names) : undefined,
  );
}

const GAP = /\$\{(?:[^{}]|\{[^{}]*\})*\}/g;

/** The texts that stand in the gaps of templates, and each template with one word for a gap. */
function textsAroundGaps(texts: readonly string[]): string[] {
  return texts.flatMap((text) => {
    const [, ...gaps] = text.split('${');
    // Read as a part of the command, the code in a gap would hide what follows it.
    return gaps.length ? [text.replace(GAP, '_'), ...scriptTexts(gaps.join('\n'))] : [];
  });
}

/**
 * The commands of a code cell as they are stored: as its script writes them out, and as it makes them
 * where it works on a sensitive file. The mark stands for one that nobody can tell. It says that a
 * file may have changed, and by it the output and the original line are withheld.
 */
export function commandsOfCell(script: string): string[] {
  const written = extractCodeCellCommands(script);
  const made = madeCommands(script);
  if (made.length === written.length && made.every((one, i) => one === written[i])) return written;
  const texts = codeCellTexts(script);
  const told = made.filter((one) => one !== undefined);
  return touchesSensitiveText([...texts, ...textsAroundGaps(texts), ...told])
    ? made.map((one) => one ?? SUPPRESSED)
    : written;
}
