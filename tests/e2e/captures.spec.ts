import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, type Page, test } from '@playwright/test';

const run = promisify(execFile);
const script = (name: string) =>
  fileURLToPath(new URL(`../../scripts/capture-${name}.mjs`, import.meta.url));

/* The scripts open the page by its words and buttons, so they stop working when those change. Into
 * a folder of the test: the pictures of the site are not touched. */
for (const [name, pictures] of [
  ['demo', ['card', 'report-dark', 'report-light']],
  [
    'docs',
    [
      'activity',
      'explanation',
      'failed',
      'files',
      'gate',
      'models-usage',
      'record',
      'session',
      'sessions',
    ],
  ],
] as const)
  test(`the ${name} pictures can still be taken from the page`, async ({
    browserName,
  }, testInfo) => {
    test.skip(browserName !== 'chromium' || testInfo.project.name !== 'chromium-desktop');
    test.setTimeout(120_000);
    const folder = testInfo.outputPath(name);
    await run(process.execPath, [script(name), folder]);
    const files = (await readdir(folder)).join(' ');
    for (const picture of pictures) expect(files).toContain(picture);
  });

type Scene = {
  name: string;
  press?: (page: Page) => ReturnType<Page['locator']>;
  there: (page: Page) => ReturnType<Page['locator']>;
};
type Open = (address: string, options: object) => Promise<Page>;

/* The tour of the README and the film of the front page go through the page by its buttons. What
 * puts their pictures together is no part of this repository, so only the way is tried here. */
test('the tour and the film still find their way through the page', async ({
  browserName,
}, testInfo) => {
  test.skip(browserName !== 'chromium' || testInfo.project.name !== 'chromium-desktop');
  test.setTimeout(120_000);
  const from = (name: string) =>
    import(new URL(`../../scripts/capture-${name}.mjs`, import.meta.url).href);
  const { closeHints, withDemo } = await from('context');
  const { SCENES, START } = (await from('scenes')) as { SCENES: Scene[]; START: Scene };
  await withDemo(async (demo: { page: () => string }, open: Open) => {
    const viewport = { width: 1280, height: 860 };
    const page = await open(demo.page(), { theme: 'light', viewport });
    for (const { press, there } of [...SCENES, START]) {
      await press?.(page).click();
      await there(page).first().waitFor();
      if (!press) await closeHints(page);
    }
  });
});
