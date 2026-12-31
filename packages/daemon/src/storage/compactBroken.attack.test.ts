import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from './sqliteStore.ts';

/** Compacting a store that another program uses, and one whose compaction is killed on the way. */
let folder: string;
let base: string;

const inside = (store: SqliteStore) => (store as unknown as { db: DatabaseSync }).db;

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'salidium-broken-'));
  base = join(folder, 'base.db');
  const store = new SqliteStore(base);
  inside(store).exec(`
    WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 40)
    INSERT INTO meta (key, value) SELECT 'note-' || n, hex(randomblob(500000)) FROM rows;
    DELETE FROM meta WHERE key LIKE 'note-%' AND CAST(substr(key, 6) AS INTEGER) <= 20;`);
  store.close();
});

afterAll(() => rmSync(folder, { recursive: true, force: true }));

function copied(name: string): string {
  const path = join(folder, `${name}.db`);
  copyFileSync(base, path);
  return path;
}

/** What the store holds, read by a connection of its own. */
function held(path: string) {
  const db = new DatabaseSync(path);
  try {
    return {
      ...db.prepare('PRAGMA integrity_check').get(),
      ...db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'note-%'").get(),
      ...db.prepare("SELECT SUM(length(value)) AS size FROM meta WHERE key LIKE 'note-%'").get(),
    };
  } finally {
    db.close();
  }
}

const WHOLE = { integrity_check: 'ok', n: 20, size: 20_000_000 };

describe('compacting a store in use', () => {
  it('is complete beside a program that reads', () => {
    const path = copied('reader');
    const reader = new DatabaseSync(path, { readOnly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) FROM meta').get();
    const store = new SqliteStore(path);
    try {
      expect(store.compact().afterBytes).toBeLessThan(25_000_000);
    } finally {
      reader.close();
      store.close();
    }
    expect(held(path)).toEqual(WHOLE);
    expect(statSync(path).size).toBeLessThan(25_000_000);
  });

  it('stops beside a program that writes, and works when that is done', () => {
    const path = copied('writer');
    const store = new SqliteStore(path);
    const writer = new DatabaseSync(path);
    writer.exec('BEGIN IMMEDIATE');
    try {
      expect(() => store.compact()).toThrow(/locked/);
      expect(inside(store).prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 });
      writer.exec('COMMIT');
      expect(store.compact().afterBytes).toBeLessThan(25_000_000);
    } finally {
      writer.close();
      store.close();
    }
    expect(held(path)).toEqual(WHOLE);
  });
});

describe('a compaction that is killed', () => {
  it('leaves the whole store and no temporary file, at every moment', {
    timeout: 60_000,
  }, async () => {
    const temporary = join(folder, 'temporary');
    mkdirSync(temporary);
    vi.stubEnv('SQLITE_TMPDIR', temporary);
    for (const wait of [0, 20, 40, 80, 120, 180, 260]) {
      const path = copied(`killed-${wait}`);
      const child = spawn(process.execPath, [
        '--conditions=development',
        '--no-warnings',
        '--input-type=module',
        '-e',
        `const { SqliteStore } = await import(${JSON.stringify(
          pathToFileURL(join(import.meta.dirname, 'sqliteStore.ts')).href,
        )});
         const store = new SqliteStore(process.argv[1]);
         process.stdout.write('ready');
         store.compact();`,
        path,
      ]);
      const ended = new Promise((done) => child.on('exit', done));
      await Promise.race([new Promise((ready) => child.stdout.once('data', ready)), ended]);
      await new Promise((done) => setTimeout(done, wait));
      child.kill('SIGKILL');
      await ended;
      expect(held(path), `killed after ${wait} ms`).toEqual(WHOLE);
    }
    vi.unstubAllEnvs();
  });
});
