/*
 * Takes the tour of the README: a few pictures of the running product, one after the other, as a GIF
 * for light and one for dark.
 *
 *   node scripts/capture-tour.mjs [folder]
 *
 * With a folder, the tours go there and the site keeps the ones it has.
 *
 * `tour-light.gif` and `tour-dark.gif` beside them are older and stay: on npm, the READMEs of 0.2.1 to
 * 0.9.0 load them from `main`.
 *
 * The GIF is put together by ffmpeg, which is not a part of this repository. The one that Playwright
 * brings along has no GIF in it. `SALIDIUM_FFMPEG` names another one than that of the system.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { steady, THEMES, withDemo } from './capture-context.mjs';
import { SCENES } from './capture-scenes.mjs';

const OUT = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL('../apps/site/public/', import.meta.url));

/** Wide enough for the list, the answer and the recorded facts beside each other. */
const WINDOW = { width: 1280, height: 860 };
/** So many seconds each picture stands. */
const HOLD = 2.4;
/** The README opens with it, so it may not get much heavier than this. */
const HEAVY = 1_500_000;

const ffmpeg = process.env.SALIDIUM_FFMPEG ?? 'ffmpeg';
const muxers = spawnSync(ffmpeg, ['-hide_banner', '-muxers'], { encoding: 'utf8' });
if (!/^\s*\S*E\s+gif\s/m.test(muxers.stdout ?? ''))
  throw new Error('no ffmpeg that writes GIF. Install one, or set SALIDIUM_FFMPEG to its path.');

function run(...args) {
  const { status, stderr } = spawnSync(ffmpeg, ['-y', ...args], { encoding: 'utf8' });
  if (status !== 0) throw new Error(`ffmpeg failed:\n${stderr}`);
}

/** Walks through the scenes once and leaves a picture of each. */
async function shoot(page, folder) {
  const files = [];
  for (const { name, press, there } of SCENES) {
    await press?.(page).click();
    await there(page).first().waitFor();
    // The pointer is not in the picture, and nothing it lies on may look pressed.
    await page.mouse.move(0, 0);
    // Two dots for one would weigh four times as much, for the same size in the README.
    const file = join(folder, `${files.length}-${name}.png`);
    await writeFile(file, await steady(page));
    files.push(file);
  }
  return files;
}

async function assemble(pictures, folder, file) {
  const order = join(folder, 'order.txt');
  // ffmpeg takes the time of a picture from the line behind it, so the last one is named twice.
  const lines = pictures.map((picture) => `file '${picture}'\nduration ${HOLD}`);
  await writeFile(order, `${lines.join('\n')}\nfile '${pictures.at(-1)}'\n`);
  const input = ['-f', 'concat', '-safe', '0', '-i', order];
  // One set of 256 colours for all pictures, chosen by what differs between them. Without dots
  // between two colours, because the page has flat grounds and they would show as noise.
  const colours = join(folder, 'colours.png');
  run(...input, '-vf', 'palettegen=stats_mode=diff', colours);
  const paint = 'paletteuse=dither=none:diff_mode=rectangle';
  run(...input, '-i', colours, '-lavfi', paint, '-fps_mode', 'vfr', '-loop', '0', file);
}

await mkdir(OUT, { recursive: true });
const work = await mkdtemp(join(tmpdir(), 'salidium-tour-'));
try {
  await withDemo(async (demo, open) => {
    for (const theme of THEMES) {
      const page = await open(demo.page(), { theme, viewport: WINDOW, deviceScaleFactor: 1 });
      const folder = join(work, theme);
      await mkdir(folder);
      const pictures = await shoot(page, folder);
      // Not `tour`: so the film on the first screen of the site is called, and no script changes it.
      const file = join(OUT, `walkthrough-${theme}.gif`);
      await assemble(pictures, folder, file);
      const { size } = await stat(file);
      console.log(`wrote ${file}  ${pictures.length} pictures  ${Math.round(size / 1024)} KB`);
      if (size > HEAVY) console.log('That is heavy for a README. Fewer scenes would help.');
      await page.context().close();
    }
  });
} finally {
  await rm(work, { recursive: true, force: true });
}
