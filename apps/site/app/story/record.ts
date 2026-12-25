import { type CutType, cutType, drawRow, type Row } from "./cutType.ts";
import { between, type Colour, paint, pill } from "./ink.ts";
import { apartAt } from "./lanesLayout.ts";
import { type Spring, spring } from "./motion.ts";
import { clamp, glide, mix, part, scatter, settle, slipIn, smooth } from "./numbers.ts";
import {
  isBroken,
  pieceAt,
  restOf,
  rowsOfClaim,
  statusAt,
  type Status,
  type Stroke,
  strokes,
  track,
  type Track,
} from "./recordLayout.ts";
import { SANS, type Scene } from "./scene.ts";
import { CLAIM, TESTS } from "./session.ts";
import { spacedWidth } from "./spaced.ts";
import { handleAt, RISE } from "./timeline.ts";

/*
 * The claim of the agent and the record of the session under it. Each test that passed puts a piece
 * of the sentence in its place. When code changes after them, the word "pass." comes apart.
 */

export type ClaimRow = Row & {
  /** A piece of the word that a later change takes apart. */
  weak: boolean;
  lane: number;
  delay: number;
  loose: Spring;
  /** Where it was drawn last, for the fall. */
  now: { x: number; y: number; held: number; tone: Colour; alpha: number };
};
export type Placed = Stroke & { x: number; now: { y: number; h: number; alpha: number; lit: boolean } };

const WORDS = CLAIM.split(" ");
const SPACING = -0.042;

/** The claim in one, two or three rows, with the size of the letters. */
function setClaim({ g, width: stage }: Scene, width: number, room: number) {
  g.font = `520 100px ${SANS}`;
  const [all, tests, pass] = [`\u201c${WORDS[0]}`, WORDS[1], `${WORDS[2]}\u201d`];
  const ways = [[`${all} ${tests} ${pass}`], [`${all} ${tests}`, pass], [all, tests, pass]].map((lines) => {
    const wide = Math.max(...lines.map((text) => {
      const box = g.measureText(text);
      return box.actualBoundingBoxLeft + box.actualBoundingBoxRight + (text.length - 1) * SPACING * 100;
    }));
    return { lines, size: Math.min(230, (width / wide) * 100, room / (lines.length * 0.98 + 0.04)) };
  });
  return rowsOfClaim(ways, stage);
}

