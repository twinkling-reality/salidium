/** How a project is shown. It is kept in this browser. */
export type ExplorerLearnMode = 'diagram' | 'reading' | 'guided';
export type ExplorerFraming = 'plain' | 'code';

export interface ExplorerPreferences {
  learnMode: ExplorerLearnMode;
  framing: ExplorerFraming;
  showMetrics: boolean;
}

const DEFAULTS: ExplorerPreferences = {
  learnMode: 'diagram',
  framing: 'plain',
  showMetrics: false,
};
const STORAGE_KEY = 'salidium.explorer.prefs.v2';

export function loadExplorerPrefs(): ExplorerPreferences {
  if (typeof window === 'undefined') return DEFAULTS;
  try {
    const kept = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
    return {
      learnMode: ['reading', 'guided'].includes(kept.learnMode) ? kept.learnMode : 'diagram',
      // An older version kept `tech` too, which wrote the names as they are in the code.
      framing: ['code', 'tech'].includes(kept.framing) ? 'code' : 'plain',
      showMetrics: Boolean(kept.showMetrics),
    };
  } catch {
    return DEFAULTS;
  }
}

export function saveExplorerPrefs(prefs: ExplorerPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Without a storage it counts until the page is closed.
  }
}
