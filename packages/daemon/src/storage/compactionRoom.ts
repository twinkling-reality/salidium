import { accessSync, constants, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatBytes } from '@salidium/core';

/** Where SQLite writes its temporary files: the first of its folders that it can write into. */
function temporaryFolder(): string {
  if (process.platform === 'win32') return tmpdir();
  const { SQLITE_TMPDIR, TMPDIR } = process.env;
  for (const folder of [SQLITE_TMPDIR, TMPDIR, '/var/tmp', '/usr/tmp', '/tmp']) {
    if (!folder) continue;
    try {
      accessSync(folder, constants.W_OK | constants.X_OK);
      if (statSync(folder).isDirectory()) return folder;
    } catch {
      // The next one, as SQLite does.
    }
  }
  return '.';
}

/** The bytes of the pages in use, which is what a compacted store has at most, and of the others. */
function pageBytes(path: string): { used: number; free: number } | undefined {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const value = (name: string) =>
        Number(Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0]);
      const free = value('freelist_count') * value('page_size');
      return { used: value('page_count') * value('page_size') - free, free };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** What a compaction would give back to the disk. */
export function reusableBytes(path: string): number {
  return pageBytes(path)?.free ?? 0;
}

/**
 * Says what is missing when the disk has no room to compact this store, before anything starts.
 * `VACUUM` writes the new store into a temporary file, and from there through the write-ahead log
 * into place, so it needs the room twice, and a part of it on each disk when the temporary folder
 * is on another one.
 */
export function compactionShortage(path: string): string | undefined {
  // A store that cannot be read is refused by the compaction itself, with the reason.
  const inUse = pageBytes(path)?.used ?? statSync(path).size;
  const once = inUse + Math.max(64 * 1024 * 1024, inUse * 0.1);
  const home = dirname(path);
  const temporary = temporaryFolder();
  const shared = statSync(home).dev === statSync(temporary).dev;
  const needed = shared ? once + inUse : once;
  for (const folder of shared ? [home] : [home, temporary]) {
    const disk = statfsSync(folder);
    const available = Number(disk.bavail) * Number(disk.bsize);
    if (available < needed)
      return `compaction needs about ${formatBytes(needed)} free${shared ? '' : ` in ${folder}`}; only ${formatBytes(available)} is available`;
  }
  return undefined;
}
