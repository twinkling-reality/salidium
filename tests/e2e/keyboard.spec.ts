import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { LABELS } from '../../packages/core/dist/facts/index.js';
import { answerWith, expect, openAddress, openSalidium, test } from './fixtures.ts';

/*
 * What someone needs who uses the pages by keyboard, zoomed in, by touch, or by ear.
 *
 * A page load is most of the cost of a test here, so one test walks through everything that can
 * share a page, in steps.
 */
test.beforeEach(() => {
  test.skip(test.info().project.name.includes('narrow'), 'sets its own window size');
});

const { step } = test;
const focusIn = (page: Page, selector: string) =>
  page.evaluate((s) => Boolean(document.activeElement?.closest(s)), selector);
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const more = (page: Page) => page.getByRole('button', { name: LABELS.more, exact: true });
const choose = async (page: Page, name: string) => {
  await more(page).click();
  await page.getByRole('menuitem', { name }).click();
};
const sheet = (page: Page) => page.locator('.sp-panel');
const record = (page: Page) => page.getByRole('dialog');
/** The parts of the page that are open. */
const opened = (page: Page) => page.locator('main details[open]');

test('the keyboard goes where the reader goes, and comes back', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await expect(page.locator('main'), 'a page that loads can be scrolled at once').toBeFocused();

  const surfaces: Array<[name: string, open: () => Promise<void>, surface: string]> = [
    ['Settings by its key', () => page.keyboard.press('ControlOrMeta+,'), '.sp-panel'],
    ['Settings', () => choose(page, LABELS.settings), '.sp-panel'],
    ['the project map', () => choose(page, LABELS.map), '.sp-panel'],
    ['the raw record', () => choose(page, LABELS.raw), '.sp-dim .sp-panel'],
  ];
  for (const [name, open, surface] of surfaces) {
    await step(name, async () => {
      await more(page).focus();
      await open();
      await expect(page.locator(surface)).toBeVisible();
      await expect.poll(() => focusIn(page, surface)).toBe(true);
      await page.keyboard.press('Tab');
      expect(await focusIn(page, surface), 'one Tab reaches a control inside').toBe(true);
      await page.keyboard.press('Escape');
      await expect(page.locator(surface)).toHaveCount(0);
      await expect(more(page)).toBeFocused();
    });
  }

  await step('a storage question', async () => {
    await page.keyboard.press('ControlOrMeta+,');
    await press(page, 'Storage');
    await press(page, 'Clear history…');
    await expect(page.getByRole('button', { name: 'Keep sessions' })).toBeVisible();
    await expect.poll(() => focusIn(page, '.sp-confirm')).toBe(true);
    await press(page, 'Keep sessions');
    await expect(page.getByRole('button', { name: 'Clear history…' })).toBeFocused();
  });
});

test('an arrow key stores nothing in Settings, and leads through the raw record', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  const stored: string[] = [];
  page.on('request', (one) => {
    if (one.method() === 'PUT') stored.push(new URL(one.url()).pathname);
  });
  const named = (name: string) => page.getByRole('button', { name, exact: true });

  await step('an arrow after a choice in Settings', async () => {
    await page.keyboard.press('ControlOrMeta+,');
    await press(page, 'Models');
    await press(page, 'Local only');
    await expect.poll(() => stored).toEqual(['/api/settings/explainer']);
    for (const key of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft']) {
      await page.keyboard.press(key);
      await expect(named('Local only')).toHaveAttribute('aria-pressed', 'true');
    }
    await expect(named('Models')).toHaveAttribute('aria-pressed', 'true');
    expect(stored).toHaveLength(1);
    await page.keyboard.press('Escape');
  });

  await step('the arrows lead through the raw record, also once a side was chosen', async () => {
    await choose(page, LABELS.raw);
    const entry = record(page).locator('h3 + .sp-note');
    const last = await entry.innerText();
    await press(page, 'As the agent wrote it');
    await expect(named('Previous entry')).toBeEnabled();
    await page.keyboard.press('ArrowLeft');
    await expect(entry).not.toHaveText(last);
    await expect(named('Next entry')).toBeEnabled();
    await page.keyboard.press('ArrowRight');
    await expect(entry).toHaveText(last);
    await expect(named('As the agent wrote it')).toHaveAttribute('aria-pressed', 'true');
  });
});

