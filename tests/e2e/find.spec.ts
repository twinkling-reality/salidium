import type { Page } from '@playwright/test';
import { LABELS } from '../../packages/core/dist/facts/index.js';
import { expect, openAddress, pageAddress, test } from './fixtures.ts';

// Nothing is answered in the place of the daemon here, as it is in the tests of the list.
const SESSION = 'claude-code:e2e-searched';
const rows = (page: Page) => page.locator('.sp-row');
const rowOf = (page: Page, id: string) => page.locator(`[data-session="${id}"]`);
const field = (page: Page) => page.getByRole('searchbox', { name: LABELS.find });

// It has a session that is at work, which would be the newest in the lists of the other files.
test.use({ ownDaemon: true });

test('the daemon finds a word, says that one is nowhere, and what it cannot search yet', async ({
  page,
  daemon,
}) => {
  daemon.record(SESSION, (agent) => agent.turnStarted('Weigh the pumpkin'));
  await openAddress(page, pageAddress(daemon));
  await expect(rows(page).first()).toBeAttached();
  /** The words of a session are kept a moment after its request has ended. */
  const findsLater = (typed: string, id: string, shown: string) =>
    expect(async () => {
      await field(page).fill('');
      await field(page).fill(typed);
      await expect(rowOf(page, id)).toContainText(shown, { timeout: 1_000 });
    }).toPass();

  await findsLater('orders endpoints take', 'claude-code:e2e-fanout', 'take a cursor now');
  await expect(rows(page)).toHaveCount(1);
  await expect(page.locator('.sp-view')).toContainText('was found in 1 of');

  await field(page).fill('rhubarb');
  await expect(page.locator('.sp-view')).toContainText('“rhubarb” was not found in any of');
  await expect(rows(page)).toHaveCount(0);

  // Its agent is at work. So its names are searched and what it says is not.
  await field(page).fill('pumpkin');
  await expect(rowOf(page, SESSION)).toBeVisible();
  await field(page).fill('scale is broken');
  daemon.record(SESSION, (agent) => agent.message('The scale is broken.'));
  await expect(page.locator('.sp-view')).toContainText('was not found in any of');
  await expect(page.locator('.sp-view + .sp-note')).toContainText('not searchable yet');
  daemon.record(SESSION, (agent) => agent.turnEnded('It weighs 3 kg.'));
  await findsLater('scale is broken', SESSION, 'The scale is broken.');
});
