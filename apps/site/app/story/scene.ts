import type { Bars, Ink } from "./ink.ts";
import type { Motion } from "./motion.ts";

/** What every part of the story draws with. The stage owns it and renews it for each frame. */
export type Scene = {
  g: CanvasRenderingContext2D;
  width: number;
  height: number;
  /** A phone: the lanes go down the stage. */
  small: boolean;
  /** Little height: the record stands closer together. */
  low: boolean;
  /** How far the story is, in the steps of `timeline.ts`. */
  point: number;
  motion: Motion;
  ink: Ink;
  /** Bars on the stage, and bars on the white shape above it. */
  below: Bars;
  above: Bars;
  /** `inside` the stage, and in the `lead` from its last move until the page is scrolled. */
  pointer: { x: number; y: number; inside: boolean; leads: boolean };
};

export const MONO = '"IBM Plex Mono", ui-monospace, monospace';
export const SANS = '"Instrument Sans", system-ui, sans-serif';
