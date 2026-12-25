/* The small sums that every part of the story is made of. */

export const mix = (from: number, to: number, share: number) => from + (to - from) * share;

export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));

/** How far `value` has come from the start of a span to its end, 0 to 1. */
export const part = (value: number, [start, end]: readonly [number, number]) =>
  clamp((value - start) / (end - start));

/** How far something at `x` may slip in a room of this width. What hangs over its edge does not come back in. */
export const slipIn = (slip: number, x: number, w: number, width: number, edge: number) =>
  clamp(slip, Math.min(0, edge - x), Math.max(0, width - edge - x - w));

/** Leaves and arrives softly. */
export const smooth = (share: number) => {
  const t = clamp(share);
  return t * t * (3 - 2 * t);
};

/** Quick at first, slow at the end. */
export const settle = (share: number) => 1 - (1 - clamp(share)) ** 3;

/** Slow, quick, slow, and more so than `smooth`. */
export const glide = (share: number) => {
  const t = clamp(share);
  return t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
};

/** Comes in between `a` and `b` and goes out between `c` and `d`. */
export const between = (value: number, a: number, b: number, c: number, d: number) =>
  smooth((value - a) / (b - a)) * (1 - smooth((value - c) / (d - c)));

/** Moves a value towards its goal, the same way at every frame rate. Close enough is there. */
export const approach = (now: number, goal: number, seconds: number, rate: number, enough = 0.0005) => {
  const next = mix(now, goal, 1 - Math.exp(-seconds * rate));
  return Math.abs(goal - next) < enough ? goal : next;
};

/** The same scattered number, 0 to 1, for the same index every time. */
export const scatter = (index: number) => {
  const value = Math.sin(index * 127.1 + 11.7) * 43758.5453;
  return value - Math.floor(value);
};
