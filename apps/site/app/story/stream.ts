import code from "./streamCode.json";
import { isFaint, type Line, PIECES, type Word, wordsOf } from "./lines.ts";
import { clamp, glide, mix, part, scatter, smooth } from "./numbers.ts";
import { MONO, type Scene } from "./scene.ts";
import { CHANGED_FILES } from "./session.ts";
import { GATHER } from "./timeline.ts";

/*
 * Code that goes past, too small and too fast to read, and a lens that reads one place of it. The
 * four changed files are in it, in pieces. Everything else flies off when they gather.
 */

export const LINE = 9.6;
export const LETTER = 3.7;
const ZOOM = 2.14;
const AROUND = 7 * LINE;
const INDENT = 13;
/** The width of code that the lens shows, in letters. */
const HALF_LINE = 27;
/** Seconds after the reader's last move until the stream stands still. */
const FLOWS = 3.5;

/** The beginnings of five files of Salidium itself, as they were in December 2026. Each names its path. */
const SOURCES = code.map(({ path, lines }) => ({
  path,
  lines: lines.map((line) => ({ faint: isFaint(line), words: wordsOf(line) })),
}));

type Column = {
  source: (typeof SOURCES)[number];
  skip: number;
  pace: number;
  speed: number;
  offset: number;
  /** A line of a changed file, "gap" beside one, or null for the code around them. */
  rows: (Line | "gap" | null)[];
};

export type Seen = { x: number; y: number; text: string; alpha: number };

