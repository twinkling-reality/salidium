import { looksLikeFile } from '../shell/scriptWrites.ts';
import { isWithinFolder, resolveFolder } from '../verification/folders.ts';

// Which files and folders the words of a step of Git are about.

/** A longer command is not read again, and of others so many names. */
export const LONGEST = 20_000;
const NAMES = 200;

/** The words that are neither options nor the values of these options, nor where the output goes. */
export const namesIn = (words: readonly string[], ...valued: string[]) =>
  words.filter(
    (word, n) => !/^-./.test(word) && !valued.includes(words[n - 1] ?? '') && word !== '/dev/null',
  );
export const has = (words: readonly string[], option: RegExp) =>
  words.some((word) => option.test(word));
export const isPath = (word = '') => looksLikeFile(word) || /^\.{1,2}(?:\/|$)|\/$/.test(word);

/** `restore` that takes files out of what is staged. */
export const STAGED = /^(?:-\w*S\w*|--staged)$/;

/** The last commit, by its names. */
export const LAST = /^(?:HEAD|@)$/;

/** The folder in which a step works. Before its verb can stand another one than the current. */
export function folderOf(words: readonly string[], verb: number, here: string): string | null {
  const other = words.indexOf('-C') + 1;
  return other && other < verb ? resolveFolder(here, words[other] ?? '') : here;
}

/** Whether names in a command are a file or a folder over it. Of a pattern both ends count. */
export function reachOf(folder: string, names: readonly string[]) {
  const whole = new Set<string | null>();
  const patterns: Array<[start: string, end: string]> = [];
  for (const name of names.slice(0, NAMES)) {
    const pieces = name.split(/[*?[\]]/);
    const [start = '', end] = [pieces[0], pieces.at(-1)];
    const path = resolveFolder(folder, start || '.');
    if (pieces.length === 1) whole.add(path);
    else patterns.push([`${path}${!start || start.endsWith('/') ? '/' : ''}`, end ?? '']);
  }
  return {
    isNamed: (path: string) => whole.has(path),
    isMeant(path: string) {
      for (let at = path.length; at > 0; at = path.lastIndexOf('/', at - 1)) {
        const over = path.slice(0, at);
        if (whole.has(over)) return isWithinFolder(over, path);
      }
      return patterns.some(([start, end]) => path.startsWith(start) && path.endsWith(end));
    },
  };
}
