/*
 * Takes the pictures of the README, and the card that a link to the site shows, from the running
 * product.
 *
 *   node scripts/capture-demo.mjs [folder]
 *
 * With a folder, the pictures go there and the site keeps the ones it has.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeHints,
  facts,
  LABELS,
  main,
  part,
  steady,
  THEMES,
  withDemo,
} from './capture-context.mjs';

const OUT = process.argv[2]
  ? `${resolve(process.argv[2])}/`
  : fileURLToPath(new URL('../apps/site/public/', import.meta.url));

/** Wide enough for the list, the answer and the recorded facts beside each other. */
const WIDE = 1400;

async function keep(name, picture) {
  await writeFile(`${OUT}${name}.png`, picture);
  console.log(`wrote ${OUT}${name}.png`);
}

await mkdir(OUT, { recursive: true });
await withDemo(async (demo, open) => {
  for (const theme of THEMES) {
    const page = await open(demo.page(), { theme, viewport: { width: WIDE, height: 1000 } });
    await facts(page).getByText('118 passed').waitFor();
    await closeHints(page);
    // The page of a session scrolls inside the window. So the window gets as high as it takes to
    // show it down to the changed files.
    const files = part(page, LABELS.files);
    await files.waitFor();
    const height = await files.evaluate((one) => Math.ceil(one.getBoundingClientRect().bottom));
    await page.setViewportSize({ width: WIDE, height: height + 28 });
    await keep(`report-${theme}`, await steady(page));
    await page.context().close();
  }

  // 1200 by 630 is the size in which other sites show a link. The list has no room there.
  const page = await open(demo.page(), { theme: 'light', viewport: { width: 1200, height: 630 } });
  await facts(page).getByText('118 passed').waitFor();
  await closeHints(page);
  await main(page).press('l');
  await keep('card', await steady(page));
});
