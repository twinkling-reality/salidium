import type { NamedFiles } from '@salidium/protocol';
import { ownEntry } from '../state/keyedRecord.ts';
import type { FileState, RunState } from '../state/runState.ts';
import { isElsewhere, isWithinFolder, pathBelow } from '../verification/folders.ts';
import { isAbsolute } from './answerText.ts';

// A project can have several working trees. An agent makes one for itself or for a helper, and what
// it changes there stands in no file of the first.

/** The name of a file as the page has it: from the folder of the session on. */
export const pathIn = ({ cwd }: Pick<RunState, 'cwd'>, path: string): string => {
  const out = cwd && isWithinFolder(cwd, path) ? pathBelow(cwd, path) : path;
  return out.replace(/^\/private(?=\/tmp(?:\/|$))/, '');
};

/** So many paths stand in a sentence about files. */
const PATHS = 3;

export function namedOf(state: RunState, files: readonly FileState[]): NamedFiles | undefined {
  const paths = files.slice(0, PATHS).map(({ path }) => pathIn(state, path));
  return files.length ? { files: files.length, paths } : undefined;
}

/** A working tree and the first one of the same project. */
interface Tree {
  root: string;
  main: string;
}

export interface Trees {
  /** The working tree of which the page tells. */
  root: string;
  /** The session took place in another one, and changed nothing there. */
  isOther: boolean;
  /** The root of another working tree of this project, when the path lies in one. */
  otherOf(path: string): string | undefined;
}

/** Where the programs of agents make them. */
const MADE = /^(.*)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+(?=\/|$)/;

function madeIn(path: string): Tree | undefined {
  const [root, main] = MADE.exec(path.replaceAll('\\', '/')) ?? [];
  return root && main ? { root, main } : undefined;
}

/** The folder of the project, also of a copy of it that an agent made and whose main one is not recorded. */
export const projectFolder = (path: string): string => madeIn(path)?.main ?? path;

/**
 * Whether something took place outside of the working tree of which the page tells. `other`: its root,
 * when that is another one than the session took place in.
 */
export const isApart = (
  state: RunState,
  other: string | undefined,
  folder: string | null | undefined,
): boolean => isElsewhere(other ? { cwd: other } : state, folder);

const isSame = (a: string, b: string) => isWithinFolder(a, b) && isWithinFolder(b, a);

export function treesOf({ cwd, repoRoot, worktree, files, fileLocations }: RunState): Trees {
  // The state takes the last changed file for the place of the session, also when a helper changed it.
  const isOwn = worktree && (!cwd || isWithinFolder(worktree.root, cwd));
  const folder = repoRoot ?? cwd;
  // A session can take place in a part of such a folder, or in a repository of its own inside it.
  const around = madeIn(folder);
  const isPart = around && (!repoRoot || isSame(around.root, repoRoot));
  const own = isOwn
    ? { root: worktree.root, main: worktree.mainRoot }
    : isPart
      ? around
      : undefined;
  const here = isOwn ? worktree.root : folder;
  const main = own?.main ?? folder;

  const treeOf = (path: string): Tree | undefined => {
    const at = ownEntry(fileLocations, path);
    if (at) return { root: at.root, main: at.mainRoot ?? at.root };
    return main && isWithinFolder(main, path) ? { root: main, main } : madeIn(path);
  };
  const besides = (root: string) => (path: string) => {
    const tree = isAbsolute(path) ? treeOf(path) : undefined;
    const isOurs = tree && (isSame(tree.main, main) || isSame(tree.main, here));
    return isOurs && !isSame(tree.root, root) ? tree.root : undefined;
  };

  const sure = Object.values(files).filter(({ inferred }) => !inferred);
  const isHere = sure.some(({ path }) => !isAbsolute(path) || isWithinFolder(here, path));
  const tree = own?.root ?? folder;
  const [last] = isHere
    ? []
    : sure
        .toSorted((a, b) => b.lastChangeSeq - a.lastChangeSeq)
        .flatMap(({ path }) => besides(tree)(path) ?? []);
  return { root: last ?? here, isOther: last !== undefined, otherOf: besides(last ?? tree) };
}
