import type { ExplainerSettings } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { ExplanationSettings, SavedTerms } from './Settings.tsx';
import { SettingsPanel } from './SettingsPanel.tsx';
import { AroundPages } from './session/parts.tsx';

const untouched = useAppStore.getState();

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(untouched, true);
});

describe('the terms that a person once saved', () => {
  const terms = (revision: string) => ({
    version: 2 as const,
    enabled: true,
    revision,
    profile: { guidance: 'Like a kitchen.' },
  });
  const open = async (revision: string, remove = async () => {}) => {
    useAppStore.setState({
      personalization: terms(revision),
      loadPersonalization: () => {},
      deletePersonalization: async () => {
        await remove();
        useAppStore.setState({ personalization: terms('none') });
      },
    });
    const page = await mountWithMiniDom(<SavedTerms />);
    const button = () => page.findButtonByText('Delete Saved Terms');
    return { page, button, press: () => act(async () => button()?.dispatchClick()) };
  };

  it('can be deleted as long as there are any, and the page says that they are gone', async () => {
    const { page, button, press } = await open('r1');
    expect(page.html()).toContain('no longer used');
    await press();
    expect(button()).toBeUndefined();
    expect(page.html()).toContain('Saved terms deleted.');
    await page.unmount();
  });

  it('stay with their button when the deletion failed', async () => {
    const { page, button, press } = await open('r1', () => Promise.reject(new Error('500')));
    await press();
    expect(page.html()).toContain('Not deleted. Try again.');
    expect(button()).toBeDefined();
    await page.unmount();
  });

  it('are not mentioned to a person who has none', async () => {
    const { page } = await open('none');
    expect(page.html()).toBe('<div></div>');
    await page.unmount();
  });
});

describe('an arrow key in Settings', () => {
  const route = { backend: 'codex', model: 'gpt-5.6-terra' };
  const explainer = {
    cadence: 'session',
    backend: 'codex',
    activeBackend: 'codex',
    model: 'gpt-5.6-terra',
    activeModel: 'gpt-5.6-terra',
    routes: { claudeCode: route, codex: route },
    usage: {
      messages: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  } as unknown as ExplainerSettings;

  it.each([['when summaries are written', 'When Done']])(
    'is left to scrolling and never chooses %s',
    async (_, chosen) => {
      const store = vi.fn();
      const show = vi.fn();
      useAppStore.setState({
        explainer,
        setExplainerSettings: store,
        openSettings: show,
        settingsOpen: true,
        settingsTab: 'models',
      });
      const page = await mountWithMiniDom(
        <AroundPages value={{ client: {}, to() {}, at: () => '', tell() {} } as never}>
          <SettingsPanel />
        </AroundPages>,
      );
      const press = page.findButtonByText(chosen);
      expect(press?.getAttribute('aria-pressed')).toBe('true');
      for (const key of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft']) {
        let isTaken = true;
        await act(async () => {
          isTaken = press?.dispatchKey(key) ?? true;
        });
        expect(isTaken, key).toBe(false);
      }
      expect(store).not.toHaveBeenCalled();
      expect(show).not.toHaveBeenCalled();
      await page.unmount();
    },
  );

  it('shows an alert when saving model settings fails', async () => {
    useAppStore.setState({
      api: undefined,
      explainer,
      explainerError: 'request failed: 500',
    });
    const page = await mountWithMiniDom(<ExplanationSettings />);
    expect(page.html()).toContain('role="alert"');
    expect(page.html()).toContain('Could not save model settings.');
    expect(page.html()).toContain('request failed: 500.');
    await page.unmount();
  });
});
