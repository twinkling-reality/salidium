/*
 * Takes the pictures of the documentation from the running product.
 *
 *   node scripts/capture-docs.mjs [folder]
 *
 * With a folder, the pictures and their index go there and the site keeps the ones it has.
 *
 * Each picture waits for words on the page, so that a page that stopped working fails here instead
 * of leaving an old picture in its place. The others are still taken, so that one run names all that
 * failed. The index and the old pictures then stay.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  drawing,
  facts,
  fold,
  main,
  NAMES,
  openSteps,
  press,
  steady,
  steps,
  THEMES,
  withDemo,
} from './capture-context.mjs';

const FOLDER = process.argv[2];
const OUT = FOLDER
  ? `${resolve(FOLDER)}/`
  : fileURLToPath(new URL('../apps/site/public/docs/', import.meta.url));
const INDEX = FOLDER
  ? `${OUT}shots.json`
  : fileURLToPath(new URL('../apps/site/app/docs/shots.json', import.meta.url));

/** The narrowest window in which the recorded facts stand beside the answer. */
const NARROW = { width: 900, height: 1300 };
/** The narrowest one in which a text gets its full width. */
const FULL = { width: 1200, height: 1300 };

/** The setup as it comes the first time. The demo finds no agent, so that it starts none. */
async function firstStart(page) {
  await page.route('**/api/setup', (route) => route.fulfill({ json: { pending: true } }));
  await page.route('**/api/setup/choices', (route) =>
    route.fulfill({
      json: {
        agents: [
          { id: 'claude-code', found: true, settingsPath: '/Users/you/.claude/settings.json' },
          { id: 'codex', found: true, settingsPath: '/Users/you/.codex/hooks.json' },
        ],
        login: { state: 'off', lacks: null },
      },
    }),
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
}

/**
 * `from`: the address. `take`: makes the page ready and says what the picture is of, how much of
 * the page there is around it, and `before` what it ends when that is not all of it.
 */
const PICTURES = [
  {
    name: 'gate',
    from: (demo) => demo.withoutKey,
    take: async (page) => ({ of: page.getByRole('heading', { level: 1 }).locator('..'), pad: 40 }),
  },
  {
    name: 'setup',
    from: (demo) => demo.list,
    window: { width: 900, height: 620 },
    take: async (page) => {
      await firstStart(page);
      await page.getByText('Press Any Key').waitFor();
      for (const name of ['Look', 'Agents']) {
        await steady(page);
        await page.keyboard.press('Enter');
        await page.getByRole('radiogroup', { name, exact: true }).waitFor();
      }
      return { of: page.getByRole('dialog', { name: NAMES.setup }) };
    },
  },
  {
    name: 'sessions',
    from: (demo) => demo.list,
    window: NARROW,
    take: async (page) => {
      await main(page).getByText('Fix double charges on checkout retry').waitFor();
      return { of: main(page), toItsEnd: true };
    },
  },
  {
    name: 'session',
    from: (demo) => demo.page(),
    window: NARROW,
    take: async (page) => {
      await facts(page).getByText('118 tests passed').first().waitFor();
      const next = main(page).getByRole('heading', { name: 'How I checked it', exact: true });
      return { of: page.locator('body'), before: next };
    },
  },
  {
    name: 'failed',
    from: (demo) => demo.page('images'),
    window: NARROW,
    take: async (page) => {
      await fold(facts(page), '3 tests failed').click();
      await facts(page).getByText('signs a private address').first().waitFor();
      return { of: facts(page), toItsEnd: true };
    },
  },
  {
    name: 'files',
    from: (demo) => demo.page(),
    window: FULL,
    take: async (page) => {
      await fold(facts(page), 'stripe.ts').click();
      await facts(page).getByText('created.set(key, charge)').first().waitFor();
      return { of: facts(page), toItsEnd: true };
    },
  },
  {
    name: 'activity',
    from: (demo) => demo.page(),
    window: FULL,
    take: async (page) => {
      await openSteps(page);
      await steps(page).getByText('Run all tests').first().waitFor();
      return { of: steps(page), pad: 8 };
    },
  },
  {
    name: 'explanation',
    from: (demo) => demo.page(),
    window: FULL,
    take: async (page) => {
      await drawing(page).getByText('Two charges for one order').waitFor();
      return { of: drawing(page), pad: 12 };
    },
  },
  {
    name: 'models-usage',
    from: (demo) => demo.page(),
    take: async (page) => {
      await press(page, NAMES.settings);
      const settings = page.getByRole('dialog', { name: NAMES.settings, exact: true });
      await settings.getByRole('button', { name: 'When Done', exact: true }).click();
      await settings.getByRole('combobox', { name: 'Model' }).waitFor();
      return { of: settings, toItsEnd: true };
    },
  },
  {
    name: 'record',
    from: (demo) => demo.page(),
    take: async (page) => {
      await openSteps(page);
      await fold(steps(page), 'Run all tests').click();
      await steps(page).getByRole('button', { name: NAMES.rawRecord, exact: true }).first().click();
      const record = page.getByRole('dialog', { name: new RegExp(NAMES.rawRecord) });
      await record.getByText('How We Know').waitFor();
      return { of: record, toItsEnd: true };
    },
  },
];

/** Where the last words in an element end. A panel goes to the end of the window, its text does not. */
const endOf = (element) =>
  element.evaluate((box) => {
    const ends = Array.from(box.querySelectorAll('*'))
      .filter((one) => one.childElementCount === 0 && one.checkVisibility())
      .map((one) => {
        const { width, height, bottom } = one.getBoundingClientRect();
        if (!width || !height) return 0;
        let end = bottom;
        // Long code goes on behind the edge of its own box.
        for (let at = one.parentElement; at && at !== box; at = at.parentElement)
          if (getComputedStyle(at).overflowY !== 'visible')
            end = Math.min(end, at.getBoundingClientRect().bottom);
        return end;
      });
    return Math.max(...ends);
  });

/** The place of the picture on the screen. The part is scrolled into sight first. */
async function placeOf(page, { of, pad = 0, before, toItsEnd }) {
  await of.evaluate((one, above) => {
    one.style.scrollMarginTop = `${above}px`;
    one.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, pad + 60);
  await steady(page);
  const box = await of.boundingBox();
  if (!box) throw new Error('it is not on the page');
  const { width, height } = page.viewportSize();
  const [left, top] = [Math.max(0, box.x - pad), Math.max(0, box.y - pad)];
  const next = await before?.boundingBox();
  const end = toItsEnd ? (await endOf(of)) + 12 : box.y + box.height + pad;
  return {
    x: Math.round(left),
    // Without the line that ends what stands above it.
    y: Math.ceil(top) + (pad ? 0 : 1),
    width: Math.round(Math.min(width, box.x + box.width + pad) - left),
    height: Math.floor(Math.min(height, end, next ? next.y - 12 : end) - top) - (pad ? 0 : 1),
  };
}

/**
 * The name of a file holds a hash of its bytes. A picture that changed its size and kept its name
 * came out of the cache of a browser with the old size and was stretched.
 */
async function keep(index, { name }, theme, picture) {
  const digest = createHash('sha256').update(picture).digest('hex').slice(0, 8);
  const file = `${name}-${theme}-${digest}.png`;
  await writeFile(`${OUT}${file}`, picture);
  // Two dots of the picture are one of the page.
  const [width, height] = [picture.readUInt32BE(16) / 2, picture.readUInt32BE(20) / 2];
  index[name] ??= { width, height };
  index[name][theme] = file;
  console.log(`wrote ${file}  ${width}x${height}`);
}

const index = {};
const failures = [];
await mkdir(OUT, { recursive: true });
await withDemo(async (demo, open) => {
  for (const theme of THEMES)
    for (const picture of PICTURES) {
      const viewport = picture.window ?? { width: 1400, height: 1000 };
      let page;
      try {
        page = await open(picture.from(demo), { theme, viewport });
        const place = await placeOf(page, await picture.take(page));
        await keep(index, picture, theme, await steady(page, place));
      } catch (error) {
        failures.push(
          `${picture.name}, ${theme}: ${String(error.message ?? error).split('\n')[0]}`,
        );
        console.log(`FAILED ${failures.at(-1)}`);
      } finally {
        await page?.context().close();
      }
    }
});

if (failures.length) {
  console.error(`\n${failures.length} of the pictures failed:`);
  for (const one of failures) console.error(`  ${one}`);
  process.exit(1);
}
await writeFile(INDEX, `${JSON.stringify(index, null, 2)}\n`);
// Nothing on the site points to a picture that is not in the index.
const known = new Set(Object.values(index).flatMap(({ light, dark }) => [light, dark]));
for (const file of FOLDER ? [] : await readdir(OUT))
  if (file.endsWith('.png') && !known.has(file)) await rm(`${OUT}${file}`);
