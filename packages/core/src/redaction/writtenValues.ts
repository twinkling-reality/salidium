import { spend } from '../shell/readingSteps.ts';

import { createRedactor, decoded, namesCredential, type Redactor } from './redactText.ts';
import { SUPPRESSED } from './sensitivePaths.ts';
import {
  nameBefore,
  sensitiveEdits,
  shellWords,
  withoutSensitiveWrites,
} from './sensitiveWrites.ts';

const IN_WORD = String.raw`[^\s"'\`\\;,(){}<>=[\]|]+`;
const WORD = new RegExp(IN_WORD, 'g');
const PARTS = /[^:/@?&#]+/g;
/**
 * `NAME=value`, `name: value`, `"name": "value"` and `.name = "value"`, up to the value, also behind a
 * line break that is written as two signs.
 */
const NAME = String.raw`(?:(?<![\w.\\-])\.?|(?<=\\[nrt]))([A-Za-z_][\w.-]*)["']?[ \t]*[=:][ \t]*`;
export const NAMED = new RegExp(NAME, 'g');
const NAMED_WORD = new RegExp(`${NAME}["']?(${IN_WORD})`, 'g');
/** A variable that is a whole value: `NAME=$value`, `NAME={value}`, `"NAME=" + value`. */
const HELD = new RegExp(
  String.raw`${NAME}["'\`]?(?:\$\{?|#?\{(?=\w+\})|(?<=["'\`])[ \t]*\+[ \t]*)([A-Za-z_]\w*)(?=\}?["'\`]?(?:[\s;,)\]\\]|$))`,
  'g',
);
const LEFT_OUT = new RegExp(String.raw`${NAME}["']?(?:\$?\{\w+\}|\$\w+)?["']?$`);
/**
 * An address with the user, the password up to the last `@`, and the database behind the host.
 * `http://localhost:3000/@vite/client` has none.
 */
export const ADDRESS =
  /:\/\/([^\s/:@]{0,300}):(?!\d{1,5}(?:[/\s]|$))([^@]{1,2000}(?:@[^\s/@"'`\\,;?&]+)*)@(?:[^\s/@"'`]*\/([\w-]+))?/g;
const IS_SETTING = /^[A-Z][A-Z0-9_]*$/;
/** The parts of a path and of an address are names of folders and hosts. */
export const PLACE = /^(?:(?:\.{0,2}|~)\/|[a-z][\w+.-]*:\/\/)/i;
/** What no word holds, though a password can. */
export const BETWEEN_WORDS = /[\s"'`\\;,(){}<>=[\]|$]/;
const VARIABLE = /\$(?:\w+|\{[^}]*\})/;
/** Values that say nothing, also where the name of the setting is that of a credential. */
const SAYS_NOTHING =
  /^(?:passw(?:or)?d|secret|token|changeme|example|test(?:ing)?|admin|root|default|postgres|localhost|development|production|staging|enabled|disabled|required)$/i;
/** A word, a number, `node20`, `4o` or `myAppName`: what a name or an address is made of. */
const ORDINARY =
  /^(?:[A-Za-z]?[a-z]{0,20}|[A-Z]{1,20}|\d{1,11}|[a-z]{1,4}\d{1,4}|\d{1,4}[a-z]{1,2}|[a-z]+(?:[A-Z][a-z]+){1,6})$/;

/** What stands in a command that was stored before. */
const MARKS = /\[contents suppressed(?:: [^\]]*)?\]|\[[A-Z_]+#\d+\]/g;

/** `shop-local1`, of which other names are made: `shop-local1-db-1`. */
export const MAKES_NAMES = /^[a-z]+\d{0,3}(?:[-_.][a-z]+\d{0,3})*$/;

export const LEAST = 8;
const LEAST_OF_CREDENTIAL = 6;
/** Whether a value says enough to be known again where it stands alone: `production` does not. */
export function isDistinctive(word: string): boolean {
  if (word.length < LEAST || word.includes('$')) return false;
  return !word.split(/[-_./:@?&#+~%]+/).every((part) => ORDINARY.test(part));
}
/** Whether a part of a value is no ordinary word or number, whatever signs stand between them. */
export const isUnusual = (value: string): boolean =>
  value.split(/[^\p{L}\p{N}]+/u).some((part) => !ORDINARY.test(part));
/** Whether a value can be hidden wherever it stands. */
export function saysEnough(value: string): boolean {
  if (value.length < LEAST) return false;
  // With a `=` or a `#` behind a blank it is the rest of a line, not one value.
  return BETWEEN_WORDS.test(value)
    ? isUnusual(value) && !/\s.*[=#]/.test(value)
    : isDistinctive(value);
}

/** What a setting says of a secret, a login or a code, as in `AUTH_ROLE` and `KEY_COLUMN`. */
const ABOUT_ONE =
  /^(?:backend|callback|channel|client|colou?r|column|domain|kind|locale|owner|realm|redirect|roles?|service|strategy|symbol|through)$/i;
/** Other words that begin like one for a secret, and codes that are given to everybody. */
const IS_NONE = /(?:^|_)(?:passages?|passports?|secretar(?:y|ies|iat)|(?:coupon|promo)_codes?)$/i;

/**
 * Whether a setting holds a secret, by its name. A word for one counts wherever it stands, as in
 * `DB_PASS_MAIN`, unless a part behind it says that the setting is only about one, as in
 * `TOKEN_LIMIT_MAX`. So the name is asked anew with each part from the last such word on.
 */
export function namesSecret(name: string, value: string): boolean {
  const parts = name.replace(/([a-z\d])(?=[A-Z])/g, '$1_').split(/[_.-]+/);
  const word = parts.findLastIndex((part) => namesCredential(part, value));
  if (word < 0) return false;
  const isNone =
    parts.slice(word + 1).some((part) => ABOUT_ONE.test(part)) ||
    IS_NONE.test(parts.slice(0, word + 1).join('_'));
  if (isNone && !isUnusual(value)) return false;
  for (let end = word + 1; end <= parts.length; end++) {
    spend(name.length);
    if (!namesCredential(parts.slice(0, end).join('_'), value)) return false;
  }
  return true;
}

/** A text in quotes, up to the next one of its kind. In YAML two single ones stand for one. */
const IN_QUOTES =
  /(?<!\\)(?:"((?:\\[^\n]|[^"\\\n])*)"|'((?:\\[^\n]|''|[^'\\\n])*)'|`((?:\\[^\n]|[^`\\\n])*)`)/g;
const QUOTED_HERE = new RegExp(IN_QUOTES, 'y');
const textIn = ([, double, single, back]: RegExpMatchArray) => double ?? single ?? back ?? '';
const WRITTEN_AS: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
const unescaped = (text: string): string =>
  text
    .replace(/\\(?:u([\da-f]{4})|x([\da-f]{2})|([^\n]))/gi, (_, long, short, sign: string) =>
      sign === undefined
        ? String.fromCharCode(Number.parseInt(long ?? short, 16))
        : (WRITTEN_AS[sign] ?? sign),
    )
    .replaceAll("''", "'");
const MAX_NESTED = 3;

/** What `sed` puts into a line, as in `s/old/new/`. Any sign can stand for the slash. */
function newTexts(line: string): string[] {
  const placesOf = new Map<string, number[]>();
  for (const { 0: sign, index } of line.matchAll(/\\.|[^\w\s]/g))
    if (sign.length === 1) {
      const places = placesOf.get(sign) ?? [];
      placesOf.set(sign, places);
      places.push(index);
    }
  const texts: string[] = [];
  const passed = new Map<string, number>();
  let from = 0;
  for (const { 1: sign = '', index } of line.matchAll(/(?<![\w\\])s([^\w\s\\])/g)) {
    if (index < from) continue;
    const places = placesOf.get(sign) ?? [];
    let at = passed.get(sign) ?? 0;
    while ((places[at] ?? line.length) <= index + 1) at += 1;
    passed.set(sign, at);
    const [start, end] = [places[at], places[at + 1]];
    if (start === undefined || end === undefined) continue;
    texts.push(line.slice(start + 1, end));
    from = end + 1;
  }
  return texts;
}

/** What `printf` makes of a format and the words behind it, as `NAME=%s` and `value`. */
function formatted([format = '', ...words]: string[]): string[] {
  const parts = unescaped(format).split(/%[-#0 +\d.]*[a-zA-Z]/);
  const gaps = parts.length - 1;
  if (gaps === 0) return [];
  spend(format.length * (1 + words.length / gaps));
  // It begins again for as long as there are words.
  return Array.from({ length: Math.ceil(words.length / gaps) }, (_, round) =>
    parts.map((part, i) => part + (i < gaps ? (words[round * gaps + i] ?? '') : '')).join(''),
  );
}

/** The lines of a text as they stand, and as the programs mean them that read it: without quotes. */
export function linesOf(written: string): Set<string> {
  const lines = new Set<string>();
  const add = (text: string, depth: number) => {
    for (const line of text.split('\n')) {
      if (lines.has(line)) continue;
      spend(1 + line.length);
      lines.add(line);
      if (depth === MAX_NESTED) continue;
      if (/\\|''/.test(line)) add(unescaped(line), depth + 1);
      for (const match of line.matchAll(IN_QUOTES)) add(textIn(match), depth + 1);
      for (const text of newTexts(line)) add(text, depth + 1);
    }
  };
  add(written, 0);
  const words = shellWords(written);
  for (const word of words) add(word, 0);
  for (const line of formatted(words).flatMap((text) => text.split('\n'))) lines.add(line);
  return lines;
}

/** A value without quotes is read so far. */
const MAX_VALUE = 300;
/** Signs of the text around a value, which end it. */
export const CLOSES = /[\s"'`)\]},;|/]+$/;

/** The text in quotes that begins at a place of a line, as it stands and as it is meant. */
export function textInQuotes(line: string, at: number): string[] | undefined {
  QUOTED_HERE.lastIndex = at;
  const match = QUOTED_HERE.exec(line);
  return match ? [textIn(match), unescaped(textIn(match))] : undefined;
}

/** What the value can be that begins at a place of a line: up to its quote, or to the end. */
function valuesAt(line: string, at: number): string[] {
  const quoted = textInQuotes(line, at);
  if (quoted) return quoted;
  // A comment is no part of it, nor what stands behind a line break that is written as two signs.
  const [value = ''] = line.slice(at, at + MAX_VALUE).split(/\s#|\\[nr]/, 1);
  return [
    value.trim(),
    value.replace(CLOSES, '').trim(),
    /^\s*(\S*)/.exec(value)?.[1] ?? '',
    /^[^"'`]*/.exec(value)?.[0].trim() ?? '',
  ];
}

/** A value as it stands, and as it stands in JSON, an address, a shell, SQL, a script and HTML. */
function formsOf(value: string): string[] {
  const inHtml = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return [
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(value.toWellFormed()),
    value.replaceAll("'", `'\\''`),
    value.replaceAll("'", "''"),
    value.replace(/['\\]/g, '\\$&'),
    inHtml,
    inHtml.replaceAll('"', '&quot;').replaceAll("'", '&#39;'),
  ];
}

/** How long the longest of the texts is that stands at a place, or 0. */
type LongestAt = (text: string, at: number) => number;

/** Asks once for each length that they have, however many texts there are. */
function longestOf(texts: Iterable<string>): LongestAt {
  const all = new Set(texts);
  const lengths = [...new Set([...all].map(({ length }) => length))].sort((a, b) => b - a);
  return (text, at) =>
    lengths.find((length) => {
      spend(1 + length);
      return all.has(text.slice(at, at + length));
    }) ?? 0;
}

interface Written {
  /** The settings, each with the values that were written behind its name. */
  names: Map<string, LongestAt>;
  /** All words that were written, for a place behind the name of their setting. */
  words: Set<string>;
  /** Those that are hidden where they stand alone. */
  known: Set<string>;
  /** Texts that say enough to be hidden also within a longer word. */
  phrases: Set<string>;
}

/** A command without the marks of what was taken out before. */
const toldBy = (command: string) => command.replace(MARKS, (mark) => ' '.repeat(mark.length));

/** The lines of each text that a command writes into a sensitive file. */
export function writtenTexts(command: string): Set<string>[] {
  const told = toldBy(command);
  return sensitiveEdits(command).map(({ from, to }) => {
    const written = told.slice(from, to);
    // The name can stand before what is hidden, as in `BANNER="..."`.
    const name = nameBefore(told, from, written);
    return linesOf(name === undefined ? written : `${name}=${written}`);
  });
}

/** Variables whose value is that of a secret, whatever they are called. */
export function holdingSecrets(command: string, texts: Iterable<Iterable<string>>): Set<string> {
  const held = new Set<string>();
  for (const text of [toldBy(command), ...[...texts].flatMap((lines) => [...lines])])
    for (const [, name = '', variable = ''] of text.matchAll(HELD))
      if (namesSecret(name, variable)) held.add(variable);
  return held;
}

/**
 * Whether a line gives a secret no value of its own: `DB_PASSWORD=$1`, or `"DB_PASSWORD=" + value`.
 * Then the value stands alone somewhere else in the command, as what a function is given.
 */
export function leavesSecretOut(line: string): boolean {
  const [, name] = LEFT_OUT.exec(line) ?? [];
  return name !== undefined && namesSecret(name, '');
}

function writtenBy(command: string): Written | undefined {
  const texts = writtenTexts(command);
  if (texts.length === 0) return undefined;
  const names = new Map<string, Set<string>>();
  const words = new Set<string>();
  const known = new Set<string>();
  const phrases = new Set<string>();
  const secrets = new Set<string>();
  /** A whole value with signs that no word holds, so that no part of it stays beside another. */
  const learn = (value: string, isEnough: (value: string) => boolean) => {
    if (!isEnough(value)) return;
    const isWord = !BETWEEN_WORDS.test(value);
    for (const form of formsOf(value)) if (!isWord || form !== value) phrases.add(form);
    if (isWord) return;
    // In double quotes the shell puts the value of a variable there.
    for (const part of value.split(VARIABLE)) if (isDistinctive(part)) phrases.add(part);
    // A program that takes a quote in it for its end repeats what stands before it.
    for (const part of value.split(/["'`\\]/))
      if (BETWEEN_WORDS.test(part) && isEnough(part)) phrases.add(part);
  };
  // What a command makes or a variable holds says nothing: `$(openssl rand -hex 4)`.
  const isSecret = (value: string) =>
    value.length >= LEAST_OF_CREDENTIAL && (!/^[$(]/.test(value) || isUnusual(value));
  const learnSecret = (value: string) => {
    learn(value, isSecret);
    for (const [word] of value.matchAll(WORD))
      for (const one of [word, ...word.split('/').filter((p) => !PLACE.test(word) || isUnusual(p))])
        if (one.length >= LEAST_OF_CREDENTIAL && !SAYS_NOTHING.test(one) && !one.includes('$')) {
          known.add(one);
          secrets.add(one);
        }
  };
  const isTelling = (value: string) => value.length >= LEAST && isUnusual(value);
  const held = holdingSecrets(command, texts);
  for (const lines of texts) {
    for (const line of lines) {
      for (const [word] of line.matchAll(WORD)) {
        words.add(word);
        for (const one of [word, ...(word.match(PARTS) ?? [])])
          if (isDistinctive(one)) known.add(one);
      }
      const named = [...line.matchAll(NAMED)];
      for (const { 0: whole, 1: name = '', index } of named) {
        const at = index + whole.length;
        // Up to the end of the line, for a password with what looks like a comment or an end of it.
        const rest = line.slice(at, at + MAX_VALUE).trim();
        const values = names.get(name) ?? new Set();
        names.set(name, values.add(rest.replace(CLOSES, '')));
        for (const value of new Set(valuesAt(line, at))) {
          const bare = value.replace(CLOSES, '');
          values.add(bare);
          if (held.has(name) || namesSecret(name, bare)) {
            learnSecret(value);
            learn(rest.replace(/^(["'`])(.*)\1$/, '$2'), isSecret);
          } else
            learn(
              value,
              (one) =>
                isTelling(one) ||
                (one.length >= LEAST && /\S\s+\S/.test(one) && !one.includes('=')),
            );
        }
      }
      // On the machine of a developer all three are often the name of the project.
      for (const [, user, password = '', database] of line.matchAll(ADDRESS))
        if (isUnusual(password) || (password !== user && password !== database))
          for (const one of [password, decoded(password)]) learnSecret(one);
      // Alone, as what `printf` is given, or behind a name without a sign. A password with a `=` in
      // it is no setting.
      if (named.some(({ 1: name = '' }) => IS_SETTING.test(name) || !isUnusual(name))) continue;
      learn(line.replace(/^=/, '').trim(), isTelling);
      for (const [word] of line.matchAll(/\S+/g))
        learn(word.replace(/^["'`([{<=]+|["'`)\]}>,;]+$/g, ''), isTelling);
    }
  }
  // What the stored command still says is no secret of its output.
  const kept = createRedactor().redact(withoutSensitiveWrites(command)).text;
  for (const [word] of kept.matchAll(WORD))
    for (const one of [word, ...(word.match(PARTS) ?? [])]) known.delete(one);
  for (const name of names.keys()) known.delete(name);
  for (const one of known)
    if (isDistinctive(one) && (secrets.has(one) || !MAKES_NAMES.test(one))) phrases.add(one);
  const valuesOf = new Map([...names].map(([name, values]) => [name, longestOf(values)]));
  return { names: valuesOf, words, known, phrases };
}

interface Place {
  from: number;
  to: number;
}

/** The start of its script that the `sed` of a Mac repeats when it cannot read it, cut anywhere. */
const REPEATED_SCRIPT = /^sed: \d+: "([\s\S]{1,40}?)"(?=: )/gm;

const placesOfScripts = (text: string): Place[] =>
  [...text.matchAll(REPEATED_SCRIPT)].map(({ 0: whole, 1: script = '', index }) => {
    const to = index + whole.length - 1;
    return { from: to - script.length, to };
  });

/** Where the phrases stand in a text. Read once, however many there are. */
function placesOfPhrases(text: string, phrases: ReadonlySet<string>): Place[] {
  if (phrases.size === 0) return [];
  const byStart = Map.groupBy(phrases, (one) => one.slice(0, LEAST_OF_CREDENTIAL));
  const longest = new Map([...byStart].map(([start, all]) => [start, longestOf(all)]));
  const places: Place[] = [];
  for (let from = 0; from + LEAST_OF_CREDENTIAL <= text.length; ) {
    const length = longest.get(text.slice(from, from + LEAST_OF_CREDENTIAL))?.(text, from) ?? 0;
    if (length > 0) places.push({ from, to: from + length });
    from += length || 1;
  }
  return places;
}

/** Where the words stand that are known, and any that was written behind the name of its setting. */
function placesOfWords(text: string, { names, words, known }: Written): Place[] {
  const places: Place[] = [];
  const add = (from: number, length: number) => places.push({ from, to: from + length });
  for (const { 0: whole, 1: name = '', 2: value = '', index } of text.matchAll(NAMED_WORD)) {
    const longest = names.get(name);
    if (!longest || !words.has(value)) continue;
    const from = index + whole.length - value.length;
    add(from, Math.max(value.length, longest(text, from)));
  }
  if (known.size === 0) return places;
  for (const { 0: word, index } of text.matchAll(WORD)) {
    const bare = word.replace(/(?<![.:!?])[.:!?]+$/, '');
    if (known.has(word)) add(index, word.length);
    else if (known.has(bare)) add(index, bare.length);
    else
      for (const { 0: part, index: at } of word.matchAll(PARTS))
        if (known.has(part)) add(index + at, part.length);
  }
  return places;
}

/**
 * What a command printed, without what it wrote into a sensitive file: a script says what it set,
 * and an interpreter repeats the line that it could not run. An ordinary word such as `production`
 * goes only behind the name of its setting. Undefined when the command cannot be read.
 *
 * What `redact` finds goes with it. Both read the text as it was printed, since neither would know
 * the rest of a secret again of which the other one has taken a part.
 */
export function withoutWrittenValues(
  command: string,
  output: string,
  redact: Redactor['redact'] = (text) => ({ text, findings: [] }),
): string | undefined {
  let written: Written | undefined;
  try {
    written = writtenBy(command);
  } catch {
    return undefined;
  }
  const { text, findings } = redact(output);
  if (!written) return text;
  const places = [
    ...placesOfPhrases(output, written.phrases),
    ...placesOfWords(output, written),
    ...placesOfScripts(output),
  ];
  const all = [
    ...places.map((place) => ({ ...place, mark: SUPPRESSED })),
    ...findings.map(({ from, to, start, end }) => ({ from, to, mark: text.slice(start, end) })),
  ].sort((a, b) => a.from - b.from);
  let out = '';
  let cursor = 0;
  for (let i = 0; i < all.length; ) {
    let { from, to, mark } = all[i] as (typeof all)[number];
    // Those that touch are one secret.
    for (i += 1; i < all.length && (all[i]?.from ?? 0) <= to; i += 1) {
      to = Math.max(to, all[i]?.to ?? 0);
      mark = SUPPRESSED;
    }
    out += output.slice(cursor, from) + mark;
    cursor = to;
  }
  return out + output.slice(cursor);
}
