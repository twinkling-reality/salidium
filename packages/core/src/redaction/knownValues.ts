import { spend, withinSteps } from '../shell/readingSteps.ts';
import {
  decoded,
  EXAMPLE_WORDS,
  isAbout,
  isPlainSetting,
  isRandom,
  NAMES_PLACE,
  namesIn,
} from './redactText.ts';
import {
  ADDRESS,
  BETWEEN_WORDS,
  CLOSES,
  isDistinctive,
  isUnusual,
  LEAST,
  linesOf,
  MAKES_NAMES,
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
/** `-p` of `mysql`, which has the password behind it without a blank. */
const ENDS_BEFORE = /(?:^|\s)["']?-[a-z]$/i;
/** So far it is looked for the end of a word. */
const NEAR = 12;

/** `corner-shop`, `Corner Shop` and `CornerShop` are the same name. */
const inOneWord = (name: string): string => name.toLowerCase().replace(/[-_.\s]/g, '');

/** Whether a value stands there as a whole. */
function standsAlone(text: string, from: number, to: number): boolean {
  const before = text.slice(Math.max(0, from - NEAR), from);
  if (GOES_BEFORE.test(before) && !ENDS_BEFORE.test(before)) return false;
  return !GOES_ON.test(text.slice(to, to + NEAR));
}

/**
 * What a setting that is no secret by its name can hold: `node20-alpine3`, a version, a host with
 * its port, a file, a mail address, a branch such as `feature/V2`, a list, words with blanks, and a
 * setting of its own.
 */
const NAMES_THING = new RegExp(
  [
    String.raw`^(?:[a-z]+\d{0,3}|v?\d+)(?:[-_.:@+](?:[a-z]+\d{0,3}|v?\d+))*$`,
    String.raw`^[\w.-]+\.(?:[a-z]{2,10}|[a-z]\d{1,2})(?::\d+)?$`,
    '@.*[.]',
    '(?:^|/)@?[a-z][a-z.-]*(?:/|$)',
    '[\\s,;$]',
    String.raw`^[^\s=]*\w=[^=]`,
  ].join('|'),
);
/** The name of a key that is known to everybody, or that finds something in a store. */
const OPEN_KEY = /(?:cache|public|primary|foreign|sort|partition|storage)_?key$/i;

/** What stands in a password, and in no name of anything: `JdDY!uSLCa`. */
const HAS_SIGN = /[A-Za-z\d][!^"][A-Za-z\d]/;

/**
 * Whether a value is worth to be known for the rest of a session. An ordinary word such as
 * `production` or `test1234` stands in many places that have nothing to do with the secret. What
 * nobody called a secret has to look like one.
 */
function isWorthKnowing(value: string, isSecret: boolean): boolean {
  if (value.length < LEAST || value.length > LONGEST) return false;
  // A name of which others are made, or what a shell puts there later.
  if (MAKES_NAMES.test(value) || /^`|\$[({]/.test(value)) return false;
  if (EXAMPLE_WORDS.test(value.replace(/[\d\W_]+$/, ''))) return false;
  if (isSecret ? NAMES_PLACE.test(value) : PLACE.test(value) || NAMES_THING.test(value))
    return false;
  if (!isSecret && !isRandom(value) && !HAS_SIGN.test(value)) return false;
  // A variable, which can also be the begin of a password.
  if (/^\$\w+$/.test(value) && !isRandom(value)) return false;
  if (isPlainSetting(value)) return false;
  // With a `=` or a `#` behind a blank it is the rest of a line, not one value.
  return BETWEEN_WORDS.test(value)
    ? isUnusual(value) && !/\s.*[=#]/.test(value)
    : isDistinctive(value);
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
  /** The number that the placeholder of each secret has, by its label and a hash. */
  readonly numbers = new Map<string, number>();
  /** How many values were learned so far. */
  learned = 0;
  /** With the label of the placeholder, the oldest first. */
  private readonly labels = new Map<string, string>();
  /** The values by their first letters, the longest first. */
  private starts = new Map<string, string[]>();
  /** For three letters, how far behind the begin of a value they stand, as one bit for each. */
  private places = new Uint8Array(0);

  get size(): number {
    return this.labels.size;
  }

  /** Remembers a value that was hidden, unless too many other texts would be hidden with it. */
  learn(value: string, label = 'SECRET', isSecret = true): void {
    // Some ten patterns read it.
    spend(10 * value.length);
    if (this.labels.has(value) || !isWorthKnowing(value, isSecret)) return;
    if (this.folder.split(/[\\/]/).some((name) => inOneWord(name) === inOneWord(value))) return;
    if (this.labels.size === MOST_VALUES) {
      const kept = [...this.labels].slice(DROPPED);
      this.isWhole = false;
      this.labels.clear();
      this.starts = new Map();
      this.places.fill(0);
      for (const one of kept) this.add(...one);
    }
    // One that is cut out of a text would keep all of that text in memory.
    this.add(JSON.parse(JSON.stringify(value)) as string, label);
    this.learned += 1;
  }

  /** Learns what a command writes into a sensitive file. */
  learnWritten(command: string): void {
    this.read(command, () => {
      const names = namesIn(command);
      for (const lines of writtenTexts(command)) this.learnLines(lines, names);
    });
  }

  /**
   * Learns the values of a text of which nothing is stored, as of an `.env` that a command printed.
   * One word alone is what the command asked for: `grep API_KEY .env | cut -d= -f2`.
   */
  learnFrom(text: string, command = ''): void {
    this.read(text, () => {
      const one = text.trim();
      const isAsked =
        !/\s/.test(one) &&
        [...command.matchAll(/[A-Za-z_]\w*/g)].some(([name]) => namesSecret(name, one));
      // As `openssl rand -hex 32` makes one. A commit has 40 such signs.
      const isKey = /^[\da-f]{32,}$/i.test(one) && one.length !== 40;
      if (isAsked || isKey) this.learn(one);
      this.learnLines(linesOf(text), namesIn(text));
    });
  }

  /** For somebody who looks at one record or one conversation and teaches the session nothing. */
  copy(): KnownValues {
    const copy = new KnownValues();
    copy.folder = this.folder;
    copy.isWhole = this.isWhole;
    for (const one of this.labels) copy.add(...one);
    for (const [secret, number] of this.numbers) copy.numbers.set(secret, number);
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
        const values = this.starts.get(text.slice(start, start + LEAST));
        if (!values || !standsAlone(text, start, text.length)) continue;
        const one = values.find((value) => {
          spend(value.length);
          left -= value.length;
          const end = start + value.length;
          return left < 0 || (text.startsWith(value, start) && standsAlone(text, start, end));
        });
        if (one === undefined) continue;
        const end = Math.min(start + one.length, text.length);
        const secret = left < 0 ? text.slice(start, end) : one;
        found.push({ start, end, label: this.labels.get(one) ?? 'SECRET', secret });
        hiddenTo = Math.max(hiddenTo, end);
      }
      if (left < 0) at = Math.max(at, hiddenTo - STEP);
    }
    return found;
  }

  private add(value: string, label: string): void {
    if (this.places.length === 0) this.places = new Uint8Array(PLACES);
    this.labels.set(value, label);
    const start = value.slice(0, LEAST);
    const values = [...(this.starts.get(start) ?? []), value];
    this.starts.set(
      start,
      values.sort((a, b) => b.length - a.length),
    );
    for (let behind = 0; behind < STEP; behind++) {
      const place = placeOf(value, behind);
      this.places[place] = (this.places[place] ?? 0) | (1 << behind);
    }
  }

  private read(text: string, learn: () => void): void {
    try {
      withinSteps(text.length, learn);
    } catch {
      // What takes too long to read is withheld and teaches nothing more.
    }
  }

  /** `names` are those of a user, a database or a project, which are often the password too. */
  private learnLines(lines: Iterable<string>, names: ReadonlySet<string>): void {
    for (const line of lines) {
      for (const { 0: whole, 1: name = '', index } of line.matchAll(NAMED))
        for (const value of settingAt(line, index, index + whole.length)) {
          const isSecret = namesSecret(name, value) && !OPEN_KEY.test(name);
          if (isSecret || !isAbout(name.replace(/([a-z\d])(?=[A-Z])/g, '$1_')))
            this.learn(value, 'SECRET', isSecret && !names.has(value));
        }
      for (const [, , password = ''] of line.matchAll(ADDRESS))
        for (const one of [password, decoded(password)])
          this.learn(one, 'SECRET', !names.has(password));
      for (const [, password = ''] of line.matchAll(IN_NETRC)) this.learn(password);
      const [, password] = PGPASS.exec(line) ?? [];
      if (password) this.learn(password.replace(/\\([:\\])/g, '$1'));
      // A line that holds nothing but a value, as when the names were cut off.
      const word = line.trim();
      if (!/\s/.test(word)) for (const one of word.split(/[:@]/)) this.learn(one, 'SECRET', false);
    }
  }
}

/** `login anna password value`, also over several lines. */
const IN_NETRC = /(?:^|\s)password[ \t]+(\S+)/g;
/** `host:port:database:user:password`. */
const PGPASS = /^[^\s:]+:(?:\d{1,5}|\*):[^\s:]+:[^\s:]+:(\S+)$/;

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
    .map((value) => {
      const found = value.exec(rest)?.[0] ?? '';
      let to = found.length;
      while (to > 0 && CLOSES.test(found[to - 1] ?? '')) to -= 1;
      return found.slice(0, to);
    });
}
