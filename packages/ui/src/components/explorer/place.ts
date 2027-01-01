import { useEffect, useState } from 'react';
import type { ExplorerDrawerTab } from '../../store/explorerNavStore.ts';

const PLACE = '#/explore';

export const isExplorer = (hash: string) => /^#\/explore(?=[/?&]|$)/.test(hash);

/** The id that the Explorer gives a repository: `folderId` of the engine, which no browser can load. */
async function idOf(folder: string): Promise<string> {
  const sum = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(folder));
  const first = Array.from(new Uint8Array(sum, 0, 8));
  return first.map((one) => one.toString(16).padStart(2, '0')).join('');
}

/** The ids are the same for as long as the page is open. */
const ids = new Map<string, string>();

/** The ids of folders. They are found a moment after they are asked for. */
export function useFolderIds(folders: readonly string[]): ReadonlyMap<string, string> {
  const [, found] = useState(0);
  // Another part of the page can find them after this was drawn. It is drawn again then, too.
  const unknown = folders.filter((one) => one && !ids.has(one)).join('\n');
  useEffect(() => {
    if (!unknown) return;
    let isLeft = false;
    const ask = async (one: string) => ids.has(one) || ids.set(one, await idOf(one));
    Promise.all(unknown.split('\n').map(ask)).then(
      () => isLeft || found((n) => n + 1),
      // Without them no project is marked as the open one.
      () => undefined,
    );
    return () => {
      isLeft = true;
    };
  }, [unknown]);
  return ids;
}

/** It begins with the repository in `folder`, and without one with the newest. */
export async function openExplorer(folder?: string): Promise<void> {
  // The id tells two of one name apart. The name helps where the same folder is written in another way.
  const repo = folder?.split(/[\\/]/).at(-1);
  const at = folder && repo && new URLSearchParams({ repoId: await idOf(folder), repo });
  const to = at ? `${PLACE}?${at}` : PLACE;
  // Pressed again for the project that is open, it leads back to its map.
  if (window.location.hash === to) window.dispatchEvent(new HashChangeEvent('hashchange'));
  else window.location.hash = to;
}

/** What an address of the Explorer can name. */
export interface ProjectPlace {
  isHere: boolean;
  repoId?: string;
  repo?: string;
  view: ExplorerDrawerTab | null;
  path?: string;
  line?: number;
}

const VIEWS: Readonly<Record<string, ExplorerDrawerTab>> = {
  edits: 'edits',
  review: 'edits',
  changes: 'edits',
  health: 'health',
  diagnostics: 'health',
  gaps: 'health',
  history: 'history',
  drift: 'history',
  compare: 'compare',
};

/** Reads the address. What does not look like what it should be is as good as not there. */
export function readPlace(): ProjectPlace {
  const { hash } = window.location;
  const from = hash.indexOf('?');
  const named = new URLSearchParams(from < 0 ? '' : hash.slice(from + 1));
  const text = (name: string, most: number) => {
    const value = named.get(name)?.trim() ?? '';
    return value && value.length <= most && !value.includes('..') ? value : undefined;
  };
  const repoId = text('repoId', 16);
  const repo = text('repo', 120);
  const path = text('path', 1024);
  const line = Number(named.get('line'));
  return {
    isHere: isExplorer(hash),
    view: VIEWS[named.get('tab') ?? ''] ?? null,
    ...(repoId && /^[0-9a-f]{16}$/.test(repoId) ? { repoId } : {}),
    ...(repo ? { repo } : {}),
    ...(path && !path.startsWith('/') ? { path } : {}),
    ...(Number.isInteger(line) && line >= 1 && line <= 10_000_000 ? { line } : {}),
  };
}

/** The address names the project that is open, so that a page loaded anew begins with it. */
export function writePlace({ repoId, displayName }: { repoId: string; displayName: string }): void {
  const { repoId: at } = readPlace();
  if (at === repoId || !isExplorer(window.location.hash)) return;
  window.history?.replaceState(
    null,
    '',
    `${PLACE}?${new URLSearchParams({ repoId, repo: displayName })}`,
  );
}
