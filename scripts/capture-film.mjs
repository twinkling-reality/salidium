/*
 * Films the product for the frame on the front page of the site: the same walk as the tour of the
 * README, with a pointer that presses and a camera that goes closer.
 *
 *   node scripts/capture-film.mjs FOLDER
 *
 * It needs a folder, and `capture-all.mjs` does not run it: the front page keeps the film it has
 * until somebody puts another one there.
 *
 * Every frame is a picture of the running product. A second page lays the pointer over it and cuts
 * out what the camera sees. `img2webp`, of the tools of WebP, puts the frames together. It is not a
 * part of this repository. `SALIDIUM_IMG2WEBP` names another one than that of the system.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { closeHints, main, steady, THEMES, withDemo } from './capture-context.mjs';
import { SCENES, START } from './capture-scenes.mjs';

if (!process.argv[2]) throw new Error('name the folder in which the film should be');
const OUT = resolve(process.argv[2]);

/** The frame on the front page, and how long the film in it goes. */
const WINDOW = { width: 1440, height: 920 };
const LENGTH = 10_687;
/** What moves gets a new frame so often, in milliseconds. */
const TICK = 50;
/**
 * How well the frames are kept, up to 100. The text looks as sharp as with 82, and each frame is a
 * fifth smaller. With the slowest way to pack them, 6 instead of 4, one film took ten minutes.
 */
const KEPT = ['-lossy', '-q', '60', '-m', '4'];
/** The camera goes this close at most. The pictures have two dots for one, so they stay sharp. */
const CLOSEST = 1.5;

const img2webp = process.env.SALIDIUM_IMG2WEBP ?? 'img2webp';
if (spawnSync(img2webp, ['-version']).error)
  throw new Error('no img2webp. Install the tools of WebP, or set SALIDIUM_IMG2WEBP to its path.');

/** Begins and ends slowly. */
const soft = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
const between = (from, to, t) => from + (to - from) * t;
const WHOLE = { x: 0, y: 0, zoom: 1 };

/** Draws one frame. It runs in the page that puts them together. */
async function draw({ picture, camera, pointer, isPressed, isDark }) {
  const image = new Image();
  image.src = picture;
  await image.decode();
  const canvas = document.querySelector('canvas');
  const at = canvas.getContext('2d');
  const { width, height } = canvas;
  const { x, y, zoom } = camera;
  const dots = image.width / width;
  at.imageSmoothingQuality = 'high';
  const seen = [x * dots, y * dots, (width / zoom) * dots, (height / zoom) * dots];
  at.drawImage(image, ...seen, 0, 0, width, height);
  // The arrow of the system, a little larger than there, because the film stands small on the page.
  const size = isPressed ? 1.5 : 1.7;
  at.save();
  at.translate((pointer.x - x) * zoom, (pointer.y - y) * zoom);
  at.scale(size, size);
  const arrow = new Path2D('M0 0V16.5L3.9 12.8L6.4 18.6L9 17.5L6.5 11.8H11.9Z');
  at.shadowColor = 'rgb(0 0 0 / 0.35)';
  at.shadowBlur = 4;
  at.shadowOffsetY = 1.5;
  at.lineWidth = 2.4;
  at.lineJoin = 'round';
  at.strokeStyle = isDark ? '#f4f4f2' : '#ffffff';
  at.stroke(arrow);
  at.shadowColor = 'transparent';
  at.fillStyle = '#111111';
  at.fill(arrow);
  at.restore();
  return canvas.toDataURL('image/png');
}

class Film {
  frames = [];
  #camera = WHOLE;
  #pointer = { x: 930, y: 640 };
  #picture;

  constructor(page, table, theme) {
    this.page = page;
    this.table = table;
    this.isDark = theme === 'dark';
  }

  /** Takes a new picture of the page. */
  async takes() {
    this.#picture = `data:image/png;base64,${(await steady(this.page)).toString('base64')}`;
  }

  /** Puts what the camera sees now into the film, for so many milliseconds. */
  async holds(ms, isPressed = false) {
    const frame = {
      picture: this.#picture,
      camera: this.#camera,
      pointer: this.#pointer,
      isPressed,
      isDark: this.isDark,
    };
    const drawn = await this.table.evaluate(draw, frame);
    this.frames.push({ ms, png: Buffer.from(drawn.split(',')[1], 'base64') });
  }

