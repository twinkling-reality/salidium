import { type Colour, paint, pill } from "./ink.ts";
import { type Spring, spring } from "./motion.ts";
import { clamp, mix, scatter, smooth } from "./numbers.ts";
import { writeSpaced } from "./spaced.ts";

/*
 * Letters made of lines. The text is drawn once and cut into rows. A row in its place is a part of
 * its letter. A row out of its place is just another line, like the code it came from.
 */

export type Row = {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Two scattered numbers, so no two rows move alike. */
  a: number;
  b: number;
  held: Spring;
};

/** The large picture is drawn when it is asked for the first time. */
export type CutType = { readonly image: HTMLCanvasElement; density: number; rows: Row[] };

export type TextLine = { text: string; x: number; y: number };

const SMALLER = 0.5;
/** The edge of a letter reaches this far beyond the row that was found. */
const SOFT = 2;
export const density = () => Math.min(2, devicePixelRatio || 1);

function draw(lines: TextLine[], w: number, h: number, scale: number, font: string, spacing: number, ink: Colour) {
  const image = document.createElement("canvas");
  image.width = Math.ceil(w * scale);
  image.height = Math.ceil(h * scale);
  const g = image.getContext("2d", { willReadFrequently: scale === SMALLER })!;
  g.scale(scale, scale);
  g.font = font;
  g.fillStyle = paint(ink, 1);
  for (const { text, x, y } of lines) writeSpaced(g, text, x, y, spacing);
  return { image, g };
}

export function cutType(
  lines: TextLine[],
  w: number,
  h: number,
  pitch: number,
  font: string,
  spacing: number,
  ink: Colour,
): CutType {
  // The rows are found on a copy of half the size. Reading a large one would hold a slow phone up.
  const { image: copy, g } = draw(lines, w, h, SMALLER, font, spacing, ink);
  const { width } = copy;
  const pixels = g.getImageData(0, 0, width, copy.height).data;
  const rows: Row[] = [];
  for (let y = 0; y < h; y += pitch) {
    const end = Math.min(h, y + pitch);
    const first = Math.floor(y * SMALLER) * width;
    const last = Math.min(copy.height, Math.ceil(end * SMALLER)) * width;
    let from = -1;
    for (let x = 0; x <= width; x++) {
      let inked = false;
      if (x < width) for (let at = first + x; at < last && !inked; at += width) inked = pixels[at * 4 + 3] > 60;
      if (inked && from < 0) from = x;
      if (inked || from < 0) continue;
      const n = rows.length;
      rows.push({
        x: from / SMALLER,
        y,
        w: (x - from) / SMALLER,
        h: end - y,
        a: scatter(n),
        b: scatter(n + 999),
        held: spring(),
      });
      from = -1;
    }
  }
  const scale = density();
  let image: HTMLCanvasElement | undefined;
  return {
    get image() { return (image ??= draw(lines, w, h, scale, font, spacing, ink).image); },
    density: scale,
    rows,
  };
}

/** One row at a place. `held` 1 is a piece of the letter, 0 a loose line of this tone. */
export function drawRow(
  g: CanvasRenderingContext2D,
  { image, density: d }: CutType,
  row: Row,
  x: number,
  y: number,
  held: number,
  tone: Colour,
  alpha: number,
  stretch = 0,
) {
  const piece = (top: number, h: number) =>
    g.drawImage(image, (row.x - SOFT) * d, row.y * d, (row.w + 2 * SOFT) * d, row.h * d, x - SOFT, top, row.w + 2 * SOFT, h);
  if (Math.abs(1 - held) < 0.006 && !stretch) return piece(y, row.h);
  const share = clamp(held);
  const solid = smooth((share - 0.42) / 0.14);
  const body = smooth(share * 1.25 - 0.1);
  if (solid < 1) {
    const h = mix(row.h * 0.4, row.h + 0.6, body);
    const strength = mix(alpha, 1, smooth(share * 1.3 - 0.2));
    pill(g, x - stretch, y + (row.h - h) / 2, Math.max(h, row.w) + stretch, h, paint(tone, strength));
  }
  if (solid > 0) {
    const h = mix(row.h * 0.4, row.h, body);
    g.globalAlpha = solid;
    piece(y + (row.h - h) / 2, h);
    g.globalAlpha = 1;
  }
}
