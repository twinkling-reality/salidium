import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NotRemovedError, notRemoved } from '@salidium/engine';
import { parseSessionId } from '@salidium/protocol';
import { askedFolder, emptyAsked } from '../enrich/askAnother.ts';
import { UNATTRIBUTED_SUFFIX } from '../ingest/limits.ts';
import { historyIsClaimed } from './historyClaim.ts';
import { removeStaleStoreCopies } from './optimizeStore.ts';

/** Said by every deletion that an error stopped, as on a full disk. The daemon goes on with it later. */
export const REST_IS_ERASED_LATER =
  'the rest of what was recorded, which Salidium erases once it can write to its store again';

export interface ErasedOutside {
  /** Hook payloads that had been set aside and were never recorded. */
  payloads: number;
  /** Rows about a session in the Explorer's own database. */
  explorerRows: number;
  /** What could not be removed, with its place under the Salidium folder and no text of a session. */
  problems: string[];
}

/**
 * Removes what Salidium keeps about forgotten sessions beside its store: the Explorer's row with the
 * title and prompts of a session, and raw hook payloads the drain had set aside. Forgetting
 * everything also removes any copy of the store that an interrupted optimization left. The copies of
 * source files go before it, in `eraseCodeCopies`. It never throws: the sessions themselves are gone already, and the
 * caller says what is left.
 */
export function eraseOutsideStore(
  home: string,
  forgotten: readonly string[] | 'all',
  options: { beforeMs?: number } = {},
): ErasedOutside {
  const erased: ErasedOutside = { payloads: 0, explorerRows: 0, problems: [] };
  const cutoffMs = options.beforeMs ?? Date.now();
  const attempt = (what: string, work: () => void) => {
    try {
      work();
    } catch (error) {
      erased.problems.push(notRemoved(what, error));
    }
  };
  if (forgotten !== 'all' && forgotten.length === 0) return erased;
  attempt('Explorer records', () => {
    erased.explorerRows = eraseExplorerRows(join(home, 'engine', 'drift', 'drift.db'), forgotten);
  });
  attempt('hook payloads set aside in spool/pending', () =>
    eraseSetAside(join(home, 'spool', 'pending'), forgotten, erased, cutoffMs),
  );
  if (forgotten === 'all') {
    attempt('legacy hook spools in spool', () =>
      eraseLegacySpools(join(home, 'spool'), erased, cutoffMs),
    );
  }
  attempt('conversations written for another agent', () => {
    if (!existsSync(askedFolder(home))) return;
    // The daemon removes the one of a forgotten session itself, and may be asking about others.
    if (forgotten === 'all' || !historyIsClaimed(home)) emptyAsked(home);
  });
  if (forgotten === 'all') {
    attempt('leftover store copies', () => removeStaleStoreCopies(join(home, 'salidium.db')));
  }
  return erased;
}

/** The id that the agent itself gives a session. */
const ownId = (sessionId: string): string =>
  parseSessionId(sessionId)?.providerSessionId ?? sessionId;

/** Only the Explorer's row, for a session whose text was cleaned and not forgotten. */
export function eraseExplorerRecord(home: string, sessionId: string): void {
  eraseExplorerRows(join(home, 'engine', 'drift', 'drift.db'), [sessionId]);
}

/** Deletes the rows about sessions, or about repositories (`source_id`). */
export function eraseExplorerRows(
  path: string,
  forgotten: readonly string[] | 'all',
  column: 'session_id' | 'source_id' = 'session_id',
): number {
  if (!existsSync(path)) return 0;
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA secure_delete = ON;');
    const hasTable = (name: string) =>
      db
        .prepare("SELECT 1 AS yes FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) !== undefined;
    // `verify --session` keeps the id as the agent gives it when Salidium knows no such session yet.
    const ids =
      forgotten === 'all' || column !== 'session_id'
        ? forgotten
        : [...forgotten, ...forgotten.map(ownId)];
    let removed = 0;
    let sawTable = false;
    for (const table of ['session_attributions', 'drift_snapshots'] as const) {
      if (!hasTable(table)) continue;
      sawTable = true;
      removed +=
        ids === 'all'
          ? Number(db.prepare(`DELETE FROM ${table}`).run().changes)
          : Number(
              db
                .prepare(`DELETE FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`)
                .run(JSON.stringify(ids)).changes,
            );
    }
    if (!sawTable) return 0;
    // This small database was written without overwriting what it deletes, so it is rebuilt.
    if (removed > 0 || forgotten === 'all') {
      db.exec('VACUUM');
      // It throws nothing when a program still reads what was there. The words then stay in the file.
      const { busy } = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() ?? {};
      if (busy) throw new NotRemovedError([{ path, error: { code: 'EBUSY' } }]);
    }
    return removed;
  } finally {
    db.close();
  }
}

/**
 * Payloads are set aside because they name no provider or are too large, and so before anything in
 * them is redacted. Which session one belongs to is only in its content. One that stays does not
 * keep the others: it is the failure this ends with.
 */
function eraseSetAside(
  pending: string,
  forgotten: readonly string[] | 'all',
  erased: ErasedOutside,
  cutoffMs: number,
): void {
  if (!existsSync(pending)) return;
  const names = forgotten === 'all' ? [] : forgotten.map((id) => Buffer.from(ownId(id)));
  const failures: { path: string; error: unknown }[] = [];
  for (const file of readdirSync(pending)) {
    const quarantined = file.endsWith('.oversized') || file.endsWith(UNATTRIBUTED_SUFFIX);
    const envelope = isPendingEnvelope(file);
    if (!quarantined && !(forgotten === 'all' && envelope)) continue;
    const path = join(pending, file);
    try {
      if (forgotten !== 'all') {
        const content = readFileSync(path);
        if (!names.some((name) => content.includes(name))) continue;
      } else if (!quarantined) {
        const st = lstatSync(path);
        if (!st.isFile() || st.mtimeMs > cutoffMs) continue;
      }
      rmSync(path, { force: true });
      erased.payloads += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push({ path, error });
    }
  }
  if (failures.length > 0) throw new NotRemovedError(failures);
}

function isPendingEnvelope(file: string): boolean {
  return (
    file.endsWith('.ready.json') ||
    file.endsWith('.ready.json.processing') ||
    file.endsWith('.json') ||
    file.endsWith('.json.processing')
  );
}

function eraseLegacySpools(spoolDir: string, erased: ErasedOutside, cutoffMs: number): void {
  if (!existsSync(spoolDir)) return;
  const failures: { path: string; error: unknown }[] = [];
  for (const file of readdirSync(spoolDir)) {
    if (!/\.jsonl(?:\.|$)/.test(file)) continue;
    const path = join(spoolDir, file);
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.mtimeMs > cutoffMs) continue;
      rmSync(path, { force: true });
      erased.payloads += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push({ path, error });
    }
  }
  if (failures.length > 0) throw new NotRemovedError(failures);
}
