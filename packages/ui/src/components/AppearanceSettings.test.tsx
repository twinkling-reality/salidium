import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APPEARANCE, useAppStore } from '../store/appStore.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
  };
}

describe('AppearanceSettings', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
    useAppStore.getState().resetAppearance();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders all curated appearance controls, surface previews, accents, and semantic preview strip', () => {
    const html = renderToStaticMarkup(<AppearanceSettings />);

    expect(html).toContain('data-testid="appearance-settings"');
    expect(html).toContain('data-testid="appearance-mode-system"');
    expect(html).toContain('data-testid="appearance-mode-light"');
    expect(html).toContain('data-testid="appearance-mode-dark"');
    expect(html).toContain('data-testid="appearance-surface-studio"');
    expect(html).toContain('data-testid="appearance-surface-paper"');
    expect(html).toContain('data-testid="appearance-surface-slate"');
    expect(html).toContain('data-testid="appearance-contrast-toggle"');
    expect(html).toContain('data-testid="appearance-accent-default"');
    expect(html).toContain('data-testid="appearance-accent-ember"');
    expect(html).toContain('data-testid="appearance-accent-emerald"');
    expect(html).toContain('data-testid="appearance-accent-cobalt"');
    expect(html).toContain('data-testid="appearance-accent-plum"');
    expect(html).toContain('data-testid="appearance-accent-graphite"');
    expect(html).toContain('data-testid="appearance-expression-minimal"');
    expect(html).toContain('data-testid="appearance-expression-balanced"');
    expect(html).toContain('data-testid="appearance-expression-vivid"');
    expect(html).toContain('data-testid="appearance-density-compact"');
    expect(html).toContain('data-testid="appearance-density-comfortable"');
    expect(html).toContain('data-testid="appearance-density-spacious"');
    expect(html).toContain('Claude Code');
    expect(html).toContain('feat/themes');
    expect(html).toContain('App');
    expect(html).toContain('Verified');
    expect(html).toMatch(/disabled=""[^>]*data-testid="appearance-reset-btn"/);
  });

  it('syncs appearance mutations cleanly', () => {
    useAppStore.getState().setTheme('dark');
    useAppStore.getState().setAppearance({
      surface: 'slate',
      accent: 'plum',
      expression: 'vivid',
      density: 'spacious',
      contrast: 'high',
    });

    expect(document.documentElement.dataset).toMatchObject({
      theme: 'dark',
      surface: 'slate',
      accent: 'plum',
      expression: 'vivid',
      density: 'spacious',
      contrast: 'high',
    });

    useAppStore.getState().resetAppearance();
    expect(useAppStore.getState().theme).toBe('system');
    expect(useAppStore.getState().appearance).toEqual(DEFAULT_APPEARANCE);
  });
});
