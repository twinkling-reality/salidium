import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { daemonPaths } from '../config/daemonConfig.ts';
import { operationalConfigPaths } from '../operations/configuration.ts';
import { readJsonFile, writePrivateJsonAtomic } from '../operations/files.ts';

/** Whether somebody still has to see the setup. A folder from before it came has no such file. */
const SETUP_FILE = 'setup.json';

const file = (home: string) => join(home, SETUP_FILE);

/** Nothing was ever recorded or set here. Ask before anything is written into the folder. */
function isNewHome(home: string): boolean {
  const { current, legacy } = operationalConfigPaths(home);
  return ![daemonPaths(home).db, current, legacy].some((path) => existsSync(path));
}

/** Keeps that this folder is new, so the setup comes up until somebody finished or skipped it. */
export function noteFirstStart(home: string): void {
  if (isNewHome(home) && !existsSync(file(home)))
    writePrivateJsonAtomic(file(home), { pending: true });
}

/** Whether the next page that is opened shows the setup, also before the daemon ran here once. */
export function setupComesUp(home: string): boolean {
  return existsSync(file(home)) ? setupIsPending(home) : isNewHome(home);
}

export function setupIsPending(home: string): boolean {
  try {
    const kept = readJsonFile(file(home));
    return typeof kept === 'object' && kept !== null && 'pending' in kept && kept.pending === true;
  } catch {
    return false;
  }
}

/** Somebody went through the setup or skipped it. */
export function finishSetup(home: string): void {
  writePrivateJsonAtomic(file(home), { pending: false });
}
