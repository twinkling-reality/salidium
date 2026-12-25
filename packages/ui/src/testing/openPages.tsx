import { LABELS } from '@salidium/core/facts';
import { EXAMPLE_NOW, type ExamplePage, exampleSummary } from '@salidium/core/testing/examplePages';
import { act } from 'react';
import { vi } from 'vitest';
import { ApiClient } from '../api/client.ts';
import { Pages } from '../components/Pages.tsx';
import { useAppStore } from '../store/appStore.ts';
import { sortIds } from '../store/sessionStoreHelpers.ts';
import { mountWithMiniDom } from './miniDom.ts';

/**
 * The pages as they stand with these sessions, and a daemon that answers with their pages.
 * `other` answers what else is asked. What it leaves out is never answered, so no connection is lost.
 */
export async function openPages(
  hash: string,
  examples: readonly ExamplePage[],
  {
    now = Date.parse(EXAMPLE_NOW),
    other,
    replace = () => {},
  }: {
    now?: number;
    other?: (path: string) => Response | undefined;
    replace?: (hash: string) => void;
  } = {},
) {
  vi.stubGlobal('fetch', async (path: string) => {
    const { pathname, searchParams } = new URL(path, 'http://daemon.test');
    const id = /^\/api\/sessions\/([^/]+)\/page$/.exec(pathname)?.[1];
    if (!id) return other?.(pathname) ?? new Promise<Response>(() => undefined);
    const page = examples.find((one) => one.page.id === decodeURIComponent(id))?.page;
    if (!page) return other?.(pathname) ?? new Response(null, { status: 404 });
    const known = searchParams.get('have') === page.version;
    return known ? new Response(null, { status: 204 }) : Response.json(page);
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const sessions = Object.fromEntries(examples.map((one) => [one.page.id, exampleSummary(one)]));
  useAppStore.setState({
    api: new ApiClient('key'),
    sessions,
    sessionOrder: sortIds(sessions),
    sessionsLoaded: true,
  });
  const shown = await mountWithMiniDom(<Pages hash={hash} now={now} replace={replace} />);
  // The answer of the daemon comes later than the first look of the page.
  while (shown.html().includes(LABELS.loading))
    await act(() => new Promise<void>((done) => setTimeout(done)));
  return shown;
}

/** Takes away what `openPages` put there. */
export function closePages(): void {
  vi.unstubAllGlobals();
  useAppStore.setState({
    api: undefined,
    authRealm: 'owner',
    sessions: {},
    sessionOrder: [],
    sessionsLoaded: false,
    listConnection: 'connecting',
  });
}
