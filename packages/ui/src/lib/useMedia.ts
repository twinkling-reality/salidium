import { useCallback, useSyncExternalStore } from 'react';

/** Whether the window is as the query says. It is asked again when that changes. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    useCallback(
      (changed) => {
        const media = window.matchMedia?.(query);
        media?.addEventListener('change', changed);
        return () => media?.removeEventListener('change', changed);
      },
      [query],
    ),
    () => window.matchMedia?.(query).matches ?? false,
    () => false,
  );
}
