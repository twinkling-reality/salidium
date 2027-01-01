/**
 * Repositories the owner registered in the overlay. The caller of `/ask` names a `repoId`, never a
 * path, so a request can only reach a folder the owner picked.
 *
 * Kept in `repos.json` (0600) in the service's data folder. Listing never returns a path.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, sep } from 'node:path';
import { isSensitivePath } from '@salidium/views';
import { writePrivateFile } from '../util/private-fs.ts';
import { checkRepoRoot } from './git.ts';

export interface RepoHandle {
  repoId: string;
  name: string;
  /** Real absolute path. Never sent to a client. */
  root: string;
  /**
   * Contract v3: the commit the source's revision rule selects (absent: follow HEAD; null: the rule
   * resolves to nothing, so the source cannot be warmed).
   */
  commit?: string | null;
  /** True when pinned to an explicit non-HEAD revision (commit/tag/branch); false when following live HEAD. */
  pinned?: boolean;
}

export type RegistryErrorCode =
  | 'invalid-path'
  | 'not-absolute'
  | 'not-found'
  | 'not-a-folder'
  | 'too-broad'
  | 'sensitive'
  | 'not-a-git-repository'
  | 'not-a-worktree'
  | 'unsafe-git-folder';

const MESSAGES: Record<RegistryErrorCode, string> = {
  'invalid-path': 'This path is not valid.',
  'not-absolute': 'The path has to begin with a slash.',
  'not-found': 'This folder does not exist.',
  'not-a-folder': 'This is not a folder.',
  'too-broad': 'Choose the folder of one project, not the home folder or one above it.',
  sensitive: 'This folder holds passwords or keys, so it cannot be added.',
  'not-a-git-repository': 'This is not the top folder of a git repository.',
  'not-a-worktree':
    'The .git file in this folder points to a repository that does not know it as a worktree.',
  'unsafe-git-folder': 'The .git of this folder uses files from outside of it.',
};

/** A refusal with a message that is safe to show: it never contains the path. */
export class RegistryError extends Error {
  readonly code: RegistryErrorCode;
  constructor(code: RegistryErrorCode) {
    super(MESSAGES[code]);
    this.code = code;
  }
}

export const REPO_ID = /^[0-9a-f]{16}$/;
const MAX_PATH = 4096;

function isEntry(value: unknown): value is RepoHandle {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.repoId === 'string' &&
    REPO_ID.test(v.repoId) &&
    typeof v.name === 'string' &&
    typeof v.root === 'string' &&
    isAbsolute(v.root)
  );
}

/**
 * The checks every registration goes through (`/repos` and, contract v3, workspace sources): a real,
 * absolute folder, not the disk root, home or above, not sensitive, the top of a git repository that
 * borrows nothing from outside. Returns the real path; throws a `RegistryError` without the path.
 */
export function checkRegistrablePath(input: unknown, home: string): string {
  if (
    typeof input !== 'string' ||
    input.length === 0 ||
    input.length > MAX_PATH ||
    input.includes('\0')
  ) {
    throw new RegistryError('invalid-path');
  }
  if (!isAbsolute(input)) throw new RegistryError('not-absolute');
  let real: string;
  try {
    real = realpathSync.native(input);
  } catch {
    throw new RegistryError('not-found');
  }
  if (!statSync(real).isDirectory()) throw new RegistryError('not-a-folder');
  // Unit 22f (auditor F1): compare against home's real, on-disk spelling, whoever calls this.
  const realHome = realHomeOf(home);
  if (real === sep || real === realHome || realHome.startsWith(`${real}${sep}`)) {
    throw new RegistryError('too-broad');
  }
  // A folder is sensitive if it is, or if anything inside it would be (`~/.ssh`).
  if (isSensitivePath(real) || isSensitivePath(`${real}${sep}probe`))
    throw new RegistryError('sensitive');
  const check = checkRepoRoot(real);
  if (check !== 'ok') throw new RegistryError(check);
  return real;
}

/** Home's real path in its on-disk spelling, or the given spelling when it does not exist. */
export function realHomeOf(home: string): string {
  if (home.length === 0) return home;
  try {
    return realpathSync.native(home);
  } catch {
    return home;
  }
}

/** The id of a registered folder: today's `repoId`, and the v3 `sourceId`, so migration keeps ids. */
export function folderId(real: string): string {
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

export class RepoRegistry {
  private readonly file: string;
  private readonly home: string;
  private readonly repos = new Map<string, RepoHandle>();

  private constructor(file: string, home: string) {
    this.file = file;
    this.home = home;
  }

  static load(dataDir: string, home: string): RepoRegistry {
    let realHome = home;
    try {
      // `.native` returns the on-disk spelling; plain realpath keeps the caller's letter case.
      realHome = realpathSync.native(home);
    } catch {
      // A missing home folder still bounds what may be registered by its spelling.
    }
    const registry = new RepoRegistry(join(dataDir, 'repos.json'), realHome);
    if (existsSync(registry.file)) {
      try {
        const data = JSON.parse(readFileSync(registry.file, 'utf8')) as { repos?: unknown };
        if (Array.isArray(data.repos)) {
          for (const entry of data.repos)
            if (isEntry(entry)) registry.repos.set(entry.repoId, entry);
        }
      } catch {
        // An unreadable file is treated as empty; the next registration rewrites it.
      }
    }
    return registry;
  }

  register(input: string): { repoId: string; name: string } {
    const real = checkRegistrablePath(input, this.home);
    const repoId = folderId(real);
    const handle: RepoHandle = { repoId, name: basename(real), root: real };
    this.repos.set(repoId, handle);
    this.save();
    return { repoId, name: handle.name };
  }

  list(): { repoId: string; name: string }[] {
    return [...this.repos.values()].map(({ repoId, name }) => ({ repoId, name }));
  }

  get(repoId: string): RepoHandle | undefined {
    return this.repos.get(repoId);
  }

  remove(repoId: string): boolean {
    const removed = this.repos.delete(repoId);
    if (removed) this.save();
    return removed;
  }

  private save(): void {
    writePrivateFile(
      this.file,
      `${JSON.stringify({ repos: [...this.repos.values()] }, null, 2)}\n`,
    );
  }
}
