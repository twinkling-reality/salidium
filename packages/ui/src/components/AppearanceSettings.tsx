import { useMedia } from '../lib/useMedia.ts';
import { type Theme, useAppStore } from '../store/appStore.ts';
import { isDefaultAppearance } from '../store/storagePreferences.ts';
import { ExplorerAppearance } from './ExplorerAppearance.tsx';
import { Choice, Section, Switch } from './panelParts.tsx';

/** Light or dark as it is now, also while it follows the system. */
export function useResolvedPolarity(theme: Theme): 'light' | 'dark' {
  const isDark = useMedia('(prefers-color-scheme: dark)');
  if (theme !== 'system') return theme;
  return isDark ? 'dark' : 'light';
}

const MODES: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** The look of the program, and whether single keys act. It is kept in this browser. */
export function AppearanceSettings() {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const appearance = useAppStore((s) => s.appearance);
  const setAppearance = useAppStore((s) => s.setAppearance);
  const singleKeys = useAppStore((s) => s.singleKeyShortcuts);
  const setSingleKeys = useAppStore((s) => s.setSingleKeyShortcuts);
  const reset = useAppStore((s) => s.resetAppearance);
  const isDark = useResolvedPolarity(theme) === 'dark';
  const systemAsks = useMedia('(prefers-contrast: more)');
  const isHigh = appearance.contrast === 'high';
  const canReset = theme !== 'system' || !isDefaultAppearance(appearance);
  return (
    <>
      <Section title="Mode">
        <Choice
          arrows
          name="Mode"
          value={theme}
          options={MODES}
          testId="appearance-mode"
          choose={setTheme}
        />
        {theme === 'system' && (
          <p className="sp-note">Matching system ({isDark ? 'Dark' : 'Light'})</p>
        )}
        <Switch
          label="Higher contrast"
          note={
            systemAsks && !isHigh
              ? 'On, because your system asks for it.'
              : 'Text and edges stand out more.'
          }
          on={isHigh || systemAsks}
          testId="appearance-contrast-toggle"
          set={() => setAppearance({ contrast: isHigh ? 'auto' : 'high' })}
        />
      </Section>
      <Section title="Keyboard">
        <Switch
          label="Single-key shortcuts"
          note={
            singleKeys
              ? 'Keys such as J, K and E act on their own.'
              : 'Only shortcuts with Cmd or Ctrl act.'
          }
          on={singleKeys}
          set={setSingleKeys}
        />
      </Section>
      <ExplorerAppearance isDark={isDark} />
      <section aria-label="All of this">
        <p className="sp-note">Saved in this browser.</p>
        {/* It keeps the keyboard when there is nothing left to reset. */}
        <button
          type="button"
          className="sp-btn"
          aria-disabled={!canReset || undefined}
          data-testid="appearance-reset-btn"
          onClick={() => canReset && reset()}
        >
          Reset appearance
        </button>
      </section>
    </>
  );
}
