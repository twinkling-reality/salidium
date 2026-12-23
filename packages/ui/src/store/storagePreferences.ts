/**
 * One control, concrete ends, and semantic depth rather than verbosity:
 * 0 = Summary (the explanation), 1 = Detail (what the evidence shows), 2 = Source (the evidence).
 */
export type Detail = 0 | 1 | 2;

export const DETAIL_KEY = 'salidium.detail';
export const SIDEBAR_KEY = 'salidium.sidebar';
export const THEME_KEY = 'salidium.theme';
export const APPEARANCE_KEY = 'salidium.appearance.v1';
export const STATS_KEY = 'salidium.stats';
export const INGEST_KEY = 'salidium.ingest';
export const REWIND_KEY = 'salidium.rewind';
export const SIDE_FOLDS_KEY = 'salidium.sideFolds';
export const CANVAS_LENS_KEY = 'salidium.canvasLens';
export const CANVAS_STYLE_KEY = 'salidium.canvasStyle';
export const CANVAS_DENSITY_KEY = 'salidium.canvasDensity';
export const CANVAS_BLAST_KEY = 'salidium.canvasBlastRadius';
export const CANVAS_VERIF_KEY = 'salidium.canvasVerification';

export type CanvasLens = 'auto' | 'brief' | 'narrative' | 'system' | 'sequence' | 'verification';
export type CanvasStyle = 'blueprint' | 'studio';
export type CanvasDensity = 'files' | 'modules';

export type SurfaceTheme = 'studio' | 'paper' | 'slate';
export type AccentColor = 'default' | 'ember' | 'emerald' | 'cobalt' | 'plum' | 'graphite';
export type ColorExpression = 'minimal' | 'balanced' | 'vivid';
export type InterfaceDensity = 'compact' | 'comfortable' | 'spacious';
export type ContrastMode = 'auto' | 'high';

export interface AppearancePreferences {
  surface: SurfaceTheme;
  accent: AccentColor;
  expression: ColorExpression;
  density: InterfaceDensity;
  contrast: ContrastMode;
}

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  surface: 'studio',
  accent: 'default',
  expression: 'balanced',
  density: 'comfortable',
  contrast: 'auto',
};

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

export function storedCanvasLens(): CanvasLens {
  const raw = storageGet(CANVAS_LENS_KEY);
  if (
    raw === 'brief' ||
    raw === 'narrative' ||
    raw === 'system' ||
    raw === 'sequence' ||
    raw === 'verification'
  ) {
    return raw;
  }
  return 'auto';
}

export function storedCanvasStyle(): CanvasStyle {
  const raw = storageGet(CANVAS_STYLE_KEY);
  return raw === 'studio' ? 'studio' : 'blueprint';
}

export function storedCanvasDensity(): CanvasDensity {
  const raw = storageGet(CANVAS_DENSITY_KEY);
  return raw === 'modules' ? 'modules' : 'files';
}

/** The one group whose name the store has to know, because it is the one folded by default. */
export const NOTHING_RECORDED = 'Nothing recorded';

export function storedFolds(): string[] {
  const raw = storageGet(SIDE_FOLDS_KEY);
  if (raw === null) return [NOTHING_RECORDED];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Where the change log is shown. The rail is for glancing while you read the page; the table is
 * for actually working through a long one, which a 320 px column is a poor place to do.
 */
export type HistoryMode = 'off' | 'rail' | 'table';

/** `system` follows the OS; the other two pin it. Stored, because a theme that resets is a bug. */
export type Theme = 'system' | 'light' | 'dark';

let themeFrameA: number | undefined;
let themeFrameB: number | undefined;

/**
 * Suppresses unrelated CSS transitions for two animation frames so theme, surface, accent,
 * expression, contrast, and density changes repaint atomically without border tearing.
 */
export function withAtomicTheming(mutate: () => void, options?: { atomic?: boolean }): void {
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

/**
 * Syncs surface theme, accent color, color expression, interface density, and contrast onto
 * `document.documentElement.dataset`. Default values are omitted so `:root` defaults stay clean.
 */
export function applyAppearance(
  appearance: AppearancePreferences,
  options?: { atomic?: boolean },
): void {
  withAtomicTheming(() => {
    const root = document.documentElement;
    if (appearance.surface === 'studio') delete root.dataset.surface;
    else root.dataset.surface = appearance.surface;

    if (appearance.accent === 'default') delete root.dataset.accent;
    else root.dataset.accent = appearance.accent;

    if (appearance.expression === 'balanced') delete root.dataset.expression;
    else root.dataset.expression = appearance.expression;

    if (appearance.density === 'comfortable') delete root.dataset.density;
    else root.dataset.density = appearance.density;

    if (appearance.contrast === 'auto') delete root.dataset.contrast;
    else root.dataset.contrast = appearance.contrast;
  }, options);
}

export function storedTheme(): Theme {
  const t = storageGet(THEME_KEY);
  return t === 'light' || t === 'dark' ? t : 'system';
}

export function sanitizeAppearance(raw: unknown): AppearancePreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_APPEARANCE };
  const record = raw as Record<string, unknown>;
  const surface: SurfaceTheme =
    record.surface === 'paper' || record.surface === 'slate' ? record.surface : 'studio';
  const accent: AccentColor =
    record.accent === 'ember' ||
    record.accent === 'emerald' ||
    record.accent === 'cobalt' ||
    record.accent === 'plum' ||
    record.accent === 'graphite'
      ? record.accent
      : 'default';
  const expression: ColorExpression =
    record.expression === 'minimal' || record.expression === 'vivid'
      ? record.expression
      : 'balanced';
  const density: InterfaceDensity =
    record.density === 'compact' || record.density === 'spacious' ? record.density : 'comfortable';
  const contrast: ContrastMode = record.contrast === 'high' ? 'high' : 'auto';
  return { surface, accent, expression, density, contrast };
}

export function storedAppearance(): AppearancePreferences {
  const raw = storageGet(APPEARANCE_KEY);
  if (!raw) return { ...DEFAULT_APPEARANCE };
  try {
    return sanitizeAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearance(appearance: AppearancePreferences): void {
  storageSet(APPEARANCE_KEY, JSON.stringify(appearance));
}

export function isDefaultAppearance(appearance: AppearancePreferences): boolean {
  return (
    appearance.surface === DEFAULT_APPEARANCE.surface &&
    appearance.accent === DEFAULT_APPEARANCE.accent &&
    appearance.expression === DEFAULT_APPEARANCE.expression &&
    appearance.density === DEFAULT_APPEARANCE.density &&
    appearance.contrast === DEFAULT_APPEARANCE.contrast
  );
}

export function storedDetail(): Detail {
  const d = storageGet(DETAIL_KEY);
  if (d === '1') return 1;
  if (d === '2') return 2;
  return 0;
}

/** The section summoned over the page. Nothing is a section of the document any more. */
export type PanelId = 'checks' | 'left' | 'review' | 'evidence' | 'where' | 'ask';
