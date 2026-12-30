/**
 * The repositories that the Explorer lists (`explorer-repos.json`), each with the zone and the NDA lock
 * that the person set there. The catalog reads the same list, so a lock set in one place holds in both.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { displayName } from '@salidium/views';
import { parseTrustZone, type TrustZone } from '../trust-zones.ts';
import { writePrivateFile } from '../util/private-fs.ts';

export interface RegisteredRepo {
  repoId: string;
  /** Its folder. Never sent out. */
  realRoot: string;
  displayName: string;
  trustZone: TrustZone;
  ndaLock: boolean;
  allowPersonalRecall: boolean;
  /** The person named the zone. Without it `personal` is only the default. */
  zoneChosen?: true;
}

const MAX_BYTES = 20_000_000;
const REPO_ID = /^[0-9a-f]{16}$/;

export const registeredReposPath = (engineDir: string): string =>
  join(engineDir, 'explorer-repos.json');

/**
 * The list cannot be read. It holds the locks and zones, so nobody may go on as if it were empty, and
 * nobody may write a new one over it.
 */
export class RegisteredReposError extends Error {
  constructor(reason: string) {
    super(
      `The Explorer's list of repositories, engine/explorer-repos.json in the Salidium folder, cannot be read (${reason}). It holds the NDA locks and trust zones, so no repository is shown. Repair the file, or delete it and set the locks and zones again.`,
    );
  }
}

/** The list by repository id. Empty when there is no file. */
export function readRegisteredRepos(path: string): Map<string, RegisteredRepo> {
  const out = new Map<string, RegisteredRepo>();
  let raw: unknown;
  try {
    const st = lstatSync(path);
    if (!st.isFile()) throw new Error('it is not a file');
    if (st.size > MAX_BYTES) throw new Error('it is too large');
    raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(raw)) throw new Error('it holds no list');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw new RegisteredReposError(
      error instanceof SyntaxError ? 'it is not complete' : (error as Error).message,
    );
  }
  for (const item of raw as unknown[]) {
    const o = (item ?? {}) as Record<string, unknown>;
    if (typeof o.repoId !== 'string' || !REPO_ID.test(o.repoId)) continue;
    if (typeof o.realRoot !== 'string') continue;
    const trustZone = parseTrustZone(o.trustZone);
    out.set(o.repoId, {
      repoId: o.repoId,
      realRoot: o.realRoot,
      displayName: displayName(
        typeof o.displayName === 'string' ? o.displayName : basename(o.realRoot),
        'repository',
      ),
      trustZone: trustZone ?? 'personal',
      ndaLock: o.ndaLock === true,
      allowPersonalRecall: o.allowPersonalRecall === true,
      // A zone that is not one was meant to keep it from somebody, so no open folder may widen it.
      ...(o.zoneChosen === true || (o.trustZone !== undefined && !trustZone)
        ? { zoneChosen: true as const }
        : {}),
    });
  }
  return out;
}

export function writeRegisteredRepos(
  path: string,
  repos: ReadonlyMap<string, RegisteredRepo>,
): void {
  writePrivateFile(path, JSON.stringify([...repos.values()], null, 2));
}
