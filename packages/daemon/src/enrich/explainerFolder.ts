import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

/** Where every helper Salidium starts has run, since the first release. */
export function explainerFolder(): string {
  return join(process.env.SALIDIUM_HOME ?? join(homedir(), '.salidium'), 'explainer');
}

const DEFAULT_FOLDER = `${sep}${join('.salidium', 'explainer')}`;

/** Whether a session with this folder can be one that Salidium started. No folder is a no. */
export function isExplainerFolder(cwd: string | null | undefined): boolean {
  if (!cwd) return false;
  const folder = resolve(cwd);
  if (folder.endsWith(DEFAULT_FOLDER)) return true;
  const own = resolve(explainerFolder());
  // A helper reports its folder with links resolved, such as /private/tmp for /tmp.
  return folder === own || folder === join(resolved(dirname(own)), 'explainer');
}

function resolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
