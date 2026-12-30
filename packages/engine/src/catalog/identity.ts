/**
 * Whether two folders hold the same repository. A lock or a client's zone is set on one folder, but the
 * same code can lie under other ids: a linked worktree, a clone, a folder that was moved. They share the
 * git folder, the address they came from or their first commits. Copies of the files without their
 * history are not known as the same.
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { gitSync } from '../repo/git.ts';

export interface RepoIdentity {
  /** Hash of its git folder, which linked worktrees share. */
  common: string;
  /** Hash of its own folder, which is the address of a clone made from it on this disk. */
  self: string;
  /** Hash of the address it was cloned from, without user names, the protocol or a port. */
  origin: string | null;
  /**
   * The first commits of its history. In a shallow clone those where the history was cut; none when
   * git was too slow.
   */
  roots: string[];
  /** Its first commits are not known. */
  shallow: boolean;
}

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_ROOTS = 1_000;
const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

const folderAddress = (path: string): string => `file:${path.replace(/[\\/]\.git$/, '')}`;

/** `git@host:a/b.git`, `https://user:token@host/a/b` and `ssh://git@host:22/a/b/` are one address. */
export function addressOf(url: string, realRoot: string): string | null {
  const raw = url.trim();
  if (raw === '' || raw.length > 4_096) return null;
  let host = '';
  let path: string;
  const scp = /^(?:[^@\s/]+@)?([^:/\s]{2,}):(?!\/\/)(.+)$/.exec(raw);
  if (/^file:\/\//i.test(raw)) path = raw.slice('file://'.length);
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      host = url.hostname;
      path = url.pathname;
    } catch {
      return null;
    }
  } else if (scp) [host, path] = [scp[1] ?? '', scp[2] ?? ''];
  else path = raw;
  if (host === '') return folderAddress(real(resolve(realRoot, path)));
  return `${host}/${path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')}`.toLowerCase();
}

/**
 * Null when the folder holds no repository that git can read. With `before`, first commits that are all
 * still there are taken over without walking the history again.
 */
export function identifyRepo(realRoot: string, before?: RepoIdentity | null): RepoIdentity | null {
  const [common, shallow] = (
    gitSync(
      realRoot,
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--is-shallow-repository'],
      4_000,
    ) ?? ''
  ).split('\n');
  if (!common || (shallow !== 'true' && shallow !== 'false')) return null;
  const url = gitSync(realRoot, ['config', '--get', 'remote.origin.url'], 3_000);
  const address = url ? addressOf(url, realRoot) : null;
  const named = {
    common: hash(real(common)),
    self: hash(folderAddress(realRoot)),
    origin: address === null ? null : hash(address),
  };
  if (
    before &&
    !before.shallow &&
    shallow === 'false' &&
    before.roots.length > 0 &&
    commitsIn(realRoot, before.roots)?.size === before.roots.length
  ) {
    return { ...named, roots: before.roots, shallow: false };
  }
  const found = gitSync(realRoot, ['rev-list', '--max-parents=0', '--all'], 10_000);
  const roots = found === null || found === '' ? [] : found.split('\n');
  if (found === null || roots.length > MAX_ROOTS || !roots.every((r) => COMMIT.test(r))) {
    return { ...named, roots: [], shallow: true };
  }
  return { ...named, roots, shallow: shallow === 'true' };
}

/** Git was too slow to say anything about its commits. */
export const untold = (identity: RepoIdentity): boolean =>
  identity.shallow && identity.roots.length === 0;

/** Which of these commits a repository has; null when git could not say it. */
export function commitsIn(realRoot: string, commits: readonly string[]): Set<string> | null {
  if (commits.length === 0) return new Set();
  const found = gitSync(
    realRoot,
    ['rev-list', '--no-walk=unsorted', '--ignore-missing', ...commits],
    10_000,
  );
  return found === null ? null : new Set(found === '' ? [] : found.split('\n'));
}

/** A stored identity; null when there is none or it is not one. */
export function readIdentity(json: string | null): RepoIdentity | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as Partial<RepoIdentity>;
    const ok =
      typeof v.common === 'string' &&
      typeof v.self === 'string' &&
      (v.origin === null || typeof v.origin === 'string') &&
      Array.isArray(v.roots) &&
      v.roots.every((r) => typeof r === 'string' && COMMIT.test(r)) &&
      typeof v.shallow === 'boolean';
    return ok ? (v as RepoIdentity) : null;
  } catch {
    return null;
  }
}

/** The other folders that git has checked out of the same repository. Empty when git cannot say it. */
export function otherWorktrees(realRoot: string): string[] {
  const listing = gitSync(realRoot, ['worktree', 'list', '--porcelain']) ?? '';
  return listing
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => real(line.slice('worktree '.length)))
    .filter((path) => path !== realRoot);
}
