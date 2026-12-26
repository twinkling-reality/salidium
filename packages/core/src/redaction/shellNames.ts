/*
 * What the names in a command can stand for, as far as its own text tells: variables, the words of
 * a loop, the arguments of its functions. Nothing is run, and one name can stand for several.
 */

import { spend } from '../shell/readingSteps.ts';

/** `$NAME`, `${NAME}`, `${NAME[@]}`, `${NAME:-value}`, and `$1`, which ends behind its digit. */
const REFERENCE =
  /\$(?:\{(\w+|[@*])(?:\[[^\]{}]*\])?(?::?[-=]([^{}]*))?\}|(\d|[A-Za-z_]\w*|[@*]))/g;
/** What cannot be read, as `$NAME` without a value, `${NAME%.*}` and `$(date)`. */
const UNKNOWN = /\$(?:\{[^{}]*\}|\([^()]*\)|\d|\w+|[@*])/g;
/** `NAME=value`, and `NAME+=value`, which puts more behind what is there. */
const ASSIGNS = /^([A-Za-z_]\w*)(\+?)=(.{1,1000})$/s;

const MAX_LENGTH = 4096;
/** Of more names than this one of each kind is asked about. */
const MAX_NAMES = 5000;
/** So many are not even made, and the command is given up: the sensitive file can be among them. */
const MAX_MADE = 100_000;
/** A value can hold a name, whose value can hold a name. */
const MAX_DEPTH = 8;

/** One call of a function: its place, what it is given, and the call around it. */
export interface FunctionCall {
  at: number;
  args: readonly Said[];
  from?: FunctionCall;
}
/** A text of the command, with the call in which it is to be read. */
export interface Said {
  text: string;
  call?: FunctionCall;
}
/** Each call of the function around a command, or one `undefined` outside of all. */
export type Calls = ReadonlyArray<FunctionCall | undefined>;
export const NO_CALL: Calls = [undefined];

export class ShellNames {
  readonly #values = new Map<string, Map<FunctionCall | undefined, Said[]>>();
  readonly #oneOfEachKind: (names: string[], whole: ReadonlySet<string>) => string[];
  readonly #whole = new Set<string>();
  /** How often one name was left for several that no rule can tell apart. */
  leftOut = 0;

  /** `oneOfEachKind` is asked where there are too many. */
  constructor(oneOfEachKind: (names: string[], whole: ReadonlySet<string>) => string[]) {
    this.#oneOfEachKind = oneOfEachKind;
  }

  /** From here on this name is told apart from all others, also while only its start is known. */
  tellApart(name: string): void {
    for (const run of name.match(/[a-z0-9]+/gi) ?? []) {
      for (let end = run.length; end > 0 && !this.#whole.has(run.slice(0, end)); end--) {
        spend(end);
        this.#whole.add(run.slice(0, end));
      }
    }
  }

  /** `NAME=value`, which counts from here on. */
  learn(word: string, calls: Calls): void {
    const [, name, adds, value] = ASSIGNS.exec(word) ?? [];
    if (name && value) this.learnAll(name, [adds ? `\${${name}}${value}` : value], calls);
  }

  /** A name with several values, as of `for name in a b` or `name=(a b)`. */
  learnAll(name: string, words: readonly string[], calls: Calls): void {
    const values = new Map<FunctionCall | undefined, Said[]>();
    // What holds no name is the same in each call.
    for (const call of words.some((word) => word.includes('$')) ? calls : NO_CALL) {
      const said = words.flatMap((word) => {
        const before = this.leftOut;
        const texts = this.of(word, call);
        // Which of them can be left out is only known where they are asked about.
        return this.leftOut > before ? [word] : texts.map((text) => settled(text, name));
      });
      spend(said.length);
      if (said.length > 0)
        values.set(
          call,
          said.map((text) => ({ text, call })),
        );
    }
    if (values.size > 0) this.#values.set(name, values);
  }

