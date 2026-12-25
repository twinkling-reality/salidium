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

  it('holds every choice, and below its own title what changes the Explorer alone', () => {
    const html = renderToStaticMarkup(<AppearanceSettings />);
    const [everywhere = '', explorer = ''] = html.split('<h3>Explorer</h3>');
    for (const own of ['Mode', 'Higher contrast', 'Keyboard']) expect(everywhere).toContain(own);
    for (const its of ['Surface theme', 'Accent color', 'Color expression', 'Interface density']) {
      expect(everywhere).not.toContain(its);
      expect(explorer).toContain(its);
    }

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
    expect(html).toContain('App');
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
