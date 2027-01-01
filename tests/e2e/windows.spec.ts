import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { LABELS } from '../../packages/core/dist/facts/index.js';
import { EventBuilder } from '../../packages/core/dist/testing/eventBuilders.js';
import { startDaemon } from '../../packages/daemon/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import { expect, openAddress, pageAddress, test, turn } from './fixtures.ts';

/*
 * Many windows at once with the real daemon behind them. A browser opens at most six connections to
 * one address, over all its windows, and the stream of a window holds one of them.
 */

test.use({ ownDaemon: true });

const press = (page: Page | Locator, name: string) =>
  page.getByRole('button', { name, exact: true });
/** Opens the details of the session and presses what stands there. */
const choose = async (page: Page, name: string) => {
  await press(page, NAMES.details).click();
  await press(page.getByRole('dialog', { name: NAMES.details, exact: true }), name).click();
};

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
  await choose(first, NAMES.archive);
  await expect(first.locator('.sp-notice')).not.toBeEmpty();
  await expect(press(first.locator('.sp-notice'), NAMES.restore)).toBeVisible();

  // This one heard nothing of it. As soon as it is seen, it asks.
  await press(second, NAMES.details).click();
  await expect(press(second, NAMES.archive)).toBeVisible();
  await turn(second, 'visible');
  await expect(press(second, NAMES.restore)).toBeVisible();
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
  await expect(page.locator('main h2').first()).toBeVisible();
  // Another test can have left sessions at work, and of a long project only eight rows stand open.
  const more = page.locator('.sp-others:not([open]) > summary').filter({ hasText: 'More' });
  while (await more.count()) await more.first().click();
  await expect.poll(order).toEqual([c, b, a]);

  // Somebody looks at it, with the keyboard on a row.
  await row(c).locator('> a').focus();
  goesOn(a, 'Go on before the eyes of the person.');
  await page.clock.fastForward(1_000);
  await expect.poll(() => order()).toEqual([c, b, a]);
  await turn(page, 'hidden');
  await expect.poll(order).toEqual([a, c, b]);

  // Later it does not even hear what happens.
  await page.clock.fastForward(11_000);
  goesOn(b, 'Go on while nobody looks.');
  // The clock stands, so that a slow computer does not make a late answer of the first one.
  await page.clock.pauseAt(Date.now() + 60_000);
  await turn(page, 'visible');
  await expect.poll(order).toEqual([b, a, c]);
  await expect(row(c).locator('> a')).toBeFocused();
  // What stands in the row can come after the answer, and it waits for the clock.
  await page.clock.resume();
  goesOn(c, 'Go on before the eyes again.');
  await page.clock.fastForward(1_000);
  expect(await order()).toEqual([b, a, c]);
});

