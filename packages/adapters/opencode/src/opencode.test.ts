import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createOpenCodeStoreSource,
  OPENCODE_EXTRA_STORES_ENV,
  openCodeStorePath,
  openCodeStorePaths,
} from './storeSource.ts';

function createMinimalOpenCodeDb(dbPath: string, sessionId: string, title: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT,
      directory TEXT,
      version TEXT,
      summary_additions INTEGER,
      summary_deletions INTEGER,
      summary_files INTEGER,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_idle INTEGER
    );
    CREATE TABLE message (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT NOT NULL
    );
  `);
  const now = Date.now();
  db.prepare(
    `INSERT INTO session (id, parent_id, title, directory, version, time_created, time_updated)
     VALUES (?, NULL, ?, '/work/repo', '1.0.0', ?, ?)`,
  ).run(sessionId, title, now, now);
  db.prepare(
    `INSERT INTO message (id, session_id, type, data, time_created, time_updated)
     VALUES (?, ?, 'user', ?, ?, ?)`,
  ).run(
    `msg-${sessionId}`,
    sessionId,
    JSON.stringify({ content: [{ type: 'text', text: title }], time: { created: now } }),
    now,
    now,
  );
  db.close();
}

describe('OpenCode storeSource and SALIDIUM_EXTRA_OPENCODE_STORES', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'salidium-opencode-extra-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('locates primary and extra SQLite database files and filters out missing paths', () => {
    const primaryDir = join(tempDir, '.local', 'share', 'opencode');
    mkdirSync(primaryDir, { recursive: true });
    const primaryDb = openCodeStorePath(tempDir, {});
    const extraDb1 = join(tempDir, 'sandbox1.db');
    const extraDb2 = join(tempDir, 'sandbox2.db');
    const missingDb = join(tempDir, 'missing.db');

    createMinimalOpenCodeDb(primaryDb, 'ses_primary', 'Primary task');
    createMinimalOpenCodeDb(extraDb1, 'ses_extra1', 'Sandbox 1 task');
    createMinimalOpenCodeDb(extraDb2, 'ses_extra2', 'Sandbox 2 task');

    const env = {
      [OPENCODE_EXTRA_STORES_ENV]: `${extraDb1}:${missingDb}:${extraDb2}`,
    };

    expect(openCodeStorePaths(tempDir, env)).toEqual([primaryDb, extraDb1, extraDb2]);

    const source = createOpenCodeStoreSource();
    expect(source.locateAll({ userHome: tempDir, env })).toEqual([primaryDb, extraDb1, extraDb2]);
  });

  it('locates extra stores via locateAll when the primary DB does not exist', () => {
    const extraDb = join(tempDir, 'isolated.db');
    createMinimalOpenCodeDb(extraDb, 'ses_isolated', 'Isolated task');
    const source = createOpenCodeStoreSource();
    const located = source.locateAll({
      userHome: tempDir,
      env: { [OPENCODE_EXTRA_STORES_ENV]: extraDb },
    });
    expect(located).toEqual([extraDb]);
    expect(source.changeIndicators(extraDb)).toEqual([extraDb, `${extraDb}-wal`]);
  });
});
