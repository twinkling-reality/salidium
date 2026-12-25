import { clamp, mix, smooth } from "./numbers.ts";
import type { Shape } from "./shape.ts";
import type { Tone } from "./recordLayout.ts";

/* What the stage is painted with: the colours of the theme, bars, and one soft shadow. */

export type Colour = readonly [number, number, number];

export const paint = ([r, g, b]: Colour, alpha: number) => `rgba(${r},${g},${b},${alpha})`;
export const between = (from: Colour, to: Colour, share: number) =>
  from.map((part, n) => Math.round(mix(part, to[n], share))) as unknown as Colour;

/** A colour of the style sheet. However it is written there, a canvas gives it back as #rrggbb. */
function read(g: CanvasRenderingContext2D, name: string): Colour {
  g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const n = parseInt(String(g.fillStyle).slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

export type Ink = Record<Tone | "muted" | "paper", Colour> & {
  /** Words on a filled round. */
  onTone: Colour;
  shadow: Colour;
  /** How dark a shadow has to be to be seen on this ground. */
  depth: number;
  /** How strong the edge of a white thing is. */
  rim: number;
  /** How strong the ground behind a new line is. */
  tint: number;
  /** A lane is a groove: its edge, its floor, and the light on its lower lip. */
  groove: readonly [Colour, Colour, string];
};

export function readInk(g: CanvasRenderingContext2D): Ink {
  const dark = document.documentElement.dataset.theme === "dark";
  return {
    ink: read(g, "--text"),
    ok: read(g, "--ok"),
    warn: read(g, "--story-warn"),
    muted: read(g, "--text-secondary"),
    paper: read(g, "--story-paper"),
    onTone: dark ? [9, 11, 15] : [255, 255, 255],
    shadow: dark ? [0, 0, 0] : [17, 20, 24],
    depth: dark ? 2.6 : 1,
    rim: dark ? 0.2 : 0.1,
    tint: dark ? 0.1 : 0.045,
    groove: dark
      ? [[4, 5, 8], [27, 32, 43], "rgba(255,255,255,.12)"]
      : [[213, 219, 227], [231, 235, 240], "rgba(255,255,255,.95)"],
  };
}

const TONES: readonly Tone[] = ["ink", "ok", "warn"];
const STEPS = 50;

/** Bars of one tone and strength are drawn together, so thousands of them stay fast. */
export class Bars {
  private filled = new Map<number, Path2D>();
  private hollow = new Map<number, Path2D>();

  private path(paths: Map<number, Path2D>, key: number): Path2D {
    let path = paths.get(key);
    if (!path) paths.set(key, (path = new Path2D()));
    return path;
  }

  add(x: number, y: number, w: number, h: number, alpha: number, tone: Tone = "ink") {
    const step = Math.round(clamp(alpha) * STEPS);
    if (!step || w < 0.3 || h < 0.3) return;
    this.path(this.filled, TONES.indexOf(tone) * 100 + step).roundRect(x, y - h / 2, w, h, Math.min(w, h) / 2);
  }

  ring(x: number, y: number, w: number, h: number, alpha: number) {
    const step = Math.round(clamp(alpha) * STEPS);
    if (!step) return;
    const path = this.path(this.hollow, step);
    path.roundRect(x + 0.5, y - h / 2 + 0.5, Math.max(1, w - 1), Math.max(1, h - 1), h / 2);
  }

  flush(g: CanvasRenderingContext2D, ink: Ink) {
    for (const [key, path] of this.filled) {
      g.fillStyle = paint(ink[TONES[(key / 100) | 0]], (key % 100) / STEPS);
      g.fill(path);
    }
    g.lineWidth = 1;
    for (const [key, path] of this.hollow) {
      g.strokeStyle = paint(ink.ink, key / STEPS);
      g.stroke(path);
    }
    this.filled.clear();
    this.hollow.clear();
  }
}

/** One bar at once, lying or standing. */
export function pill(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, colour: string) {
  g.beginPath();
  g.roundRect(x, y, w, h, Math.min(w, h) / 2);
  g.fillStyle = colour;
  g.fill();
}

export type Shadow = { of: Ink; density: number; image: HTMLCanvasElement; size: number };

/** The soft shadow of a round, painted once and then copied. `last` is the one from before. */
export function roundShadow(ink: Ink, radius: number, density: number, last: Shadow | null): Shadow {
  if (last && last.of === ink && last.density === density) return last;
  const blur = radius * 0.9;
  const size = 2 * (radius + 2 * blur);
  const image = document.createElement("canvas");
  image.width = image.height = Math.ceil(size * density);
  const g = image.getContext("2d")!;
  // The round itself stands beside the picture, only its shadow falls into it.
  const away = image.width * 2;
  g.shadowColor = paint(ink.shadow, Math.min(0.9, 0.24 * ink.depth));
  g.shadowBlur = blur * density;
  g.shadowOffsetX = away;
  g.beginPath();
  g.arc(image.width / 2 - away, image.width / 2, radius * density, 0, 7);
  g.fill();
  return { of: ink, density, image, size };
}

/** A shadow out of gradients, four corners and four edges. Far cheaper than a blur of this size. */
export function castShadow(g: CanvasRenderingContext2D, shape: Shape, ink: Ink, alpha: number) {
  const soft = shape.blur * 0.82;
  const x = Math.round(shape.x);
  const y = Math.round(shape.y + shape.drop);
  const w = Math.round(shape.w);
  const h = Math.round(shape.h);
  const r = Math.floor(Math.min(Math.max(shape.radius, soft), w / 2, h / 2));
  const inner = Math.max(0, r - soft);
  const out = Math.ceil(soft);
  const fade = (gradient: CanvasGradient) => {
    for (let n = 0; n <= 10; n++) {
      const away = mix(inner, r + soft, n / 10) - r;
      const dark = shape.dark * ink.depth * alpha * (1 - smooth((away + soft) / (2 * soft)));
      gradient.addColorStop(n / 10, paint(ink.shadow, +clamp(dark).toFixed(4)));
    }
    return gradient;
  };
  const right = x + w - r;
  const bottom = y + h - r;
  for (const [cx, cy, left, top] of [
    [x + r, y + r, x - out, y - out],
    [right, y + r, right, y - out],
    [x + r, bottom, x - out, bottom],
    [right, bottom, right, bottom],
  ]) {
    g.fillStyle = fade(g.createRadialGradient(cx, cy, inner, cx, cy, r + soft));
    g.fillRect(left, top, r + out, r + out);
  }
  if (w > 2 * r) {
    g.fillStyle = fade(g.createLinearGradient(0, y + r - inner, 0, y - soft));
    g.fillRect(x + r, y - out, w - 2 * r, r + out);
    g.fillStyle = fade(g.createLinearGradient(0, bottom + inner, 0, y + h + soft));
    g.fillRect(x + r, bottom, w - 2 * r, r + out);
  }
  if (h > 2 * r) {
    g.fillStyle = fade(g.createLinearGradient(x + r - inner, 0, x - soft, 0));
    g.fillRect(x - out, y + r, r + out, h - 2 * r);
    g.fillStyle = fade(g.createLinearGradient(right + inner, 0, x + w + soft, 0));
    g.fillRect(right, y + r, r + out, h - 2 * r);
  }
}
