import { useAppStore } from '../../store/appStore.ts';

const PLACE = '#/explore';

export const isExplorer = (hash: string) => /^#\/explore(?=[/?&]|$)/.test(hash);

/** Its list covers a window as narrow as this. */
export const NARROW = '(max-width: 900px)';

/** The id that the Explorer gives a repository: `folderId` of the engine, which no browser can load. */
async function idOf(folder: string): Promise<string> {
  const sum = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(folder));
  const first = Array.from(new Uint8Array(sum, 0, 8));
  return first.map((one) => one.toString(16).padStart(2, '0')).join('');
}

/**
 * On a narrow window the Explorer is to be seen first, and not the list that covers it. It begins
 * with the repository in `folder`, and without one with the newest.
 */
export async function openExplorer(folder?: string): Promise<void> {
  // The id tells two of one name apart. The name helps where the same folder is written in another way.
  const repo = folder?.split(/[\\/]/).at(-1);
  const at = folder && repo && new URLSearchParams({ repoId: await idOf(folder), repo });
  const { sidebarOpen, toggleSidebar } = useAppStore.getState();
  if (sidebarOpen && window.matchMedia(NARROW).matches) toggleSidebar();
  window.location.hash = at ? `${PLACE}?${at}` : PLACE;
}
