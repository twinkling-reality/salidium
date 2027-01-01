/** Files that stand in for the real ones in tests. Without its folder one reads as the real file. */
const STAND_INS = new Set(['__mocks__', '__fixtures__', 'mocks', 'fixtures', 'fakes', 'stubs']);
/** Names that many files of a project have. Only the folder says which of them it is. */
const COMMON = /^(index|mod|page|layout|route|__init__)\.\w+$|^package\.json$/;

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * What files are called in a line: by their name. The folder stands before it where the name alone
 * would mislead: where two of them share it, and where it says too little or something else.
 */
export function fileNames(paths: readonly string[]): (path: string) => string {
  const times = new Map<string, number>();
  for (const path of paths) times.set(baseOf(path), (times.get(baseOf(path)) ?? 0) + 1);
  return (path) => {
    const name = baseOf(path);
    const folder = path.split('/').at(-2) ?? '';
    const isAlone = (times.get(name) ?? 0) < 2 && !COMMON.test(name) && !STAND_INS.has(folder);
    return isAlone || !folder ? name : `${folder}/${name}`;
  };
}