export function createRecord(scene: Scene) {
  let line: Track = track(1392, strokes(58));
  let placed: Placed[] = [];
  let all: Stroke[] = [];
  let type: CutType & { size: number };
  let rows: ClaimRow[] = [];
  let base = 0;
  let position = 0;
  let broke = 0;
  let resting = true;
  let status: Status = statusAt(0, line, []);
  const state = { hand: null as number | null, thick: 1 };

  return {
    state,
    get line() { return line; },
    get base() { return base; },
    get position() { return position; },
    get status() { return status; },
    /** The handle is where it was sent. */
    get resting() { return resting; },
    get rows() { return rows; },
    get strokes() { return placed; },
    get type() { return type; },
    get x() { return mix(line.start, line.end, position); },
    /** Where the label stands above the strokes. */
    get labelTop() { return base - (scene.low ? 100 : 154); },

    resize() {
      const { width, height, low, small, g, ink } = scene;
      all = strokes(low ? 30 : 58);
      line = track(width, all);
      base = height - (low ? 122 : 158);
      state.thick = clamp(line.step * 0.52, 0.9, 2.4);
      placed = all.map((stroke, n) => ({ ...stroke, x: line.xs[n], now: { y: base, h: 0, alpha: 0, lit: false } }));

      g.save();
      const room = base - (low ? 100 : 154) - (low ? 44 : 76);
      const { lines, size } = setClaim(scene, line.end - line.start, room);
      g.font = `520 ${size}px ${SANS}`;
      const spacing = SPACING * size;
      const top = clamp(height * 0.11, low ? 24 : 40, Math.max(24, room + 40 - lines.length * size)) + size * 0.76;
      const texts = lines.map((text, n) => ({
        text,
        x: line.start + g.measureText(text).actualBoundingBoxLeft,
        y: top + n * size * 0.98,
      }));
      const before = lines.length > 1 ? 0 : texts[0].x + spacedWidth(g, lines[0].slice(0, lines[0].lastIndexOf(" ") + 1), spacing) - 6;
      g.restore();
      const last = texts[texts.length - 1].y;
      type = Object.assign(
        cutType(texts, width, last + size * 0.3, Math.max(small ? 2 : 3, Math.round(size / 34)), `520 ${size}px ${SANS}`, spacing, ink.ink),
        { size },
      );
      rows = type.rows.map((row, n) => ({
        ...row,
        weak: lines.length > 1 ? row.y > last - size * 0.74 : row.x >= before,
        lane: row.a < 0.5 ? -1 : 1,
        delay: scatter(n * 3) * 0.34,
        loose: spring(),
        now: { x: row.x, y: row.y, held: 0, tone: ink.ink, alpha: 0 },
      }));
    },

    /** Moves the handle to where the scroll or the hand wants it. */
    move(leaving: boolean) {
      const { motion, point } = scene;
      const { start, end, spans } = line;
      const risen = part(point, RISE) >= 1;
      const goal = state.hand ?? handleAt(point, restOf(line));
      const next = motion.approach(position, goal, 14);
      const share = (x: number) => (x - start) / (end - start);
      const later = position > share(spans[3][0]) - 0.01 && position < share(spans[4][1]);
      // Slow enough to follow, slower still where the sentence comes apart.
      const fastest = state.hand !== null || leaving || !risen ? 9 : later ? 0.2 : 0.36;
      const step = clamp(next - position, -fastest * motion.seconds * 3, fastest * motion.seconds);
      position += step;
      resting = Math.abs(goal - position) < 0.001;
      status = statusAt(risen ? position : 0, line, all);
      broke = isBroken(status) ? Math.min(1, broke + motion.seconds / 0.85) : 0;
      if (broke > 0 && broke < 1) motion.busy = true;
    },

    /** Works out where every piece is, and draws it unless the fall has taken it over. */
    draw(visible: boolean) {
      const { g, width, height, small, motion, point, ink } = scene;
      const risen = part(point, RISE);
      const flying = risen < 1;
      const passed = status.passed / TESTS;
      const axis = small ? width / 2 : height / 2;
      const apart = apartAt(width, height);
      for (const row of rows) {
        const along = (row.x + row.w / 2 - line.start) / (line.end - line.start);
        const place = small ? (along + (row.weak ? 1 : 0)) / 2 : along;
        const does = flying ? "waits" : pieceAt({ weak: row.weak, turn: row.a }, place, passed, broke);
        const out = does === "falls out";
        const loose = motion.pull(row.loose, out ? 1 : 0, 150, 0.55);
        const held = motion.pull(row.held, does === "holds" ? 1 : 0, (out ? 120 : 210) * (0.6 + row.b * 0.8), 0.5);
        const slip = (1 - held) * (row.b - 0.5) * type.size * mix(small ? 0.03 : 0.1, 0.58, clamp(loose));
        let x = row.x + slipIn(slip, row.x, row.w, width, 14);
        let y = row.y;
        let alpha = mix(small ? 0.7 : 0.5, 0.85, clamp(loose));
        let stretch = 0;
        if (flying) {
          const share = clamp((risen - 0.12 - row.delay) / 0.54);
          const side = axis + row.lane * apart + (row.b - 0.5) * 44;
          if (small) {
            x = mix(side, x, smooth(share));
            y = mix(-60 - 300 * row.a, y, settle(share));
          } else {
            x = mix(-120 - 500 * row.b, x, settle(share));
            y = mix(side, y, glide(share));
            stretch = 90 * (1 - settle(share)) * smooth(share * 4);
          }
          alpha *= smooth(share * 3);
        }
        row.now = { x, y, held, tone: between(ink.ink, ink.warn, clamp(loose)), alpha };
        if (visible && (alpha > 0.01 || held > 0.2)) drawRow(g, type, row, x, y, held, row.now.tone, alpha, stretch);
      }

      const handle = mix(line.start, line.end, position);
      const thick = state.thick;
      for (const stroke of placed) {
        const { x, up, down, tone, chance } = stroke;
        const test = tone === "ok";
        const swell = flying ? 1 : 1 + 0.55 * Math.exp(-(((x - handle) / 34) ** 2));
        const lit = !flying && x <= handle;
        const alpha = lit ? 0.95 : 0.2;
        const y = base - up * swell - (up && !test ? 1.5 : 0);
        const h = (up + down) * swell + (up && down ? 0 : 1.5);
        stroke.now = { y, h, alpha, lit };
        if (!visible) continue;
        const colour = paint(ink[lit ? tone : "ink"], alpha);
        if (!flying) pill(g, x - thick / 2, y, thick, h, colour);
        else if (test) {
          const grown = smooth((risen - 0.62 - ((x - line.spans[2][0]) / (line.spans[2][1] - line.spans[2][0])) * 0.22) / 0.16);
          if (grown > 0) pill(g, x - thick / 2, base + (y - base) * grown, thick, h * grown, colour);
        } else {
          const share = clamp((risen - 0.1 - chance * 0.3) / 0.56);
          if (share <= 0) continue;
          const turned = smooth((share - 0.45) / 0.5);
          const side = (stroke.group % 2 ? 1 : -1) * apart;
          const fromX = small ? axis + side : -160 - 420 * chance;
          const fromY = small ? -40 - 200 * chance : axis + side + (chance - 0.5) * 40;
          const long = h * (1 + 1.2 * (1 - settle(share)));
          g.save();
          g.translate(mix(fromX, x, settle(share)), mix(fromY, y + h / 2, glide(share)));
          g.rotate((turned * Math.PI) / 2);
          pill(g, -long / 2, -thick / 2, long, thick, paint(ink.ink, mix(0.4, alpha, turned)));
          g.restore();
        }
      }
    },
  };
}

export type Record = ReturnType<typeof createRecord>;
