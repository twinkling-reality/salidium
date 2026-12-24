import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, openAddress, openSalidium, test } from './fixtures.ts';

/*
 * What someone needs who uses the report by keyboard, zoomed in, by touch, or by ear.
 *
 * A page load is most of the cost of a test here, so one test walks through everything that can
 * share a page, in steps.
 */
test.beforeEach(() => {
  test.skip(test.info().project.name.includes('narrow'), 'sets its own window size');
});

const { step } = test;
const focused = (page: Page) =>
  page.evaluate(() => {
    const at = document.activeElement;
    return at === null || at === document.body
      ? 'BODY'
      : (at.getAttribute('aria-label') ?? at.textContent ?? '').trim();
  });
const focusIn = (page: Page, selector: string) =>
  page.evaluate((s) => Boolean(document.activeElement?.closest(s)), selector);
const palette = async (page: Page) => {
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.locator('.session-cmdk-input')).toBeFocused();
};
const menu = async (page: Page, item: string) => {
  await page.getByRole('button', { name: 'More session actions' }).click();
  await page.getByRole('menuitem', { name: item }).click();
};

test('the command menu works by keyboard and by ear', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await palette(page);

  await step('says which row is marked and what was found', async () => {
    const input = page.getByRole('combobox', { name: /Ask a question/ });
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('ArrowDown');
    const marked = await page.locator('.session-cmdk-row[aria-selected="true"]').getAttribute('id');
    await expect(input).toHaveAttribute('aria-activedescendant', marked ?? '?');
    await input.fill('zzzzqq');
    await expect(page.locator('.session-cmdk-modal [aria-live="polite"]')).toContainText(
      'No match',
    );
    await input.fill('');
  });

  await step('Enter presses the focused button, not the marked row', async () => {
    await page.keyboard.press('ArrowDown');
    await page.getByRole('button', { name: 'Close command menu' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.session-cmdk-modal')).toHaveCount(0);
    await expect(page.locator('.session-docked-panel')).toHaveCount(0);

    await palette(page);
    await page.getByRole('option', { name: 'Draft next instructions' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.session-docked-panel.is-sheet-steer')).toBeVisible();
  });
});

test('the command menu finds an action by the word a person types', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  for (const [typed, action] of [
    ['why', 'Brief'],
    ['detail', 'Overview detail'],
    ['customize', 'Appearance and theme'],
    ['dark mode', 'Appearance and theme'],
    ['remove', 'Delete session'],
  ] as const)
    await step(typed, async () => {
      await palette(page);
      await page.keyboard.type(typed);
      await expect(page.getByRole('option', { name: action })).toBeVisible();
      await expect(page.getByText('No direct match')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(page.locator('.session-cmdk-modal')).toHaveCount(0);
    });

  await step('Enter after "delete" asks before anything is deleted', async () => {
    await palette(page);
    await page.keyboard.type('delete');
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect.poll(() => focusIn(page, '[role="alertdialog"]')).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('h1.masthead-title')).toBeVisible();
  });
});

test('the arrow keys walk through every view and every evidence tab', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await page.getByRole('tab', { name: 'Brief' }).focus();
  for (const name of ['Overview', 'Steps', 'Checks', 'Brief']) {
    await page.keyboard.press('ArrowRight');
    const tab = page.getByRole('tab', { name, exact: true });
    await expect(tab).toBeFocused();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }
  await expect(page.locator('#session-view[role="tabpanel"]')).toBeVisible();
  await page.getByRole('button', { name: 'Evidence', exact: true }).click();
  const sheet = page.locator('.studio-sheet');
  await sheet.getByRole('tab', { name: /Files/ }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(sheet.getByRole('tab', { name: /Checks/ })).toBeFocused();
  await expect(sheet.getByRole('tabpanel')).toBeVisible();
});

test('the keyboard goes where the reader goes, and comes back', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  expect(await focused(page), 'a page that loads takes no focus').toBe('BODY');

  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const surfaces: Array<[name: string, open: () => Promise<void>, surface: string]> = [
    ['Evidence', () => press('Evidence'), '.studio-sheet'],
    ['History by its key', () => page.keyboard.press('h'), '.studio-sheet'],
    ['Settings by its key', () => page.keyboard.press('ControlOrMeta+,'), '.studio-sheet'],
    ['Rewind', () => menu(page, 'Rewind timeline'), '.session-docked-panel'],
    ['Project Map', () => menu(page, 'Project Map'), '.studio-sheet'],
  ];
  for (const [name, open, surface] of surfaces) {
    await step(name, async () => {
      await page.getByRole('tab', { name: 'Brief' }).focus();
      await open();
      await expect(page.locator(surface)).toBeVisible();
      await expect.poll(() => focusIn(page, surface)).toBe(true);
      await page.keyboard.press('Tab');
      expect(await focusIn(page, surface), 'one Tab reaches a control inside').toBe(true);
      await page.keyboard.press('Escape');
      await expect(page.locator(surface)).toHaveCount(0);
      await expect.poll(() => focused(page)).not.toBe('BODY');
    });
  }

  await step('the full history', async () => {
    await page.keyboard.press('h');
    await page.getByRole('button', { name: /Expand/ }).click();
    await expect(page.getByRole('heading', { name: /Session activity/ })).toBeFocused();
  });

  await step('a storage question', async () => {
    await page.keyboard.press('ControlOrMeta+,');
    await press('Storage');
    await press('Clear history…');
    await expect(page.getByRole('button', { name: 'Keep sessions' })).toBeVisible();
    await expect.poll(() => focusIn(page, '.ops-confirm-card')).toBe(true);
    await press('Keep sessions');
    await expect(page.getByRole('button', { name: 'Clear history…' })).toBeFocused();
  });
});

test('menus work by keyboard and stay on a small screen', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  for (const [trigger, name] of [
    ['More session actions', 'Session actions'],
    ['More copy for agent options', 'Copy for agent options'],
  ] as const) {
    await step(name, async () => {
      const button = page.getByRole('button', { name: trigger });
      const items = page.getByRole('menu', { name }).getByRole('menuitem');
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
    });
  }

  await page.getByRole('button', { name: 'Hide the session list' }).click();
  for (const [width, height] of [
    [640, 360],
    [320, 256],
  ] as const) {
    await step(`on ${width} by ${height}`, async () => {
      await page.setViewportSize({ width, height });
      await page.getByRole('button', { name: 'More session actions' }).click();
      const panel = page.getByRole('menu', { name: 'Session actions' });
      await expect(panel).toBeVisible();
      await expect
        .poll(() => panel.evaluate((el) => innerHeight - el.getBoundingClientRect().bottom))
        .toBeGreaterThanOrEqual(0);
      const last = page.getByRole('menuitem', { name: 'Delete session' });
      await last.focus();
      await expect(last).toBeInViewport({ ratio: 0.9 });
      await page.keyboard.press('Escape');
      const shifted = await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            '.app, .main, main, .session, .session-main, .session-surface',
          ),
        ].reduce((sum, el) => sum + el.scrollTop, document.documentElement.scrollTop),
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
  await page.locator('.session-content').evaluate((el) => el.scrollTo(0, el.scrollHeight));

  await menu(page, 'Delete session');
  const question = page.getByRole('alertdialog', { name: 'Delete this session?' });
  await expect(question).toBeInViewport({ ratio: 1 });
  await expect(question).toContainText("The agent's own record of the session stays");
  await expect(question.getByRole('button', { name: 'Keep session' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(question).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'More session actions' })).toBeFocused();

  await menu(page, 'Delete session');
  await page.getByRole('button', { name: 'Delete 1 session' }).click();
  await expect(page.locator('h1.masthead-title')).not.toHaveText('Improve checkout safeguards');
  await expect(page.locator('.side [aria-current="true"]').first()).toBeFocused();
});

test('the keyboard never stops on a control that a sheet covers', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await page.getByRole('button', { name: 'Evidence', exact: true }).click();
  await expect(page.locator('.studio-sheet')).toBeVisible();
  await page.getByRole('tab', { name: 'Brief' }).focus();
  const covered: string[] = [];
  for (let i = 0; i < 45; i++) {
    await page.keyboard.press('Tab');
    const hidden = await page.evaluate(() => {
      const at = document.activeElement;
      if (!at?.closest('.session-content')) return undefined;
      const r = at.getBoundingClientRect();
      const under = [r.left + 3, r.left + r.width / 2, r.right - 3].every((x) =>
        document.elementFromPoint(x, r.top + r.height / 2)?.closest('.studio-sheet'),
      );
      return under ? (at.textContent ?? '?') : undefined;
    });
    if (hidden) covered.push(hidden);
  }
  expect(covered).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(page.locator('.studio-sheet')).toHaveCount(0);
  expect(await page.locator('.session-content [inert]').count(), 'all handed back').toBe(0);
});

