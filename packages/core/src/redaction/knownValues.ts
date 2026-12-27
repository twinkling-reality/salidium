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
import type { StoredNames } from './storedNames.ts';
import {
  ADDRESS,
  CLOSES,
  holdingSecrets,
  LEAST,
  leavesSecretOut,
  linesOf,
  MAKES_NAMES,
  NAMED,
  namesSecret,
  PLACE,
  saysEnough,
  textInQuotes,
  writtenTexts,
} from './writtenValues.ts';

/** So many values of one session are known, and the newest of them stay. */
const MOST_VALUES = 300;
/** What is dropped at once, so that the index is not made anew for each value after the last. */
const DROPPED = 75;
/** A longer one, as a private key, has a form that the rules know again. */
const LONGEST = 1000;
/** Above this size, skip full shell/quote expansion and scan bounded head/tail lines instead. */
const SMALL_LEARN_CHARS = 256 * 1024;
const TAIL_SCAN_CHARS = 256 * 1024;
const HEAD_SCAN_CHARS = 64 * 1024;
const MAX_LINE_SCAN_CHARS = 4096;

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
 * A word with a short number, or a number, also one behind a `v`. Each fits in one way only: with two
 * ways to read `v1`, a list of such parts that ends in something else takes twice as long for each.
 */
const PART_OF_NAME = String.raw`(?:[a-z]+\d{0,3}|v\d{4,}|\d+)`;
/**
 * What a setting that is no secret by its name can hold: `node20-alpine3`, a version, a host with
 * its port, a file, a mail address, a branch such as `feature/V2`, a list, words with blanks, and a
 * setting of its own.
 */
