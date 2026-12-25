import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';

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