test('the menu works by keyboard and stays on a small screen', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  const button = more(page);
  const menu = page.getByRole('menu', { name: LABELS.more });
  const items = menu.locator('[role^="menuitem"]:visible');
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('End');
  await expect(items.last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  await expect(button, 'tabbing out closes it').toHaveAttribute('aria-expanded', 'false');

  for (const [width, height] of [
    [640, 360],
    [320, 256],
  ] as const) {
    await step(`on ${width} by ${height}`, async () => {
      await page.setViewportSize({ width, height });
      await button.click();
      await expect(menu).toBeVisible();
      await expect
        .poll(() => menu.evaluate((el) => innerHeight - el.getBoundingClientRect().bottom))
        .toBeGreaterThanOrEqual(0);
      await items.last().focus();
      await expect(items.last()).toBeInViewport({ ratio: 0.9 });
      await page.keyboard.press('Escape');
      const shifted = await page.evaluate(() =>
        [...document.querySelectorAll('.sp, .sp-frame, main')].reduce(
          (sum, el) => sum + el.scrollTop,
          document.documentElement.scrollTop,
        ),
      );
      expect(shifted, 'nothing behind the menu moved').toBe(0);
    });
  }
});

test('deleting a session asks on screen and leaves the keyboard on the next one', async ({
  page,
  daemon,
}) => {
  await page.route('**/api/operations/storage/delete', (route) =>
    route.fulfill({
      json: {
        contractVersion: 1,
        scope: { kind: 'session', sessionId: daemon.primarySession },
        removedSessions: 1,
        removedEvents: 8,
        removedBytes: 5000,
        oldestAt: null,
        newestAt: null,
      },
    }),
  );
  await page.setViewportSize({ width: 1280, height: 420 });
  await openSalidium(page, daemon);
  await page.keyboard.press('a');
  await page.keyboard.press('End');

  await choose(page, LABELS.delete);
  const question = page.getByRole('alertdialog', { name: 'Delete this session?' });
  await expect(question).toBeInViewport({ ratio: 1 });
  await expect(question).toContainText('The agent’s own record of the session stays');
  await expect(question.getByRole('button', { name: 'Keep session' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(question).toHaveCount(0);
  await expect(more(page)).toBeFocused();

  await choose(page, LABELS.delete);
  await press(page, 'Delete session');
  const title = page.getByRole('heading', { level: 1 });
  await expect(title).not.toHaveText(/Improve checkout safeguards/);
  await expect(title).toBeAttached();
  await expect(page.locator('main')).toBeFocused();
});

test('the keyboard never stops on a control that a sheet covers', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await page.keyboard.press('a');
  await page.keyboard.press('ControlOrMeta+,');
  await expect(sheet(page)).toBeVisible();
  await page.locator('.sp-logo:visible').focus();
  const covered: string[] = [];
  let inside = 0;
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    const found = await page.evaluate(() => {
      const at = document.activeElement;
      if (!at?.closest('.session-content')) return undefined;
      const r = at.getBoundingClientRect();
      const under = [r.left + 3, r.left + r.width / 2, r.right - 3].every((x) =>
        document.elementFromPoint(x, r.top + r.height / 2)?.closest('.sp-panel'),
      );
      return { under, text: at.textContent ?? '?' };
    });
    if (found) inside += 1;
    if (found?.under) covered.push(found.text);
  }
  expect(inside).toBeGreaterThan(3);
  expect(covered).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  expect(await page.locator('.session-content [inert]').count(), 'all handed back').toBe(0);
});

test('no key acts behind a source record', async ({ page, daemon }) => {
  const asked: string[] = [];
  await page.route('**/put-away', (route) => {
    asked.push(route.request().method());
    return route.fulfill({ status: 500 });
  });
  await openSalidium(page, daemon);
  await choose(page, LABELS.raw);
  await expect(record(page)).toBeVisible();
  const before = { url: page.url(), open: await opened(page).count() };
  const list = page.locator('.sp-beside');
  await expect(list).toBeVisible();
  for (const key of ['j', 'k', 'a', 'e', 'l', '[', '/', 'ControlOrMeta+,'])
    await page.keyboard.press(key);
  // The keys are done once the next one, which the record itself takes, has done its work.
  await page.keyboard.press('Escape');
  await expect(record(page)).toHaveCount(0);
  await expect(list).toBeVisible();
  await expect(sheet(page)).toHaveCount(0);
  await expect(more(page)).toBeFocused();
  expect({ url: page.url(), open: await opened(page).count() }).toEqual(before);
  expect(asked).toEqual([]);
});

test('Escape closes one surface at a time', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await page.getByRole('tab', { name: /Files/ }).click();
  await expect(opened(page)).toHaveCount(0);
  await page.keyboard.press('a');
  await expect(opened(page)).not.toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+,');
  await expect.poll(() => focusIn(page, '.sp-panel')).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await expect(opened(page)).not.toHaveCount(0);

  await more(page).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(opened(page)).not.toHaveCount(0);

  await step('the record over the project map, then the map', async () => {
    await choose(page, LABELS.map);
    await expect.poll(() => focusIn(page, '.sp-panel')).toBe(true);
    await choose(page, LABELS.raw);
    await expect(record(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(record(page)).toHaveCount(0);
    await expect(sheet(page)).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toHaveCount(0);
    await expect(opened(page)).not.toHaveCount(0);
  });

  // On the page it closes the part in which the keyboard stands, and no other.
  const count = await opened(page).count();
  await opened(page).first().locator('> summary').focus();
  await page.keyboard.press('Escape');
  await expect(opened(page)).toHaveCount(count - 1);
});

test('single-key shortcuts can be turned off', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await page.keyboard.press('ControlOrMeta+,');
  const option = page.getByRole('switch', { name: 'Single-key shortcuts' });
  await expect(option).toHaveAttribute('aria-checked', 'true');
  await option.click();
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await page.reload();
  await expect(page.locator('main .sp-hero')).toBeVisible();
  const { hash } = new URL(page.url());
  for (const key of ['a', 'j', 'l', '[', '/']) await page.keyboard.press(key);
  // A key with a modifier still acts, and comes after them.
  await page.keyboard.press('ControlOrMeta+,');
  await expect(sheet(page)).toBeVisible();
  await expect(opened(page)).toHaveCount(0);
  await expect(page.locator('.sp-beside')).toBeVisible();
  expect(new URL(page.url()).hash).toBe(hash);
});

test('Settings are readable, light and dark', async ({ page, daemon }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await openSalidium(page, daemon);
  await page.keyboard.press('ControlOrMeta+,');
  for (const tab of ['Appearance', 'Models', 'Storage']) {
    await press(page, tab);
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await expect(async () => {
        const { violations } = await new AxeBuilder({ page })
          .include('.sp-panel')
          .withRules(['color-contrast'])
          .analyze();
        const low = violations.flatMap((v) =>
          v.nodes.map((n) => `${n.target} ${n.any[0]?.data?.contrastRatio}`),
        );
        expect(low, `${tab}, ${colorScheme}`).toEqual([]);
      }).toPass({ timeout: 10_000 });
    }
  }
});