test('the fields in the dock look like fields and show their focus', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  for (const [key, tool] of [
    ['s', 'steer'],
    ['f', 'filter'],
  ] as const) {
    await step(tool, async () => {
      await page.keyboard.press(key);
      const field = page.locator(`.is-sheet-${tool} input.canvas-algebra-field`).first();
      await expect(field).toBeVisible();
      const look = async () => {
        await page.waitForTimeout(250);
        return field.evaluate((el) => {
          const s = getComputedStyle(el);
          return {
            border: s.borderTopWidth,
            all: `${s.borderColor} ${s.outlineStyle} ${s.outlineColor} ${s.boxShadow}`,
          };
        });
      };
      await field.focus();
      const on = await look();
      await field.blur();
      const off = await look();
      expect(off.border).toBe('1px');
      expect(on.all).not.toBe(off.all);
    });
  }
});

test('history buttons name their event, and no shortcut acts behind a source record', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  await page.keyboard.press('h');
  const first = page.locator('.hist-node').first();
  await expect(first).toBeVisible();
  const buttons = await page.locator('.hist-act-btn').evaluateAll((all) =>
    all.map((el) => ({
      name: el.getAttribute('aria-label') ?? el.textContent,
      height: Math.round(el.getBoundingClientRect().height),
    })),
  );
  expect(new Set(buttons.map((b) => b.name)).size).toBe(buttons.length);
  expect(Math.min(...buttons.map((b) => b.height))).toBeGreaterThanOrEqual(24);

  await first.hover();
  await first.getByRole('button', { name: /^Record/ }).click();
  await expect(page.locator('.drawer.studio-sheet')).toBeVisible();
  await page
    .locator('.studio-sheet:not(.drawer)')
    .getByRole('button', { name: /^Close/ })
    .evaluate((el: HTMLElement) => el.click());
  await expect(page.locator('.studio-sheet')).toHaveCount(1);
  for (const key of ['h', '[', 'ControlOrMeta+,', 's', '2']) await page.keyboard.press(key);
  await page.waitForTimeout(300);
  await expect(page.locator('.studio-sheet')).toHaveCount(1);
  await expect(page.locator('.app')).not.toHaveClass(/no-side/);
  await expect(page.locator('.session-docked-panel')).toHaveCount(0);
});

