import { examplePages } from '../../packages/core/dist/testing/examplePages.js';
import { answerWith, expect, openAddress, openSalidium, pageAddress, test } from './fixtures.ts';

const { passed, failed } = examplePages;

test('the address of a session opens its page and keeps the address', async ({ page, daemon }) => {
  await answerWith(page, daemon, [passed, failed]);
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await expect(page.locator('main')).toContainText(failed.page.turns[0]?.asked?.text ?? '');
  expect(new URL(page.url()).hash).toBe(`#/next/s/${encodeURIComponent(failed.page.id)}`);

  await openAddress(page, pageAddress(daemon));
  await expect(page.getByRole('link', { name: passed.page.first })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/next');
});

test('no link of today leads to the new pages, and leaving them leads back', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  await expect(page.locator('a[href*="next"]')).toHaveCount(0);
  await openAddress(page, pageAddress(daemon));
  await page.evaluate(() => {
    window.location.hash = '#/';
  });
  await expect(page.locator('h1.masthead-title')).toHaveText('Improve checkout safeguards');
});