export function createStream(scene: Scene) {
  let columns: Column[] = [];
  let columnWidth = 1;
  let wander = 0;
  const lens = { x: 0, y: 0, r: 0, column: 0, fresh: true };

  const startOf = (column: number) => column * columnWidth + INDENT;
  const letters = () => Math.floor((columnWidth - 2 * INDENT) / LETTER);

  /** Where a row of a column is now, and how often the column has gone round. */
  function placeOf(column: Column, row: number): [number, number] {
    const round = column.rows.length * LINE;
    const way = row * LINE - column.offset + AROUND;
    const turn = Math.floor(way / round);
    return [way - turn * round - AROUND + LINE / 2, turn];
  }

  return {
    lens,
    letters,
    startOf,
    yOf: (line: Line) => placeOf(columns[line.column], line.row)[0],

    resize() {
      const count = Math.max(1, Math.round(scene.width / 230));
      columnWidth = scene.width / count;
      lens.fresh = true;
      columns = Array.from({ length: count }, (_, n) => ({
        source: SOURCES[n % SOURCES.length],
        skip: n * 37,
        pace: [52, 84, 64, 100, 72, 58][n % 6],
        speed: 40,
        offset: 0,
        rows: [],
      }));
      const mixed = PIECES.map((piece, n) => ({ piece, place: scatter(n + 40) })).sort((a, b) => a.place - b.place);
      mixed.forEach(({ piece }, n) => {
        const { rows } = columns[n % count];
        for (let k = 0; k < 17 + ((n * 7) % 6); k++) rows.push(null);
        rows.push("gap", "gap", ...piece, "gap", "gap");
      });
      columns.forEach(({ rows }, column) => {
        while (rows.length * LINE < scene.height + 2 * AROUND) rows.push(null);
        rows.forEach((line, row) => {
          if (line && line !== "gap") Object.assign(line, { column, row });
        });
      });
    },

    /** Moves the lens and the columns, draws what is only going past, and says what the lens reads. */
    draw(): { seen: Seen[]; name: string; reading: number } {
      const { width, height, small, motion, pointer, below, point } = scene;
      const gathered = part(point, GATHER);
      const pull = smooth(gathered * 2.6);
      const flow = motion.quiet < FLOWS ? 1 : 0;
      wander += motion.seconds * flow;

      const swing = small ? 0.14 : 0.3;
      const goalX = pointer.inside ? pointer.x : width * (0.5 + swing * Math.sin(wander * 0.19 + 0.8));
      const goalY = pointer.inside ? clamp(pointer.y, 40, height - 40) : height * (0.5 + 0.1 * Math.sin(wander * 0.31));
      const x = mix(goalX, width * (small ? 0.42 : 0.36), pull);
      const y = mix(goalY, height * 0.44, pull);
      const middle = (at: number) =>
        startOf(clamp(Math.floor(at / columnWidth), 0, columns.length - 1)) + HALF_LINE * LETTER;
      if (lens.fresh) Object.assign(lens, { x, y, column: middle(x), fresh: false });
      const haste = pointer.inside ? 12 : 3 + 6 * pull;
      lens.x = motion.approach(lens.x, x, haste, 0.1);
      lens.y = motion.approach(lens.y, y, haste, 0.1);
      lens.r = motion.approach(lens.r, Math.min(214, width * 0.4, height * 0.38), 5, 0.1);
      lens.column = motion.approach(lens.column, middle(lens.x), 9, 0.1);

      const reading = 1 - smooth((gathered - 0.37) / 0.1);
      const reach = lens.r / ZOOM + 40;
      const longest = letters();
      const seen: Seen[] = [];
      let name = "";
      let closest = Infinity;

      const read = (words: Word[], faint: boolean, start: number, rowY: number) => {
        for (const { at, text, strength } of words) {
          const from = start + at * LETTER;
          if (at >= longest || from > lens.column + reach || from + text.length * LETTER < lens.column - reach) continue;
          const alpha = faint ? 0.66 : strength > 0.3 ? 1 : 0.8;
          seen.push({ x: from, y: rowY, text: text.slice(0, longest - at), alpha });
        }
      };

      columns.forEach((column, n) => {
        const start = startOf(n);
        const near = clamp((1.25 - Math.abs(lens.x - (start - INDENT + columnWidth / 2)) / columnWidth) * 1.6);
        const pace = column.pace * mix(1, pointer.inside ? 0 : 0.05, near) * (1 - smooth(gathered * 3)) * flow;
        column.speed = motion.approach(column.speed, pace, 6);
        if (!pace && column.speed < 0.5) column.speed = 0;
        column.offset += column.speed * motion.seconds;
        if (column.speed > 0) motion.busy = true;
        if (gathered >= 1) return;
        const under = lens.column >= start - INDENT && lens.column < start - INDENT + columnWidth;
        const away = clamp((gathered * 1.9 - 0.1 - scatter(n + 8) * 0.25) / 0.75);
        const { lines, path } = column.source;
        column.rows.forEach((own, row) => {
          const [rowY, turn] = placeOf(column, row);
          if (rowY < -12 || rowY > height + 12) return;
          const mine = own === null || own === "gap" ? null : own;
          const distance = Math.abs(rowY - lens.y);
          if (under && own !== "gap" && distance < closest) {
            closest = distance;
            name = mine ? CHANGED_FILES[mine.file].name : path;
          }
          if (own === "gap") return;
          const place = column.skip + row - turn * column.rows.length;
          const line = mine ?? lines[((place % lines.length) + lines.length) % lines.length];
          if (reading > 0 && distance < reach) read(line.words, line.faint, start, rowY);
          if (mine) return;
          const gone = glide(away * 1.25 - scatter(row * 7 + n) * 0.25);
          if (gone >= 1) return;
          const up = rowY - gone * (90 + 260 * scatter(row + n * 31));
          for (const { at, text, strength } of line.words) {
            if (at >= longest) break;
            const w = Math.min(text.length, longest - at) * LETTER - 1;
            below.add(start + at * LETTER, up, w * (1 - gone * 0.7), 3.2, (line.faint ? 0.1 : strength) * (1 - gone));
          }
        });
      });
      return { seen, name, reading };
    },

    /** Writes what the lens reads, enlarged around its middle, and lets it fade at the rim. */
    write(seen: Seen[], reading: number, paint: (alpha: number) => string) {
      const { g } = scene;
      g.font = `${(LETTER * ZOOM) / 0.6}px ${MONO}`;
      g.textAlign = "left";
      g.textBaseline = "middle";
      for (const { x, y, text, alpha } of seen) {
        g.fillStyle = paint(alpha * reading);
        g.fillText(text, lens.x + (x - lens.column) * ZOOM, lens.y + (y - lens.y) * ZOOM);
      }
    },
  };
}

export type Stream = ReturnType<typeof createStream>;