test('l leaves a rewound moment after the arrow keys moved the handle', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  await page.keyboard.press('r');
  const handle = page.getByRole('slider', { name: /as it stood/ });
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.scrub-note')).toBeVisible();
  await page.keyboard.press('l');
  await expect(page.locator('.scrub-note')).toHaveCount(0);
  await expect(handle).toHaveAttribute('aria-valuetext', /whole session|following live/);
  await page.keyboard.press('r');
  await expect(page.locator('.session-docked-panel')).toHaveCount(0);
});

test('Escape closes one surface at a time', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  const history = page.getByRole('button', { name: 'History', exact: true });
  const full = page.getByRole('heading', { name: /Session activity/ });
  const openFull = async () => {
    await history.click();
    await page.getByRole('button', { name: /Expand/ }).click();
    await expect(full).toBeFocused();
  };

  await step('Escape and h leave the full history and keep the keyboard', async () => {
    for (const key of ['Escape', 'h']) {
      await openFull();
      await page.keyboard.press(key);
      await expect(full).toHaveCount(0);
      await expect(page.locator('h1.masthead-title')).toBeVisible();
      await expect(history).toBeFocused();
    }
  });

  await step('Escape empties a search and closes what is on top first', async () => {
    await openFull();
    const search = page.getByRole('searchbox', { name: 'Search session activity' });
    await search.fill('edit');
    await page.keyboard.press('Escape');
    await expect(full).toBeVisible();
    await search.fill('');
    await page.keyboard.press('ControlOrMeta+,');
    await expect(page.locator('.studio-sheet')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('.studio-sheet')).toHaveCount(0);
    await expect(full).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(full).toHaveCount(0);
  });

  await step('a tool in the dock and a file sheet close one after the other', async () => {
    await page.locator('.ev-ledger-row').last().click();
    await expect(page.locator('.studio-sheet')).toHaveCount(1);
    await page.locator('h1.masthead-title').click();
    await page.keyboard.press('r');
    await expect(page.locator('.session-docked-panel')).toBeVisible();
    const open = page.locator('.studio-sheet:not([inert]), .session-docked-panel');
    await page.keyboard.press('Escape');
    await expect(open).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(open).toHaveCount(0);
  });

  await step(
    'of a tool in the dock and a sheet, the one with the keyboard closes first',
    async () => {
      const dock = page.locator('.session-docked-panel');
      const sheet = page.locator('.studio-sheet:not([inert])');
      await menu(page, 'Rewind timeline');
      await menu(page, 'Project Map');
      await expect.poll(() => focusIn(page, '.studio-sheet')).toBe(true);
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(dock).toBeVisible();
      await menu(page, 'Project Map');
      await expect(sheet).toHaveCount(1);
      await dock.getByRole('slider').focus();
      await page.keyboard.press('Escape');
      await expect(dock).toHaveCount(0);
      await expect(sheet).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
    },
  );
});

