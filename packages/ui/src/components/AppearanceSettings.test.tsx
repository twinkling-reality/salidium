import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APPEARANCE, useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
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

  it('goes to the look beside it by Left and Right, and is scrolled by Up and Down', async () => {
    const page = await mountWithMiniDom(<AppearanceSettings />);
    Object.assign(document.documentElement, { dataset: {} });
    const key = async (name: string, more = {}) => {
      const { theme } = useAppStore.getState();
      let isTaken = false;
      await act(async () => {
        isTaken = Boolean(
          page.findByAttr('data-testid', `appearance-mode-${theme}`)?.dispatchKey(name, more),
        );
      });
      return [useAppStore.getState().theme, isTaken];
    };
    expect(await key('ArrowRight')).toEqual(['light', true]);
    expect(await key('ArrowDown')).toEqual(['light', false]);
    expect(await key('ArrowUp')).toEqual(['light', false]);
    // With another key it belongs to the browser: it leads to the page before.
    expect(await key('ArrowLeft', { altKey: true })).toEqual(['light', false]);
    expect(await key('ArrowLeft')).toEqual(['system', true]);
    await page.unmount();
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

  it('disables the Higher contrast switch while the system enforces prefers-contrast: more', async () => {
    let listener: (() => void) | undefined;
    const matchMedia = (query: string) => ({
      matches: query === '(prefers-contrast: more)',
      media: query,
      addEventListener: (_type: string, fn: () => void) => {
        if (query === '(prefers-contrast: more)') listener = fn;
      },
      removeEventListener() {},
    });
    const forced = await mountWithMiniDom(<AppearanceSettings />);
    Object.assign(document.documentElement, { dataset: {} });
    Object.assign(window, { matchMedia });
    await act(async () => {
      useAppStore.getState().setAppearance({ contrast: 'high' });
      listener?.();
    });
    await act(async () => {
      useAppStore.getState().setAppearance({ contrast: 'auto' });
    });
    const toggle = forced.findByAttr('data-testid', 'appearance-contrast-toggle');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(toggle?.getAttribute('aria-disabled')).toBe('true');
    expect(forced.html()).toContain('On, because your system asks for it.');
    await act(async () => toggle?.dispatchClick());
    expect(useAppStore.getState().appearance.contrast).toBe('auto');
    expect(forced.html()).toContain('On, because your system asks for it.');
    await forced.unmount();
  });
});
