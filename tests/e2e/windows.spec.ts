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

test('a list that nobody saw for a while stands in order when it is seen again', async ({
  page,
  daemon,
}) => {
  const ids = ['a', 'b', 'c'].map((one) => `claude-code:order-${one}`) as [string, string, string];
  const [a, b, c] = ids;
  const goesOn = (id: string, words: string) =>
    daemon.record(id, (agent) => [agent.turnStarted(words), agent.turnEnded('Done.')]);
  const row = (id: string) => page.locator(`[data-session="${id}"]`);
  const order = () =>
    page
      .locator('[data-session^="claude-code:order-"]')
      .evaluateAll((all) => all.map((one) => (one as HTMLElement).dataset.session));
  for (const id of ids) goesOn(id, `Begin with ${id}.`);
  await page.clock.install();
  await openAddress(page, pageAddress(daemon));
  await expect.poll(order).toEqual([c, b, a]);

  // Somebody looks at it, with the keyboard on a row.
  await row(c).locator('> a').focus();
  goesOn(a, 'Go on before the eyes of the person.');
  await expect(row(a)).toContainText('before the eyes');
  expect(await order()).toEqual([c, b, a]);
  await turn(page, 'hidden');
  await expect.poll(order).toEqual([a, c, b]);

  // Later it does not even hear what happens.
  await page.clock.fastForward(11_000);
  goesOn(b, 'Go on while nobody looks.');
  // The clock stands, so that a slow computer does not make a late answer of the first one.
  await page.clock.pauseAt(Date.now() + 60_000);
  await turn(page, 'visible');
  await expect(row(b)).toContainText('while nobody looks');
  expect(await order()).toEqual([b, a, c]);
  await expect(row(c).locator('> a')).toBeFocused();
  await page.clock.resume();
  goesOn(c, 'Go on before the eyes again.');
  await expect(row(c)).toContainText('the eyes again');
  expect(await order()).toEqual([b, a, c]);
});
