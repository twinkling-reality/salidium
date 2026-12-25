import { OPERATIONS_CONTRACT_VERSION } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { StorageCompositionView } from './StorageComposition.tsx';
import { AroundPages, closeLast } from './session/parts.tsx';

const untouched = useAppStore.getState();
afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(untouched, true);
});

const NOT_MEASURED = {
  contractVersion: OPERATIONS_CONTRACT_VERSION,
  state: 'absent',
  computedAt: null,
  elapsedMs: null,
  fileBytes: null,
  sessions: null,
  parts: [],
  projects: [],
  projectsOmitted: 0,
  failure: null,
};

const counted = (sessions: number) => ({ sessions, bytes: 4096, oldestAt: null, newestAt: null });

/** The part of Settings, with what Salidium answers to the first look at the storage. */
async function open(answer: () => Response, more: Partial<Record<keyof ApiClient, unknown>> = {}) {
  const api = {
    previewStorageDeletion: async () => counted(3),
    operations: async () => undefined,
    ...more,
  } as unknown as ApiClient;
  vi.stubGlobal('fetch', async () => answer());
  useAppStore.setState({ api, sessionsLoaded: true });
  const page = await mountWithMiniDom(
    <AroundPages value={{ client: {}, to() {}, at: () => '', tell() {} } as never}>
      <StorageCompositionView now={0} />
    </AroundPages>,
  );
  const button = (name: string) => page.findButtonByText(name);
  return { page, button, press: (name: string) => act(async () => button(name)?.dispatchClick()) };
}

describe('the storage in Settings', () => {
  it('stays when a question is closed, also where scrolling answers with a promise', async () => {
    const { page, button, press } = await open(() => Response.json(NOT_MEASURED));
    expect(page.html()).toContain('Not scanned.');
    // As in newer versions of Chrome. Handed on to React it took the whole page away.
    const scrollIntoView = vi.fn(async () => {});
    Object.assign(Object.getPrototypeOf(button('Clear history…')), { scrollIntoView });
    for (const [ask, decide] of [
      ['Clear history…', 'Keep sessions'],
      ['Compact', 'Cancel'],
    ] as const) {
      await press(ask);
      expect(button(decide) !== undefined, ask).toBe(true);
      await press(decide);
      expect(button(decide) === undefined, decide).toBe(true);
      expect(button(ask) !== undefined, ask).toBe(true);
    }
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    await page.unmount();
  });

  it('stays when it could not be looked at and something is pressed', async () => {
    const { page, button, press } = await open(() => new Response(null, { status: 500 }));
    expect(page.html()).toContain('Storage action failed.');
    await press('Clear history…');
    expect(page.html()).not.toContain('Storage action failed.');
    expect(button('Keep sessions') !== undefined).toBe(true);
    await page.unmount();
  });
});

describe('a question about the storage', () => {
  const look = () => Response.json(NOT_MEASURED);

  it.each([
    [
      'deleteStorage',
      ['Clear history…', 'Delete 3 sessions'],
      { removedSessions: 3, removedBytes: 4096 },
      'Deleted 3 sessions',
    ],
    [
      'compactStorage',
      ['Compact', 'Compact now'],
      { beforeBytes: 4096, afterBytes: 1024 },
      'Compacted',
    ],
  ])('is not closed by Esc while Salidium does it: %s', async (action, presses, result, said) => {
    let done: (result: unknown) => void = () => {};
    const { page, press } = await open(look, {
      [action]: () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    });
    for (const name of presses) await press(name);
    await act(async () => closeLast());
    expect(page.findByAttr('role', 'alertdialog') !== undefined).toBe(true);
    await act(async () => done(result));
    expect(page.findByAttr('role', 'alertdialog') === undefined).toBe(true);
    expect(page.html()).toContain(said);
    await page.unmount();
  });
});
