/**
 * How these files or folders are called in one list: by their own name, and where several have the
 * same one, with as much of the path before it as tells them apart. Editors name their tabs so.
 */
export function namesOf(paths: Iterable<string>): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  let left = [...new Set(paths)];
  for (let parts = 1; left.length > 0; parts += 1) {
    const ends = left.map((path) => [path, path.split('/').slice(-parts).join('/')] as const);
    const times = new Map<string, number>();
    for (const [, end] of ends) times.set(end, (times.get(end) ?? 0) + 1);
    const isSure = ([path, end]: readonly [string, string]) => times.get(end) === 1 || end === path;
    for (const one of ends) if (isSure(one)) names.set(...one);
    left = ends.filter((one) => !isSure(one)).map(([path]) => path);
  }
  return names;
}

/** Files that stand in for the real ones in tests. Without its folder one reads as the real file. */
const STAND_INS = new Set(['__mocks__', '__fixtures__', 'mocks', 'fixtures', 'fakes', 'stubs']);
/** Names that many files of a project have. Only the folder says which of them it is. */
const COMMON = /^(index|mod|page|layout|route|__init__)\.\w+$|^package\.json$/;

/** What a file is called in a line. Its folder stands before it, too, where its name says too little. */
export function fileNames(paths: Iterable<string>): (path: string) => string {
  const names = namesOf(paths);
  return (path) => {
    const [own = path, folder] = path.split('/').toReversed();
    const name = names.get(path) ?? own;
    const isPoor = !name.includes('/') && (COMMON.test(name) || STAND_INS.has(folder ?? ''));
    return isPoor && folder ? `${folder}/${name}` : name;
  };
}
