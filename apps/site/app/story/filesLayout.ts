import { clamp, mix } from "./numbers.ts";

/*
 * Four files side by side. One of them is wide and reads like a page under a magnifying glass: the
 * lines around the reading point are as high as text, all others are a few pixels high.
 */

export const FONT = 17;
export const LETTER = FONT * 0.6;
/** The widest line the sheet has room for. */
export const COLUMNS = 67;
/** How many lines to each side of the reading point are enlarged, and what that adds up to. */
const REACH = 5.8;
const SPREAD = 1.8128;

export type FilesLayout = {
  small: boolean;
  margin: number;
  gap: number;
  top: number;
  room: number;
  /** Size of the text that is read, against `FONT`. */
  zoom: number;
  wide: number;
  narrow: number;
  /** Height of a line that is not read, and how much a read one is higher. */
  pitch: number;
  peak: number;
};

export function filesLayout(width: number, height: number): FilesLayout {
  const small = width < 780;
  const scale = Math.min(1, width / 1392);
  const margin = small ? 14 : 40 * scale;
  const gap = small ? 9 : 52 * scale;
  const top = small || height < 420 ? 78 : 112;
  const room = height - top - (small ? 20 : 40);
  const zoom = small ? clamp(width / 570, 0.6, 0.92) : clamp(width / 1392, 0.7, 1);
  const wide = small
    ? width - 2 * margin - 3 * (13 + gap)
    : width * mix(0.49, 0.52, clamp((width - 976) / 416));
  const narrow = (width - 2 * margin - 3 * gap - wide) / 3;
  const pitch = small ? 6.4 : Math.min(8.6, room / 70);
  return { small, margin, gap, top, room, zoom, wide, narrow, pitch, peak: 29 * zoom };
}

/** The height of every line of a file that is read around line `at`. */
export const lineHeights = (lines: number, at: number, pitch: number, extra: number): number[] =>
  Array.from({ length: lines }, (_, n) => pitch + extra * Math.exp(-(((n + 0.5 - at) / REACH) ** 4)));

/** How much taller the opened file is than the stage has room for. */
export const overflowOf = (lines: number, pitch: number, extra: number, room: number) =>
  Math.max(0, lines * pitch + extra * REACH * SPREAD - room);

/** The line that has to be read so that it stands at height `y`: the one under the pointer. */
export function lineUnder(y: number, lines: number, pitch: number, extra: number): number {
  let low = 0;
  let high = lines;
  for (let turn = 0; turn < 14; turn++) {
    const middle = (low + high) / 2;
    const heights = lineHeights(lines, middle, pitch, extra);
    const whole = Math.floor(middle);
    let above = (heights[whole] ?? 0) * (middle - whole);
    for (let n = 0; n < whole; n++) above += heights[n];
    if (above < y) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

/** The parts of a file that changed, as the lines in their middle, for the arrow keys. */
export function changesOf(lines: readonly string[]): number[] {
  const spans: { first: number; last: number }[] = [];
  lines.forEach((line, n) => {
    if (line[0] === " ") return;
    const span = spans.at(-1);
    if (span && n - span.last < 3) span.last = n;
    else spans.push({ first: n, last: n });
  });
  return spans.map(({ first, last }) => (first + last) / 2 + 0.5);
}
