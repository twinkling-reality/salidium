/*
 * What the scripts that take pictures have in common: a window in which the same page always looks
 * the same, and the names by which they find things on it.
 *
 * A picture is only worth something as proof when a change of it means a change of the product. So
 * nothing in it may come from the moment or from the machine: the demo and the browser read the same
 * fixed time (`demo-daemon.mjs`), the zone and the language are set here, and `steady` takes no
 * picture of a page that still moves.
 *
 * The scripts find a thing by what a person reads or what a screen reader says, never by a class.
 * The names come from the product, so that a new word on the page needs no change here.
 */
import { chromium } from '@playwright/test';
import { LABELS } from '../packages/core/dist/facts/index.js';
import { CAPTURE_INSTANT, startDemo } from './demo-daemon.mjs';

export { LABELS };
export const THEMES = ['light', 'dark'];

const LONGEST_WAIT = 20_000;

/**
 * Gives `take` the demo and `open`, and ends both whatever happens.
 *
 * `open(address, { theme, ...options })` opens a page in a window of its own. It is there once its
 * title is. The options are those of a browser context.
 */
export async function withDemo(take) {
  const demo = await startDemo({ at: CAPTURE_INSTANT });
  const browser = await chromium.launch();
  try {
    await take(demo, async (address, { theme, ...options }) => {
      const context = await browser.newContext({
        deviceScaleFactor: 2,
        timezoneId: 'UTC',
        locale: 'en-US',
        colorScheme: theme,
        reducedMotion: 'reduce',
        ...options,
      });
      context.setDefaultTimeout(LONGEST_WAIT);
      // Only what the page reads as now stands still. Its timers go on, as in use.
      await context.clock.setFixedTime(demo.now);
      await leaveOutTheMachine(context);
      const page = await context.newPage();
      // The page keeps a connection open for as long as it lives, so the network is never idle.
      await page.goto(address, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { level: 1 }).waitFor({ state: 'attached' });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      return page;
    });
  } finally {
    await browser.close();
    await demo.stop();
  }
}

/** The daemon looks for other tools on the machine itself, and would name those of this one. */
const leaveOutTheMachine = (context) =>
  context.route('**/api/operations', async (route) => {
    try {
      const response = await route.fetch();
      const { triad: _machine, ...overview } = await response.json();
      await route.fulfill({ response, json: overview });
    } catch {
      // The picture was taken and its window closed while the daemon was still answering.
      await route.abort().catch(() => {});
    }
  });

/** Takes a picture once two in a row are the same. A page that never rests is an error. */
export async function steady(page, clip) {
  let previous;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const picture = await page.screenshot(clip ? { clip } : {});
    if (previous?.equals(picture)) return picture;
    previous = picture;
    await page.waitForTimeout(120);
  }
  throw new Error('the page never came to rest: no two pictures in a row were the same');
}

// ---- Things on the page

export const main = (page) => page.getByRole('main');
/** A tab button inside the session workspace. */
export const tab = (page, name) => main(page).getByRole('tab', { name: new RegExp(`^${name}`) });
/** What Salidium recorded, on the Checks tab. */
export const facts = (page) => page.getByRole('complementary', { name: LABELS.recorded });
export const list = (page) => page.getByRole('navigation', { name: LABELS.sessions });
/** A part of the page, by its title. */
export const part = (page, title) =>
  main(page)
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) });
/** A line that opens, by words in it. */
export const fold = (within, words) => within.locator('summary').filter({ hasText: words }).first();
export const press = (page, name) =>
  page.getByRole('button', { name, exact: true }).first().click();

/** Closes the hints of a first visit, so that a picture shows the page as it is from then on. */
export async function closeHints(page) {
  const hints = page.getByRole('button', { name: LABELS.close, exact: true });
  // Not with the pointer, which would bring a hint further down into view first.
  for (let left = await hints.count(); left > 0; left -= 1)
    await hints.first().dispatchEvent('click');
}

/** Opens an entry behind More. */
export async function pressMore(page, name) {
  await press(page, LABELS.more);
  await page.getByRole('menuitem', { name }).click();
}
