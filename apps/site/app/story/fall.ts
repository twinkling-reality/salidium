import { type CutType, cutType, density, drawRow, type Row } from "./cutType.ts";
import { between, type Colour, paint, pill } from "./ink.ts";
import { type Spring, spring } from "./motion.ts";
import { clamp, glide, mix, scatter, smooth } from "./numbers.ts";
import type { ClaimRow, Placed, Record } from "./record.ts";
import { SANS, type Scene } from "./scene.ts";

/*
 * The end. The lines of the record leave the stage, fall past the two products and land as the name
 * at the foot of the page. They are drawn on a canvas of their own that lies over the page.
 */

/** The canvas is higher than the window by this much, and moves in steps of half of it. */
const SPARE = 800;
const LANDED = 0.985;

/** Where a piece of the record was when it left. A stroke of the record stands, a row lies. */
type Left = { x: number; y: number; w: number; h: number; held: number; tone: Colour; alpha: number; stands: boolean };
type Piece = Row & { from: ClaimRow | Placed; delay: number; landed: number | null; home: Spring };

const isRow = (from: ClaimRow | Placed): from is ClaimRow => "weak" in from;

export function createFall(scene: Scene, record: Record, canvas: HTMLCanvasElement, name: HTMLElement) {
  const g = canvas.getContext("2d")!;
  const page = canvas.parentElement!;
  let type: CutType | null = null;
  let pieces: Piece[] = [];
  /** What the name has no place for. It falls a little way and is gone. */
  let others: { from: ClaimRow | Placed; delay: number }[] = [];
  let width = 0;
  let step = -1;
  let fallen = 0;
  const pointer = { x: 0, y: 0, inside: false, near: 0 };

  function leftOf(from: ClaimRow | Placed): Left {
    if (isRow(from)) return { ...from.now, w: from.w, h: from.h, stands: false };
    const { y, h, alpha, lit } = from.now;
    return { x: from.x, y, w: h, h: 2, held: 0, tone: scene.ink[lit ? from.tone : "ink"], alpha, stands: true };
  }

  /** Still in its place on the stage, exactly as the record draws it. */
  function drawInPlace(from: ClaimRow | Placed, x: number, y: number) {
    const { thick } = record.state;
    const left = leftOf(from);
    if (isRow(from)) drawRow(g, record.type, from, x + left.x, y + left.y, left.held, left.tone, left.alpha);
    else pill(g, x + left.x - thick / 2, y + left.y, thick, left.w, paint(left.tone, left.alpha));
  }

  /** Between the stage and the name, at `share` of its way. */
  function drawFalling(piece: Piece, left: Left, x: number, y: number, share: number) {
    const thin = smooth(share * 6);
    const lean = left.stands ? (1 - smooth(share * 4.5)) * (Math.PI / 2) : 0;
    const h = mix(left.stands ? 2 : left.h * mix(0.4, 1, clamp(left.held)), Math.max(3, piece.h * 0.42), thin);
    const w = Math.max(h, mix(left.w, piece.w, glide(share)));
    const strength = left.stands ? left.alpha : mix(left.alpha, 1, clamp(left.held));
    const alpha = mix(strength, 0.5 + 0.35 * smooth((share - 0.6) / 0.4), smooth(share * 3));
    const colour = paint(between(left.tone, scene.ink.ink, smooth(share * 2.4)), alpha);
    if (lean <= 0.01) return pill(g, x, y + (piece.h - h) / 2, w, h, colour);
    g.save();
    g.translate(x + record.state.thick / 2, y + (left.w / 2) * (lean / (Math.PI / 2)));
    g.rotate(lean);
    pill(g, -w / 2, -h / 2, w, h, colour);
    g.restore();
  }

  /** Either the painted lines are to be seen, or the word that is really there. */
  function showPaint(painted: boolean) {
    canvas.style.visibility = painted ? "visible" : "hidden";
    page.toggleAttribute("data-landing", painted);
  }

  /** Every row of the name takes one piece of the record, from left to right. */
  function pair() {
    const byPlace = (a: { x: number }, b: { x: number }) => a.x - b.x;
    const sources = [...record.rows, ...record.strokes.filter(({ tone }) => tone !== "ok")].sort(byPlace);
    const height = name.clientHeight;
    const taken = new Set<ClaimRow | Placed>();
    pieces = [...type!.rows].sort(byPlace).map((row, n, all) => {
      const from = sources[Math.floor((n * sources.length) / all.length)];
      taken.add(from);
      const delay = (1 - (row.y + row.h) / height) * 0.2 + row.a * 0.12;
      return { ...row, from, delay, landed: null, home: spring() };
    });
    others = sources.filter((from) => !taken.has(from)).map((from, n) => ({ from, delay: scatter(n) * 0.2 }));
  }

  return {
    pointer,
    get type() { return type; },

    resize() {
      const word = name.firstElementChild as HTMLElement;
      width = name.clientWidth;
      if (!width) return;
      const d = density();
      canvas.width = Math.round(page.clientWidth * d);
      canvas.height = Math.round(canvas.clientHeight * d);
      step = -1;
      // The letters stand where the real ones do: the same size, the same line, the same edge.
      const style = getComputedStyle(word);
      const size = parseFloat(style.fontSize);
      const font = `${style.fontWeight} ${size}px ${SANS}`;
      const box = word.getBoundingClientRect();
      g.font = font;
      const measured = g.measureText("salidium");
      // What the font itself says, for browsers that do not pass it on.
      const { fontBoundingBoxAscent: ascent = size * 0.97, fontBoundingBoxDescent: descent = size * 0.25 } = measured;
      const middle = box.top - name.getBoundingClientRect().top + box.height / 2;
      // Where the browser puts it: it rounds what the font says about its height.
      const base = middle + (Math.round(ascent) - Math.round(descent)) / 2;
      const line = [{ text: "salidium", x: parseFloat(style.marginLeft), y: base }];
      type = cutType(line, width, base + size * 0.02, Math.max(3, Math.round(size / 46)), font, parseFloat(style.letterSpacing), scene.ink.ink);
      pieces = [];
    },

    /** `past` is how far the page is scrolled beyond the end of the story, in pixels. */
    draw(past: number, stage: HTMLElement) {
      const falls = past > 0;
      showPaint(falls);
      if (!falls || !type) {
        fallen = 0;
        return;
      }
      if (!pieces.length) pair();
      const { motion, ink } = scene;
      // The foot of the page is reached when less than two pixels are left of it.
      const left = document.documentElement.scrollHeight - innerHeight - scrollY;
      fallen = motion.approach(fallen, left < 2 ? 1 : past / (past + left), 9);

      // The canvas goes along in steps, so that between two frames it moves with the page itself.
      const top = page.getBoundingClientRect().top;
      const last = page.clientHeight - canvas.clientHeight;
      const next = clamp(Math.floor(-top / (SPARE / 2)) * (SPARE / 2), 0, Math.max(0, last));
      if (next !== step) {
        step = next;
        canvas.style.transform = `translateY(${step}px)`;
      }
      const d = canvas.width / page.clientWidth;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      g.setTransform(d, 0, 0, d, 0, 0);
      const offset = canvas.getBoundingClientRect();
      const from = stage.getBoundingClientRect();
      const to = name.getBoundingClientRect();
      const stageX = from.left + stage.clientLeft - offset.left;
      const stageY = from.top + stage.clientTop - offset.top;
      const nameX = to.left - offset.left;
      const nameY = to.top - offset.top;
      const seenTop = -offset.top - 60;
      const seenEnd = seenTop + innerHeight + 120;

      pointer.near = motion.approach(pointer.near, pointer.inside ? 1 : 0, 6);
      const { thick } = record.state;
      const tests = 1 - smooth(fallen * 7);
      for (const { x, tone, now } of record.strokes)
        if (tone === "ok" && now.alpha * tests > 0.01)
          pill(g, stageX + x - thick / 2, stageY + now.y, thick, now.h, paint(ink[now.lit ? "ok" : "ink"], now.alpha * tests));

      for (const other of others) {
        const share = clamp((fallen - other.delay) / 0.4);
        if (share <= 0) drawInPlace(other.from, stageX, stageY);
        else if (share < 1) {
          const { x, y, w } = leftOf(other.from);
          pill(g, stageX + x, stageY + y + 700 * share ** 2, w, 2, paint(ink.ink, 0.4 * (1 - share)));
        }
      }

      let settled = pointer.near === 0;
      for (const piece of pieces) {
        const share = clamp((fallen - piece.delay) / 0.62);
        if (share <= 0) {
          drawInPlace(piece.from, stageX, stageY);
          continue;
        }
        const down = share >= LANDED;
        piece.landed = down ? (piece.landed ?? motion.clock) : null;
        const since = piece.landed === null ? 1 : motion.clock - piece.landed;
        const bounce = since < 0.7 ? 8 * Math.exp(-since * 7) * Math.sin(since * 19) : 0;
        if (since < 0.7) motion.busy = true;
        // Under the pointer the letters come apart again.
        const nearest = clamp(pointer.x, piece.x, piece.x + piece.w);
        const away = Math.hypot(nearest - pointer.x, (piece.y + piece.h / 2 - pointer.y) * 1.15);
        const loose = pointer.near * Math.exp(-((away / (width * 0.1)) ** 2));
        const goal = down ? 1 - clamp(loose * 1.35) : 0;
        const home = motion.pull(piece.home, goal, 230 * (0.7 + piece.b * 0.6), 0.5);
        if (home !== 1 || since < 0.7) settled = false;

        const start = leftOf(piece.from);
        const slip = (1 - home) * (piece.b - 0.5) * width * 0.1;
        const x = mix(stageX + start.x, nameX + clamp(piece.x + slip, 0, width - piece.w), glide(share));
        const y = mix(stageY + start.y, nameY + piece.y, mix(share, smooth(share), 0.55));
        if (y < seenTop || y > seenEnd) continue;
        if (down) drawRow(g, type, piece, x, y + bounce, home, ink.ink, 0.8);
        else drawFalling(piece, start, x, y, share);
      }
      // Every line is in its place: from here on the word is real text again.
      if (settled && pieces.every(({ landed }) => landed !== null)) showPaint(false);
    },

    /** How much of the record is still on the stage. */
    get stays() {
      return 1 - smooth(fallen * 9);
    },
  };
}

export type Fall = ReturnType<typeof createFall>;
