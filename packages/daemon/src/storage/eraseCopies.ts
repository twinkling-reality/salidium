import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  folderId,
  notRemoved,
  otherWorktrees,
  PortfolioCatalog,
  RegisteredReposError,
  readRegisteredRepos,
  registeredReposPath,
  removeSnapshots,
  removeTree,
  workingTreeTop,
} from '@salidium/engine';
import type { StorageDeletionResult, StorageDeletionScope } from '@salidium/protocol';
import { listOptedInRepositories } from '../projectMap/optIn.ts';
import { eraseExplorerRows } from './eraseOutside.ts';

export interface ErasedCopies {
  /** What stays or went with it, in sentences for the person, each with the way to change that. */
  notes: string[];
  /** What could not be removed. */
  problems: string[];
}

/** Does one part of a deletion, so that one that fails does not keep the others. */
const attemptFor =
  (erased: ErasedCopies) =>
  (what: string, work: () => void): void => {
    try {
      work();
    } catch (error) {
      erased.problems.push(
        error instanceof RegisteredReposError
          ? `${what}. ${error.message}`
          : notRemoved(what, error),
      );
    }
  };

/**
 * Deletes only the copies of the code, which are made again when they are needed. This comes before
 * everything else of a deletion: it needs no room, and gives the rest some on a full disk.
 */
export function eraseCodeCopies(home: string, scope: StorageDeletionScope): ErasedCopies {
  const erased: ErasedCopies = { notes: [], problems: [] };
  const attempt = attemptFor(erased);
  const engine = join(home, 'engine');
  const snapshotsRoot = join(engine, 'snapshots');
  if (scope.kind === 'all') {
    if (!existsSync(engine)) return erased;
    attempt('copies of source code', () => {
      removeTree(snapshotsRoot, join(engine, 'remote'));
      erased.notes.push('The copies of source code are deleted.');
    });
  } else if (scope.kind === 'project' && scope.project !== '') {
    const id = folderId(realPath(scope.project));
    const had = existsSync(join(snapshotsRoot, id));
    attempt('copies of its source code', () => {
      removeSnapshots(snapshotsRoot, id);
      if (had) erased.notes.push('The copies of its source code are deleted.');
    });
  }
  return erased;
}

/** What to say when the folder is one inside a repository, whose copies have the folder of the whole. */
export function insideRepository(project: string): string | undefined {
  if (project === '') return undefined;
  const folder = realPath(project);
  let top: string | null;
  try {
    top = workingTreeTop(folder);
  } catch {
    // There is no git to ask.
    return undefined;
  }
  if (top === null || top === folder) return undefined;
  return `${folder} is a folder inside the repository ${top}, and nothing of that repository is deleted. To delete its copies: npx salidium storage forget --project=${top}`;
}

/** The error of a deletion that stopped after the copies of the code were gone. */
export function stoppedAfterCopies(error: unknown, { notes }: ErasedCopies): Error {
  const reason = error instanceof Error ? error.message : String(error);
  const full = /disk is full|ENOSPC/.test(reason);
  if (notes.length === 0 && !full) return error instanceof Error ? error : new Error(reason);
  const next = full
    ? 'Free some space on the disk, then run the same command again.'
    : 'Run the same command again for the rest.';
  return new Error([`${reason}.`, ...notes, next].join(' '), { cause: error });
}

/**
 * Deletes what the engine keeps of the code itself, which no session has to exist for: the copies of the
 * files, what the catalog read from them and their structure over time. For one project also its entry
 * in the Explorer. Nothing happens for the other scopes.
 */
export function eraseCopies(
  home: string,
  scope: StorageDeletionScope,
  userHome: string,
): ErasedCopies {
  const project = scope.kind === 'project' ? scope.project : '';
  if (scope.kind !== 'all' && project === '') return { notes: [], problems: [] };
  const engine = join(home, 'engine');
  const snapshotsRoot = join(engine, 'snapshots');
  const drift = join(engine, 'drift', 'drift.db');
  const erased = eraseCodeCopies(home, scope);
  const attempt = attemptFor(erased);
  const inCatalog = (work: (catalog: PortfolioCatalog) => void) => {
    const dataDir = join(engine, 'catalog');
    const paths = [join(dataDir, 'catalog.db'), registeredReposPath(engine)];
    if (!paths.some((path) => existsSync(path))) return;
    const catalog = PortfolioCatalog.open({ dataDir, home: userHome, snapshotsRoot });
    try {
      work(catalog);
    } finally {
      catalog.close();
    }
  };

  const root = realPath(project);
  attempt('the list of project maps could not be read', () => {
    // A map was allowed by name, for another tool, so only the command for it takes it away.
    for (const map of listOptedInRepositories(home)) {
      if (scope.kind === 'project' && map.root !== root) continue;
      erased.notes.push(
        `The project map of ${map.root} stays. To delete it: npx salidium map revoke ${map.root}`,
      );
    }
  });
  if (!existsSync(engine)) return erased;
  if (scope.kind === 'all') {
    attempt('Explorer records', () => eraseExplorerRows(drift, 'all'));
    attempt('what the catalog read from repositories', () =>
      inCatalog((catalog) => {
        catalog.clearRepos();
        const folders = catalog.listRoots().length;
        const listed = readRegisteredRepos(registeredReposPath(engine)).size;
        if (folders + listed === 0) return;
        const kept = [
          ...(folders > 0
            ? [`${folders} ${folders === 1 ? 'folder' : 'folders'} of the catalog`]
            : []),
          ...(listed > 0
            ? [
                `${listed} ${listed === 1 ? 'repository' : 'repositories'} in the list of the Explorer`,
              ]
            : []),
        ];
        erased.notes.push(
          `Kept as settings, with paths, trust zones and NDA locks: ${kept.join(' and ')}. To delete these too, run npx salidium stop and then delete the folder ${engine}.`,
        );
      }),
    );
    return erased;
  }

  const inside = insideRepository(project);
  if (inside) erased.notes.push(inside);
  const id = folderId(root);
  attempt('its entries in the catalog and the Explorer', () =>
    inCatalog((catalog) => erased.notes.push(...(catalog.forgetRepo(id)?.notes ?? []))),
  );
  // Each folder has its own copies. Agents often work in one of their own.
  for (const path of otherWorktrees(root)) {
    if (!existsSync(join(snapshotsRoot, folderId(path)))) continue;
    erased.notes.push(
      `Copies of the same code stay for its other folder ${path}. To delete them: npx salidium storage forget --project=${path}`,
    );
  }
  attempt('Explorer records', () => eraseExplorerRows(drift, [id], 'source_id'));
  return erased;
}

/** The answer to a deletion with what is to say about the copies. Asking twice says it once. */
export function withCopies(
  result: StorageDeletionResult,
  { notes, problems }: ErasedCopies,
): StorageDeletionResult {
  const both = (one: readonly string[] | undefined, more: readonly string[]) => [
    ...new Set([...(one ?? []), ...more]),
  ];
  const said = both(result.notes, notes);
  const leftBehind = both(result.leftBehind, problems);
  return {
    ...result,
    ...(said.length > 0 ? { notes: said } : {}),
    ...(leftBehind.length > 0 ? { leftBehind } : {}),
  };
}

/** Its folder may be gone from the disk already. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}