test('the head of Settings is large enough for a finger', async ({ browser, daemon }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  await openSalidium(page, daemon);
  await choose(page, LABELS.settings);
  for (const tab of ['Appearance', 'Models', 'Storage']) {
    await press(page, tab);
    const small = await sheet(page).evaluate((all) =>
      [...all.querySelectorAll('.sp-panel-head button')]
        .map((el) => {
          const { width, height } = el.getBoundingClientRect();
          return { name: `${el.className} ${el.textContent}`, width, height };
        })
        .filter((b) => b.width > 0 && Math.round(Math.min(b.height, b.width)) < 36)
        .map((b) => `${b.name} ${Math.round(b.width)}x${Math.round(b.height)}`),
    );
    expect(small, tab).toEqual([]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await context.close();
});

test('storage scrolls at once when motion is reduced', async ({ page, daemon }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // This address starts a scan. The daemon is shared, and another test needs it never scanned.
  await page.route('**/api/operations/storage', (route) =>
    route.request().method() === 'POST' ? route.abort() : route.continue(),
  );
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    const real = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (arg) {
      seen.push(typeof arg === 'object' ? String(arg.behavior) : '-');
      real.call(this, arg);
    };
  });
  await openSalidium(page, daemon);
  await page.evaluate(() => {
    location.hash = '#/storage';
  });
  const seen = () => page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  await expect.poll(async () => (await seen()).length).toBeGreaterThan(0);
  expect(await seen()).not.toContain('smooth');
});

test('the first screen has a heading', async ({ page, daemon }) => {
  await answerWith(page, daemon, []);
  await openAddress(page, `${daemon.url}/#token=${daemon.token}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(LABELS.noSessions);
});

test('a link with a wrong key does not sign the other tabs out', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  const old = await page.context().newPage();
  await openAddress(old, `${daemon.url}/#token=0123456789abcdef0123456789abcdef`);
  await expect(old.locator('.sp-row').first()).toBeVisible();
  await page.reload();
  await expect(page.locator('main .sp-hero')).toBeVisible();
});

test('a paired device without access is told so', async ({ page, daemon }) => {
  await openAddress(page, `${daemon.url}/#companion=salv_9a8b7c6d5e4f3a2b`);
  await expect(page.getByRole('alert')).toHaveText('This device no longer has access');
  await expect(page.locator('.gate-cmd code')).toHaveText('npx salidium companion pair');
});