  /** All that a word can stand for in one of these calls, or one of each kind if that is too much. */
  ofEach(word: string, calls: Calls): string[] {
    if (!word.includes('$')) return [word];
    let names = new Set<string>();
    let most = MAX_NAMES;
    for (const call of calls) {
      for (const name of this.of(word, call)) names.add(name);
      if (names.size <= most) continue;
      names = new Set(this.#kinds([...names]));
      most = Math.max(MAX_NAMES, 2 * names.size);
    }
    return [...names];
  }

  /** As above, in one call. */
  of(word: string, call?: FunctionCall, depth = 0): string[] {
    if (word.length > MAX_LENGTH || !word.includes('$')) return [word];
    let names = [''];
    let from = 0;
    for (const found of word.matchAll(REFERENCE)) {
      const [all, braced, standard, plain] = found;
      const own = braced ?? plain ?? '';
      const values = this.#valuesOf(own, standard, call, depth);
      const before = word.slice(from, found.index);
      from = found.index + all.length;
      const rest = word.slice(from);
      spend(20 + word.length);
      names = names.map((name) => name + before);
      if (names.length * values.length > MAX_NAMES)
        names = this.#kinds(names.map((name) => name + all + rest)).map((name) =>
          name.slice(0, name.length - all.length - rest.length),
        );
      const count = names.length * values.length;
      spend(count > MAX_MADE ? Number.POSITIVE_INFINITY : count);
      names = names.flatMap((name) =>
        (values.length > 0 ? values : [all]).map(
          (value) =>
            name + (name.length + value.length + rest.length > MAX_LENGTH ? unknown(own) : value),
        ),
      );
    }
    names = names.map((name) => name + word.slice(from));
    return names.length > MAX_NAMES ? this.#kinds(names) : names;
  }

  #kinds(names: string[]): string[] {
    for (const { length } of names) spend(length);
    this.leftOut += 1;
    return this.#oneOfEachKind(names, this.#whole);
  }

  #valuesOf(
    name: string,
    standard: string | undefined,
    call: FunctionCall | undefined,
    depth: number,
  ): string[] {
    const args = call?.args ?? [];
    const said = /^[@*]$/.test(name)
      ? args
      : /^\d+$/.test(name)
        ? args.filter((_, i) => i === Number(name) - 1)
        : this.#saidOf(name, call);
    // A value can hold a name that is only known here.
    const values = said.flatMap((one) =>
      depth < MAX_DEPTH ? this.of(one.text, one.call, depth + 1) : [one.text],
    );
    const canBeEmpty = (value: string) => value.replace(UNKNOWN, '') === '';
    if (standard !== undefined && (values.length === 0 || values.some(canBeEmpty)))
      values.push(...this.of(standard, call, depth + 1));
    return [...new Set(values)];
  }

  /** What a name was set to in this call, or in the one around it, and otherwise in any. */
  #saidOf(name: string, call: FunctionCall | undefined): readonly Said[] {
    const values = this.#values.get(name);
    for (let around = call; values && around; around = around.from) {
      const own = values.get(around);
      if (own) return own;
    }
    const known = values?.get(undefined);
    if (known || !values) return known ?? [];
    const all = [...values.values()].flat();
    values.set(undefined, all);
    return all;
  }
}

/** Stands for what a name was that nobody can tell, so that it is not asked about again. */
const unknown = (name: string): string => `$(${name})`;
const IS_ARGUMENT = /^(?:\d+|[@*])$/;

/**
 * The value of a name in which that name is left, as in the first `o="$o -b"`, or an argument that
 * nobody gave. They say what stood there before, which is not known, and must not be read again as
 * what they name behind it: the value would hold itself.
 */
const settled = (text: string, own: string): string => {
  if (!text.includes('$')) return text;
  spend(text.length);
  return text.replace(REFERENCE, (all, braced?: string, _?: string, plain?: string) => {
    const name = braced ?? plain ?? '';
    return name === own || IS_ARGUMENT.test(name) ? unknown(name) : all;
  });
};

/** The name with a sign for each part that is not known, as `.env.x` for `.env.$STAGE`. */
export const withUnknown = (name: string): string => name.replace(UNKNOWN, 'x');
