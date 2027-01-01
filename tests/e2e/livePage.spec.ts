import type { Locator, Page } from '@playwright/test';
import { wordsIn } from '../../packages/core/dist/facts/index.js';
import type { PageTurn, SessionPage } from '../../packages/protocol/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import { type BrowserDaemon, expect, openAddress, pageAddress, test } from './fixtures.ts';
import { pairDevice } from './pairedDevice.ts';

/*
 * The new page of a session with the real daemon behind it, while the agent is at work. What the page
 * shows of each kind of record is tested on the examples, in `page.spec.ts`.
 */

test.use({ ownDaemon: true });

const say = wordsIn(undefined, Date.now());
const press = (page: Page | Locator, name: string) =>
  page.getByRole('button', { name, exact: true });
const main = (page: Page) => page.locator('main');
/** What Salidium recorded, beside the words. On a narrow window it is one line over them. */
const record = (page: Page) => page.locator('.sp-record');
/** The lines of a file, which a press on its name opens in the record. */
const linesOf = (page: Page) => record(page).locator('.sp-lines');
/** Opens the details of the session and presses what stands there. */
const choose = async (page: Page, name: string) => {
  await press(page, NAMES.details).click();
  await press(page.getByRole('dialog', { name: NAMES.details, exact: true }), name).click();
};

/**
 * What the daemon answers for the page at this moment. A reader without a page gets the last one at
 * once, so it asks as if it had one, and waits until all that is recorded stands in it.
 */
