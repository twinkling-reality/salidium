import { type Stats, statSync } from 'node:fs';
import { storePathOf } from '../ingest/storeCursors.ts';
import type { SourceCursor } from './salidiumStore.ts';

type ReadUpTo = Pick<SourceCursor, 'path' | 'inode' | 'byteOffset'>;

/** What a file is now, or undefined when it is gone. One that cannot be looked at throws. */
function present(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Runs a comparison that decides whether to delete: what cannot be looked at may hold work. */
function orUnknown(compare: () => boolean): boolean {
  try {
    return compare();
  } catch {
    return true;
  }
}

/**
 * Whether the agent wrote to a session's file after `since` and Salidium has not read that. The
 * store then still dates the session by the last record it read. A cursor in a provider's database
 * names no file, and the answer for it is no.
 */
export function hasUnreadWork(source: ReadUpTo, since: string): boolean {
  return orUnknown(() => {
    const file = present(source.path);
    if (!file || file.mtimeMs < Date.parse(since)) return false;
    return (
      file.size !== source.byteOffset || (source.inode !== undefined && file.ino !== source.inode)
    );
  });
}

/**
 * Whether a session was read from a provider's database that was written after `since`. Only a
 * running Salidium, which reads the database first, can tell whether that was work in this session.
 */
export function inDatabaseUsedSince(source: ReadUpTo, since: string): boolean {
  return orUnknown(() => {
    if (present(source.path)) return false;
    const database = storePathOf(source.path);
    if (database === source.path) return false;
    return [database, `${database}-wal`].some(
      (path) => (present(path)?.mtimeMs ?? 0) >= Date.parse(since),
    );
  });
}
