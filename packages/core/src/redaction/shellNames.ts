/*
 * What the names in a command can stand for, as far as its own text tells: variables, the words of
 * a loop, the arguments of its functions. Nothing is run, and one name can stand for several.
 */

/** `$NAME`, `${NAME}`, `${NAME[@]}` and `${NAME:-value}`. */
const REFERENCE = /\$(?:\{(\w+)(?:\[[@*\d]+\])?(?::?[-=]([^{}]*))?\}|(\w+|[@*]))/;
/** What cannot be read, as `$NAME` without a value, `${NAME%.*}` and `$(date)`. */
const UNKNOWN = /\$(?:\{[^{}]*\}|\([^()]*\)|\w+|[@*])/g;
const ASSIGNS = /^([A-Za-z_]\w*)=(.{1,1000})$/s;

const MAX_LENGTH = 4096;
const MAX_NAMES = 60;
const MAX_ROUNDS = 6;

export class ShellNames {
  readonly #values = new Map<string, string[]>();

  /** `NAME=value`, which counts from here on. */
  learn(word: string): void {
    const [, name, value] = ASSIGNS.exec(word) ?? [];
    if (name && value)
      this.#values.set(
        name,
        this.of(value).map((one) => one.slice(0, 1000)),
      );
  }

  /** A name with several values, as of `for name in a b` or `name=(a b)`. */
  learnAll(name: string, words: readonly string[]): void {
    const values = words.flatMap((word) => this.of(word)).slice(0, MAX_NAMES);
    if (values.length > 0) this.#values.set(name, values);
  }

  /**
   * All that a word can stand for. `calls` are the arguments of each call to the function it stands
   * in.
   */
  of(word: string, calls: ReadonlyArray<readonly string[]> = []): string[] {
    if (word.length > MAX_LENGTH || !word.includes('$')) return [word];
    const done: string[] = [];
    let open = [{ read: '', rest: word }];
    for (let round = 0; open.length > 0 && round < MAX_ROUNDS; round += 1) {
      const next: typeof open = [];
      for (const { read, rest } of open) {
        const found = REFERENCE.exec(rest);
        if (!found) {
          done.push(read + rest);
          continue;
        }
        const [all, braced, standard, plain] = found;
        const before = rest.slice(0, found.index);
        const after = rest.slice(found.index + all.length);
        const values = this.#valuesOf(braced ?? plain ?? '', standard, calls);
        if (values.length === 0) next.push({ read: read + before + all, rest: after });
        // A value can hold a name that is only known here, as `file=$3` in a function.
        for (const value of values)
          if (rest.length + value.length > MAX_LENGTH) done.push(read + rest);
          else next.push({ read, rest: before + value + after });
      }
      open = next.slice(0, MAX_NAMES);
    }
    return [...done, ...open.map(({ read, rest }) => read + rest)].slice(0, MAX_NAMES);
  }

  #valuesOf(
    name: string,
    standard: string | undefined,
    calls: ReadonlyArray<readonly string[]>,
  ): string[] {
    let values = this.#values.get(name) ?? [];
    if (/^[@*]$/.test(name)) values = calls.flat();
    else if (/^[1-9]$/.test(name)) values = calls.flatMap((args) => args[Number(name) - 1] ?? []);
    const isAlways = values.length > 0 && values.length >= calls.length;
    return standard === undefined || isAlways ? values : [...values, standard];
  }
}

/** The name with a sign for each part that is not known, as `.env.x` for `.env.$STAGE`. */
export const withUnknown = (name: string): string => name.replace(UNKNOWN, 'x');
