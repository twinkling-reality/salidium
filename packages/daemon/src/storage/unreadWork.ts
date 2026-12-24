import { readdirSync, type Stats, statSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { CLAUDE_EXTRA_DIRS_ENV, claudeCodeProvider } from '@salidium/adapter-claude-code';
import { CODEX_EXTRA_HOMES_ENV, codexProvider } from '@salidium/adapter-codex';
import { type ProviderAdapter, removedFromPattern } from '@salidium/adapter-kit';
import { OPENCODE_EXTRA_STORES_ENV } from '@salidium/adapter-opencode';
import { storePathOf } from '../ingest/storeCursors.ts';
import type { SourceCursor } from './salidiumStore.ts';

type ReadUpTo = Pick<SourceCursor, 'path' | 'inode' | 'byteOffset'>;
type SessionSource = ReadUpTo & Pick<SourceCursor, 'sessionId'>;

/** The agents that keep a session in files, whether Salidium reads them now or not. */
const FILE_AGENTS: readonly ProviderAdapter[] = [claudeCodeProvider.adapter, codexProvider.adapter];

/** What a file is now, or undefined when it is gone. One that cannot be looked at throws. */
function present(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Runs a comparison that decides whether to delete: what cannot be looked at may hold work. */
function orUnknown(compare: () => boolean): boolean {
  try {
    return compare();
  } catch {
    return true;
  }
}

/**
 * Whether the agent wrote to a session's file after `since` and Salidium has not read that. The
 * store then still dates the session by the last record it read. A cursor in a provider's database
 * names no file, and the answer for it is no.
 */
function hasUnreadWork(source: ReadUpTo, since: string): boolean {
  return orUnknown(() => {
    const file = present(source.path);
    if (!file || file.mtimeMs < Date.parse(since)) return false;
    return (
      file.size !== source.byteOffset || (source.inode !== undefined && file.ino !== source.inode)
    );
  });
}

/**
 * Whether the folder an agent keeps its sessions in is not there now, as on a disk that is not
 * mounted. The folder of one task that a tool cleared away does not come back, and is no such case.
 */
function outOfReach(folder: string): boolean {
  return orUnknown(
    () =>
      !present(folder) &&
      ![CLAUDE_EXTRA_DIRS_ENV, CODEX_EXTRA_HOMES_ENV, OPENCODE_EXTRA_STORES_ENV].some((name) =>
        removedFromPattern(process.env[name], folder),
      ),
  );
}

interface SessionFolders {
  adapter: ProviderAdapter;
  /** The folder the file lay in, of those that the agent keeps session files in. */
  own: string;
  /** All of them in the same home: an archived session moves from one to another. */
  all: string[];
}

/**
 * The folders of the agent a session file belongs to. They are read from the path of the file, not
 * from the settings of this process, where it tells them: the command and the daemon can run with
 * different ones.
 */
function sessionFolders(
  path: string,
  names: Map<ProviderAdapter, Set<string>>,
): SessionFolders | undefined {
  const parts = path.split(/[\\/]/);
  for (const adapter of FILE_AGENTS) {
    if (!adapter.matchSessionFile(path)) continue;
    const known = names.get(adapter) ?? new Set(adapter.sessionRoots('/').map((r) => basename(r)));
    names.set(adapter, known);
    for (let at = parts.length - 2; at > 0; at--) {
      if (!known.has(parts[at] ?? '')) continue;
      if (!adapter.matchSessionFile(`/${parts.slice(at).join('/')}`)) continue;
      const home = parts.slice(0, at).join('/');
      return {
        adapter,
        own: join(home, parts[at] ?? ''),
        all: [...known].map((n) => join(home, n)),
      };
    }
    // A Claude folder that a setting names may hold the projects themselves. Only the setting says so.
    const own = adapter.sessionRoots('/').find((root) => path.startsWith(`${root}${sep}`));
    if (own) return { adapter, own, all: [own] };
  }
  return undefined;
}

const list = (folder: string) => readdirSync(folder, { withFileTypes: true });

function filesBelow(folder: string): string[] {
  const files: string[] = [];
  const open = [folder];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    let entries: ReturnType<typeof list>;
    try {
      entries = list(next);
    } catch {
      continue; // Gone, or closed to Salidium, which then cannot read a session there either.
    }
    for (const entry of entries) {
      if (entry.isDirectory()) open.push(join(next, entry.name));
      else if (entry.isFile()) files.push(join(next, entry.name));
    }
  }
  return files;
}

/**
 * The sessions, of those whose files are given, that the agent went on with after `since` in a file
 * Salidium has not read to its end. The file may lie at another path than the one it was read from:
 * Codex moves a session when it archives it, and Claude Code names the folder after the project. When
 * the whole folder of the agent is out of reach, nothing can be said about its sessions, and they
 * count as well.
 */
export function sessionsWithUnreadWork(
  sources: readonly SessionSource[],
  since: string,
): Set<string> {
  const unread = new Set<string>();
  const read = new Map<string, { paths: Set<string>; sizes: Set<number> }>();
  const folders = new Map<string, ProviderAdapter>();
  const missing = new Map<string, boolean>();
  const names = new Map<ProviderAdapter, Set<string>>();
  for (const source of sources) {
    const known = read.get(source.sessionId) ?? { paths: new Set(), sizes: new Set() };
    known.paths.add(source.path);
    known.sizes.add(source.byteOffset);
    read.set(source.sessionId, known);
    if (hasUnreadWork(source, since)) unread.add(source.sessionId);
    const agent = sessionFolders(source.path, names);
    if (!agent) continue;
    const gone = missing.get(agent.own) ?? outOfReach(agent.own);
    missing.set(agent.own, gone);
    if (gone) unread.add(source.sessionId);
    for (const folder of agent.all) folders.set(folder, agent.adapter);
  }
  for (const [folder, adapter] of folders)
    for (const path of filesBelow(folder)) {
      const sessionId = adapter.matchSessionFile(path)?.sessionId ?? '';
      const known = read.get(sessionId);
      if (!known || known.paths.has(path) || unread.has(sessionId)) continue;
      const used = orUnknown(() => {
        const file = present(path);
        return (
          file !== undefined && file.mtimeMs >= Date.parse(since) && !known.sizes.has(file.size)
        );
      });
      if (used) unread.add(sessionId);
    }
  return unread;
}

/**
 * Whether a session was read from a provider's database that was written after `since`, or whose
 * folder is out of reach. Only a running Salidium, which reads the database first, can tell whether
 * that was work in this session.
 */
export function inDatabaseUsedSince(source: ReadUpTo, since: string): boolean {
  return orUnknown(() => {
    const database = storePathOf(source.path);
    if (database === source.path || present(source.path)) return false;
    if (outOfReach(dirname(database))) return true;
    return [database, `${database}-wal`].some(
      (path) => (present(path)?.mtimeMs ?? 0) >= Date.parse(since),
    );
  });
}
