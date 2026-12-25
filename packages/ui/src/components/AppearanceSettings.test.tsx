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

  it('holds what counts for every page', () => {
    const html = renderToStaticMarkup(<AppearanceSettings />);
    for (const own of ['Mode', 'Higher contrast', 'Keyboard']) expect(html).toContain(own);
    expect(html).toContain('data-testid="appearance-mode-system"');
    expect(html).toContain('data-testid="appearance-mode-light"');
    expect(html).toContain('data-testid="appearance-mode-dark"');
    expect(html).toContain('data-testid="appearance-contrast-toggle"');
    expect(html).toMatch(/aria-disabled="true"[^>]*data-testid="appearance-reset-btn"/);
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
