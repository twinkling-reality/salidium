import {
  listCompanionCredentials,
  revokeCompanionCredential,
} from '../../packages/daemon/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import { expect, openAddress, test } from './fixtures.ts';
import { pairDevice } from './pairedDevice.ts';

test.beforeEach(() => {
  test.skip(test.info().project.name.includes('narrow'), 'sets its own window size');
});

test('a paired tablet reads the list and a session at every size, and changes nothing', async ({
  browser,
  daemon,
}) => {
  const minted = await pairDevice(daemon, 'ipad-pro-e2e');
  expect(minted.token).toMatch(/^salv_[0-9a-f]{12}_[0-9a-f]{64}$/);
  const context = await browser.newContext({
    viewport: { width: 834, height: 1194 },
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    const refused: string[] = [];
    page.on('response', (response) => {
      if (response.status() === 403) refused.push(response.url());
    });
    await openAddress(page, `${minted.url}/#companion=${minted.token}`);
    const row = page.locator(`[data-session="${daemon.primarySession}"] > a`);
    await expect(row).toBeVisible();
    // The key goes out of the address.
    expect(new URL(page.url()).hash).toBe('#/');
    // The list says it, and a page beside which no list stands.
    const badge = page.getByTestId('companion-realm-badge').filter({ visible: true });
    await expect(badge).toHaveText(NAMES.readOnly);

    await row.tap();
    const hero = page.locator('main .sp-hero');
    const title = page.getByRole('heading', { level: 1 });
    for (const [width, height] of [
      [834, 1194],
      [1194, 834],
      [390, 844],
      [320, 568],
    ] as const) {
      await page.setViewportSize({ width, height });
      // While the window changes its size there are two for a moment.
      await expect(badge).toHaveCount(1);
      await expect(hero).toBeVisible();
      await expect(title).toHaveText('Improve checkout safeguards');
      await expect(page.getByRole('button', { name: NAMES.archive, exact: true })).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      ).toBeLessThanOrEqual(0);
      const bar = await page
        .locator('.sp-top:visible')
        .last()
        .evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }));
      expect(bar.scrollWidth, `bar overflow at ${width}px`).toBeLessThanOrEqual(bar.clientWidth);
    }
    await page.locator('.sp-record .sp-finding').tap();
    await expect(page.locator('.sp-record .sp-track')).toBeVisible();

    const details = page.getByRole('button', { name: NAMES.details, exact: true });
    await details.tap();
    await expect(page.getByRole('button', { name: NAMES.copySummary, exact: true })).toBeVisible();
    for (const name of [NAMES.archive, NAMES.delete, NAMES.askAnother])
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // The Explorer reads the folders of this computer. No way leads there, also not its address.
    await expect(page.locator(`[title="${NAMES.openCode}"]`)).toHaveCount(0);
    await page.getByRole('link', { name: NAMES.showList, exact: true }).tap();
    await expect(row).toBeVisible();
    await expect(page.locator(`[title="${NAMES.openCode}"]`)).toHaveCount(0);
    await page.getByRole('button', { name: NAMES.settings, exact: true }).tap();
    await expect(page.locator('.sp-panel')).toContainText('Appearance');
    // What Salidium does on that computer is not changed from here.
    for (const place of ['recording', 'agents', 'storage', 'alerts', 'usage'])
      await expect(page.locator(`[data-into="${place}"]`)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      window.location.hash = '#/explore';
    });
    await expect(row).toBeVisible();
    expect(new URL(page.url()).hash).toBe('#/');
    for (const restricted of ['#/storage', '#/operations']) {
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, restricted);
      await expect(row).toBeVisible();
      expect(new URL(page.url()).hash).toBe('#/');
      await expect(page.locator('.sp-panel')).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem('salidium.ingest'))).not.toBe('1');
    }
    expect(refused).toEqual([]);

    const status = await page.evaluate(
      async ({ url, token }) => {
        const response = await fetch(`${url}/api/config/explanations`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ cadence: 'off' }),
        });
        return response.status;
      },
      { url: minted.url, token: minted.token },
    );
    expect(status).toBe(403);
  } finally {
    await context.close();
  }
});

test('a device that was removed is told so, also after a reload', async ({ browser, daemon }) => {
  const device = await pairDevice(daemon, 'removed-e2e');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    await openAddress(page, `${device.url}/#companion=${device.token}`);
    await expect(page.locator('.sp-row').first()).toBeVisible();

    const paired = listCompanionCredentials(daemon.salidiumHome).find(
      (one) => one.name === 'removed-e2e',
    );
    revokeCompanionCredential(daemon.salidiumHome, paired?.id ?? '');
    for (const visit of ['open', 'reloaded']) {
      if (visit === 'reloaded') await page.reload();
      await expect(page.locator('.gate-title')).toHaveText('This device no longer has access');
      await expect(page.locator('.gate')).toContainText('on the computer that runs Salidium');
      await expect(page.locator('.gate-cmd')).toContainText('npx salidium companion pair');
      await expect(page.locator('.gate')).not.toContainText('your agent');
    }
  } finally {
    await context.close();
  }
});
