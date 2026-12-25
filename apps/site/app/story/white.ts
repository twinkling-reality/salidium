import { FONT, LETTER } from "./filesLayout.ts";
import type { Files } from "./files.ts";
import { castShadow, paint } from "./ink.ts";
import { FILES, KEY_LINE, SERVICE } from "./lines.ts";
import { clamp, mix, part, smooth } from "./numbers.ts";
import type { Orders } from "./orders.ts";
import type { Record } from "./record.ts";
import { SANS, type Scene } from "./scene.ts";
import { type Shape, shapeAt, turnsAt } from "./shape.ts";
import { spacedWidth, writeSpaced } from "./spaced.ts";
import type { Stream } from "./stream.ts";
import { POUR, RISE } from "./timeline.ts";
import { writeLines } from "./written.ts";

/* The one white shape: a lens, an open page, the card with the key, and the label of the record. */

const KEY_LINES = FILES[SERVICE].slice(KEY_LINE, KEY_LINE + 3);
const KEY_INDENT = KEY_LINES[0].words[0].at;

export function createWhite(scene: Scene, stream: Stream, files: Files, orders: Orders, record: Record) {
  let labelWidth = 160;

  /** Sets the font of the label and says how wide these words are. */
  function labelOf(text: string) {
    const size = scene.low ? 16 : 20;
    scene.g.font = `480 ${size}px ${SANS}`;
    const spacing = size * -0.02;
    return { spacing, width: spacedWidth(scene.g, text, spacing) };
  }

  function shapeNow(): Shape {
    const { height, low, motion, point } = scene;
    const { lens } = stream;
    const { card } = orders;
    const { line, status, labelTop, x } = record;
    labelWidth = motion.approach(labelWidth, labelOf(status.text).width + (low ? 30 : 40), 16, 0.1);
    const half = labelWidth / 2;
    const tall = low ? 38 : 46;
    const shape = shapeAt(point, {
      lens: { x: lens.x - lens.r, y: lens.y - lens.r, w: lens.r * 2, h: lens.r * 2, radius: lens.r, blur: 70, drop: 34, dark: 0.26 },
      page: { ...files.page(), y: -90, h: height + 180, radius: 0, blur: 64, drop: 18, dark: 0.17 },
      card: { x: card.x, y: card.y, w: card.w, h: card.h, radius: 16, blur: 70, drop: 30, dark: 0.22 },
      label: {
        x: clamp(x, line.start + half, line.end - half) - half,
        y: labelTop, w: labelWidth, h: tall, radius: tall / 2, blur: 26, drop: 10, dark: 0.15,
      },
    });
    const dip = orders.dip * (1 - turnsAt(point).label);
    shape.y += dip * 1.1;
    shape.blur = Math.max(6, shape.blur - dip * 9);
    shape.drop = Math.max(2, shape.drop - dip * 5);
    return shape;
  }

  /** The three lines that send the key, on their way from the page to the card, and there. */
  function drawKey(shape: Shape) {
    const { g, ink, point } = scene;
    const { card, key, flash } = orders;
    const { card: turned, label } = turnsAt(point);
    const poured = part(point, POUR);
    const shown = 1 - smooth((label - 0.3) / 0.36);
    const framed = smooth((poured - 0.72) / 0.28) * shown;
    const middle = card.y + card.h / 2 + card.lift + orders.dip * (1 - label) * 1.1;
    g.save();
    if (label > 0) {
      const size = shape.w / card.w;
      g.translate(shape.x + shape.w / 2, shape.y + shape.h / 2);
      g.scale(size, size);
      g.translate(-card.x - card.w / 2, -card.y - card.h / 2);
    }
    if (framed > 0) {
      const { x, w } = card.frame;
      g.beginPath();
      g.roundRect(card.x + card.pad + x + 0.5, middle - card.line / 2 + 0.5, w - 1, card.line - 1, 12);
      g.fillStyle = paint(ink.ink, (ink.tint + 0.07 * flash) * key * framed);
      g.fill();
      g.setLineDash([4, 4]);
      g.strokeStyle = paint(ink.ink, 0.3 * (1 - key) * framed);
      g.stroke();
      g.setLineDash([]);
    }
    const scale = card.font / FONT;
    writeLines(
      scene,
      KEY_LINES.map((line, n) => {
        const from = files.keyLines[n] ?? { x: 0, y: 0, scale: 1 };
        return {
          line,
          mark: null,
          x: mix(from.x, card.x + card.pad - KEY_INDENT * LETTER * scale, turned),
          y: mix(from.y, middle + (n - 1) * card.line, turned),
          scale: mix(from.scale, scale, turned),
          alpha: mix(1, n === 1 ? mix(0.62, 1, key) : 0.62, turned) * shown,
        };
      }),
    );
    g.restore();
  }

  function drawLens(seen: Parameters<Stream["write"]>[0], reading: number, shown: number) {
    const { g, ink } = scene;
    const { x, y, r } = stream.lens;
    stream.write(seen, reading, (alpha) => paint(ink.ink, alpha));
    const rim = g.createRadialGradient(x, y, r * 0.74, x, y, Math.max(r, 1));
    rim.addColorStop(0, paint(ink.paper, 0));
    rim.addColorStop(1, paint(ink.paper, 0.92));
    g.globalAlpha = shown * (1 - smooth(turnsAt(scene.point).page * 4));
    g.fillStyle = rim;
    g.fillRect(x - r, y - r, r * 2, r * 2);
    g.globalAlpha = shown;
  }

  return {
    /** `shown` goes to 0 when the record leaves the stage for the end of the page. */
    draw({ seen, reading }: ReturnType<Stream["draw"]>, { over, bands }: ReturnType<Files["draw"]>, shown: number) {
      if (shown <= 0) return;
      const { g, ink, point, above } = scene;
      const shape = shapeNow();
      const outline = () => {
        g.beginPath();
        g.roundRect(shape.x, shape.y, shape.w, shape.h, shape.radius);
      };
      castShadow(g, shape, ink, shown);
      g.save();
      g.globalAlpha = shown;
      outline();
      g.fillStyle = paint(ink.paper, 1);
      g.fill();
      g.lineWidth = 1;
      g.strokeStyle = paint(ink.ink, ink.tint * 1.6);
      g.stroke();
      g.clip();
      if (reading > 0) drawLens(seen, reading, shown);
      const opened = smooth(turnsAt(point).page * 3 - 2);
      for (const { top, bottom, alpha } of bands) {
        const from = Math.round(top * 2) / 2;
        g.fillStyle = paint(ink.ink, ink.tint * alpha * opened);
        g.fillRect(shape.x, from, shape.w, Math.round(bottom * 2) / 2 - from);
      }
      above.flush(g, ink);
      writeLines(scene, over);
      if (point > POUR[0] && point < RISE[1]) drawKey(shape);
      const label = smooth((turnsAt(point).label - 0.8) / 0.2);
      if (label > 0) {
        const { text, tone } = record.status;
        const { spacing, width } = labelOf(text);
        g.textAlign = "left";
        g.textBaseline = "middle";
        g.fillStyle = paint(ink[tone], label);
        writeSpaced(g, text, shape.x + (shape.w - width) / 2, shape.y + shape.h / 2 + 0.5, spacing);
      }
      g.restore();
    },
  };
}
