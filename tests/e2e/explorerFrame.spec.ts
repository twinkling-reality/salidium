import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { LABELS } from '../../packages/core/dist/facts/index.js';
import { examplePages } from '../../packages/core/dist/testing/examplePages.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import {
  answerWith,
  type BrowserDaemon,
  expect,
  openAddress,
  pageAddress,
  test,
} from './fixtures.ts';

/*
 * What stands around the Explorer: the way in, the list of sessions beside it, and the way out. What
 * it shows is tested in `explorer.spec.ts`.
 */

const explorer = (page: Page) => page.getByTestId('explorer-page');
/** The same list as beside a session. A narrow window has no room for it. */
const list = (page: Page) => page.locator('.sp-beside');
const settings = (page: Page) => page.locator('.sp-panel');

async function openExplorer(page: Page, { url, token }: BrowserDaemon): Promise<void> {
  await openAddress(page, `${url}/#/explore?token=${token}`);
  await expect(explorer(page)).toBeVisible();
}

const isNarrow = () => test.info().project.name.includes('narrow');

test('the project of a session leads to its code, and Back leads to the session again', async ({
  page,
  daemon,
}) => {
  const { passed } = examplePages;
  await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const project = page.locator('main.sp-session').getByRole('button', { name: NAMES.openCode });
  await project.click();
  await expect(explorer(page)).toBeVisible();
  await page.goBack();
  await expect(project).toBeVisible();
  await expect(explorer(page)).toHaveCount(0);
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
    const reload = page.getByRole('button', { name: NAMES.reload, exact: true });
    await expect(reload).toBeVisible();
    await expect(page.getByRole('link', { name: LABELS.sessions, exact: true })).toBeVisible();
    await update(page);
    await reload.click();
    await expect(explorer(page)).toBeVisible();
  });

test('the list beside the Explorer leads to a session and to all of them', async ({
  page,
  daemon,
}) => {
  await openExplorer(page, daemon);
  // On a narrow window the list is a page of its own, and a press leads there.
  if (isNarrow()) await page.getByRole('link', { name: NAMES.showList, exact: true }).click();
  else await list(page).getByRole('link', { name: 'Salidium', exact: true }).click();
  await expect(explorer(page)).toHaveCount(0);
  await expect(page.locator('.sp-list .sp-row').first()).toBeVisible();

  await openExplorer(page, daemon);
  if (isNarrow()) return;
  await list(page).locator('.sp-row').first().click();
  await expect(page).toHaveURL(/#\/s\/.+/);
  await expect(explorer(page)).toHaveCount(0);
});

test('the keys of the list and of Settings work beside the Explorer', async ({ page, daemon }) => {
  test.skip(isNarrow(), 'wide flow');
  await openExplorer(page, daemon);
  await page.keyboard.press('[');
  await expect(list(page)).toBeHidden();
  await page.keyboard.press('l');
  await expect(list(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+,');
  await expect(settings(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings(page)).toBeHidden();
  await list(page).getByRole('button', { name: NAMES.settings, exact: true }).click();
  await expect(settings(page)).toBeVisible();
});

test('a narrow window has no list over the Explorer, and l leads to it', async ({
  page,
  daemon,
}) => {
  test.skip(!isNarrow(), 'narrow flow');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openExplorer(page, daemon);
  await expect(list(page)).toBeHidden();
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(violations).toEqual([]);
  await page.keyboard.press('ControlOrMeta+,');
  await expect(settings(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings(page)).toBeHidden();
  await page.keyboard.press('l');
  await expect(explorer(page)).toHaveCount(0);
  await expect(page.locator('.sp-list .sp-row').first()).toBeVisible();
});
