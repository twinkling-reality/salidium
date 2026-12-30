/**
 * How many letters have to be added, left out, exchanged or swapped with their neighbor to make one
 * word out of the other. A swap counts once, because `stauts` is one slip and not two.
 */
function slips(a: string, b: string): number {
  const row = (length: number) => Array.from({ length }, () => 0);
  const table = Array.from({ length: a.length + 1 }, () => row(b.length + 1));
  const at = (i: number, j: number) => table[i]?.[j] ?? 0;
  for (let i = 0; i <= a.length; i++)
    for (let j = 0; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      const line = table[i];
      if (!line) continue;
      line[j] =
        i === 0 || j === 0
          ? i + j
          : Math.min(
              at(i - 1, j) + 1,
              at(i, j - 1) + 1,
              at(i - 1, j - 1) + same,
              ...(swapped ? [at(i - 2, j - 2) + 1] : []),
            );
    }
  return at(a.length, b.length);
}

/**
 * The names that come nearest to a word that is none, nearest first and three at the most. A name that
 * holds the word, as `install-hooks` holds `hooks`, comes before one that only looks like it. When
 * nothing is near, nothing is named: a guess would only lead away.
 */
export function nearest(word: string, names: readonly string[]): string[] {
  const near = names.flatMap((name) => {
    const holds =
      Math.min(word.length, name.length) > 2 && (name.includes(word) || word.includes(name));
    const distance = slips(word.toLowerCase(), name);
    if (!holds && distance > word.length / 2) return [];
    return [{ name, distance, rank: holds ? Math.min(1, distance) : distance }];
  });
  return near
    .sort((a, b) => a.rank - b.rank || a.distance - b.distance || a.name.length - b.name.length)
    .slice(0, 3)
    .map(({ name }) => name);
}

/** The commands in the help that come nearest to a word that is none. */
export function nearestCommands(word: string, help: string): string[] {
  const names = [...help.matchAll(/^ {2}salidium ([a-z][a-z-]*)/gm)].map((m) => m[1] ?? '');
  return nearest(word, [...new Set(names)]);
}
