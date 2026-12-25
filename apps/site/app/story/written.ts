import { FONT, LETTER } from "./filesLayout.ts";
import { paint } from "./ink.ts";
import type { Line } from "./lines.ts";
import { MONO, type Scene } from "./scene.ts";

/** A line of code, large enough to be read, at its place. `mark` is where its plus or minus is. */
export type Written = {
  x: number;
  y: number;
  scale: number;
  alpha: number;
  line: Line;
  mark: number | null;
};

export function writeLines({ g, ink }: Scene, list: readonly Written[]) {
  g.textAlign = "left";
  g.textBaseline = "middle";
  for (const { x, y, scale, alpha, line, mark } of list) {
    g.save();
    g.translate(x, y);
    g.scale(scale, scale);
    g.font = `${FONT}px ${MONO}`;
    g.fillStyle = paint(ink.ink, alpha);
    if (mark !== null) g.fillText(line.mark, mark, 0);
    for (const { at, text } of line.words) g.fillText(text, at * LETTER, 0);
    if (line.mark === "-" && line.words.length) {
      const from = line.words[0].at * LETTER;
      g.fillRect(from, 0, line.length * LETTER - from, 1);
    }
    g.restore();
  }
}
