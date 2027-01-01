import { OPERATIONS_CONTRACT_VERSION } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ApiClient, ApiError, SILENT } from '../api/client.ts';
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
    // Nothing is claimed about sizes that nobody has measured.
    expect(button('Scan Storage') !== undefined).toBe(true);
    expect(page.html()).not.toMatch(/\d (B|KB|MB|GB)/);
    // As in newer versions of Chrome. Handed on to React it took the whole page away.
    const scrollIntoView = vi.fn(async () => {});
    Object.assign(Object.getPrototypeOf(button('Clear History')), { scrollIntoView });
    for (const [ask, decide] of [
      ['Clear History', 'Keep Sessions'],
      ['Free Up Space', 'Cancel'],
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
    await press('Clear History');
    expect(page.html()).not.toContain('Storage action failed.');
    expect(button('Keep Sessions') !== undefined).toBe(true);
    await page.unmount();
  });
});

describe('a question about the storage', () => {
  const look = () => Response.json(NOT_MEASURED);

  it.each([
    [
      'deleteStorage',
      ['Clear History', 'Delete 3 Sessions'],
      { removedSessions: 3, removedBytes: 4096 },
      'Deleted 3 sessions',
    ],
    [
      'compactStorage',
      ['Free Up Space', 'Compact Now'],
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

  const lost = async () => {
    throw new ApiError(SILENT, 0);
  };
  const changed = async () => {
    throw new ApiError('session count changed', 409, counted(4) as never);
  };

  it('stands there with the new number when that has changed', async () => {
    const { button, press, page } = await open(look, { deleteStorage: changed });
    await press('Clear History');
    await press('Delete 3 Sessions');
    expect(button('Delete 4 Sessions') !== undefined).toBe(true);
    await page.unmount();
  });

  it('is asked with what is left when no answer to the deletion came', async () => {
    const counts = [3, 2, 0].map(counted);
    const { button, press, page } = await open(look, {
      deleteStorage: lost,
      previewStorageDeletion: async () => counts.shift(),
    });
    await press('Clear History');
    await press('Delete 3 Sessions');
    expect(button('Delete 2 Sessions') !== undefined).toBe(true);
    // It may well have worked, so nothing here says that it failed.
    expect(page.html()).not.toContain('Storage action failed');
    await press('Delete 2 Sessions');
    expect(page.findByAttr('role', 'alertdialog') === undefined).toBe(true);
    expect(page.html()).toContain('Nothing is left to delete.');
    await page.unmount();
  });

  it('goes when nobody can say any more how many sessions there are', async () => {
    const answers = [async () => counted(3), lost];
    const { page, press } = await open(look, {
      deleteStorage: lost,
      previewStorageDeletion: () => answers.shift()?.(),
    });
    await press('Clear History');
    await press('Delete 3 Sessions');
    expect(page.findByAttr('role', 'alertdialog') === undefined).toBe(true);
    expect(page.html()).not.toContain('Storage action failed');
    await page.unmount();
  });

  it('sends api.authToken rather than reading resolveToken from storage', async () => {
    const headers: Array<HeadersInit | undefined> = [];
    vi.stubGlobal('localStorage', {
      getItem: () => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      setItem() {},
      removeItem() {},
    });
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      headers.push(init?.headers);
      return Response.json(NOT_MEASURED);
    });
    const api = {
      authToken: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      previewStorageDeletion: async () => counted(3),
      operations: async () => undefined,
    } as unknown as ApiClient;
    useAppStore.setState({ api, sessionsLoaded: true });
    const page = await mountWithMiniDom(
      <AroundPages value={{ client: {}, to() {}, at: () => '', tell() {} } as never}>
        <StorageCompositionView now={0} />
      </AroundPages>,
    );
    await act(async () => page.findButtonByText('Scan Storage')?.dispatchClick());
    expect(headers).toEqual([
      { Authorization: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { Authorization: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    ]);
    await page.unmount();
  });
});
