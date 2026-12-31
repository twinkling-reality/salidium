import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { optimizeStoreLayout } from './optimizeStore.ts';
import { SqliteStore } from './sqliteStore.ts';

let directory = '';
let path = '';
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'salidium-optimize-copy-'));
  path = join(directory, 'salidium.db');
  const store = new SqliteStore(path);
  store.setRetentionPolicy(90);
  store.close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = DELETE; DELETE FROM meta WHERE key = 'storage_layout_version'");
  db.close();
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** A person who runs an older version beside the copy, which knows nothing of the claim. */
it.each(['copying losslessly', 'verifying logical digest', 'swapping verified store'])(
  'keeps "forever" that was chosen at the step "%s", or refuses the swap',
  (step) => {
    let wrote = false;
    try {
      optimizeStoreLayout(path, {
        availableBytes: Number.MAX_SAFE_INTEGER,
        onProgress: (stage) => {
          if (stage !== step) return;
          const db = new DatabaseSync(path);
          db.exec("UPDATE meta SET value = 'forever' WHERE key = 'retention_days'");
          db.close();
          wrote = true;
        },
      });
    } catch {
      // A refusal keeps the original, which holds the choice.
    }
    expect(wrote).toBe(true);
    const store = new SqliteStore(path, { readOnly: true });
    expect(store.retentionPolicy()).toBe('forever');
    store.close();
  },
);
