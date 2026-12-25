import { useAppStore } from '../../store/appStore.ts';

const PLACE = '#/explore';

export const isExplorer = (hash: string) => /^#\/explore(?=[/?&]|$)/.test(hash);

/** Its list covers a window as narrow as this. */
export const NARROW = '(max-width: 900px)';

/** On a narrow window the Explorer is to be seen first, and not the list that covers it. */
export function openExplorer(): void {
  const { sidebarOpen, toggleSidebar } = useAppStore.getState();
  if (sidebarOpen && window.matchMedia(NARROW).matches) toggleSidebar();
  window.location.hash = PLACE;
}
