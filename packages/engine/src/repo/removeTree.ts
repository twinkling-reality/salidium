/** Deletes as much of a folder as the system allows, and says in words what stays and why. */
import { lstatSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const WHY: Record<string, string> = {
  EPERM: 'the system does not allow it',
  EACCES: 'the permission is missing',
  EBUSY: 'another program uses it',
  ETXTBSY: 'another program uses it',
  EROFS: 'the disk can only be read',
  ENOSPC: 'the disk is full',
  EDQUOT: 'the disk is full',
  EIO: 'the disk has an error',
  ENOTEMPTY: 'something new was written there',
  EISDIR: 'it is a folder',
  ERR_FS_EISDIR: 'it is a folder',
};

/** The reason of an error from the file system or a database. */
function why(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  const words = code === undefined ? undefined : WHY[code];
  return words ? `${words}, ${code}` : (message ?? String(error));
}

const MAX_NAMED = 3;

/** Something could not be deleted. The message names it, for the person who wanted it gone. */
export class NotRemovedError extends Error {
  constructor(left: readonly { path: string; error: unknown }[]) {
    const named = left
      .slice(0, MAX_NAMED)
      .map(({ path, error }) => `${path} (${why(error)})`)
      .join(', ');
    super(left.length > MAX_NAMED ? `${named}, and ${left.length - MAX_NAMED} more` : named);
    this.name = 'NotRemovedError';
  }
}

/** What stays, as one part of a sentence. */
export function notRemoved(what: string, error: unknown): string {
  if (error instanceof NotRemovedError) return `${what}: ${error.message}`;
  const { path } = error as NodeJS.ErrnoException;
  return path ? `${what}: ${path} (${why(error)})` : `${what} (${why(error)})`;
}

/** One that stays does not keep the others: a folder is gone through, and what is left is thrown. */
export function removeTree(...paths: readonly string[]): void {
  const left: { path: string; error: unknown }[] = [];
  /** Whether nothing is there any more. */
  const remove = (path: string): boolean => {
    let problem: unknown;
    try {
      rmSync(path, { recursive: true, force: true });
      return true;
    } catch (error) {
      problem = error;
    }
    let below: string[] = [];
    try {
      if (lstatSync(path).isDirectory()) below = readdirSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    }
    if (below.length > 0) {
      if (!below.map((name) => remove(join(path, name))).every(Boolean)) return false;
      try {
        rmdirSync(path);
        return true;
      } catch (error) {
        problem = error;
      }
    }
    left.push({ path, error: problem });
    return false;
  };
  for (const path of paths) remove(path);
  if (left.length > 0) throw new NotRemovedError(left);
}
