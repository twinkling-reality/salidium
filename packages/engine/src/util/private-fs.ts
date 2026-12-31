/**
 * Private filesystem helpers (0700 directories, 0600 atomic files without following symlinks).
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeSync,
} from 'node:fs';

/** Opens a file to read it: a link is not followed, and a pipe in its place does not make it wait. */
export const READ_NO_LINK =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/** Whether this user owns it, and nobody else has any of the rights in `mode`. */
function onlyThisUser(stat: Stats, mode: number): boolean {
  const uid = process.getuid?.();
  return (uid === undefined || stat.uid === uid) && (stat.mode & mode) === 0;
}

/** A regular file of this user that nobody else can read or write. */
export function isPrivateFile(stat: Stats | undefined): boolean {
  return stat !== undefined && stat.isFile() && onlyThisUser(stat, 0o077);
}

/** Whether only this user can put files into a folder. */
export function isPrivateFolder(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory() && onlyThisUser(stat, 0o022);
}

/**
 * Creates the folder if needed and confirms it is a real folder (not a symlink) owned by this user
 * with mode 0700.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error('the data folder is not a private folder owned by this user');
  }
  if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/**
 * Writes a file with mode 0600 through a fresh temporary file (`wx`, so an existing file or symlink
 * is never opened) renamed into place. A symlink at the target is replaced, not followed.
 */
export function writePrivateFile(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temp);
    throw error;
  }
  closeSync(fd);
  renameSync(temp, path);
}
