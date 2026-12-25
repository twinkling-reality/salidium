import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ExamplePage,
  examplePages,
  exampleSummary,
} from '@salidium/core/testing/examplePages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../../api/client.ts';
import { useAppStore } from '../../store/appStore.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { next } from './Next.tsx';

const { passed, failed } = examplePages;

/** The program as it stands with these sessions, and a daemon that answers with their pages. */
async function open(hash: string, examples: ExamplePage[]) {
  vi.stubGlobal('fetch', async (path: string) => {
    const id = /^\/api\/sessions\/([^/?]+)\/page$/.exec(path)?.[1];
    const found = examples.find(({ page }) => page.id === decodeURIComponent(id ?? ''));
    return found ? Response.json(found.page) : new Response(null, { status: 404 });
  });
  useAppStore.setState({ api: new ApiClient('key') });
  useAppStore.getState().upsertSessions(examples.map(exampleSummary));
  return mountWithMiniDom(<next.Page hash={hash} now={Date.now()} />);
}

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({ api: undefined, sessions: {}, sessionOrder: [], sessionsLoaded: false });
});

describe('the address of the new pages', () => {
  it('is known with a session, without one, and with a key behind it', () => {
    for (const hash of [
      '#/next',
      '#/next?token=1f',
      '#/next/s/claude-code%3Ax',
      '#/next/s/x?token=1f',
    ])
      expect(next.has(hash), hash).toBe(true);
    for (const hash of ['', '#/', '#/s/next', '#/nextdoor', '#/explore', '#token=1f'])
      expect(next.has(hash), hash).toBe(false);
  });

  it('shows the page of the session that it names, as the daemon answers', async () => {
    const page = await open(`#/next/s/${encodeURIComponent(failed.page.id)}`, [passed, failed]);
    expect(page.html()).toContain(failed.page.turns[0]?.asked?.text);
    expect(page.html()).not.toContain(passed.page.turns[0]?.asked?.text);
    await page.unmount();
  });

  it('shows the sessions when it names none', async () => {
    const page = await open('#/next', [passed, failed]);
    for (const { page: one } of [passed, failed]) {
      expect(page.html()).toContain(one.first);
      expect(page.findByAttr('href', `#/next/s/${encodeURIComponent(one.id)}`)).toBeDefined();
    }
    await page.unmount();
  });
});

/*
 * What stands beside today's pages is not finished, so nobody may come there by accident. The
 * address is written in one file, and only the start of the program hands that file on.
 */
describe('nothing in the program leads to the new pages', () => {
  const packages = new URL('../../../../', import.meta.url).pathname;
  const sources = readdirSync(packages, { recursive: true, encoding: 'utf8' })
    .filter((path) => /\/src\/.*\.tsx?$/.test(path) && !/node_modules|\.test\.tsx?$/.test(path))
    .map((path) => ({ path, text: readFileSync(join(packages, path), 'utf8') }));
  const having = (pattern: RegExp) =>
    sources.filter(({ text }) => pattern.test(text)).map(({ path }) => path);

  it('has their address in one file', () => {
    expect(sources.length).toBeGreaterThan(300);
    expect(having(/#\\?\/next/)).toEqual(['ui/src/components/session/Next.tsx']);
  });

  it('loads that file only where the program starts', () => {
    expect(having(/\/Next\.tsx'/)).toEqual(['ui/src/main.tsx']);
  });
});
