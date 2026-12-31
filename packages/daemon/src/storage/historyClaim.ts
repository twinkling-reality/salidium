import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const RETRY_MS = 100;
const LOCK = 'history.lock';
const OWNER = 'history.pid';

/**
 * Makes this process the one that writes the history in `home`, and returns what gives that up, or
 * undefined when another process has it. Two that write number their events alike, and the store
 * keeps only the first of a number. The claim is a lock the system holds on an empty SQLite file, so
 * it ends with the process and is never left over by a crash.
 */
export function claimHistory(home: string): (() => void) | undefined {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const held = holdFile(join(home, LOCK));
  if (!held) return undefined;
  try {
    writeFileSync(join(home, OWNER), `${process.pid}\n`, { mode: 0o600 });
  } catch {
    // Only the message to a second Salidium needs the number.
  }
  return () => {
    if (held.isOpen) held.close();
  };
}

/**
 * Holds `path` for this process until it is closed, or returns undefined when another still holds it
 * after `waitMs`. Nothing is kept in such a file, so whatever wrote into it must not keep Salidium
 * from working.
 */
export function holdFile(path: string, waitMs = 0): DatabaseSync | undefined {
  try {
    return holdLockFile(path, waitMs);
  } catch (error) {
    if (!/file is not a database/.test(String(error))) throw error;
    truncateSync(path, 0);
    return holdLockFile(path, waitMs);
  }
}

function holdLockFile(path: string, waitMs: number): DatabaseSync | undefined {
  if (existsSync(path)) makeOurs(path);
  // SQLite would let everybody read it.
  else closeSync(openSync(path, 'a', 0o600));
  const lock = new DatabaseSync(path, { timeout: waitMs });
  try {
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if (/database is locked/.test(String(error))) return undefined;
    throw error;
  }
}

/**
 * SQLite opens a file it may only read for reading, and such a lock keeps nobody out. Where the mode
 * cannot be set, it is enough that the file can be written.
 */
function makeOurs(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    accessSync(path, constants.W_OK);
  }
}

/** Whether another process, or this one, writes the history in `home` right now. */
export function historyIsClaimed(home: string): boolean {
  const release = claimHistory(home);
  release?.();
  return release === undefined;
}

/** The process that writes the history in `home` right now, when there is one and it left its number. */
export function historyHolder(home: string): number | undefined {
  return historyIsClaimed(home) ? holderOf(home) : undefined;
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
    const pid = holderOf(home);
    super(
      `another Salidium process${pid ? ` (${pid})` : ''} is using the history in ${home}; stop it first${pid ? `, or end process ${pid} when \`stop\` does not find it` : ''}`,
    );
  }
}

/** The process that has the claim. Only asked while one has it, so the number is not an old one. */
function holderOf(home: string): number | undefined {
  try {
    return Number.parseInt(readFileSync(join(home, OWNER), 'utf8'), 10) || undefined;
  } catch {
    return undefined;
  }
}