test('after a new start one window gets the new key, and the others go on where they were', async ({
  context,
}) => {
  test.slow();
  const folder = await mkdtemp(join(tmpdir(), 'salidium-new-key-'));
  const start = (port: number) =>
    startDaemon({
      home: join(folder, 'home'),
      userHome: folder,
      port,
      historyDays: 0,
      gitEnrichment: false,
      providers: [],
      logLevel: 'silent',
      uiDist: fileURLToPath(new URL('../../packages/ui/dist', import.meta.url)),
    });
  let daemon = await start(0);
  const { port } = daemon;
  try {
    const id = 'claude-code:goes-on';
    const agent = new EventBuilder(id, new Date().toISOString());
    const files = Array.from({ length: 30 }, (_, at) => `/repo/shop/src/part-${at}.ts`);
    daemon.registry.ingest(
      id,
      [
        agent.sessionStarted('/repo/shop'),
        agent.turnStarted('Round every price to whole cents.'),
        ...files.flatMap((path, at) => agent.edit(`edit-${at}`, path, 3, 1)),
        agent.turnEnded('Every price is rounded to whole cents now.'),
      ],
      { cwd: '/repo/shop' },
    );
    daemon.registry.flush(id);
    const asked: string[] = [];
    const open = async (hash: string) => {
      const page = await context.newPage();
      page.on('request', (request) => asked.push(request.url()));
      await openAddress(page, `http://127.0.0.1:${port}/${hash}?token=${daemon.token}`);
      return page;
    };
    const gate = (page: Page) => page.locator('.gate-title');
    const folds = (page: Page) =>
      page
        .locator('.sp-record details')
        .evaluateAll((all) => all.map((one) => 'open' in one && one.open));

    const list = await open('#/');
    const word = list.getByRole('searchbox', { name: LABELS.find });
    await word.fill('cents');
    await expect(list.locator('mark')).toHaveText(['cents']);
    const session = await open(`#/s/${encodeURIComponent(id)}`);
    // The gate is a `main` of its own, in front of the page that rests.
    const main = session.locator('main.sp-session');
    await expect(main).toContainText('is rounded to whole cents now');
    // On a narrow window the record is one line over the words.
    const line = session.locator('.sp-finding[aria-expanded="false"]');
    if (await line.isVisible()) await line.click();
    await session.locator('#changed summary').first().click();
    // The record scrolls by itself, beside the words.
    const track = session.locator('.sp-record .sp-track');
    const down = () =>
      track.evaluate((one) => {
        one.scrollTo(0, 80);
        return one.scrollTop;
      });
    // The file opens with motion, and only then the record is long enough.
    await expect.poll(down).toBe(80);
    await expect(track).toHaveJSProperty('scrollTop', 80);
    const before = await folds(session);
    expect(before).toContain(true);
    await choose(session, NAMES.delete);
    await expect(session.getByRole('alertdialog')).toBeVisible();
    // This one hears nothing, like a window that rests.
    const deaf = await context.newPage();
    await deaf.addInitScript(() =>
      window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true),
    );
    await openAddress(deaf, `http://127.0.0.1:${port}/#/?token=${daemon.token}`);
    await expect(deaf.locator('.sp-row')).toHaveCount(1);

    await daemon.stop();
    daemon = await start(port);
    for (const page of [list, session, deaf])
      await expect(gate(page)).toHaveText('Reconnect to Salidium', { timeout: 30_000 });
    // Nothing of the page is left over the gate, and nobody deletes anything through it.
    await expect(session.getByRole('alertdialog')).toHaveCount(0);
    await expect(main).toBeHidden();

    const third = await open('#/');
    await expect(third.locator('.sp-row')).toHaveCount(1);
    await expect(gate(list)).toHaveCount(0);
    await expect(word).toHaveValue('cents');
    await expect(list.locator('mark')).toHaveText(['cents']);
    await expect(gate(session)).toHaveCount(0);
    await expect(session.locator('.sp-record')).toContainText('part-0.ts');
    expect(await folds(session)).toEqual(before);
    await expect(track).toHaveJSProperty('scrollTop', 80);
    await expect(main).toContainText('is rounded to whole cents now');
    await expect(session.getByRole('alertdialog')).toHaveCount(0);

    await expect(gate(deaf)).toBeVisible();
    await turn(deaf, 'visible');
    await expect(deaf.locator('.sp-row')).toHaveCount(1);
    await expect(gate(deaf)).toHaveCount(0);
    // They hear again what happens.
    daemon.registry.ingest(id, [agent.turnStarted('Now the taxes.'), agent.turnEnded('Done.')], {
      cwd: '/repo/shop',
    });
    daemon.registry.flush(id);
    const fresh = session.locator('.sp-fresh');
    if (await fresh.isVisible().catch(() => false)) await fresh.click();
    else if (
      !(await session
        .locator('body')
        .textContent()
        .then((t) => t?.includes('Now the taxes.')))
    ) {
      await expect(fresh.or(session.getByText('Now the taxes.'))).toBeVisible();
      if (await fresh.isVisible()) await fresh.click();
    }
    await expect(session.locator('body')).toContainText('Now the taxes.');
    await word.fill('taxes');
    await expect(list.locator('mark')).toHaveText(['taxes']);
    await expect(deaf.locator('.sp-row')).toHaveCount(1);
    expect(asked.filter((url) => url.includes('/api/') && url.includes(daemon.token))).toEqual([]);
  } finally {
    await daemon.stop();
    await rm(folder, { recursive: true, force: true });
  }
});
