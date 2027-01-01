export const SIDEBAR_KEY = 'salidium.sidebar';
export const THEME_KEY = 'salidium.theme';
export const STATS_KEY = 'salidium.stats';
export const INGEST_KEY = 'salidium.ingest';
export const SINGLE_KEYS_KEY = 'salidium.singleKeyShortcuts';

export function storageGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
      ? localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

export function storageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota or SSR absence.
  }
}

/** `system` follows the OS; the other two pin it. Stored, because a theme that resets is a bug. */
export type Theme = 'system' | 'light' | 'dark';

let themeFrameA: number | undefined;
let themeFrameB: number | undefined;

/**
 * Suppresses unrelated CSS transitions for two animation frames so that a change of the theme
 * repaints at once.
 */
function withAtomicTheming(mutate: () => void, options?: { atomic?: boolean }): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const useAtomic = Boolean(options?.atomic) && typeof requestAnimationFrame === 'function';

  if (useAtomic) {
    if (typeof cancelAnimationFrame === 'function') {
      if (themeFrameA !== undefined) cancelAnimationFrame(themeFrameA);
      if (themeFrameB !== undefined) cancelAnimationFrame(themeFrameB);
    }
    root.dataset.theming = '';
  }

  mutate();

  if (useAtomic) {
    themeFrameA = requestAnimationFrame(() => {
      themeFrameB = requestAnimationFrame(() => {
        delete root.dataset.theming;
        themeFrameA = undefined;
        themeFrameB = undefined;
      });
    });
  }
}

/**
 * The stylesheet reads `[data-theme]`, and its absence means "follow `prefers-color-scheme`".
 * Applied at module load rather than in an effect so the first paint is already correct.
 */
export function applyTheme(theme: Theme, options?: { atomic?: boolean }): void {
  withAtomicTheming(() => {
    const root = document.documentElement;
    if (theme === 'system') delete root.dataset.theme;
    else root.dataset.theme = theme;
  }, options);
}

export function storedTheme(): Theme {
  const t = storageGet(THEME_KEY);
  return t === 'light' || t === 'dark' ? t : 'system';
}

/** What can be opened beside the page of a session. */
export type PanelId = 'where';
