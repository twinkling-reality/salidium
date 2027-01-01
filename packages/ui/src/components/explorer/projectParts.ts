import type { Loc } from '@salidium/views';
import type { ChangeReviewDto, GraphSubsystemDto } from '../../api/explorerClient.ts';
import { isToolingSubsystem } from './moduleCopy.ts';

/** Folders that only hold others, and say nothing about what is in them. */
const HOLDERS = new Set(['packages', 'apps', 'crates', 'modules', 'libs', 'src', 'lib', 'source']);
/** So many parts stand on the map at first. */
const MOST = 16;
/** So few are not left out, because the press for them would take as much room as they do. */
const FEW = 2;

const isIn = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** Finds the part in which a file lies: the one that lists it, or else the deepest folder around it. */
export function finderOf(
  parts: readonly GraphSubsystemDto[],
): (path: string) => GraphSubsystemDto | undefined {
  const byFile = new Map(parts.flatMap((part) => part.filePaths.map((path) => [path, part])));
  const deepest = [...parts].sort((a, b) => b.label.length - a.label.length);
  const root = parts.find(({ label }) => label === '(root)');
  return (path) =>
    byFile.get(path) ??
    deepest.find(({ label }) => isIn(path, label)) ??
    (path.includes('/') ? undefined : root);
}

/** What the parts are called: their folder, without the folders that only hold others. */
export function partNames(
  parts: readonly GraphSubsystemDto[],
  whole: boolean,
): ReadonlyMap<string, string> {
  const short = (label: string) => {
    if (label === '(root)') return 'root';
    const own = label.split('/').filter((one) => !HOLDERS.has(one));
    return own.length > 0 ? own.join('/') : label;
  };
  const times = new Map<string, number>();
  for (const { label } of parts) times.set(short(label), (times.get(short(label)) ?? 0) + 1);
  return new Map(
    parts.map(({ id, label }) => {
      const name = short(label);
      return [id, whole || (times.get(name) ?? 0) > 1 ? label : name];
    }),
  );
}

/**
 * The parts that stand on the map. At first these are the first ones of the program itself, without
 * its tests and tools, and those in `always`: what changed, what is chosen, where a way leads.
 */
export function drawnOf(
  parts: readonly GraphSubsystemDto[],
  always: ReadonlySet<string>,
  all: boolean,
): GraphSubsystemDto[] {
  if (all) return [...parts];
  const core = parts.filter((one) => !isToolingSubsystem(one));
  const first = new Set((core.length < 2 ? parts : core).slice(0, MOST));
  const drawn = parts.filter((one) => first.has(one) || always.has(one.id));
  return parts.length - drawn.length <= FEW ? [...parts] : drawn;
}

/** What the files are called where their part is known: their name, or their folder too if two share it. */
export function fileNames(paths: readonly string[]): (path: string) => string {
  const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  const times = new Map<string, number>();
  for (const path of paths) times.set(baseOf(path), (times.get(baseOf(path)) ?? 0) + 1);
  return (path) =>
    (times.get(baseOf(path)) ?? 0) > 1 ? path.split('/').slice(-2).join('/') : baseOf(path);
}

/** So many lines of a file come at first. */
const FIRST = 120;
/** So many lines stand around a change. */
const AROUND = 3;

/** The places in a changed file with what is new in it, or its beginning where lines are only gone. */
export function placesOf({ path, hunks }: ChangeReviewDto['changedFiles'][number]): Loc[] {
  const places = hunks
    .filter(({ afterCount }) => afterCount > 0)
    .map(({ afterStart, afterCount }) => ({
      path,
      startLine: Math.max(1, afterStart - AROUND),
      endLine: afterStart + afterCount - 1 + AROUND,
    }));
  return places.length > 0 ? places : placesIn(path);
}

/** The beginning of a file, or what stands around a line of it. */
export const placesIn = (path: string, line?: number): Loc[] =>
  line === undefined
    ? [{ path, startLine: 1, endLine: FIRST }]
    : [{ path, startLine: Math.max(1, line - 8), endLine: line + 60 }];
