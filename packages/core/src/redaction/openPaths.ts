import { commandWrites } from '../shell/commandWrites.ts';
import { wholePath } from '../shell/nativePath.ts';

interface Place {
  start: number;
  end: number;
}

type IsOpen = (path: string, value: string, known?: boolean) => boolean;

/** The places of values in one path that stay open. */
export const inOpenPath = <Some extends Place>(
  path: string,
  places: Some[],
  folder: string,
  isOpen: IsOpen,
): Some[] => {
  const whole = wholePath(path, folder);
  return places.filter(({ start, end }) => isOpen(whole, path.slice(start, end)));
};

/** What parts a path in a command from what stands beside it. */
const WORD_ENDS = /[\s"'`;|&<>()=,:]/;
const SHELL_ENDS = /[\s;|&(]/;
const GOES = /\b(?:cd|pushd|popd)\b/;
const GOES_TO = /\b(?:cd|pushd)\s+["']?$/;

/** The letters around a place up to a sign that parts them. */
function wordAt(text: string, { start, end }: Place, parts: RegExp): Place {
  let [from, to] = [start, end];
  while (from > 0 && !parts.test(text[from - 1] ?? '')) from -= 1;
  while (to < text.length && !parts.test(text[to] ?? '')) to += 1;
  return { start: from, end: to };
}

/** `text` with something else at each place. They are in order and apart. */
function filled(text: string, places: Place[], put: (i: number) => string): string {
  let out = '';
  let at = 0;
  for (const [i, { start, end }] of places.entries()) {
    out += text.slice(at, start) + put(i);
    at = end;
  }
  return out + text.slice(at);
}

/**
 * The places of values in a command that belong to the path of a file or a folder, and to one that
 * `isOpen`. A value alone can be the password itself, so it counts only where the command goes into
 * the folder of this name or changes the file. The reader of the shell tells which: a name put in the
 * place of the value comes out in what the command writes, and an output put before a word comes out
 * in the folder that the word is read in.
 */
export function inOpenPaths<Some extends Place>(
  command: string,
  places: Some[],
  folder: string,
  isOpen: IsOpen,
): Some[] {
  const textAt = ({ start, end }: Place) => command.slice(start, end);
  const pathsIn = (text: string) =>
    commandWrites(text, folder).files.flatMap(({ path, movedFrom = path }) => [path, movedFrom]);
  const open = new Set<Place>();
  const NAME = /Place(\d+)Value/g;
  for (const name of new Set(pathsIn(filled(command, places, (i) => `Place${i}Value`)))) {
    const there = [...name.matchAll(NAME)].map(([, i]) => places[Number(i)] as Some);
    let next = 0;
    const path = name.replace(NAME, () => textAt(there[next++] as Some));
    for (const place of there) if (isOpen(path, textAt(place))) open.add(place);
  }
  const words = places.flatMap((place) => {
    const word = wordAt(command, place, WORD_ENDS);
    const isAlone = textAt(word) === textAt(place);
    if (open.has(place) || (isAlone && !GOES_TO.test(command.slice(0, word.start)))) return [];
    const { start } = wordAt(command, word, SHELL_ENDS);
    return [{ place, word, before: { start, end: start } }];
  });
  const folders = new Map<string, string>();
  if (GOES.test(command)) {
    const before = words.map((word) => word.before);
    for (const path of pathsIn(filled(command, before, (i) => ` >./.place${i} `))) {
      const [, where = '', i] = /^(.*[\\/])\.place(\d+)$/.exec(path) ?? [];
      if (i) folders.set(i, where);
    }
  } else for (const i of words.keys()) folders.set(`${i}`, folder);
  for (const [i, { place, word }] of words.entries()) {
    const where = folders.get(`${i}`);
    if (where && isOpen(wholePath(textAt(word), where), textAt(place), true)) open.add(place);
  }
  return places.filter((place) => open.has(place));
}
