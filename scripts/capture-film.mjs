/*
 * Films the product for the frame on the front page of the site: the same walk as the tour of the
 * README, with a pointer that presses and a camera that goes closer.
 *
 *   node scripts/capture-film.mjs FOLDER
 *
 * It needs a folder, and `capture-all.mjs` does not run it: the front page keeps the film it has
 * until somebody puts another one there.
 *
 * Every frame is a picture of the running product. A second page lays the pointer over it, cuts out
 * what the camera sees, and keeps of that only the part that changed. `cwebp` and `webpmux`, of the
 * tools of WebP, put the parts together. They are not a part of this repository. `SALIDIUM_WEBP`
 * names another folder with them than that of the system.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { main, steady, THEMES, withDemo } from './capture-context.mjs';
import { SCENES, START } from './capture-scenes.mjs';

if (!process.argv[2]) throw new Error('name the folder in which the film should be');
const OUT = resolve(process.argv[2]);

/** The frame on the front page, and how long the film in it goes. */
const WINDOW = { width: 1440, height: 920 };
const LENGTH = 10_687;
/** What moves gets a new frame so often, in milliseconds. */
const TICK = 50;
/**
 * How well a frame is kept, up to 100. While the camera moves every frame is a whole new picture,
 * is seen for a blink, and weighs the most.
 */
const STILL = 82;
const MOVING = 30;
/** The camera goes this close at most. The pictures have two dots for one, so they stay sharp. */
const CLOSEST = 1.5;

function webp(name, ...args) {
  const tool = process.env.SALIDIUM_WEBP ? join(process.env.SALIDIUM_WEBP, name) : name;
  const { error, status, stderr } = spawnSync(tool, args, { encoding: 'utf8' });
  if (error)
    throw new Error(`no ${name}. Install the tools of WebP, or set SALIDIUM_WEBP to their folder.`);
  if (status !== 0) throw new Error(`${name} failed:\n${stderr}`);
}
webp('cwebp', '-version');
webp('webpmux', '-version');

/** Begins and ends slowly. */
const soft = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
const between = (from, to, t) => from + (to - from) * t;
const WHOLE = { x: 0, y: 0, zoom: 1 };

/**
 * Draws one frame, and gives the part of it that is not as in the one before. Nothing if all is. It
 * runs in the page that puts them together.
 */
async function draw({ picture, camera, pointer, isPressed, isDark, isWhole }) {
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

  const { data } = at.getImageData(0, 0, width, height);
  const before = isWhole ? undefined : window.before;
  window.before = data;
  let [left, top, right, bottom] = before ? [width, height, 0, 0] : [0, 0, width, height];
  for (let dot = 0; before && dot < data.length; dot += 4) {
    if ([0, 1, 2].every((color) => data[dot + color] === before[dot + color])) continue;
    const [column, row] = [(dot / 4) % width, Math.floor(dot / 4 / width)];
    [left, right] = [Math.min(left, column), Math.max(right, column + 1)];
    [top, bottom] = [Math.min(top, row), Math.max(bottom, row + 1)];
  }
  if (right <= left) return undefined;
  // WebP puts a part only at an even place.
  [left, top] = [left - (left % 2), top - (top % 2)];
  const part = new OffscreenCanvas(right - left, bottom - top);
  part.getContext('2d').drawImage(canvas, -left, -top);
  const bytes = new Uint8Array(
    await (await part.convertToBlob({ type: 'image/png' })).arrayBuffer(),
  );
  const letters = Array.from(bytes, (byte) => String.fromCharCode(byte));
  return { left, top, png: btoa(letters.join('')) };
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
  async holds(ms, { isPressed = false, isMoving = false } = {}) {
    const frame = {
      picture: this.#picture,
      camera: this.#camera,
      pointer: this.#pointer,
      isPressed,
      isDark: this.isDark,
      // A frame of a moving camera is a poor one. Nothing of it may stay when the camera stands.
      isWhole: isMoving || this.frames.at(-1)?.isMoving,
    };
    const part = await this.table.evaluate(draw, frame);
    if (part) this.frames.push({ ms, isMoving, ...part });
    else this.frames.at(-1).ms += ms;
  }

  async #moves(ms, change) {
    const steps = Math.round(ms / TICK);
    for (let step = 1; step <= steps; step += 1) {
      const before = this.#camera;
      await change(soft(step / steps));
      await this.holds(TICK, { isMoving: step < steps && before.zoom !== this.#camera.zoom });
    }
  }

  /**
   * The camera goes to a part of the page, or the pointer to what it presses next. Where the camera
   * does not see that, it goes back to the whole page.
   */
  async goes(ms, { to, pointAt }) {
    const [camera, pointer] = [this.#camera, this.#pointer];
    const aim = pointAt ? await this.#middleOf(pointAt) : pointer;
    const stays = this.#sees(aim) ? camera : WHOLE;
    const next = to ? this.#closeTo(await this.#around(to)) : stays;
    await this.#moves(ms, (t) => {
      this.#camera = {
        x: between(camera.x, next.x, t),
        y: between(camera.y, next.y, t),
        zoom: between(camera.zoom, next.zoom, t),
      };
      this.#pointer = { x: between(pointer.x, aim.x, t), y: between(pointer.y, aim.y, t) };
    });
  }

  /** The box from the first of these to the last. */
  async #around(parts) {
    const boxes = await Promise.all(parts.map((one) => one.boundingBox()));
    const [x, y] = [Math.min(...boxes.map((b) => b.x)), Math.min(...boxes.map((b) => b.y))];
    return {
      x,
      y,
      width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
      height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
    };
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
    await this.holds(2 * TICK, { isPressed: true });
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
  await film.takes();
  const still = await page.screenshot({ scale: 'css' });
  await film.holds(2_400);
  for (const { press, there, look } of others) {
    const target = press(page);
    await target.scrollIntoViewIfNeeded();
    await film.goes(350, { pointAt: target });
    await film.presses(target, there);
    if (look) await film.goes(350, { to: look(page) });
    await film.holds(look ? 1_200 : 1_600);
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
      const parts = [];
      for (const [at, { ms, isMoving, left, top, png }] of film.frames.entries()) {
        const drawn = join(work, `${theme}-${at}.png`);
        const kept = join(work, `${theme}-${at}.webp`);
        await writeFile(drawn, Buffer.from(png, 'base64'));
        const quality = String(isMoving ? MOVING : STILL);
        webp('cwebp', '-quiet', '-q', quality, '-m', '6', '-sharp_yuv', drawn, '-o', kept);
        // It takes the place of what is there, and stays.
        parts.push('-frame', kept, `+${ms}+${left}+${top}+0-b`);
      }
      const file = join(OUT, `tour-${theme}.webp`);
      webp('webpmux', ...parts, '-loop', '0', '-o', file);
      const { size } = await stat(file);
      console.log(`wrote ${file}  ${film.frames.length} frames  ${Math.round(size / 1024)} KB`);
      await page.context().close();
    }
  });
} finally {
  await rm(work, { recursive: true, force: true });
}