const NAMES_THING = new RegExp(
  [
    `^${PART_OF_NAME}(?:[-_.:@+]${PART_OF_NAME})*$`,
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
  return saysEnough(value);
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
  /** When the entry happened that is read now, and the folder it happened in. */
  at = '';
  where = '';
  /**
   * The last entry when this session was loaded again. A name that a hook tells after that can hold
   * a value that was hidden before, which nobody knows until the files are read again.
   */
  loadedAt = '';
  /** The folders and files that the session has stored, once somebody asked. Most never need them. */
  names: StoredNames | undefined;
  /** Reads those from the session. */
  readNames: (() => StoredNames) | undefined;
  /** How many values were learned so far. */
  learned = 0;
  /** With the label of the placeholder, the oldest first. */
  private readonly labels = new Map<string, string>();
  /** The label that a value had in the store before anybody remembered it. */
  private readonly storedLabels = new Map<string, string>();
  /** When the entry happened that said of a value that it is hidden. */
  private readonly since = new Map<string, string>();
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
    if (this.labels.has(value)) {
      // The files of a session can be read in another order than they were written.
      if (this.at < (this.since.get(value) ?? '')) this.since.set(value, this.at);
      return;
    }
    if (!isWorthKnowing(value, isSecret)) return;
    const { at, loadedAt } = this;
    if (!isSecret && this.isNamed(value, loadedAt && loadedAt < at ? `${loadedAt}~` : at)) return;
    if (this.folder.split(/[\\/]/).some((name) => inOneWord(name) === inOneWord(value))) return;
    if (this.labels.size === MOST_VALUES) {
      const [dropped, kept] = [[...this.labels].slice(0, DROPPED), [...this.labels].slice(DROPPED)];
      this.isWhole = false;
      this.labels.clear();
      for (const [value] of dropped) this.since.delete(value);
      this.starts = new Map();
      this.places.fill(0);
      for (const one of kept) this.add(...one);
    }
    // One that is cut out of a text would keep all of that text in memory.
    const one = JSON.parse(JSON.stringify(value)) as string;
    this.add(one, this.storedLabels.get(one) ?? label);
    this.since.set(one, this.at);
    this.learned += 1;
  }

  /** The values that were learned last. */
  newest(count: number): string[] {
    return count > 0 ? [...this.labels.keys()].slice(-count) : [];
  }

  /** Two labels for one value would be two names for one file. */
  labelAs(value: string, label: string): void {
    if (this.labels.has(value)) this.labels.set(value, label);
    else this.storedLabels.set(value, label);
  }

  /**
   * Whether a path with a value in it stays open, because the session stored it so before the value
   * was known, or before it was loaded again. Hidden now, the page would have that file twice. A new
   * file in such a folder is one too, unless only a `known` one counts.
   */
  isOpenPath(path: string, value: string, known = false): boolean {
    const [since = '', loaded] = [this.since.get(value), `${this.loadedAt}~`];
    const before = this.loadedAt && since < loaded ? loaded : since;
    return this.storedNames()?.hasPath(path, before, known ? '' : value) === true;
  }

  /** Whether the session has stored the folders and files of a path that have a text in their name. */
  isStored(path: string, text: string): boolean {
    return this.storedNames()?.hasPath(path, '~', text) === true;
  }

  /** Whether the session has stored a value as the name of a folder or a file before a moment. */
  isNamed(value: string, before = '~'): boolean {
    for (const name of this.storedNames()?.namesWith(value, before) ?? [])
      for (let from = name.indexOf(value); from >= 0; from = name.indexOf(value, from + 1))
        if (standsAlone(name, from, from + value.length)) return true;
    return false;
  }

  private storedNames(): StoredNames | undefined {
    this.names ??= this.readNames?.();
    return this.names;
  }

  /** Learns what a command writes into a sensitive file. */
  learnWritten(command: string): void {
    this.read(command, () => {
      const names = namesIn(command);
      const texts = writtenTexts(command);
      const held = holdingSecrets(command, texts);
      const isGiven = texts.some((lines) => [...lines].some(leavesSecretOut));
      for (const lines of texts) this.learnLines(lines, names, held, isGiven);
    });
  }

  /**
   * Learns the values of a text of which nothing is stored, as of an `.env` that a command printed.
   * One word alone is what the command asked for: `grep API_KEY .env | cut -d= -f2`.
   */
  learnFrom(text: string, command = ''): void {
    this.read(text, () => {
      if (text.length > SMALL_LEARN_CHARS) {
        this.learnFromLarge(text);
        return;
      }
      const one = text.trim();
      const isAsked =
        !/\s/.test(one) &&
        [...command.matchAll(/[A-Za-z_]\w*/g)].some(([name]) => namesSecret(name, one));
      // As `openssl rand -hex 32` makes one. A commit has 40 such signs.
      const isKey = /^[\da-f]{32,}$/i.test(one) && one.length !== 40;
      if (isAsked || isKey) this.learn(withoutQuotes(one));
      this.learnLines(linesOf(text), namesIn(text));
    });
  }

  /**
   * Scans a large withheld buffer without shell-word expansion or repeated index rebuilds once the
   * 300-value cap is reached, checking the newest tail lines first and the head if room remains.
   */
  private learnFromLarge(text: string): void {
    const tail = new KnownValues();
    tail.folder = this.folder;
    const tailLines: string[] = [];
    let end = text.length;
    let scanned = 0;
    while (end > 0 && scanned < TAIL_SCAN_CHARS && tail.size < MOST_VALUES) {
      const nl = text.lastIndexOf('\n', end - 1);
      const lineStart = nl >= 0 ? nl + 1 : 0;
      const lineEnd = end;
      end = nl >= 0 ? nl : 0;
      const rawLen = lineEnd - lineStart;
      scanned += rawLen + 1;
      const line =
        rawLen <= MAX_LINE_SCAN_CHARS
          ? text.slice(lineStart, lineEnd)
          : text.slice(lineEnd - MAX_LINE_SCAN_CHARS, lineEnd);
      if (!line) continue;
      const before = tail.size;
      tail.learnLines([line], new Set());
      if (tail.size > before) tailLines.push(line);
    }
    const headLines: string[] = [];
    if (end > 0 && tail.size < MOST_VALUES) {
      let pos = 0;
      const limit = Math.min(end, HEAD_SCAN_CHARS);
      while (pos < limit && tail.size < MOST_VALUES) {
        const nl = text.indexOf('\n', pos);
        const lineEnd = nl >= 0 && nl < end ? nl : end;
        const rawLen = lineEnd - pos;
        const line =
          rawLen <= MAX_LINE_SCAN_CHARS
            ? text.slice(pos, lineEnd)
            : text.slice(pos, pos + MAX_LINE_SCAN_CHARS);
        pos = lineEnd + 1;
        if (!line) continue;
        const before = tail.size;
        tail.learnLines([line], new Set());
        if (tail.size > before) headLines.push(line);
      }
    }
    const ordered = [...headLines, ...tailLines.reverse()];
    if (ordered.length > 0) this.learnLines(ordered, namesIn(ordered.join('\n')));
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

  /**
   * `names` are those of a user, a database or a project, which are often the password too. `held`:
   * the variables that hold a secret. `isGiven`: one stands alone, as what a function is given.
   */
  private learnLines(
    lines: Iterable<string>,
    names: ReadonlySet<string>,
    held: ReadonlySet<string> = new Set(),
    isGiven = false,
  ): void {
    for (const line of lines) {
      for (const { 0: whole, 1: name = '', index } of line.matchAll(NAMED))
        for (const value of settingAt(line, index, index + whole.length)) {
          const isSecret = (namesSecret(name, value) && !OPEN_KEY.test(name)) || held.has(name);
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
      const word = withoutQuotes(line.trim());
      if (/\s/.test(word)) continue;
      const isSecret = isGiven && !PLACE.test(word) && !NAMES_THING.test(word) && !names.has(word);
      for (const one of word.split(/[:@]/)) this.learn(one, 'SECRET', isSecret);
    }
  }
}

/** With them it would be another value than the same one without. */
function withoutQuotes(word: string): string {
  const [, , inside] = /^(["'`])(.*)\1$/.exec(word) ?? [];
  return inside === undefined ? word : withoutQuotes(inside);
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
