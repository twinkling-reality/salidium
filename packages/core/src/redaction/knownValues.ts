import { spend, withinSteps } from '../shell/readingSteps.ts';
import { EXAMPLE_WORDS, isPlainSetting } from './redactText.ts';
import {
  ADDRESS,
  BETWEEN_WORDS,
  CLOSES,
  decoded,
  formsOf,
  isDistinctive,
  isUnusual,
  LEAST,
  linesOf,
  MAKES_NAMES,
  MARKS,
  NAMED,
  namesSecret,
  PLACE,
  textInQuotes,
  writtenTexts,
} from './writtenValues.ts';

/** So many values of one session are known, and the newest of them stay. */
const MOST_VALUES = 300;
/** What is dropped at once, so that the index is not made anew for each value after the last. */
const DROPPED = 75;
/** A longer one, as a private key, has a form that the rules know again. */
const LONGEST = 1000;

/** A finding of the general redactor. */
interface KnownPlace {
  start: number;
  end: number;
  label: string;
  secret: string;
}

/** `-` and `_` make one longer word of what stands on both sides: `mango-1` is no `mango`. */
const GOES_BEFORE = /[\p{L}\p{N}][-_]*$/u;
const GOES_ON = /^[-_]*[\p{L}\p{N}]/u;
/** A line break that is written as two signs, a sign as an address has it, or `-p` of `mysql`. */
const ENDS_BEFORE = /(?:\\[nrt]|%[\da-f]{2}|(?:^|\s)["']?-[a-z])$/i;
/** So far it is looked for the end of a word. */
const NEAR = 12;

/** Whether a value stands there as a whole. */
function standsAlone(text: string, from: number, to: number): boolean {
  const before = text.slice(Math.max(0, from - NEAR), from);
  if (GOES_BEFORE.test(before) && !ENDS_BEFORE.test(before)) return false;
  return !GOES_ON.test(text.slice(to, to + NEAR));
}

/**
 * What a setting that is no secret by its name can hold beside a key: `node20-alpine3`, a version,
 * a host with its port, a file, a commit or another id, a mail address, a branch such as
 * `feature/V2`, a list, and words with blanks, as the name of the project.
 */
const NAMES_THING = new RegExp(
  [
    String.raw`^(?:[a-z]+\d{0,3}|v?\d+)(?:[-_.:@+](?:[a-z]+\d{0,3}|v?\d+))*$`,
    String.raw`^[\w.-]+\.[a-z]{2,10}(?::\d+)?$`,
    '^[\\da-fA-F]+(?:-[\\da-fA-F]+)*$',
    '@.*[.]',
    '(?:^|/)@?[a-z][a-z.-]*(?:/|$)',
    '[\\s,;]',
  ].join('|'),
);

/**
 * Whether a value is worth to be known for the rest of a session. An ordinary word such as
 * `production` or `test1234` stands in many places that have nothing to do with the secret.
 */
function isWorthKnowing(value: string, isSecret: boolean): boolean {
  if (value.length < LEAST || value.length > LONGEST || /[\n\r]/.test(value)) return false;
  // A place, a name, a setting with its own value, or what a shell puts there later.
  if (PLACE.test(value) || MAKES_NAMES.test(value)) return false;
  if (/^[$`]|\$[({]|^[^\s=]*\w=[^=]/.test(value)) return false;
  if (value.search(MARKS) >= 0) return false;
  if (EXAMPLE_WORDS.test(value.replace(/[\d\W_]+$/, ''))) return false;
  const isEnough = BETWEEN_WORDS.test(value)
    ? isUnusual(value) && !/\s.*[=#]|[=#].*\s/.test(value)
    : isDistinctive(value);
  return isEnough && (isSecret || !(NAMES_THING.test(value) || isPlainSetting(value)));
}

/*
 * How a text is searched, however many values are known. Of the first letters of each value every
 * three neighbours are noted, with their place in it. Then one look at three letters is enough for
 * every six of the text: a value that stands there has some of its own under one of them.
 */
const LETTERS = 3;
const STEP = LEAST - LETTERS + 1;
const PLACES = 2 ** 15;
const placeOf = (text: string, at: number): number =>
  Math.imul(
    text.charCodeAt(at) | (text.charCodeAt(at + 1) << 8) | (text.charCodeAt(at + 2) << 16),
    0x9e3779b1,
  ) >>> 17;

/**
 * The values that were hidden in one session, to hide them also where nothing beside them says what
 * they are. They are held in memory only. Nothing about them is stored or logged, not even a digest.
 */
export class KnownValues {
  /** The folder of the session. The names in it are no secrets, whatever a setting is given. */
  folder = '';
  /** Whether every value that was hidden in the session is among them, if it is worth it. */
  isWhole = false;
  /** With the label of the placeholder, the oldest first. */
  private readonly labels = new Map<string, string>();
  /** The ways a value is written, by their first letters, the longest first. */
  private forms = new Map<string, { form: string; value: string }[]>();
  /** For three letters, how far behind the begin of a value they stand, as one bit for each. */
  private places = new Uint8Array(0);
  private learned = 0;

  /** Remembers a value that was hidden. Whether it was not known before. */
  learn(value: string, label = 'SECRET', isSecret = true): boolean {
    if (this.labels.has(value) || !isWorthKnowing(value, isSecret)) return false;
    if (this.folder.split(/[\\/]/).includes(value)) return false;
    if (this.labels.size === MOST_VALUES) {
      const kept = [...this.labels].slice(DROPPED);
      this.isWhole = false;
      this.labels.clear();
      this.forms = new Map();
      this.places.fill(0);
      for (const one of kept) this.add(...one);
    }
    this.add(value, label);
    this.learned += 1;
    return true;
  }

  /** Learns what a command writes into a sensitive file. Whether any of it is new. */
  learnWritten(command: string): boolean {
    return this.read(command, () => writtenTexts(command));
  }

  /** Learns the values of a text of which nothing is stored, as of an `.env` that was printed. */
  learnFrom(text: string): void {
    this.read(text, () => [linesOf(text)]);
  }

  /** For somebody who looks at one record or one conversation and teaches the session nothing. */
  copy(): KnownValues {
    const copy = new KnownValues();
    copy.folder = this.folder;
    copy.isWhole = this.isWhole;
    for (const one of this.labels) copy.add(...one);
    return copy;
  }

  placesIn(text: string): KnownPlace[] {
    const found: KnownPlace[] = [];
    if (this.labels.size === 0) return found;
    // So many letters are compared. In a text that was made to take more, the begin of a value is
    // enough, and the next one is looked for behind it.
    let left = 50 * text.length + 10_000;
    let hiddenTo = 0;
    for (let at = 0; at + LETTERS <= text.length; at += STEP) {
      let behind = this.places[placeOf(text, at)] ?? 0;
      for (let start = at; behind > 0; start--, behind >>= 1) {
        if ((behind & 1) === 0) continue;
        const forms = this.forms.get(text.slice(start, start + LEAST));
        if (!forms || !standsAlone(text, start, text.length)) continue;
        const one = forms.find(({ form }) => {
          spend(form.length);
          left -= form.length;
          const end = start + form.length;
          return left < 0 || (text.startsWith(form, start) && standsAlone(text, start, end));
        });
        if (!one) continue;
        const end = Math.min(start + one.form.length, text.length);
        const secret = left < 0 ? text.slice(start, end) : one.value;
        found.push({ start, end, label: this.labels.get(one.value) ?? 'SECRET', secret });
        hiddenTo = Math.max(hiddenTo, end);
      }
      if (left < 0) at = Math.max(at, hiddenTo - STEP);
    }
    return found;
  }

  private add(value: string, label: string): void {
    if (this.places.length === 0) this.places = new Uint8Array(PLACES);
    this.labels.set(value, label);
    for (const form of new Set(formsOf(value))) {
      const start = form.slice(0, LEAST);
      const forms = this.forms.get(start) ?? [];
      this.forms.set(start, forms);
      forms.push({ form, value });
      forms.sort((a, b) => b.form.length - a.form.length);
      for (let behind = 0; behind < STEP; behind++) {
        const place = placeOf(form, behind);
        this.places[place] = (this.places[place] ?? 0) | (1 << behind);
      }
    }
  }

  private read(text: string, texts: () => Iterable<string>[]): boolean {
    const before = this.learned;
    try {
      withinSteps(text.length, () => {
        for (const lines of texts()) this.learnLines(lines);
      });
    } catch {
      // What takes too long to read is withheld and teaches nothing more.
    }
    return this.learned !== before;
  }

  private learnLines(lines: Iterable<string>): void {
    const texts = new Set<string>();
    for (const line of lines) {
      for (const { 0: whole, 1: name = '', index } of line.matchAll(NAMED))
        for (const value of settingAt(line, index, index + whole.length)) {
          const isSecret = namesSecret(name, value);
          if (isSecret || /\w=$/.test(whole)) this.learn(value, 'SECRET', isSecret);
        }
      // On the machine of a developer all three are often the name of the project.
      for (const [, user, password = '', database] of line.matchAll(ADDRESS))
        if (password !== user && password !== database)
          for (const one of [password, decoded(password)]) this.learn(one);
      const word = line.trim().replace(/^["'`]+|(?:\\[nrt]|["'`])+$/g, '');
      // `printf %s value` is read as a line and as its words.
      if (word && !/^%\S*$/.test(word)) texts.add(word);
    }
    // The text is one word, as in a file that holds nothing but a key, or `host:port:user:password`.
    const [word = '', another] = [...texts].filter((text) => !/\s/.test(text));
    if (another || [...texts].some((text) => !text.includes(word))) return;
    for (const one of word.split(/[:@]/)) this.learn(one, 'SECRET', false);
  }
}

/**
 * The value of a setting whose name ends at a place of a line: what stands in quotes, or up to a
 * blank, or all of a line that holds nothing else.
 */
function settingAt(line: string, name: number, at: number): string[] {
  // `${NAME:-value}` and `${NAME:=value}`.
  const from = line[at - 1] === ':' && /[-=]/.test(line[at] ?? '') ? at + 1 : at;
  const quoted = textInQuotes(line, from);
  if (quoted) return quoted;
  const rest = line.slice(from, from + LONGEST);
  return [/^[^\s"'`\\]*/, /^[^"'`\\#]*$/]
    .slice(0, line.slice(0, name).trim() ? 1 : 2)
    .map((value) => (value.exec(rest)?.[0] ?? '').replace(CLOSES, ''));
}
