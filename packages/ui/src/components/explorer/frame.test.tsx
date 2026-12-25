import { createHash } from 'node:crypto';
import { LABELS } from '@salidium/core/facts';
import { examplePages, exampleSummary } from '@salidium/core/testing/examplePages';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore.ts';
import { closePages, openPages } from '../../testing/openPages.tsx';
import { isExplorer } from './place.ts';

const { passed } = examplePages;
const beginning = 'Loading explorer';

afterEach(closePages);

/** The names behind More, on the page that lists all sessions. */
async function behindMore(): Promise<string[]> {
  const shown = await openPages('', [passed]);
  await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
  const [menu = ''] = /<div class="sp-menu.*?<\/div>/s.exec(shown.html()) ?? [];
  const names = [LABELS.keys, LABELS.explorer].filter((name) => menu.includes(name));
  await shown.unmount();
  return names;
}

describe('the way into the Explorer', () => {
  it('is an address of its own, whatever stands behind it', () => {
    for (const hash of ['#/explore', '#/explore?repo=a&tab=edits', '#/explore&tab=edits'])
      expect(isExplorer(hash), hash).toBe(true);
    for (const hash of ['', '#/', '#/explored', '#/s/explore'])
      expect(isExplorer(hash)).toBe(false);
  });

  it('opens it in the place of the sessions', async () => {
    const shown = await openPages('#/explore', [passed]);
    expect(shown.html()).toContain(beginning);
    expect(shown.html()).not.toContain(passed.page.first);
    await shown.unmount();
  });

  it('stands behind More', async () => {
    expect(await behindMore()).toEqual([LABELS.keys, LABELS.explorer]);
  });

  it('leads from a session to its repository, and from the list to none in particular', async () => {
    const { id, cwd } = passed.page;
    const leadsTo = async (address: string, repoRoot?: string) => {
      const shown = await openPages(address, [passed]);
      Object.assign(window, { matchMedia: () => ({ matches: false }) });
      await act(async () =>
        useAppStore.setState({ sessions: { [id]: { ...exampleSummary(passed), repoRoot } } }),
      );
      await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
      await act(async () => shown.findButtonByText(LABELS.explorer)?.dispatchClick());
      await vi.waitFor(() => expect(isExplorer(window.location.hash)).toBe(true));
      const { hash } = window.location;
      await shown.unmount();
      return hash;
    };
    const idOf = (folder: string) => createHash('sha256').update(folder).digest('hex').slice(0, 16);
    const session = `#/s/${encodeURIComponent(id)}`;
    expect(await leadsTo(session, '/work/two/the ledger')).toBe(
      `#/explore?repoId=${idOf('/work/two/the ledger')}&repo=the+ledger`,
    );
    // The list may not know where the repository begins.
    expect(await leadsTo(session)).toContain(`repoId=${idOf(cwd)}&`);
    expect(await leadsTo('', '/work/two/the ledger')).toBe('#/explore');
  });

  it('stands on the first start, while there is no session yet', async () => {
    const shown = await openPages('', []);
    expect(shown.html()).toContain('first-run');
    await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
    expect(shown.findButtonByText(LABELS.explorer)).toBeDefined();
    await shown.unmount();
  });

  it('is not there on a paired device, which stays with the sessions', async () => {
    useAppStore.setState({ authRealm: 'companion-readonly' });
    expect(await behindMore()).toEqual([LABELS.keys]);
    const shown = await openPages('#/explore', [passed]);
    expect(shown.html()).not.toContain(beginning);
    expect(shown.html()).toContain(passed.page.first);
    await shown.unmount();
    closePages();
    useAppStore.setState({ authRealm: 'companion-readonly' });
    const first = await openPages('', []);
    expect(first.html()).toContain('first-run');
    await act(async () => first.findButtonByText(LABELS.more)?.dispatchClick());
    expect(first.findButtonByText(`${LABELS.keys}✓`)).toBeDefined();
    expect(first.findButtonByText(LABELS.explorer)).toBeUndefined();
    await first.unmount();
  });
});
