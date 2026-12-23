/**
 * Per-person comprehension preferences persisted locally in the browser.
 * Adapts how Salidium explains a codebase without forcing anyone through jargon or walls of controls.
 */

export type ExplorerLearnMode = 'diagram' | 'reading' | 'guided';
export type ExplorerFraming = 'plain' | 'code' | 'tech';
export type ExplorerReferenceTech = '' | 'express' | 'rails' | 'django' | 'react' | 'spring';

export interface ExplorerPreferences {
  learnMode: ExplorerLearnMode;
  framing: ExplorerFraming;
  referenceTech: ExplorerReferenceTech;
  showMetrics: boolean;
}

export const REFERENCE_TECH_OPTIONS: readonly {
  id: Exclude<ExplorerReferenceTech, ''>;
  label: string;
}[] = [
  { id: 'react', label: 'React' },
  { id: 'express', label: 'Express' },
  { id: 'rails', label: 'Rails' },
  { id: 'django', label: 'Django' },
  { id: 'spring', label: 'Spring' },
];

export const DEFAULT_EXPLORER_PREFS: ExplorerPreferences = {
  learnMode: 'diagram',
  framing: 'plain',
  referenceTech: '',
  showMetrics: false,
};

const STORAGE_KEY = 'salidium.explorer.prefs.v2';

export function loadExplorerPrefs(): ExplorerPreferences {
  if (typeof window === 'undefined') return DEFAULT_EXPLORER_PREFS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_EXPLORER_PREFS;
    const parsed = JSON.parse(raw) as Partial<ExplorerPreferences>;
    const learnMode: ExplorerLearnMode =
      parsed.learnMode === 'diagram' ||
      parsed.learnMode === 'reading' ||
      parsed.learnMode === 'guided'
        ? parsed.learnMode
        : DEFAULT_EXPLORER_PREFS.learnMode;
    const framing: ExplorerFraming =
      parsed.framing === 'plain' || parsed.framing === 'code' || parsed.framing === 'tech'
        ? parsed.framing
        : DEFAULT_EXPLORER_PREFS.framing;
    const referenceTech: ExplorerReferenceTech =
      typeof parsed.referenceTech === 'string' &&
      (parsed.referenceTech === '' ||
        REFERENCE_TECH_OPTIONS.some((o) => o.id === parsed.referenceTech))
        ? (parsed.referenceTech as ExplorerReferenceTech)
        : '';
    const showMetrics = Boolean(parsed.showMetrics);
    return { learnMode, framing, referenceTech, showMetrics };
  } catch {
    return DEFAULT_EXPLORER_PREFS;
  }
}

export function saveExplorerPrefs(prefs: ExplorerPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function describeCustomSummary(prefs: ExplorerPreferences): string {
  const modeLabel =
    prefs.learnMode === 'reading'
      ? 'Reading'
      : prefs.learnMode === 'guided'
        ? 'Step-by-step'
        : 'Diagram';
  if (prefs.framing === 'code') return `${modeLabel} · Code`;
  if (prefs.framing === 'tech' && prefs.referenceTech) {
    const opt = REFERENCE_TECH_OPTIONS.find((o) => o.id === prefs.referenceTech);
    return `${modeLabel} · Like ${opt?.label ?? prefs.referenceTech}`;
  }
  return modeLabel;
}
