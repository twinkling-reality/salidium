import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from './sqliteStore.ts';

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return { ...real, statfsSync: vi.fn(real.statfsSync), statSync: vi.fn(real.statSync) };
});

const MB = 1_000_000;
let home: string;
let path: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-room-')));
  path = join(home, 'salidium.db');
  // Else SQLite's folder is /var/tmp when TMPDIR is not set, which can be on another disk than home.
  vi.stubEnv('SQLITE_TMPDIR', home);
});

afterEach(() => {
  vi.mocked(fs.statfsSync).mockReset();
  vi.mocked(fs.statSync).mockReset();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** A store with `megabytes` of text that gzip cannot make smaller. */
function filled(megabytes: number): SqliteStore {
  const store = new SqliteStore(path);
  (store as unknown as { db: DatabaseSync }).db.exec(`
    WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < ${megabytes})
    INSERT INTO meta (key, value) SELECT 'note-' || n, hex(randomblob(${MB / 2})) FROM rows;`);
  return store;
}

async function real(): Promise<typeof import('node:fs')> {
  return vi.importActual<typeof import('node:fs')>('node:fs');
}

/** Lets each folder report so many free bytes; `apart` puts the second on a disk of its own. */
async function free(bytes: Record<string, number>, apart?: string) {
  const { statSync, statfsSync } = await real();
  vi.mocked(fs.statfsSync).mockImplementation(((of: string) => {
    const named = Object.entries(bytes).find(([folder]) => of.startsWith(folder));
    return { ...statfsSync(of), bavail: named?.[1] ?? 0, bsize: 1 };
  }) as never);
  vi.mocked(fs.statSync).mockImplementation(((of: string, ...options: never[]) => {
    const stats = statSync(of, ...options);
    if (apart !== undefined && of === apart) stats.dev += 1;
    return stats;
  }) as never);
}

describe('the memory of a compaction', () => {
  it('stays the same however large the store is', () => {
    filled(160).close();
    const child = spawnSync(
      process.execPath,
      [
        '--conditions=development',
        '--no-warnings',
        '--input-type=module',
        '-e',
        `import { SqliteStore } from ${JSON.stringify(
          pathToFileURL(join(import.meta.dirname, 'sqliteStore.ts')).href,
        )};
         const store = new SqliteStore(process.argv[1]);
         const before = process.resourceUsage().maxRSS;
         store.compact();
         process.stdout.write(String(process.resourceUsage().maxRSS - before));
         store.close();`,
        path,
      ],
      { encoding: 'utf8' },
    );
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
    // Kilobytes. Held in memory, the copy alone would be 160 MB.
    expect(Number(child.stdout) / 1024).toBeLessThan(80);
  });
});

describe('the disk of a compaction', () => {
  it('is asked for before the work: a temporary copy, and the same again in the log', async () => {
    const store = filled(100);
    try {
      await free({ [home]: 250 * MB });
      const before = statSync(path).size;
      expect(() => store.compact()).toThrow(
        /^compaction needs about 26\d\.\d MB free; only 250\.0 MB is available$/,
      );
      expect(statSync(path).size).toBe(before);
      await free({ [home]: 300 * MB });
      expect(store.compact().afterBytes).toBeGreaterThan(100 * MB);
    } finally {
      store.close();
    }
  });

  it('counts what the store holds, not the pages that a deletion has freed', async () => {
    const store = filled(100);
    try {
      (store as unknown as { db: DatabaseSync }).db.exec(
        "DELETE FROM meta WHERE key LIKE 'note-%'",
      );
      await free({ [home]: 80 * MB });
      expect(store.compact().afterBytes).toBeLessThan(2 * MB);
    } finally {
      store.close();
    }
  });

  it('is asked for on both disks when temporary files have their own', async () => {
    const temporary = join(home, 'temporary');
    mkdirSync(temporary);
    vi.stubEnv('SQLITE_TMPDIR', temporary);
    const store = filled(100);
    try {
      await free({ [temporary]: 90 * MB, [home]: 170 * MB }, temporary);
      expect(() => store.compact()).toThrow(`free in ${temporary}; only 90.0 MB is available`);
      await free({ [temporary]: 170 * MB, [home]: 90 * MB }, temporary);
      expect(() => store.compact()).toThrow(`free in ${dirname(path)}; only 90.0 MB is available`);
      await free({ [temporary]: 170 * MB, [home]: 170 * MB }, temporary);
      expect(store.compact().afterBytes).toBeGreaterThan(100 * MB);
    } finally {
      store.close();
    }
  });
});
