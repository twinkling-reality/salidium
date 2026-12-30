import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const MAX_REF_FILE_BYTES = 4096;
const MAX_PACKED_REFS_BYTES = 8 * 1024 * 1024;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REF_NAME = /^refs\/[A-Za-z0-9._/-]{1,240}$/;

/**
 * The commit a repository's HEAD names, read as text from the git directory: `HEAD`, then the loose
 * ref or the `packed-refs` line it points to. No git process and no configuration. For the CLI's
 * convenience only; the daemon is always given a full commit id.
 */
export async function readHeadCommit(gitDir: string, refsDir = gitDir): Promise<string | null> {
  const head = (await bounded(join(gitDir, 'HEAD'), MAX_REF_FILE_BYTES))?.trim();
  if (!head) return null;
  if (OBJECT_ID.test(head)) return head;
  const ref = /^ref: (\S+)$/.exec(head)?.[1];
  if (!ref || !REF_NAME.test(ref) || ref.split('/').includes('..')) return null;
  const loose = (await bounded(join(refsDir, ref), MAX_REF_FILE_BYTES))?.trim();
  // A ref that names another ref is git's to follow. An older line for it may stand in `packed-refs`.
  if (loose) return OBJECT_ID.test(loose) ? loose : null;
  const packed = await bounded(join(refsDir, 'packed-refs'), MAX_PACKED_REFS_BYTES);
  for (const line of packed?.split('\n') ?? []) {
    const [oid, name] = line.trim().split(' ');
    if (name === ref && oid && OBJECT_ID.test(oid)) return oid;
  }
  return null;
}

/** The same for a checked out folder. The `.git` of a linked worktree is a file that names the real one. */
export async function readCheckedOutCommit(root: string): Promise<string | null> {
  const pointer = await bounded(join(root, '.git'), MAX_REF_FILE_BYTES);
  if (pointer === undefined) return readHeadCommit(join(root, '.git'));
  const target = /^gitdir: (.+)$/m.exec(pointer)?.[1];
  if (!target) return null;
  const gitDir = resolve(root, target);
  const shared = (await bounded(join(gitDir, 'commondir'), MAX_REF_FILE_BYTES))?.trim();
  return readHeadCommit(gitDir, shared ? resolve(gitDir, shared) : gitDir);
}

async function bounded(path: string, max: number): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > max) return undefined;
    return (await readFile(path)).toString('utf8');
  } catch {
    return undefined;
  }
}
