import {
  listCompanionCredentials,
  revokeCompanionCredential,
} from '../../packages/daemon/dist/index.js';
import { expect, openAddress, test } from './fixtures.ts';
import { pairDevice } from './pairedDevice.ts';

test.describe('iPad Pro Companion Display & Touch Ergonomics', () => {
  test('bootstraps via #companion=<token>, scrubs hash, enforces read-only realm, and supports touch View Algebra at 834x1194 and 1194x834', async ({
    browser,
    daemon,
  }) => {
    const minted = await pairDevice(daemon, 'ipad-pro-e2e');
    expect(minted.token).toMatch(/^salv_[0-9a-f]{12}_[0-9a-f]{64}$/);

    // 1. Test iPad Pro 11" Portrait (834x1194)
    const context = await browser.newContext({
      viewport: { width: 834, height: 1194 },
      hasTouch: true,
    });
    try {
      const page = await context.newPage();
      await openAddress(page, `${minted.url}/#companion=${minted.token}`);

      // URL hash should have #companion=... scrubbed while preserving session navigation
      await expect(page.locator('h1.masthead-title')).toHaveText('Improve checkout safeguards');
      const currentHash = await page.evaluate(() => window.location.hash);
      expect(currentHash).not.toContain('companion=');
      expect(currentHash).not.toContain(minted.token);

      // Dismiss the collapsible session list drawer on iPad Pro portrait (<= 900px)
      const hideSidebarBtn = page.getByRole('button', { name: 'Hide the session list' });
      if (await hideSidebarBtn.isVisible()) {
        await hideSidebarBtn.click();
      }

      // Companion Read-Only badge should be visible and mutating controls hidden
      const badge = page.getByTestId('companion-realm-badge');
      await expect(badge).toBeVisible();
      await expect(badge).toContainText('Companion · Read-only');
      await expect(page.getByRole('button', { name: 'Clear token' })).toHaveCount(0);

      // Verify Companion credential least-privilege fail-closed on mutating POST
      const postStatus = await page.evaluate(
        async ({ url, token }) => {
          const res = await fetch(`${url}/api/config/explanations`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ cadence: 'off' }),
          });
          return res.status;
        },
        { url: minted.url, token: minted.token },
      );
      expect(postStatus).toBe(403);

      // Touch-first View Algebra toggle button (no hardware keyboard required)
      const algebraToggle = page.getByTestId('view-algebra-toggle');
      await expect(algebraToggle).toBeVisible();
      await algebraToggle.click();

      // Preset filter chips appear and can be tapped
      const presets = page.getByTestId('view-algebra-preset');
      await expect(presets).toHaveText(['Unverified files', 'Failed checks', 'Unedited callers']);
      await presets.first().click();

      const algebraInput = page.locator('.canvas-algebra-field');
      await expect(algebraInput).toHaveValue('Unverified files');

      // 2. Resize to iPad Pro 11" Landscape (1194x834) and verify layout remains intact
      await page.setViewportSize({ width: 1194, height: 834 });
      await expect(page.locator('h1.masthead-title')).toHaveText('Improve checkout safeguards');
      await expect(badge).toBeVisible();

      // 3. Resize to Mobile Narrow (390x844) and verify responsive touch layout
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(badge).toBeVisible();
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
      await expect(page.locator('h1.masthead-title')).toHaveText('Improve checkout safeguards');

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
});
