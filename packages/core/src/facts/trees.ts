import { ownEntry } from '../state/keyedRecord.ts';
import type { RunState } from '../state/runState.ts';
import { isWithinFolder } from '../verification/folders.ts';
import { isAbsolute } from './answerText.ts';

// A project can have several working trees. An agent makes one for itself or for a helper, and what
// it changes there stands in no file of the first.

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

const isSame = (a: string, b: string) => isWithinFolder(a, b) && isWithinFolder(b, a);

export function treesOf({ cwd, repoRoot, worktree, files, fileLocations }: RunState): Trees {
  // The state takes the last changed file for the place of the session, also when a helper changed it.
  const isOwn = worktree && (!cwd || isWithinFolder(worktree.root, cwd));
  const folder = repoRoot ?? cwd;
  const own: Tree = isOwn
    ? { root: worktree.root, main: worktree.mainRoot }
    : { root: folder, main: madeIn(folder)?.main ?? folder };

  const treeOf = (path: string): Tree | undefined => {
    const at = ownEntry(fileLocations, path);
    if (at) return { root: at.root, main: at.mainRoot ?? at.root };
    const isInMain = own.main !== '' && isWithinFolder(own.main, path);
    return madeIn(path) ?? (isInMain ? { root: own.main, main: own.main } : undefined);
  };
  const besides = (root: string) => (path: string) => {
    const tree = isAbsolute(path) ? treeOf(path) : undefined;
    return tree && isSame(tree.main, own.main) && !isSame(tree.root, root) ? tree.root : undefined;
  };

  const sure = Object.values(files).filter(({ inferred }) => !inferred);
  const isHere = sure.some(({ path }) => !isAbsolute(path) || isWithinFolder(own.root, path));
  const [last] = isHere
    ? []
    : sure
        .toSorted((a, b) => b.lastChangeSeq - a.lastChangeSeq)
        .flatMap(({ path }) => besides(own.root)(path) ?? []);
  const root = last ?? own.root;
  return { root, isOther: last !== undefined, otherOf: besides(root) };
}