async function answerOf(daemon: BrowserDaemon, session: string): Promise<SessionPage> {
  const route = `/api/sessions/${encodeURIComponent(session)}/page?have=none`;
  const response = await fetch(`${daemon.url}${route}`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as SessionPage;
}

const ROUNDED = [
  ' export const round = (price: number) =>',
  '-  Math.floor(price);',
  '+  Math.round(price);',
];
const PASSAGES = Array.from({ length: 40 }, (_, n) => `Passage ${n + 1} says what was done.`);

test('a session at work is followed on its open page, to the very last entry', async ({
  page,
  daemon,
}) => {
  const id = 'claude-code:live-followed';
  const words = 'I look at the rounding first.';
  daemon.record(id, (agent) => [
    agent.turnStarted('Round every price to whole cents.'),
    agent.message(words),
  ]);
  await openAddress(page, pageAddress(daemon, id));
  await expect(main(page)).toContainText(words);
  const atWork = say.works(await answerOf(daemon, id)) ?? '';
  expect(atWork).not.toBe('');
  await expect(page.locator('.sp-details dl')).toContainText(atWork);

  daemon.record(id, (agent) => [
    ...agent.edit('round', '/repo/example/src/round.ts', 1, 1, ROUNDED),
    ...agent.command('tests', 'npm test', 'Tests  12 passed (12)', { exitCode: 0 }),
  ]);
  const [run] = (await answerOf(daemon, id)).facts.runs;
  if (!run) throw new Error('the daemon saw no run');
  for (const { text } of say.results(run)) await expect(record(page)).toContainText(text);

  // The end comes right behind other entries, while the daemon makes no new page yet.
  for (const text of ['The tests pass.', 'I look once more.'])
    daemon.record(id, (agent) => agent.message(text));
  daemon.record(id, (agent) => agent.turnEnded('Every price is rounded to whole cents now.'));
  await expect(main(page)).toContainText('Every price is rounded to whole cents now.');
  const ended = await answerOf(daemon, id);
  expect(say.works(ended)).toBeUndefined();
  await expect(record(page)).toContainText(say.recorded(ended));
  await expect(page.locator('.sp-details dl')).not.toContainText(atWork);
});

test('what is read and what is open stays while the agent goes on', async ({ page, daemon }) => {
  const id = 'claude-code:live-read';
  daemon.record(id, (agent) => [
    agent.turnStarted('Round every price and say what was done.'),
    ...agent.edit('round', '/repo/example/src/round.ts', 1, 1, ROUNDED),
    agent.turnEnded(['The rule stands in `src/round.ts`.', ...PASSAGES].join('\n\n')),
  ]);
  await openAddress(page, pageAddress(daemon, id));
  await press(main(page), 'src/round.ts').click();
  const lines = linesOf(page);
  await expect(lines).toHaveCount(1);
  const read = main(page).getByText('Passage 20 says what was done.');
  await read.evaluate((passage) => passage.scrollIntoView({ block: 'center' }));
  const place = () => read.evaluate((passage) => passage.getBoundingClientRect().top);
  const before = await place();

  // Something in the background has ended, so the agent goes on after its answer. The run is a new
  // fact, which on a phone stands over the words that are read.
  daemon.record(id, (agent) => {
    // The program begins this turn by itself, and no entry tells its start.
    agent.turnStarted('');
    return [
      ...agent.command('later', 'npm test', 'Tests  12 passed (12)', { exitCode: 0 }),
      agent.turnEnded('The tests have ended: all pass.'),
    ];
  });
  await expect(main(page)).toContainText('The tests have ended: all pass.');
  await expect(lines).toHaveCount(1);
  expect(Math.abs((await place()) - before)).toBeLessThan(2);

  daemon.record(id, (agent) => agent.turnStarted('And now the invoices.'));
  const fresh = main(page).locator('.sp-fresh');
  await expect(fresh).toBeVisible();
  await expect(read).toBeInViewport();
  expect(Math.abs((await place()) - before)).toBeLessThan(2);
  await fresh.click();
  await expect(main(page)).toContainText('And now the invoices.');
  await expect(fresh).toHaveCount(0);
  // The answer before is folded away among the earlier requests.
  await expect(read).toBeHidden();
});

test.describe('what the person opened last keeps its place', () => {
  test.skip(({ viewport }) => viewport?.width !== 1440, 'each test sets its own width');

  for (const width of [1440, 390])
    test(`at ${width}, while the agent changes further files`, async ({ page, daemon }) => {
      // Lower than the page in every state, because a page that fits its window cannot hold anything.
      await page.setViewportSize({ width, height: 500 });
      const id = `claude-code:live-opened-${width}`;
      const change = (...parts: number[]) =>
        daemon.record(id, (agent) =>
          parts.flatMap((n) =>
            agent.edit(`part-${n}`, `/repo/example/src/part${n}.ts`, 1, 1, ROUNDED),
          ),
        );
      daemon.record(id, (agent) => agent.turnStarted('Round every price.'));
      change(1, 2, 3, 4);
      daemon.record(id, (agent) =>
        agent.command('tests', 'npm test', 'Tests  12 passed (12)', { exitCode: 0 }),
      );
      await openAddress(page, pageAddress(daemon, id));
      await expect(main(page)).toContainText('Round every price.');
      if (width === 390) await record(page).locator('.sp-finding').click();
      /** Opens it in the middle of the window, and gives its place. */
      const open = async (line: Locator) => {
        await line.evaluate((one) => one.scrollIntoView({ block: 'center' }));
        await line.click();
        await expect(line.locator('xpath=..')).toHaveAttribute('open', '');
        return () => line.evaluate((one) => one.getBoundingClientRect().top);
      };
      const files = record(page).locator('#changed');

      const file = await open(files.locator('summary').filter({ hasText: 'part3.ts' }));
      const before = await file();
      // They stand under a title of their own, above those that the tests have seen.
      change(5, 6, 7);
      await expect(files).toContainText('part7.ts');
      expect(Math.abs((await file()) - before)).toBeLessThan(2);

      await page.getByRole('button', { name: NAMES.details, exact: true }).click();
      await page.getByRole('button', { name: NAMES.allSteps, exact: true }).click();
      const step = await open(
        page.locator('#way .sp-step > summary').filter({ hasText: 'npm test' }),
      );
      const there = await step();
      change(8, 9);
      await expect(page.locator('#way .sp-step').filter({ hasText: 'part9.ts' })).toBeAttached();
      expect(Math.abs((await step()) - there)).toBeLessThan(2);
    });
});

test('a opens everything in one go, also the steps that come only then, and closes everything', async ({
  page,
  daemon,
}) => {
  const id = 'claude-code:live-all';
  const work = (request: string) =>
    daemon.record(id, (agent) => [
      agent.turnStarted(request),
      ...agent.edit(`${request} edit`, '/repo/example/src/round.ts', 1, 1, ROUNDED),
      ...agent.command(`${request} test`, 'npm test', 'Tests  12 passed (12)', { exitCode: 0 }),
    ]);
  work('Round every price.');
  daemon.record(id, (agent) => agent.turnEnded('Every price is rounded.'));
  work('And the invoices.');
  await openAddress(page, pageAddress(daemon, id));
  await expect(main(page)).toContainText('And the invoices.');
  await choose(page, NAMES.allSteps);
  const steps = page.locator('#way .sp-step');
  // All steps themselves are left to the menu and to Esc.
  const folds = page.locator('#way .sp-way details');
  const closed = folds.and(page.locator(':not([open])'));
  const count = (await answerOf(daemon, id)).way.steps;
  expect(count).toBeGreaterThan(1);
  await page.keyboard.press('a');
  await expect(steps).toHaveCount(count);
  await expect(closed).toHaveCount(0);
  await page.keyboard.press('a');
  await expect(folds.and(page.locator('[open]'))).toHaveCount(0);
  await expect(page.locator('#way .sp-way')).toHaveAttribute('open');

  // One that the person closes stays closed, whatever comes.
  await page.keyboard.press('a');
  await expect(closed).toHaveCount(0);
  await steps.first().locator('summary').click();
  daemon.record(id, (agent) =>
    agent.command('late', 'npm run lint', '0 problems', { exitCode: 0 }),
  );
  await expect(steps).toHaveCount(count + 1);
  await expect(page.locator('#way .sp-step:not([open])')).toHaveCount(2);
});

test('the four things that count are told aloud, and nothing of what the agent does', async ({
  page,
  daemon,
}) => {
  const id = 'claude-code:live-aloud';
  daemon.record(id, (agent) => [
    agent.turnStarted('Round every price to whole cents.'),
    agent.message('I look at the rounding first.'),
  ]);
  await openAddress(page, pageAddress(daemon, id));
  await expect(main(page)).toContainText('I look at the rounding first.');
  const title = await page.getByRole('main').getByRole('heading', { level: 1 }).textContent();
  await expect(page.getByRole('main', { name: title ?? '', exact: true })).toBeVisible();
  const line = page.locator('.sp > [role="status"]');
  await expect(line).toBeAttached();
  await expect(line).toBeEmpty();
  /** All that the line ever said, one after the other. */
  await line.evaluate((one) => {
    const said: string[] = [];
    Object.assign(window, { said });
    new MutationObserver(() => said.push(one.textContent ?? '')).observe(one, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
  daemon.record(id, (agent) => [
    ...agent.command('tests', 'npm test', 'Tests  12 passed (12)', { exitCode: 0 }),
    agent.message('The tests pass.'),
  ]);
  await expect(main(page)).toContainText('The tests pass.');
  daemon.record(id, (agent) => agent.turnEnded('Every price is rounded to whole cents now.'));
  await expect(main(page)).toContainText('Every price is rounded to whole cents now.');
  const answered = say.answered((await answerOf(daemon, id)).turns.at(-1) as PageTurn) ?? '';
  await expect(line).toHaveText(answered);
  daemon.record(id, (agent) => agent.turnStarted('And now the invoices.'));
  await expect(main(page)).toContainText('And now the invoices.');
  const asked = say.asksNow((await answerOf(daemon, id)).turns.at(-1)?.at ?? '');
  await expect(line).toHaveText(asked);
  const said = await page.evaluate(() => (window as unknown as { said: string[] }).said);
  expect(said.filter(Boolean)).toEqual([answered, asked]);
});

test.describe('a new request is told where the person is', () => {
  test.skip(({ viewport }) => viewport?.width !== 1440, 'each test sets its own width');

  for (const width of [1440, 1000, 390])
    test(`at ${width}, over the page and without moving it`, async ({ page, daemon }) => {
      await page.setViewportSize({ width, height: 800 });
      // A file opens with motion, which would still move the words when their place is measured.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const down of [0, 500]) {
        const id = `claude-code:live-fresh-${width}-${down}`;
        daemon.record(id, (agent) => [
          agent.turnStarted('Round every price and say what was done.'),
          ...agent.edit('round', '/repo/example/src/round.ts', 1, 1, ROUNDED),
          agent.turnEnded(['The rule stands in `src/round.ts`.', ...PASSAGES].join('\n\n')),
        ]);
        await openAddress(page, pageAddress(daemon, id));
        // With something open the page stays, also at its top.
        await press(main(page), 'src/round.ts').click();
        await expect(linesOf(page)).toHaveCount(1);
        await main(page).evaluate((pane, y) => pane.scrollTo({ top: y }), down);
        const place = () =>
          main(page)
            .getByText('Passage 9 says what was done.')
            .evaluate((passage) => passage.getBoundingClientRect().top);
        const before = await place();
        daemon.record(id, (agent) => agent.turnStarted('And now the invoices.'));
        await expect(main(page).locator('.sp-fresh')).toBeInViewport({ ratio: 1 });
        expect(Math.abs((await place()) - before)).toBeLessThan(1);
      }
    });
});

test('a second window hears what the first one archives, takes back and deletes', async ({
  page,
  daemon,
}) => {
  const id = 'claude-code:live-windows';
  const answer = 'Every price is rounded to whole cents now.';
  daemon.record(id, (agent) => [
    agent.turnStarted('Round every price to whole cents.'),
    agent.turnEnded(answer),
  ]);
  const second = await page.context().newPage();
  for (const window of [page, second]) {
    await openAddress(window, pageAddress(daemon, id));
    await expect(main(window)).toContainText(answer);
  }
  await choose(page, NAMES.archive);
  await expect(page.locator('.sp-notice')).not.toBeEmpty();
  await press(second, NAMES.details).click();
  await expect(press(second, NAMES.restore)).toBeVisible();
  await press(second, NAMES.restore).click();
  await press(second, NAMES.details).click();
  await expect(press(second, NAMES.archive)).toBeVisible();

  await openAddress(page, pageAddress(daemon, id));
  await expect(main(page)).toContainText(answer);
  await press(page, NAMES.details).click();
  await expect(press(page, NAMES.archive)).toBeVisible();
  await press(page, NAMES.delete).click();
  await press(page.getByRole('alertdialog'), 'Delete Session').click();
  await expect(main(second)).toContainText(say.deleted());
});

test('a paired device reads the page while it grows, and nothing that it asks is refused', async ({
  browser,
  daemon,
}) => {
  const id = 'claude-code:live-paired';
  daemon.record(id, (agent) => [
    agent.turnStarted('Round every price to whole cents.'),
    ...agent.edit('round', '/repo/example/src/round.ts', 1, 1, ROUNDED),
    agent.message('The rule stands in `src/round.ts`.'),
  ]);
  const device = await pairDevice(daemon, 'page');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    const refused: string[] = [];
    page.on('response', (response) => {
      const { pathname } = new URL(response.url());
      if (response.status() >= 400)
        refused.push(`${response.status()} ${response.request().method()} ${pathname}`);
    });
    const address = pageAddress({ ...daemon, ...device }, id).replace('token=', 'companion=');
    await openAddress(page, address);
    await press(main(page), 'src/round.ts').click();
    await expect(linesOf(page)).toHaveCount(1);
    daemon.record(id, (agent) => agent.turnEnded('Every price is rounded to whole cents now.'));
    await expect(main(page)).toContainText('Every price is rounded to whole cents now.');

    await press(page, NAMES.details).click();
    for (const name of [NAMES.archive, NAMES.delete, NAMES.askAnother, NAMES.copyQuestion])
      await expect(press(page, name)).toHaveCount(0);
    await press(page.getByRole('dialog', { name: NAMES.details }), NAMES.rawRecord).click();
    const source = page.getByRole('dialog', { name: NAMES.rawRecord });
    await expect(source).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(source).toHaveCount(0);
    await page.keyboard.press('a');
    expect(refused).toEqual([]);
  } finally {
    await context.close();
  }
});
