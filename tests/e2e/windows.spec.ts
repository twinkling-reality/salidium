import type { Page } from '@playwright/test';
import { LABELS } from '../../packages/core/dist/facts/index.js';
import { expect, openAddress, pageAddress, test } from './fixtures.ts';

/*
 * Many windows at once with the real daemon behind them. A browser opens at most six connections to
 * one address, over all its windows, and the stream of a window holds one of them.
 */

test.use({ ownDaemon: true });

/** Somebody sees this window from now on, or nobody. */
const turn = (page: Page, to: DocumentVisibilityState) =>
  page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, to);
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('the ninth window shows its session, and the first one still archives', async ({
  context,
  daemon,
}) => {
  test.slow();
  const id = 'claude-code:many-windows';
  const answer = 'Every price is rounded to whole cents now.';
  daemon.record(id, (agent) => [
    agent.turnStarted('Round every price to whole cents.'),
    agent.turnEnded(answer),
  ]);
  const windows: Page[] = [];
  for (const at of Array.from({ length: 9 }).keys()) {
    const page = await context.newPage();
    windows.push(page);
    await page.clock.install();
    await openAddress(page, pageAddress(daemon, id));
    await expect(page.locator('main'), `window ${at + 1}`).toContainText(answer);
    if (at >= 7) continue;
    await turn(page, 'hidden');
    await page.clock.fastForward(11_000);
  }

  const [first, second] = windows as [Page, Page];
  await turn(first, 'visible');
  await press(first, LABELS.putAway).click();
  await expect(first.locator('.sp-notice')).not.toBeEmpty();
  await expect(press(first, LABELS.takeBack)).toBeVisible();

  // This one heard nothing of it. As soon as it is seen, it asks.
  await expect(press(second, LABELS.putAway)).toBeAttached();
  await turn(second, 'visible');
  await expect(press(second, LABELS.takeBack)).toBeVisible();
});
