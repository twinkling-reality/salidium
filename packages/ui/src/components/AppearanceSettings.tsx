import { useEffect, useState } from 'react';
import {
  type CanvasStyleConfig,
  type ConnectorCurveStyle,
  hasCustomCanvasLayout,
  hasCustomCanvasPalette,
  type SectionMarkerStyle,
} from '../lib/visualPresets.ts';
import {
  type AccentColor,
  type ColorExpression,
  type InterfaceDensity,
  type SurfaceTheme,
  type Theme,
  useAppStore,
} from '../store/appStore.ts';
import { isDefaultAppearance } from '../store/storagePreferences.ts';
import { FileLangMark, FileNameLabel } from './FileLangMark.tsx';
import { Icon, type IconName } from './Icon.tsx';

function useResolvedPolarity(theme: Theme): 'light' | 'dark' {
  const [osDark, setOsDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setOsDark(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  if (theme === 'dark') return 'dark';
  if (theme === 'light') return 'light';
  return osDark ? 'dark' : 'light';
}

function useSystemMoreContrast(): boolean {
  const [more, setMore] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-contrast: more)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-contrast: more)');
    const update = () => setMore(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  return more;
}

const MODES: ReadonlyArray<{ value: Theme; label: string; icon: IconName }> = [
  { value: 'system', label: 'System', icon: 'auto' },
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
];

interface SurfacePreviewPalette {
  side: string;
  bg: string;
  card: string;
  border: string;
  ink: string;
}

const SURFACES: ReadonlyArray<{
  value: SurfaceTheme;
  label: string;
  detail: string;
  light: SurfacePreviewPalette;
  dark: SurfacePreviewPalette;
}> = [
  {
    value: 'studio',
    label: 'Studio',
    detail: 'Mist and obsidian',
    light: {
      side: '#f5f6f8',
      bg: '#ffffff',
      card: '#eceff3',
      border: 'rgba(17, 20, 24, 0.12)',
      ink: '#111418',
    },
    dark: {
      side: '#0f1218',
      bg: '#090b0f',
      card: '#161b24',
      border: 'rgba(255, 255, 255, 0.12)',
      ink: '#f3f5f8',
    },
  },
  {
    value: 'paper',
    label: 'Warm paper',
    detail: 'Editorial stone tone',
    light: {
      side: '#f3efe9',
      bg: '#faf8f5',
      card: '#eae4dc',
      border: 'rgba(26, 23, 20, 0.14)',
      ink: '#1a1714',
    },
    dark: {
      side: '#15120f',
      bg: '#0e0c0a',
      card: '#1d1915',
      border: 'rgba(244, 239, 232, 0.14)',
      ink: '#f4efe8',
    },
  },
  {
    value: 'slate',
    label: 'Midnight slate',
    detail: 'Cool alpine blue gray',
    light: {
      side: '#eaeff5',
      bg: '#f4f7fa',
      card: '#dfe7f0',
      border: 'rgba(16, 23, 32, 0.14)',
      ink: '#101720',
    },
    dark: {
      side: '#121a26',
      bg: '#0b111a',
      card: '#1a2331',
      border: 'rgba(218, 232, 248, 0.15)',
      ink: '#eef3f9',
    },
  },
];

const ACCENTS: ReadonlyArray<{
  value: AccentColor;
  label: string;
  light: string;
  dark: string;
  lightFg: string;
  darkFg: string;
}> = [
  {
    value: 'default',
    label: 'Glacier blue',
    light: '#0e64b8',
    dark: '#64c4ff',
    lightFg: '#ffffff',
    darkFg: '#090b0f',
  },
  {
    value: 'ember',
    label: 'Ember',
    light: '#ad4120',
    dark: '#f08e68',
    lightFg: '#ffffff',
    darkFg: '#120d0a',
  },
  {
    value: 'emerald',
    label: 'Emerald',
    light: '#0e7454',
    dark: '#54cf9e',
    lightFg: '#ffffff',
    darkFg: '#08120e',
  },
  {
    value: 'cobalt',
    label: 'Cobalt',
    light: '#3f50b8',
    dark: '#94a8f8',
    lightFg: '#ffffff',
    darkFg: '#0b0e18',
  },
  {
    value: 'plum',
    label: 'Plum',
    light: '#7e3fa3',
    dark: '#cf9ae9',
    lightFg: '#ffffff',
    darkFg: '#120b17',
  },
  {
    value: 'graphite',
    label: 'Graphite',
    light: '#252b34',
    dark: '#dce2ea',
    lightFg: '#f8f9fb',
    darkFg: '#0b0e12',
  },
];

const EXPRESSIONS: ReadonlyArray<{ value: ColorExpression; label: string; note: string }> = [
  {
    value: 'minimal',
    label: 'Minimal',
    note: 'Keeps chrome monochrome and reserves color for verdicts and active focus.',
  },
  {
    value: 'balanced',
    label: 'Balanced',
    note: 'Adds calm semantic tints to provider marks, branches, file cues, and active controls.',
  },
  {
    value: 'vivid',
    label: 'Vivid',
    note: 'Raises landmark tint contrast and subtly tints file extensions for rapid scanning.',
  },
];

const DENSITIES: ReadonlyArray<{ value: InterfaceDensity; label: string; note: string }> = [
  {
    value: 'compact',
    label: 'Compact',
    note: 'Tighter rows and card padding to fit more sessions and evidence on screen.',
  },
  {
    value: 'comfortable',
    label: 'Comfortable',
    note: 'Balanced studio rhythm for scanning lists and reading session briefs.',
  },
  {
    value: 'spacious',
    label: 'Spacious',
    note: 'Extra vertical breathing room across lists, briefs, and panels.',
  },
];

const CANVAS_SECTIONS: ReadonlyArray<readonly [keyof CanvasStyleConfig['sections'], string]> = [
  ['briefLead', 'Executive brief'],
  ['agentAndTools', 'Agent and tools'],
  ['editedFilesSummary', 'Edited files card'],
  ['checksAndReview', 'Checks and review'],
  ['codeMap', 'Code map'],
  ['coverageMeter', 'Coverage bar'],
];

function handleRadioKeyDown<T extends string>(
  event: React.KeyboardEvent,
  items: ReadonlyArray<{ value: T }>,
  current: T,
  onSelect: (value: T) => void,
) {
  if (
    event.key !== 'ArrowRight' &&
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowLeft' &&
    event.key !== 'ArrowUp'
  ) {
    return;
  }
  event.preventDefault();
  const idx = items.findIndex((item) => item.value === current);
  if (idx < 0) return;
  const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
  const next = items[(idx + delta + items.length) % items.length];
  if (next) onSelect(next.value);
}

export function AppearanceSettings({
  canInspectCanvas,
  onOpenCanvasInspector,
}: {
  canInspectCanvas: boolean;
  onOpenCanvasInspector: () => void;
}) {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const appearance = useAppStore((s) => s.appearance);
  const setAppearance = useAppStore((s) => s.setAppearance);
  const singleKeys = useAppStore((s) => s.singleKeyShortcuts);
  const setSingleKeys = useAppStore((s) => s.setSingleKeyShortcuts);
  const resetAppearance = useAppStore((s) => s.resetAppearance);
  const canvasStyleConfig = useAppStore((s) => s.canvasStyleConfig);
  const updateCanvasStyleConfig = useAppStore((s) => s.updateCanvasStyleConfig);
  const resetCanvasPaletteConfig = useAppStore((s) => s.resetCanvasPaletteConfig);

  const polarity = useResolvedPolarity(theme);
  const systemMoreContrast = useSystemMoreContrast();
  const activeAccent =
    ACCENTS.find((a) => a.value === appearance.accent) ??
    ({
      value: 'default',
      label: 'Glacier blue',
      light: '#0e64b8',
      dark: '#64c4ff',
      lightFg: '#ffffff',
      darkFg: '#090b0f',
    } as const);
  const activeAccentHex = polarity === 'dark' ? activeAccent.dark : activeAccent.light;
  const activeExpression =
    EXPRESSIONS.find((e) => e.value === appearance.expression) ??
    ({
      value: 'balanced',
      label: 'Balanced',
      note: 'Adds calm semantic tints to provider marks, branches, file cues, and active controls.',
    } as const);
  const activeDensity =
    DENSITIES.find((d) => d.value === appearance.density) ??
    ({
      value: 'comfortable',
      label: 'Comfortable',
      note: 'Balanced studio rhythm for scanning lists and reading session briefs.',
    } as const);

  const customPalette = hasCustomCanvasPalette(canvasStyleConfig);
  const customLayout = hasCustomCanvasLayout(canvasStyleConfig);
  const canReset =
    theme !== 'system' || !isDefaultAppearance(appearance) || customPalette || customLayout;

  const toggleSection = (key: keyof CanvasStyleConfig['sections']) => {
    updateCanvasStyleConfig({
      sections: {
        ...canvasStyleConfig.sections,
        [key]: !canvasStyleConfig.sections[key],
      },
    });
  };

  return (
    <div className="appearance-body scroll-fade" data-testid="appearance-settings">
      {/* Section 1: Mode */}
      <section className="appearance-section" aria-labelledby="appearance-mode-heading">
        <div className="appearance-head">
          <h3 className="appearance-title" id="appearance-mode-heading">
            Mode
          </h3>
          {theme === 'system' && (
            <span className="appearance-meta">
              Matching system ({polarity === 'dark' ? 'Dark' : 'Light'})
            </span>
          )}
        </div>
        <fieldset className="appearance-seg" aria-labelledby="appearance-mode-heading">
          <legend className="sr-only">Color mode</legend>
          {MODES.map((mode) => {
            const active = theme === mode.value;
            return (
              <button
                key={mode.value}
                type="button"
                aria-pressed={active}
                className={`appearance-seg-btn ${active ? 'is-on' : ''}`}
                data-testid={`appearance-mode-${mode.value}`}
                onKeyDown={(e) => handleRadioKeyDown(e, MODES, theme, setTheme)}
                onClick={() => setTheme(mode.value)}
              >
                <Icon name={mode.icon} />
                <span>{mode.label}</span>
              </button>
            );
          })}
        </fieldset>
      </section>

      {/* Section 2: Surface theme + orthogonal Higher contrast */}
      <section className="appearance-section" aria-labelledby="appearance-surface-heading">
        <div className="appearance-head">
          <h3 className="appearance-title" id="appearance-surface-heading">
            Surface theme
          </h3>
        </div>
        <p className="appearance-note">Sets workspace grounds, glass panels, and border tone.</p>
        <fieldset className="appearance-surfaces" aria-labelledby="appearance-surface-heading">
          <legend className="sr-only">Surface theme</legend>
          {SURFACES.map((surface) => {
            const active = appearance.surface === surface.value;
            const pal = polarity === 'dark' ? surface.dark : surface.light;
            return (
              <button
                key={surface.value}
                type="button"
                aria-pressed={active}
                className={`appearance-surface-card ${active ? 'is-on' : ''}`}
                data-testid={`appearance-surface-${surface.value}`}
                onKeyDown={(e) =>
                  handleRadioKeyDown(e, SURFACES, appearance.surface, (value) =>
                    setAppearance({ surface: value }),
                  )
                }
                onClick={() => setAppearance({ surface: surface.value })}
              >
                <span
                  className="appearance-thumb"
                  style={{ borderColor: pal.border, background: pal.bg }}
                  aria-hidden="true"
                >
                  <span
                    className="appearance-thumb-side"
                    style={{ background: pal.side, borderRightColor: pal.border }}
                  >
                    <span
                      className="appearance-thumb-bar"
                      style={{ background: activeAccentHex, width: '78%' }}
                    />
                    <span
                      className="appearance-thumb-bar"
                      style={{ background: pal.ink, opacity: 0.25, width: '64%' }}
                    />
                    <span
                      className="appearance-thumb-bar"
                      style={{ background: pal.ink, opacity: 0.16, width: '50%' }}
                    />
                  </span>
                  <span className="appearance-thumb-main">
                    <span
                      className="appearance-thumb-card"
                      style={{ background: pal.card, borderColor: pal.border }}
                    >
                      <span
                        className="appearance-thumb-dot"
                        style={{ background: activeAccentHex }}
                      />
                      <span
                        className="appearance-thumb-bar"
                        style={{ background: pal.ink, opacity: 0.45, width: '58%' }}
                      />
                    </span>
                    <span
                      className="appearance-thumb-dock"
                      style={{ background: pal.card, borderColor: pal.border }}
                    />
                  </span>
                </span>
                <span className="appearance-surface-meta">
                  <span className="appearance-surface-name">{surface.label}</span>
                  {active && <Icon name="check" />}
                </span>
                <span className="appearance-surface-sub">{surface.detail}</span>
              </button>
            );
          })}
        </fieldset>

        <div className="appearance-contrast-row">
          <div className="appearance-contrast-copy">
            <span className="appearance-contrast-label" id="appearance-contrast-label">
              Higher contrast
            </span>
            <span className="appearance-contrast-sub">
              {appearance.contrast === 'high'
                ? 'Stronger borders, AAA ink, and denser glass on any surface.'
                : systemMoreContrast
                  ? 'Active automatically from your system contrast setting.'
                  : 'Strengthens borders, muted ink, and glass legibility.'}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-labelledby="appearance-contrast-label"
            aria-checked={appearance.contrast === 'high'}
            className={`appearance-switch ${appearance.contrast === 'high' ? 'is-on' : ''}`}
            data-testid="appearance-contrast-toggle"
            onClick={() =>
              setAppearance({
                contrast: appearance.contrast === 'high' ? 'auto' : 'high',
              })
            }
          >
            <span className="appearance-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </section>

      {/* Section 3: Accent color */}
      <section className="appearance-section" aria-labelledby="appearance-accent-heading">
        <div className="appearance-head">
          <h3 className="appearance-title" id="appearance-accent-heading">
            Accent color
          </h3>
          <span className="appearance-meta">
            {activeAccent.label}
            {activeAccent.value === 'default' ? ' (default)' : ''}
          </span>
        </div>
        <fieldset className="appearance-swatches" aria-labelledby="appearance-accent-heading">
          <legend className="sr-only">Accent color</legend>
          {ACCENTS.map((accent) => {
            const active = appearance.accent === accent.value;
            const swatchBg = polarity === 'dark' ? accent.dark : accent.light;
            const swatchFg = polarity === 'dark' ? accent.darkFg : accent.lightFg;
            return (
              <button
                key={accent.value}
                type="button"
                aria-pressed={active}
                aria-label={accent.label}
                title={accent.label}
                className={`appearance-swatch-btn ${active ? 'is-on' : ''}`}
                data-testid={`appearance-accent-${accent.value}`}
                onKeyDown={(e) =>
                  handleRadioKeyDown(e, ACCENTS, appearance.accent, (value) =>
                    setAppearance({ accent: value }),
                  )
                }
                onClick={() => setAppearance({ accent: accent.value })}
              >
                <span
                  className="appearance-swatch"
                  style={
                    {
                      '--swatch-bg': swatchBg,
                      '--swatch-fg': swatchFg,
                    } as React.CSSProperties
                  }
                >
                  {active && <Icon name="check" />}
                </span>
              </button>
            );
          })}
        </fieldset>
      </section>

      {/* Section 4: Color expression + live semantic preview strip */}
      <section className="appearance-section" aria-labelledby="appearance-expression-heading">
        <div className="appearance-head">
          <h3 className="appearance-title" id="appearance-expression-heading">
            Color expression
          </h3>
        </div>
        <fieldset className="appearance-seg" aria-labelledby="appearance-expression-heading">
          <legend className="sr-only">Color expression</legend>
          {EXPRESSIONS.map((item) => {
            const active = appearance.expression === item.value;
            return (
              <button
                key={item.value}
                type="button"
                aria-pressed={active}
                className={`appearance-seg-btn ${active ? 'is-on' : ''}`}
                data-testid={`appearance-expression-${item.value}`}
                onKeyDown={(e) =>
                  handleRadioKeyDown(e, EXPRESSIONS, appearance.expression, (value) =>
                    setAppearance({ expression: value }),
                  )
                }
                onClick={() => setAppearance({ expression: item.value })}
              >
                <span>{item.label}</span>
              </button>
            );
          })}
        </fieldset>
        <p className="appearance-note">{activeExpression.note}</p>

        <div className="appearance-expr-preview" aria-hidden="true">
          <span className="provider-chip" data-provider="claude-code">
            <Icon name="claude" />
            <span>Claude Code</span>
          </span>
          <span className="masthead-branch-pill mono" data-branch-kind="feature">
            <Icon name="branch" />
            <span>feat/themes</span>
          </span>
          <span className="appearance-preview-file mono">
            <FileLangMark path="src/App.tsx" />
            <FileNameLabel name="App.tsx" path="src/App.tsx" />
          </span>
          <span className="verdict-pill appearance-preview-verdict" data-tone="pass">
            <span className="verdict-pill-dot" />
            <span>Verified</span>
          </span>
        </div>
      </section>

      {/* Section 5: Interface density */}
      <section className="appearance-section" aria-labelledby="appearance-density-heading">
        <div className="appearance-head">
          <h3 className="appearance-title" id="appearance-density-heading">
            Interface density
          </h3>
        </div>
        <fieldset className="appearance-seg" aria-labelledby="appearance-density-heading">
          <legend className="sr-only">Interface density</legend>
          {DENSITIES.map((item) => {
            const active = appearance.density === item.value;
            return (
              <button
                key={item.value}
                type="button"
                aria-pressed={active}
                className={`appearance-seg-btn ${active ? 'is-on' : ''}`}
                data-testid={`appearance-density-${item.value}`}
                onKeyDown={(e) =>
                  handleRadioKeyDown(e, DENSITIES, appearance.density, (value) =>
                    setAppearance({ density: value }),
                  )
                }
                onClick={() => setAppearance({ density: item.value })}
              >
                <span>{item.label}</span>
              </button>
            );
          })}
        </fieldset>
        <p className="appearance-note">{activeDensity.note}</p>
      </section>

      {/* Section 6: Keyboard */}
      <section className="appearance-section" aria-labelledby="appearance-keyboard-heading">
        <div className="appearance-head">
          <h3 className="appearance-title" id="appearance-keyboard-heading">
            Keyboard
          </h3>
        </div>
        <div className="appearance-contrast-row">
          <div className="appearance-contrast-copy">
            <span className="appearance-contrast-label" id="appearance-single-keys-label">
              Single-key shortcuts
            </span>
            <span className="appearance-contrast-sub">
              {singleKeys
                ? 'Keys such as H, F and 1 to 4 act on their own.'
                : 'Only shortcuts with Cmd or Ctrl act.'}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-labelledby="appearance-single-keys-label"
            aria-checked={singleKeys}
            className={`appearance-switch ${singleKeys ? 'is-on' : ''}`}
            onClick={() => setSingleKeys(!singleKeys)}
          >
            <span className="appearance-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </section>

      {/* Section 7: Canvas layout (structural controls + decoupled advanced inspector) */}
      <section className="appearance-section">
        <details className="ops-disclosure appearance-disclosure">
          <summary>
            <span>Canvas layout</span>
            <span className="appearance-meta">
              {customPalette || customLayout ? 'Customized' : 'Default'}
            </span>
          </summary>
          <div className="appearance-disclosure-body">
            {customPalette && (
              <div className="appearance-canvas-banner" role="status">
                <span>Custom canvas colors are overriding the active theme.</span>
                <button
                  type="button"
                  className="ops-btn is-compact"
                  onClick={resetCanvasPaletteConfig}
                >
                  Use theme colors
                </button>
              </div>
            )}

            <div className="appearance-sub-group">
              <span className="appearance-sub-label">Overview sections</span>
              <div className="appearance-pill-wrap">
                {CANVAS_SECTIONS.map(([key, label]) => {
                  const active = canvasStyleConfig.sections[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`canvas-pill ${active ? 'is-on' : ''}`}
                      aria-pressed={active}
                      onClick={() => toggleSection(key)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="appearance-sub-group">
              <span className="appearance-sub-label">Connector curve</span>
              <div className="appearance-seg">
                {(
                  [
                    ['bezier', 'Bezier'],
                    ['step', 'Step'],
                    ['straight', 'Straight'],
                  ] as ReadonlyArray<readonly [ConnectorCurveStyle, string]>
                ).map(([value, label]) => {
                  const active = canvasStyleConfig.connectorStyle === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      className={`appearance-seg-btn ${active ? 'is-on' : ''}`}
                      aria-pressed={active}
                      onClick={() => updateCanvasStyleConfig({ connectorStyle: value })}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="appearance-sub-group">
              <span className="appearance-sub-label">Section index</span>
              <div className="appearance-seg">
                {(
                  [
                    ['none', 'None'],
                    ['square', 'Square'],
                    ['number', 'Number'],
                  ] as ReadonlyArray<readonly [SectionMarkerStyle, string]>
                ).map(([value, label]) => {
                  const active = canvasStyleConfig.sectionMarker === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      className={`appearance-seg-btn ${active ? 'is-on' : ''}`}
                      aria-pressed={active}
                      onClick={() => updateCanvasStyleConfig({ sectionMarker: value })}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="appearance-advanced-row">
              <button
                type="button"
                className="ops-btn is-compact"
                disabled={!canInspectCanvas}
                onClick={onOpenCanvasInspector}
              >
                <Icon name="sliders" />
                <span>Advanced overrides</span>
              </button>
              {!canInspectCanvas && (
                <span className="appearance-note">
                  Open a session to edit per-canvas overrides.
                </span>
              )}
            </div>
          </div>
        </details>
      </section>

      <footer className="appearance-foot">
        <span className="appearance-note">Saved in this browser</span>
        <button
          type="button"
          className="ops-btn is-compact"
          disabled={!canReset}
          data-testid="appearance-reset-btn"
          onClick={resetAppearance}
        >
          <Icon name="reset" />
          <span>Reset appearance</span>
        </button>
      </footer>
    </div>
  );
}
