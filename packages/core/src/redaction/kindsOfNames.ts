/*
 * Names that no rule can tell apart. A loop in a loop makes thousands of them, and to ask about each
 * takes too long, while almost all differ only where no rule looks: what is right for
 * `out/a17-b3.log` is right for `out/a18-b4.log`.
 */

/** A set of letters as `[ab]`, a name whose value is not known, or a run of letters and digits. */
const PIECE = /\[[^\]]*\]|\$\{?\w*|[a-z0-9]+/gi;
/** Beside one of these a run can still go on, as in `cred{entials,s}`, or stands for others. */
const OPENS_BEHIND = /[*?[{},$]/;
const OPENS_BEFORE = /[*?\]{},]/;

/**
 * Gives one name for each kind, the first. `words` holds all that the rules look for in a name: a
 * run that is none of these words can stand for any other such, apart from what it holds of them.
 * The runs in `whole` are told apart from all others.
 */
export function kindsOfNames(
  words: string,
): (names: readonly string[], whole?: ReadonlySet<string>) => string[] {
  const known = new Set(words.toLowerCase().match(/[a-z0-9]+/g));
  const long = [...known].filter((word) => word.length > 2).sort((a, b) => b.length - a.length);
  const held = new RegExp(`(${long.join('|')})`, 'i');
  const [parts, starts, ends] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const word of known)
    for (let from = 0; from < word.length; from++) {
      starts.add(word.slice(0, from + 1));
      ends.add(word.slice(from));
      for (let to = from + 1; to <= word.length; to++) parts.add(word.slice(from, to));
    }

  const signOf = (run: string, isOpenBefore: boolean, isOpenBehind: boolean): string => {
    const low = run.toLowerCase();
    if (known.has(low) || ((isOpenBefore || isOpenBehind) && parts.has(low))) return run;
    const cuts = Array.from(low, (_, i) => i);
    // One that goes on can become one of the words together with what follows.
    const last = cuts.find((i) => isOpenBehind && starts.has(low.slice(i)));
    const first = cuts.findLast((i) => isOpenBefore && ends.has(low.slice(0, i)));
    return [
      ...run.split(held).map((part, i) => (i % 2 === 1 ? part : part && '\0')),
      last === undefined ? '' : `\0>${run.slice(last)}`,
      first === undefined ? '' : `\0<${run.slice(0, first)}`,
    ].join('');
  };

  return (names, whole) => {
    const signs = new Map<string, string>();
    const kinds = new Map<string, string>();
    for (const name of names) {
      const kind = name.normalize('NFKC').replace(PIECE, (run, at: number, all: string) => {
        const [before = '', behind = ''] = [all[at - 1], all[at + run.length]];
        // One letter before a colon is a drive.
        const isDrive = run.length === 1 && behind === ':';
        if (isDrive || whole?.has(run) || /^[[$]/.test(run)) return run;
        const [isOpenBefore, isOpenBehind] = [OPENS_BEFORE.test(before), OPENS_BEHIND.test(behind)];
        const key = `${isOpenBefore ? '<' : ''}${run}${isOpenBehind ? '>' : ''}`;
        const sign = signs.get(key) ?? signOf(run, isOpenBefore, isOpenBehind);
        signs.set(key, sign);
        return sign;
      });
      if (!kinds.has(kind)) kinds.set(kind, name);
    }
    return [...kinds.values()];
  };
}
