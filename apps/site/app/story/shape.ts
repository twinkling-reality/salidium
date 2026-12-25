import { glide, mix, part } from "./numbers.ts";
import { GATHER, POUR, RISE } from "./timeline.ts";

/*
 * One white shape goes through the whole story: the lens over the code, the page of an open file,
 * the card with the switch, and the label that says what the record shows.
 */

export type Shape = {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  /** Its shadow: how soft, how far down, how dark. */
  blur: number;
  drop: number;
  dark: number;
};

export type Shapes = { lens: Shape; page: Shape; card: Shape; label: Shape };

/** How far the shape has come from the lens to the page, to the card, to the label. */
export const turnsAt = (point: number) => ({
  page: glide((part(point, GATHER) - 0.4) / 0.56),
  card: glide(part(point, POUR) / 0.76),
  label: glide((part(point, RISE) - 0.06) / 0.6),
});

function blend(from: Shape, to: Shape, share: number): Shape {
  const shape = { ...from };
  if (share <= 0) return shape;
  for (const key of Object.keys(from) as (keyof Shape)[]) shape[key] = mix(from[key], to[key], share);
  return shape;
}

export function shapeAt(point: number, { lens, page, card, label }: Shapes): Shape {
  const turns = turnsAt(point);
  const opening = blend(lens, page, turns.page);
  if (turns.page < 1) {
    // The left edge goes ahead, so the lens opens towards the file it stands on.
    const right = opening.x + opening.w;
    opening.x = mix(lens.x, page.x, glide((part(point, GATHER) - 0.4) / 0.36));
    opening.w = right - opening.x;
  }
  const shape = blend(blend(opening, card, turns.card), label, turns.label);
  return { ...shape, radius: Math.max(0, Math.min(shape.radius, shape.w / 2, shape.h / 2)) };
}
