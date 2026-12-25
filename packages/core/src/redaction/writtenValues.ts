import { spend } from '../shell/readingSteps.ts';

import { createRedactor } from './redactText.ts';
import { SUPPRESSED } from './sensitivePaths.ts';
import { sensitiveEdits, withoutSensitiveWrites } from './sensitiveWrites.ts';

const WORD = /[^\s"'`\\;,(){}<>=[\]|]+/g;
const PARTS = /[^:/@?&#]+/g;
/** `NAME=value`, `name: value` and `"name": "value"`, up to the value. */
const NAMED = /(?<![\w.-])([A-Za-z_][\w.-]*)["']?[ \t]*[=:][ \t]*["']?/g;
/** The word stands at the end: `AUTH_PROVIDER=github` and `KEYBOARD_LAYOUT=compact` are no secrets. */
const CREDENTIAL =
  /(?:secret|token|pass(?:word|wd|phrase|code)?|pwd?|credentials?|key|salt|auth|pin)(?:[_-]?(?:\d+|v\d+|base|old|new|prod|dev|test|staging))?$/i;
const PATH = /^(?:\.{0,2}|~)\//;
/** What no word holds, though a password can. */
const BETWEEN_WORDS = /[$;,(){}<>[\]|]/;
const VARIABLE = /\$(?:\w+|\{[^}]*\})/;
/** Values that say nothing, also where the name of the setting is that of a credential. */
const SAYS_NOTHING =
  /^(?:passw(?:or)?d|secret|token|changeme|example|test(?:ing)?|admin|root|default|postgres|localhost|development|production|staging)$/i;
/** A word, a number, `node20`, `4o` or `myAppName`: what a name or an address is made of. */
const ORDINARY =
  /^(?:[A-Za-z]?[a-z]{0,20}|[A-Z]{1,20}|\d{1,11}|[a-z]{1,4}\d{1,4}|\d{1,4}[a-z]{1,2}|[a-z]+(?:[A-Z][a-z]+){1,6})$/;

/** What stands in a command that was stored before. */
const MARKS = /\[contents suppressed(?:: [^\]]*)?\]|\[[A-Z_]+#\d+\]/g;

/** `shop-local1`, of which other names are made: `shop-local1-db-1`. */
const MAKES_NAMES = /^[a-z]+\d{0,3}(?:[-_.][a-z]+\d{0,3})*$/;

const LEAST = 8;
const LEAST_OF_CREDENTIAL = 6;
/** Whether a value says enough to be known again where it stands alone: `production` does not. */
function isDistinctive(word: string): boolean {
  if (word.length < LEAST || word.includes('$')) return false;
  return !word.split(/[-_./:@?&#+~%]+/).every((part) => ORDINARY.test(part));
}

interface Written {
  names: Set<string>;
  /** All words that were written, for a place behind the name of their setting. */
  words: Set<string>;
  /** Those that are hidden where they stand alone. */
  known: Set<string>;
  /** Texts that say enough to be hidden also within a longer word. */
  phrases: Set<string>;
}

function writtenBy(command: string): Written | undefined {
  const edits = sensitiveEdits(command);
  if (edits.length === 0) return undefined;
  const names = new Set<string>();
  const words = new Set<string>();
  const known = new Set<string>();
  const phrases = new Set<string>();
  const secrets = new Set<string>();
  const told = command.replace(MARKS, (mark) => ' '.repeat(mark.length));
  for (const { from, to } of edits) {
    // The name can stand before what is hidden, as in `BANNER="..."`.
    const start = Math.max(0, from - 80);
    spend(to - start);
    const text = told.slice(start, to);
    const written = told.slice(from, to);
    for (const [word] of written.matchAll(WORD)) {
      words.add(word);
      for (const one of [word, ...(word.match(PARTS) ?? [])])
        if (isDistinctive(one)) known.add(one);
    }
    for (const match of text.matchAll(NAMED)) {
      const [whole, name = ''] = match;
      const at = match.index + whole.length;
      if (at < from - start) continue;
      const [value = ''] = /^[^"'\n\\]*/.exec(text.slice(at, at + 300)) ?? [];
      names.add(name);
      // In `s/A=.*/A=two words/` it ends before the slash.
      for (const one of new Set([value.trim(), value.split('/')[0]?.trim() ?? '']))
        if (one.length >= LEAST && /\S\s+\S/.test(one) && !one.includes('=')) phrases.add(one);
      if (!CREDENTIAL.test(name)) continue;
      for (const one of [value.trim(), value.trim().split(/\s/)[0] ?? ''])
        if (one.length >= LEAST_OF_CREDENTIAL && BETWEEN_WORDS.test(one) && !/^[$(]/.test(one)) {
          phrases.add(one);
          // In double quotes the shell puts the value of a variable there.
          for (const part of one.split(VARIABLE)) if (isDistinctive(part)) phrases.add(part);
        }
      for (const [word] of value.matchAll(WORD))
        for (const one of PATH.test(word) ? [word] : [word, ...word.split('/')])
          if (one.length >= LEAST_OF_CREDENTIAL && !SAYS_NOTHING.test(one) && !one.includes('$')) {
            known.add(one);
            secrets.add(one);
          }
    }
  }
  // What the stored command still says is no secret of its output.
  const kept = createRedactor().redact(withoutSensitiveWrites(command)).text;
  for (const [word] of kept.matchAll(WORD))
    for (const one of [word, ...(word.match(PARTS) ?? [])]) known.delete(one);
  for (const name of names) known.delete(name);
  for (const one of known)
    if (isDistinctive(one) && (secrets.has(one) || !MAKES_NAMES.test(one))) phrases.add(one);
  return { names, words, known, phrases };
}

/** A text without the phrases, wherever they stand. Read once, however many there are. */
function withoutPhrases(text: string, phrases: ReadonlySet<string>): string {
  if (phrases.size === 0) return text;
  const byStart = new Map<string, string[]>();
  for (const one of [...phrases].sort((a, b) => b.length - a.length)) {
    const start = one.slice(0, LEAST_OF_CREDENTIAL);
    const same = byStart.get(start);
    if (same) same.push(one);
    else byStart.set(start, [one]);
  }
  let out = '';
  let from = 0;
  for (let at = 0; at + LEAST_OF_CREDENTIAL <= text.length; ) {
    const hit = byStart
      .get(text.slice(at, at + LEAST_OF_CREDENTIAL))
      ?.find((one) => text.startsWith(one, at));
    if (hit === undefined) {
      at += 1;
      continue;
    }
    out += text.slice(from, at) + SUPPRESSED;
    at += hit.length;
    from = at;
  }
  return out + text.slice(from);
}

/**
 * What a command printed, without what it wrote into a sensitive file: a script says what it set,
 * and an interpreter repeats the line that it could not run. An ordinary word such as `production`
 * goes only behind the name of its setting. Undefined when the command cannot be read.
 */
export function withoutWrittenValues(command: string, output: string): string | undefined {
  let written: Written | undefined;
  try {
    written = writtenBy(command);
  } catch {
    return undefined;
  }
  if (!written) return output;
  const { names, words, known, phrases } = written;
  const out = withoutPhrases(output, phrases).replace(
    /(?<![\w.-])([A-Za-z_][\w.-]*)(["']?[ \t]*[=:][ \t]*["']?)([^\s"'`\\;,(){}<>=[\]|]+)/g,
    (whole, name: string, between: string, value: string) =>
      names.has(name) && words.has(value) ? `${name}${between}${SUPPRESSED}` : whole,
  );
  if (known.size === 0) return out;
  return out.replace(WORD, (word) => {
    const bare = word.replace(/(?<![.:!?])[.:!?]+$/, '');
    if (known.has(word) || known.has(bare))
      return `${SUPPRESSED}${known.has(word) ? '' : word.slice(bare.length)}`;
    return word.replace(PARTS, (part) => (known.has(part) ? SUPPRESSED : part));
  });
}
