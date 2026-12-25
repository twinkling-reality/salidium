import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { LABELS } from '../../packages/core/dist/facts/index.js';
import { type BrowserDaemon, expect, openAddress, pageAddress, test } from './fixtures.ts';

/*
 * What stands around the Explorer: the way in, its list beside it or over it, and the way out. What
 * it shows is tested in `explorer.spec.ts`.
 */

const explorer = (page: Page) => page.getByTestId('explorer-page');
const list = (page: Page) => page.locator('aside.side');
const covering = (page: Page) => page.getByRole('dialog', { name: 'Salidium' });
const hide = (page: Page) => list(page).getByRole('button', { name: 'Hide the session list' });
const show = (page: Page) =>
  page.locator('.mobile-side-trigger').getByRole('button', { name: 'Show the session list' });
const settings = (page: Page) => page.locator('.sp-panel');

async function openExplorer(page: Page, { url, token }: BrowserDaemon): Promise<void> {
  await openAddress(page, `${url}/#/explore?token=${token}`);
  await expect(explorer(page)).toBeVisible();
}

const isNarrow = () => test.info().project.name.includes('narrow');

test('More leads into the Explorer, and Back leads to the sessions again', async ({
  page,
  daemon,
}) => {
  await openAddress(page, pageAddress(daemon));
  const more = page.getByRole('button', { name: LABELS.more, exact: true });
  await more.click();
  await page.getByRole('menuitem', { name: LABELS.explorer, exact: true }).click();
  await expect(explorer(page)).toBeVisible();
  // On a narrow window the list would cover what was asked for.
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
  await page.goBack();
  await expect(more).toBeVisible();
  await expect(explorer(page)).toHaveCount(0);
  await expect(more).toBeFocused();
});

/** What an update does to the interface: every part of it has another name, and the page names the new ones. */
async function update(page: Page): Promise<void> {
  const named = (text: string) => text.replace(/([\w-]+-[\w-]{8}\.(?:js|css))(?=["'`])/g, '$1?new');
  await page.route(
    (url) => url.pathname === '/' || (url.search === '?new' && url.pathname.endsWith('.js')),
    async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, body: named(await answer.text()) });
    },
  );
}

for (const gone of ['program', 'styles'] as const)
  test(`an Explorer whose ${gone} an update took away says how it comes back`, async ({
    page,
    daemon,
  }) => {
    // A page that stayed open asks for the part by its old name.
    const old = gone === 'program' ? /\/ExplorerFrame-[^/]*\.js$/ : /\/ExplorerFrame-[^/]*\.css$/;
    await page.route(old, (route) =>
      route.fulfill({ status: 404, headers: { 'cache-control': 'no-store' }, body: '' }),
    );
    await openAddress(page, `${daemon.url}/#/explore?token=${daemon.token}`);
    const reload = page.getByRole('button', { name: LABELS.reload, exact: true });
    await expect(reload).toBeVisible();
    await expect(page.getByRole('link', { name: LABELS.sessions, exact: true })).toBeVisible();
    await update(page);
    await reload.click();
    await expect(explorer(page)).toBeVisible();
  });

test('the list of the Explorer leads to a session and to all of them', async ({ page, daemon }) => {
  await openExplorer(page, daemon);
  await list(page).getByTestId('nav-sessions-btn').click();
  await expect(explorer(page)).toHaveCount(0);

  await openExplorer(page, daemon);
  await list(page)
    .getByRole('region', { name: 'Connected sessions' })
    .getByRole('button')
    .first()
    .click();
  await expect(page).toHaveURL(/#\/s\/.+/);
  await expect(explorer(page)).toHaveCount(0);
});

test('the keys of the list and of Settings work beside the Explorer', async ({ page, daemon }) => {
  test.skip(isNarrow(), 'wide flow');
  await openExplorer(page, daemon);
  await page.keyboard.press('[');
  await expect(list(page)).toBeHidden();
  await page.keyboard.press('[');
  await expect(list(page)).toBeVisible();
  await expect(covering(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+,');
  await expect(settings(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings(page)).toBeHidden();
  await list(page).getByTestId('sidebar-settings-btn').click();
  await expect(settings(page)).toBeVisible();
});

test('on a narrow window the list lies over the Explorer and holds the keyboard', async ({
  page,
  daemon,
}) => {
  test.skip(!isNarrow(), 'narrow flow');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openExplorer(page, daemon);
  await expect(covering(page)).toBeVisible();
  await expect(hide(page)).toBeFocused();
  await expect(page.locator('main')).toHaveAttribute('inert', '');
  await expect(page.locator('.side-backdrop')).not.toHaveAttribute('tabindex', /.+/);

  const all = covering(page).locator(':is(a[href], button, input, select):visible');
  await all.last().focus();
  await page.keyboard.press('Tab');
  await expect(all.first()).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(all.last()).toBeFocused();
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(violations).toEqual([]);

  await page.keyboard.press('Escape');
  await expect(covering(page)).toBeHidden();
  await expect(show(page)).toBeFocused();
  await show(page).click();
  await expect(hide(page)).toBeFocused();

  // Beside the Explorer it is no window of its own, and the keyboard stays where it was.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(covering(page)).toHaveCount(0);
  await expect(hide(page)).toBeFocused();
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(covering(page)).toBeVisible();

  await page.keyboard.press('[');
  await expect(covering(page)).toBeHidden();
  await page.keyboard.press('[');
  await expect(covering(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+,');
  await expect(covering(page)).toBeHidden();
  await expect(settings(page)).toBeVisible();
});

/*
 * The list is seen a moment longer while it slides out, and nothing in it may take the keyboard
 * then. The page itself notes how it stood when it began to go: a question from here comes late.
 */
test('the list that slides out can no longer be reached', async ({ page, daemon }) => {
  test.skip(!isNarrow(), 'narrow flow');
  await openExplorer(page, daemon);
  await expect(covering(page)).toBeVisible();
  const leaving = list(page).evaluate(
    (side) =>
      new Promise<{ seen: string; inert: boolean; drawn: number }>((resolve) => {
        side.addEventListener('transitionrun', ({ target }) => {
          if (target !== side) return;
          const drawn = [...side.querySelectorAll('button')].filter(
            (one) =>
              one.getClientRects().length > 0 && getComputedStyle(one).visibility === 'visible',
          );
          resolve({
            seen: getComputedStyle(side).visibility,
            inert: side.hasAttribute('inert'),
            drawn: drawn.length,
          });
        });
      }),
  );
  await hide(page).click();
  const { seen, inert, drawn } = await leaving;
  expect(seen).toBe('visible');
  expect(drawn).toBeGreaterThan(0);
  expect(inert).toBe(true);
  await expect(list(page)).toBeHidden();
  await expect(page.locator('.side-backdrop')).toBeHidden();
});
