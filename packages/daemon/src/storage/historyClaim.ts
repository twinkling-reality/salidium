import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const RETRY_MS = 100;

/**
 * Makes this process the one that writes the history in `home`, and returns what gives that up, or
 * undefined when another process has it. Two that write number their events alike, and the store
 * keeps only the first of a number. The claim is a lock the system holds on an empty SQLite file, so
 * it ends with the process and is never left over by a crash.
 */
export function claimHistory(home: string): (() => void) | undefined {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(home, 'history.lock'), { timeout: 0 });
  try {
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (/database is locked/.test(String(error))) return undefined;
    throw error;
  }
  return () => {
    if (lock.isOpen) lock.close();
  };
}

/** Whether another process, or this one, writes the history in `home` right now. */
export function historyIsClaimed(home: string): boolean {
  const release = claimHistory(home);
  release?.();
  return release === undefined;
}

/** As `claimHistory`, but gives one that is ending the time to finish. */
export async function waitForHistory(home: string, waitMs: number): Promise<() => void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = claimHistory(home);
    if (release) return release;
    if (Date.now() >= deadline) throw new HistoryInUseError(home);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

export class HistoryInUseError extends Error {
  constructor(home: string) {
    super(`another Salidium process is using the history in ${home}; stop it first`);
  }
}
