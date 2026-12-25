import { changesOf, COLUMNS, type FilesLayout, filesLayout, LETTER, lineHeights, lineUnder, overflowOf } from "./filesLayout.ts";
import { FILES, KEY_LINE, type Line, SERVICE, STOPS, WORKER } from "./lines.ts";
import { clamp, glide, mix, part, scatter, smooth } from "./numbers.ts";
import type { Scene } from "./scene.ts";
import { CHANGED_FILES } from "./session.ts";
import { LETTER as SMALL, type Stream } from "./stream.ts";
import { GATHER, POUR, stopAt } from "./timeline.ts";
import type { Written } from "./written.ts";

/*
 * The four changed files. Every line comes out of the stream, goes to its place, can be read there,
 * and pours into one of the two lanes, all but the three that send the key.
 */

type File = {
  lines: Line[];
  x: number;
  w: number;
  /** How wide it is open, and how much the white page is its page. */
  open: number;
  page: number;
  /** The line that is read, and how far the file is scrolled. */
  at: number;
  up: number;
  extra: number;
  over: number;
};

export type Band = { top: number; bottom: number; alpha: number };
export type KeyLine = { x: number; y: number; scale: number };

const isKey = (file: number, n: number) => file === SERVICE && n >= KEY_LINE && n < KEY_LINE + 3;
const middleOf = (file: number) => STOPS.find((stop) => stop.file === file)?.at ?? changesOf(CHANGED_FILES[file].lines)[0];