  async #moves(ms, change) {
    const steps = Math.round(ms / TICK);
    for (let step = 1; step <= steps; step += 1) {
      await change(soft(step / steps));
      await this.holds(TICK);
    }
  }

  /**
   * The camera goes to a part of the page, or the pointer to what it presses next. Where the camera
   * does not see that, it goes back to the whole page.
   */
  async goes(ms, { to, pointAt } = {}) {
    const [camera, pointer] = [this.#camera, this.#pointer];
    const aim = pointAt ? await this.#middleOf(pointAt) : pointer;
    const box = await to?.boundingBox();
    const stays = pointAt && this.#sees(aim) ? camera : WHOLE;
    const next = box ? this.#closeTo(box) : stays;
    await this.#moves(ms, (t) => {
      this.#camera = {
        x: between(camera.x, next.x, t),
        y: between(camera.y, next.y, t),
        zoom: between(camera.zoom, next.zoom, t),
      };
      this.#pointer = { x: between(pointer.x, aim.x, t), y: between(pointer.y, aim.y, t) };
    });
  }

  #closeTo({ x, y, width, height }) {
    const { width: w, height: h } = WINDOW;
    const zoom = Math.max(1, Math.min(CLOSEST, w / (width + 80), h / (Math.min(height, h) + 60)));
    const inside = (middle, seen, all) => Math.min(all - seen, Math.max(0, middle - seen / 2));
    return {
      x: inside(x + width / 2, w / zoom, w),
      y: inside(y + Math.min(height, h) / 2, h / zoom, h),
      zoom,
    };
  }

  /** Whether a point of the page is in the picture, and not at its very edge. */
  #sees({ x, y }) {
    const { zoom, ...from } = this.#camera;
    const [right, down] = [(x - from.x) * zoom, (y - from.y) * zoom];
    const edge = 40;
    return (
      right > edge && right < WINDOW.width - edge && down > edge && down < WINDOW.height - edge
    );
  }

  async #middleOf(target) {
    const { x, y, width, height } = await target.boundingBox();
    return { x: x + Math.min(width / 2, 60), y: y + height / 2 };
  }

  /** Presses what the pointer is on, and goes with the page to where the press leads. */
  async presses(target, there) {
    const { x, y } = this.#pointer;
    await this.page.mouse.move(x, y);
    await this.takes();
    await this.holds(TICK);
    await this.holds(2 * TICK, true);
    const box = main(this.page);
    const from = await box.evaluate((one) => one.scrollTop);
    const before = this.page.url();
    await target.click();
    await there(this.page).first().waitFor();
    await steady(this.page);
    const to = await box.evaluate((one) => one.scrollTop);
    // Another session opens at its top.
    if (this.page.url() !== before || Math.abs(to - from) < 40) return this.takes();
    // The same page jumps to a part of it. The film shows the way.
    await this.#moves(350, async (t) => {
      await box.evaluate(
        (one, top) => {
          one.scrollTop = top;
        },
        between(from, to, t),
      );
      await this.takes();
    });
  }
}

/** The whole film of one theme. */
async function shoot(film) {
  const { page } = film;
  const [first, ...others] = SCENES;
  await first.there(page).first().waitFor();
  await closeHints(page);
  await film.takes();
  const still = await page.screenshot({ scale: 'css' });
  await film.holds(950);
  await film.goes(500, { to: first.look(page) });
  await film.holds(950);
  for (const { press, there, look } of others) {
    const target = press(page);
    await target.scrollIntoViewIfNeeded();
    await film.goes(500, { pointAt: target });
    await film.presses(target, there);
    await film.goes(400, { to: look(page) });
    await film.holds(1000);
  }
  const back = START.press(page);
  await film.goes(500, { pointAt: back });
  await film.presses(back, START.there);
  const shown = film.frames.reduce((sum, { ms }) => sum + ms, 0);
  const left = LENGTH - shown;
  if (left < TICK) throw new Error(`the film is ${TICK - left} ms too long`);
  await film.holds(left);
  return still;
}

await mkdir(OUT, { recursive: true });
const work = await mkdtemp(join(tmpdir(), 'salidium-film-'));
try {
  await withDemo(async (demo, open) => {
    for (const theme of THEMES) {
      const page = await open(demo.page(), { theme, viewport: WINDOW });
      const table = await page.context().newPage();
      await table.setContent(`<canvas width="${WINDOW.width}" height="${WINDOW.height}"></canvas>`);
      await page.bringToFront();
      const film = new Film(page, table, theme);
      await writeFile(join(OUT, `tour-${theme}-static.png`), await shoot(film));
      const frames = [];
      for (const [at, { ms, png }] of film.frames.entries()) {
        const file = join(work, `${theme}-${String(at).padStart(3, '0')}.png`);
        await writeFile(file, png);
        frames.push('-d', String(ms), ...KEPT, file);
      }
      const file = join(OUT, `tour-${theme}.webp`);
      const { status, stderr } = spawnSync(img2webp, ['-loop', '0', ...frames, '-o', file]);
      if (status !== 0) throw new Error(`img2webp failed:\n${stderr}`);
      const { size } = await stat(file);
      console.log(`wrote ${file}  ${film.frames.length} frames  ${Math.round(size / 1024)} KB`);
      await page.context().close();
    }
  });
} finally {
  await rm(work, { recursive: true, force: true });
}