test('single-key shortcuts can be turned off', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  await page.keyboard.press('ControlOrMeta+,');
  const option = page.getByRole('switch', { name: 'Single-key shortcuts' });
  await expect(option).toHaveAttribute('aria-checked', 'true');
  await option.click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.studio-sheet')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('h1.masthead-title')).toBeVisible();
  for (const key of ['s', 'h', '[', '2', '/', '?']) await page.keyboard.press(key);
  await page.waitForTimeout(300);
  await expect(
    page.locator('.studio-sheet, .session-docked-panel, .session-cmdk-modal'),
  ).toHaveCount(0);
  await expect(page.locator('.app')).not.toHaveClass(/no-side/);
  await expect(page.getByRole('tab', { name: 'Brief' })).toHaveAttribute('aria-selected', 'true');
  await palette(page);
});

test('counts and Record are readable, light and dark', async ({ page, daemon }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await openSalidium(page, daemon);
  // Its frosted background is out of reach for axe, so the sheet gets the colour it is mixed from.
  await page.addStyleTag({
    content: '.studio-sheet{background:var(--bg)!important;backdrop-filter:none!important}',
  });
  const expectReadable = async (where: string) => {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      const { violations } = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
      const low = violations.flatMap((v) =>
        v.nodes.map((n) => `${n.target} ${n.any[0]?.data?.contrastRatio}`),
      );
      expect(low, `${where}, ${colorScheme}`).toEqual([]);
    }
  };
  await page.getByRole('button', { name: 'Evidence', exact: true }).click();
  await expectReadable('evidence');
  await page.keyboard.press('Escape');
  await page.keyboard.press('h');
  await expect(page.locator('.hist-node').first()).toBeVisible();
  await expectReadable('history');
  await page.getByRole('button', { name: /Expand/ }).click();
  await expect(page.locator('.htab')).toBeVisible();
  await expectReadable('full history');
});

test('controls are large enough for a finger', async ({ browser, daemon }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  await openSalidium(page, daemon);
  await page.getByRole('button', { name: 'Hide the session list' }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.locator('.hist-node').first()).toBeVisible();
  const small = await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        '.studio-sheet button, .ev-brief-inline-link, .agent-copy-split button',
      ),
    ]
      .map((el) => {
        const r = el.getBoundingClientRect();
        // A button may reach further than it looks.
        const reach = Math.min(0, Number.parseFloat(getComputedStyle(el, '::after').left) || 0);
        return { name: el.className, width: r.width - reach, height: r.height };
      })
      .filter((b) => b.width > 0 && Math.round(Math.min(b.height, b.width)) < 36)
      .map((b) => `${b.name} ${Math.round(b.width)}x${Math.round(b.height)}`),
  );
  expect([...new Set(small)]).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  // Three rows of tools, as few as fit: a fourth pushes the report down.
  expect((await page.locator('.session-actions').boundingBox())?.height).toBeLessThan(130);
  await context.close();
});

test('an answer and a refused copy are announced', async ({ page, daemon }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new Error('no')) },
    });
  });
  await openSalidium(page, daemon);
  await expect(page).toHaveTitle(/Improve checkout safeguards/);

  await page.getByTestId('copy-for-agent-btn').click();
  await expect(page.getByTestId('copy-for-agent-btn')).toHaveText('Copy failed');
  await expect(page.locator('.agent-copy-split [aria-live]')).toContainText('refused');

  await page.keyboard.press('?');
  await page.getByTestId('ask-sheet-input').fill('which checks passed');
  await page.keyboard.press('Enter');
  const answer = page.locator('.ask-summary');
  await expect(answer).toBeVisible();
  await expect(page.getByTestId('ask-announcement')).toHaveText(
    (await answer.textContent()) ?? '?',
  );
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
  await page.route('**/api/sessions*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/stream*', (route) => route.abort());
  await openAddress(page, `${daemon.url}/#token=${daemon.token}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'A report appears here when your agent runs.',
  );
});

test('a link with a wrong key does not sign the other tabs out', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  const old = await page.context().newPage();
  await openAddress(old, `${daemon.url}/#token=0123456789abcdef0123456789abcdef`);
  await expect(old.locator('h1.masthead-title')).toBeVisible();
  await page.reload();
  await expect(page.locator('h1.masthead-title')).toBeVisible();
});

test('a paired device without access is told so', async ({ page, daemon }) => {
  await openAddress(page, `${daemon.url}/#companion=salv_9a8b7c6d5e4f3a2b`);
  await expect(page.getByRole('alert')).toHaveText('This device no longer has access');
  await expect(page.locator('.gate-cmd code')).toHaveText('npx salidium companion pair');
});
