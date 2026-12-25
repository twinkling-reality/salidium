import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { SavedTerms } from './Settings.tsx';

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
    const button = () => page.findButtonByText('Delete saved terms');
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