export function createFiles(scene: Scene, stream: Stream) {
  let layout: FilesLayout = filesLayout(1392, 700);
  let opened = -1;
  const files: File[] = FILES.map((lines, n) => ({
    lines, x: 0, w: 0, open: 0.25, page: n === WORKER ? 1 : 0, at: middleOf(n), up: 0, extra: 0, over: 0,
  }));
  /** The file and the line that the keyboard holds. */
  let held: { file: number; at: number } | null = null;
  const keyLines: KeyLine[] = [];

  function choose(gathered: number, poured: number, reading: boolean) {
    const { pointer, point } = scene;
    if (gathered < 0.5) return -1;
    if (poured > 0) return SERVICE;
    if (held) return held.file;
    if (!reading) return STOPS[stopAt(point, STOPS.length)].file;
    const half = layout.gap / 2;
    const under = files.findIndex(({ x, w }) => pointer.x >= x - half && pointer.x < x + w + half);
    return under >= 0 ? under : Math.max(0, opened);
  }

  /** Gives every file its width, its height and the line that is read. */
  function arrange(poured: number, gathered: number) {
    const { motion, pointer, point } = scene;
    const { margin, gap, top, room, wide, narrow, pitch, peak } = layout;
    const reading = pointer.leads && poured === 0;
    opened = choose(gathered, poured, reading);
    let x = margin;
    files.forEach((file, n) => {
      const mine = n === opened;
      file.open = motion.approach(file.open, opened < 0 ? 0.25 : mine ? 1 : 0, 7.5);
      if (opened >= 0) file.page = motion.approach(file.page, mine ? 1 : 0, 7.5);
      file.x = x;
      file.w = mix(narrow, wide, file.open);
      x += file.w + gap;
      const lift = smooth(clamp((file.open - 0.25) / 0.75));
      file.extra = (peak - pitch) * lift;
      file.over = overflowOf(file.lines.length, pitch, file.extra, room) * lift;
      const byHand = mine && reading && !held;
      const down = clamp(pointer.y - top, 0, room);
      const stop = STOPS[stopAt(point, STOPS.length)];
      const goal = byHand
        ? lineUnder(down + file.over * (down / room), file.lines.length, pitch, file.extra)
        : mine && held && poured === 0
          ? held.at
          : mine && poured === 0 && stop.file === n
            ? stop.at
            : middleOf(n);
      file.at = motion.approach(file.at, goal, byHand ? 18 : 5.5, 0.01);
      const aim = byHand ? down / room : clamp((file.at / file.lines.length - 0.12) / 0.76);
      file.up = motion.approach(file.up, file.over * aim, byHand ? 18 : 6.5, 0.1);
    });
  }

  return {
    files,
    keyLines,
    get opened() { return opened; },
    get layout() { return layout; },
    hold(file: number | null, at = 0) { held = file === null ? null : { file, at }; },
    get held() { return held; },
    resize() { layout = filesLayout(scene.width, scene.height); },

    /** The white page under the open file. */
    page() {
      const { margin, gap, small, narrow, wide } = layout;
      const weight = files.reduce((sum, { page }) => sum + page, 0) || 1;
      const x = files.reduce((sum, { page }, n) => sum + page * (margin + n * (narrow + gap)), 0) / weight;
      const left = small ? 9 : margin;
      const start = x - left - (x < margin + 2 ? 4 : 0);
      return { x: start, w: wide + left + 12 + (margin + 4) * files[files.length - 1].page };
    },

    /** Draws the lines as bars and hands back the ones that are large enough to be words. */
    draw(lanes: { sides: [number, number]; down: boolean }) {
      const { width, height, below, above, point, small } = scene;
      const gathered = part(point, GATHER);
      const poured = part(point, POUR);
      const under: Written[] = [];
      const over: Written[] = [];
      const bands: Band[] = [];
      arrange(poured, gathered);
      if (poured >= 1) return { under, over, bands };

      const { top, zoom, pitch } = layout;
      const lead = files.reduce((best, file) => (file.page > best.page ? file : best), files[0]);
      const focus = opened === SERVICE ? smooth((point - POUR[0] + 0.24) / 0.16) : 0;
      const landed = smooth((gathered - 0.4) / 0.08);
      files.forEach((file, n) => {
        const heights = lineHeights(file.lines.length, file.at, pitch, file.extra);
        const wideness = clamp((file.open - 0.25) / 0.75);
        const gutter = mix(0, small ? 11 : 22, wideness);
        const least = mix(Math.min(0.34, layout.narrow / (COLUMNS * LETTER)), small ? 0.2 : 0.34, wideness);
        const step = mix(least, zoom * 0.62, smooth(wideness));
        const onPage = file === lead ? smooth((file.page - 0.58) / 0.24) : 0;
        let y = top - file.up;
        file.lines.forEach((line, k) => {
          const h = heights[k];
          const middle = y + h / 2;
          y += h;
          const key = isKey(n, k);
          const come = glide((gathered - 0.06 - line.delay) / (n === WORKER ? 0.4 : 0.5));
          const go = key ? 0 : clamp((poured - (1 - (k % 45) / 45) * 0.3 - (n > 1 ? 0.08 : 0)) / 0.62);
          if (come >= 1 && !go && (middle < top - 40 || middle > height + 20)) return;
          const grown = file.extra > 1 ? ((h - pitch) / file.extra) * smooth(wideness) : 0;
          const scale = mix(least, zoom, grown);
          const lit = smooth((gathered - 0.62 - ((n * 40 + k) / 230) * 0.3) / 0.1);
          const shown = file.up > 0.5 ? smooth((middle - top + 24) / 26) : 1;
          // A line is bars or words. It can come to rest at any height, so in between it would be words too pale to read.
          const words = (h / zoom >= 15 ? 1 : 0) * smooth((come - 0.9) / 0.1) * smooth((gathered - 0.56) / 0.07) * (key ? 1 : 1 - smooth(poured * 7));
          const quieter = n !== SERVICE ? 1 : key ? 1 - smooth(poured * 5) : mix(1, 0.4, focus);
          const indent = line.words[0]?.at ?? 0;
          const left = file.x + gutter + indent * LETTER * (step - scale);
          const added = line.mark === "+";
          const removed = line.mark === "-";

          if (words < 1 || go) {
            const seen = (1 - clamp(words * 3)) * shown * quieter;
            const full = added ? mix(0.17, 0.92, lit) : removed ? mix(0.17, 0, lit) : line.faint ? 0.1 : 0.17;
            for (const word of line.words) {
              let x = left + word.at * LETTER * scale;
              const edge = file.x + file.w;
              if (x > edge && come >= 1) break;
              let w = Math.min(Math.max(1.4, word.text.length * LETTER * scale - 1.6 * scale - 0.4), edge - x);
              let wordY = middle;
              let thick = clamp(h * (small ? 0.5 : 0.43), 2, 6);
              let alpha = full;
              let hollow = removed ? 0.5 * lit : 0;
              if (come < 1) {
                const letters = clamp(stream.letters() - word.at, 0, word.text.length);
                x = mix(stream.startOf(line.column) + word.at * SMALL, x, come);
                wordY = mix(stream.yOf(line), middle, come);
                w = mix(letters * SMALL - 1, w, come);
                thick = mix(3.2, thick, come);
                alpha = mix(line.faint ? 0.1 : word.strength, alpha, smooth(come * 2 - 1));
              }
              if (go) {
                const side = lanes.sides[n > 1 ? k % 2 : n] + (scatter(k * 5 + n * 90 + 3) - 0.5) * 40;
                const turn = smooth(go * 2.1);
                const run = go ** 2.3;
                if (lanes.down) {
                  x = mix(x, side - 9, turn);
                  w = mix(w, Math.min(w, 18), turn);
                  wordY += (height + 260 - wordY) * run;
                } else {
                  wordY = mix(wordY, side, turn);
                  x += (width + 320 - x) * run;
                  w *= 1 + 3.4 * run;
                }
                alpha = mix(alpha || hollow, Math.max(0.2, (alpha || hollow) * 0.8), turn);
                hollow *= 1 - turn;
              }
              const page = landed * (1 - smooth(go * 3.4)) * onPage;
              below.add(x, wordY, w, thick, alpha * seen);
              above.add(x, wordY, w, thick, alpha * seen * page);
              if (hollow > 0.01) {
                below.ring(x, wordY, w, thick, hollow * seen);
                above.ring(x, wordY, w, thick, hollow * seen * page);
              }
            }
          }
          const band = { top: middle - h / 2, bottom: middle + h / 2 };
          if (key) keyLines[k - KEY_LINE] = { x: left, y: middle + 0.5, scale };
          if (key && poured > 0) {
            bands.push({ ...band, alpha: words * (1 - smooth(poured * 5)) });
            return;
          }
          if (words <= 0.02) return;
          const back = n === SERVICE && !key ? focus : 0;
          // Not weaker than this, or the small letters could not be read on white.
          const strength = added ? mix(1, 0.62, back) : 0.62;
          const page = file === lead ? onPage : 1;
          if (added && page && file === lead) bands.push({ ...band, alpha: words * shown * page * (1 - back) });
          (file === lead ? over : under).push({
            line,
            x: left,
            y: middle + 0.5,
            scale,
            alpha: clamp(words * 1.7 - 0.6) * strength * shown * page,
            mark: added || removed ? (file.x - left) / scale + 1 : null,
          });
        });
      });
      return { under, over, bands };
    },
  };
}

export type Files = ReturnType<typeof createFiles>;
