import { readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';

interface RegisteredRepository {
  realRoot: string;
  trustZone?: string;
  ndaLock?: boolean;
}

/**
 * Whether the Explorer's findings may be added to what is said about a session: to a brief, and to
 * a question that goes to a model.
 *
 * The Explorer matches a session to a repository by folder, also when the repository lies below the
 * folder the session runs in. An agent started above the repositories of several clients would get
 * the findings of whichever was looked at last. So the session has to run inside the repository,
 * nothing registered below it may be a candidate, and no candidate may be locked or belong to
 * another trust zone.
 */
export function structuralFindingsAllowed(home: string, folder: string | undefined): boolean {
  if (!folder) return false;
  let runsIn: string;
  let registered: unknown;
  try {
    runsIn = realpathSync.native(folder);
    registered = JSON.parse(readFileSync(join(home, 'engine', 'explorer-repos.json'), 'utf8'));
  } catch {
    return false;
  }
  if (!Array.isArray(registered)) return false;
  const within = (path: string, root: string) => path === root || path.startsWith(root + sep);
  const candidates = (registered as RegisteredRepository[]).filter(
    (repo) =>
      typeof repo?.realRoot === 'string' &&
      (within(runsIn, repo.realRoot) || within(repo.realRoot, runsIn)),
  );
  return (
    candidates.length > 0 &&
    candidates.every(
      (repo) =>
        within(runsIn, repo.realRoot) &&
        repo.ndaLock !== true &&
        repo.trustZone === candidates[0]?.trustZone,
    )
  );
}
