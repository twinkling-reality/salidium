import { LABELS } from '../../packages/core/dist/facts/index.js';
import {
  listCompanionCredentials,
  revokeCompanionCredential,
} from '../../packages/daemon/dist/index.js';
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
    const badge = page.getByTestId('companion-realm-badge');
    await expect(badge).toHaveText(LABELS.readOnly);

    await row.tap();
    const facts = page.locator('main .sp-facts');
    const title = page.getByRole('heading', { level: 1 });
    for (const [width, height] of [
      [834, 1194],
      [1194, 834],
      [390, 844],
      [320, 568],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(badge).toBeVisible();
      await expect(facts).toBeVisible();
      await expect(title).toHaveText('checkout: Improve checkout safeguards');
      await expect(page.getByRole('button', { name: LABELS.putAway, exact: true })).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      ).toBeLessThanOrEqual(0);
      const bar = await page
        .locator('.sp-bar > div')
        .first()
        .evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          titleWidth: el.querySelector('p')?.getBoundingClientRect().width ?? 0,
        }));
      expect(bar.scrollWidth, `bar overflow at ${width}px`).toBeLessThanOrEqual(bar.clientWidth);
      expect(bar.titleWidth, `title width at ${width}px`).toBeGreaterThanOrEqual(80);
      const next = page.locator('.sp-next');
      if ((await next.count()) > 0) {
        const box = await next.boundingBox();
        expect(box && box.x + box.width, `Next right edge at ${width}px`).toBeLessThanOrEqual(
          width,
        );
      }
    }

    // The Explorer reads the folders of this computer. No way leads there, also not its address.
    const more = page.getByRole('button', { name: LABELS.more, exact: true });
    await more.tap();
    await expect(page.getByRole('menuitem', { name: LABELS.settings })).toBeVisible();
    for (const name of [LABELS.explorer, LABELS.delete])
      await expect(page.getByRole('menuitem', { name })).toHaveCount(0);
    await page.getByRole('menuitem', { name: LABELS.settings }).tap();
    await expect(page.locator('.sp-panel')).toContainText('Appearance');
    await expect(page.getByRole('button', { name: 'Storage', exact: true })).toHaveCount(0);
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
