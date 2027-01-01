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
import { facts, main, steady, THEMES, withDemo } from './capture-context.mjs';

const OUT = process.argv[2]
  ? `${resolve(process.argv[2])}/`
  : fileURLToPath(new URL('../apps/site/public/', import.meta.url));

/** Wide enough for the list, the words and the record beside each other. */
const WIDE = 1400;

async function keep(name, picture) {
  await writeFile(`${OUT}${name}.png`, picture);
  console.log(`wrote ${OUT}${name}.png`);
}

await mkdir(OUT, { recursive: true });
await withDemo(async (demo, open) => {
  for (const theme of THEMES) {
    const page = await open(demo.page(), { theme, viewport: { width: WIDE, height: 1000 } });
    await facts(page).getByText('118 tests passed').first().waitFor();
    await keep(`report-${theme}`, await steady(page));
    await page.context().close();
  }

  // 1200 by 630 is the size in which other sites show a link. The list has no room there.
  const page = await open(demo.page(), { theme: 'light', viewport: { width: 1200, height: 630 } });
  await facts(page).getByText('118 tests passed').first().waitFor();
  await main(page).press('l');
  await keep('card', await steady(page));
});
