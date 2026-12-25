import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { examplePages } from '@salidium/core/testing/examplePages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closePages, openPages as open } from '../testing/openPages.tsx';
import { next } from './Pages.tsx';

const { passed, failed } = examplePages;

afterEach(closePages);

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

  it('keeps nothing but the session', async () => {
    const replaced = async (hash: string) => {
      const replace = vi.fn();
      const page = await open(hash, [passed], { replace });
      await page.unmount();
      return replace.mock.calls.flat();
    };
    const session = `#/next/s/${encodeURIComponent(passed.page.id)}`;
    expect(await replaced(`${session}?lens=brief`)).toEqual([session]);
    expect(await replaced('#/next/')).toEqual(['#/next']);
    expect(await replaced(session)).toEqual([]);
    // A link that was cut off in the middle of a sign.
    expect(await replaced('#/next/s/%E0%A4')).toEqual(['#/next/s/%25E0%25A4']);
  });
});

/*
 * What stands beside today's pages is not finished, so nobody may come there by accident. The
 * address is written in one file, and only the start of the program hands that file on.
 */
describe('nothing in the program leads to the new pages', () => {
  const packages = new URL('../../../', import.meta.url).pathname;
  const sources = readdirSync(packages, { recursive: true, encoding: 'utf8' })
    .filter(
      (path) =>
        /\/src\/.*\.tsx?$/.test(path) && !/node_modules|\/testing\/|\.test\.tsx?$/.test(path),
    )
    .map((path) => ({ path, text: readFileSync(join(packages, path), 'utf8') }));
  const having = (pattern: RegExp) =>
    sources.filter(({ text }) => pattern.test(text)).map(({ path }) => path);

  it('has their address in one file', () => {
    expect(sources.length).toBeGreaterThan(300);
    expect(having(/#\\?\/next/)).toEqual(['ui/src/components/Pages.tsx']);
  });

  it('loads that file only where the program starts', () => {
    expect(having(/\/Pages\.tsx'/)).toEqual(['ui/src/main.tsx']);
  });
});

describe('the styles of the new pages', () => {
  it('name no value that nobody sets, because it would silently be nothing', () => {
    const ui = new URL('../', import.meta.url).pathname;
    const read = (path: string) => readFileSync(join(ui, path), 'utf8');
    const all = readdirSync(ui, { recursive: true, encoding: 'utf8' })
      .filter((path) => /\.(css|tsx?)$/.test(path) && !/\.test\.tsx?$/.test(path))
      .map(read)
      .join('\n');
    const set = new Set(
      Array.from(all.matchAll(/(--[\w-]+)['"\]]*\s*:|['"](--[\w-]+)['"]/g), (m) => m[1] ?? m[2]),
    );
    for (const file of ['page', 'below', 'list'])
      for (const [, name = ''] of read(`styles/${file}.css`).matchAll(/var\((--[\w-]+)\)/g))
        expect(set, `${name} in ${file}.css`).toContain(name);
  });
});
