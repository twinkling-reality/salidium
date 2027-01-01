import { createHash } from 'node:crypto';
import { examplePages, exampleSummary } from '@salidium/core/testing/examplePages';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore.ts';
import { closePages, openPages } from '../../testing/openPages.tsx';
import { NAMES } from '../names.ts';
import { isExplorer } from './place.ts';

const { passed } = examplePages;
/** Its part of the program comes when somebody opens it. */
const beginning = 'Loading explorer';
const session = `#/s/${encodeURIComponent(passed.page.id)}`;

afterEach(closePages);

type Shown = Awaited<ReturnType<typeof openPages>>;
/** The name of a project in the list, and the one under the title of a session. */
const inList = (shown: Shown) => shown.findByAttr('title', NAMES.openCode);
const underTitle = (shown: Shown) =>
  shown.findButtonByText(`${NAMES.openCode} ${passed.page.project}`);
/** On the first start there is no project to name yet. */
const onFirstStart = (shown: Shown) => shown.findByAttr('href', '#/explore');

describe('the way into the Explorer', () => {
  it('is an address of its own, whatever stands behind it', () => {
    for (const hash of ['#/explore', '#/explore?repo=a&tab=edits', '#/explore&tab=edits'])
      expect(isExplorer(hash), hash).toBe(true);
    for (const hash of ['', '#/', '#/explored', '#/s/explore'])
      expect(isExplorer(hash)).toBe(false);
  });

  it('opens it in the place of a session, and the list stays beside it', async () => {
    const shown = await openPages('#/explore', [passed]);
    const html = shown.html();
    expect(html).toContain(beginning);
    expect(html.slice(0, html.indexOf(beginning))).toContain(passed.page.first);
    expect(html.slice(html.indexOf(beginning))).not.toContain(passed.page.first);
    await shown.unmount();
  });

  it('is the name of a project in the list, and the one under the title of a session', async () => {
    const { id, cwd } = passed.page;
    const leadsTo = async (
      address: string,
      press: (shown: Shown) => ReturnType<typeof inList>,
      repoRoot?: string,
    ) => {
      const shown = await openPages(address, [passed]);
      await act(async () =>
        useAppStore.setState({ sessions: { [id]: { ...exampleSummary(passed), repoRoot } } }),
      );
      await act(async () => press(shown)?.dispatchClick());
      await vi.waitFor(() => expect(isExplorer(window.location.hash)).toBe(true));
      const { hash } = window.location;
      await shown.unmount();
      return hash;
    };
    const idOf = (folder: string) => createHash('sha256').update(folder).digest('hex').slice(0, 16);
    const ledger = `#/explore?repoId=${idOf('/work/two/the ledger')}&repo=the+ledger`;
    expect(await leadsTo(session, underTitle, '/work/two/the ledger')).toBe(ledger);
    expect(await leadsTo('', inList, '/work/two/the ledger')).toBe(ledger);
    // The list may not know where the repository begins. A folder outside of any has no code to open.
    expect(await leadsTo(session, underTitle)).toContain(`repoId=${idOf(cwd)}&`);
    const shown = await openPages('', [passed]);
    expect(shown.html()).toContain(passed.page.project);
    expect(inList(shown)).toBeUndefined();
    await shown.unmount();
  });

  it('stands on the first start, while there is no session yet', async () => {
    const shown = await openPages('', []);
    expect(shown.html()).toContain('first-run');
    expect(onFirstStart(shown)).toBeDefined();
    await shown.unmount();
  });

  it('is not there on a paired device, which stays with the sessions', async () => {
    const paired = async (address: string, examples: Parameters<typeof openPages>[1]) => {
      closePages();
      useAppStore.setState({ authRealm: 'companion-readonly' });
      return openPages(address, examples);
    };
    for (const address of ['', session]) {
      const shown = await paired(address, [passed]);
      expect(shown.html()).toContain(passed.page.first);
      expect([inList(shown), underTitle(shown), onFirstStart(shown)], address).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      await shown.unmount();
    }
    const shown = await paired('#/explore', [passed]);
    expect(shown.html()).not.toContain(beginning);
    expect(shown.html()).toContain(passed.page.first);
    await shown.unmount();
    const first = await paired('', []);
    expect(first.html()).toContain('first-run');
    expect(onFirstStart(first)).toBeUndefined();
    await first.unmount();
  });
});
