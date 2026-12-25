import { between, mix, part, smooth } from "./numbers.ts";

/*
 * What happens when. The unit is one step of the scroll: the story is `LENGTH` steps long. Between
 * two rests, everything on the stage turns into the next thing.
 */

export type Span = readonly [number, number];

/** The code that goes past gathers into the four changed files. */
export const GATHER: Span = [0.4, 1.4];
/** Two of the files are read, one after the other. */
export const READ: Span = [1.4, 2.35];
/** All lines but three pour out into the two lanes. */
export const POUR: Span = [2.35, 3.05];
/** Checkout and the retry worker charge the same order, without the key and with it. */
export const CHARGE: Span = [3.05, 4.25];
/** The lines rise and become the sentence and its record. */
export const RISE: Span = [4.25, 4.95];
/** The record is played: the tests, then two files that changed after them. */
export const PLAY: Span = [5.15, 6.12];
export const LENGTH = 6.3;

/** Where the page goes when a control is reached with the keyboard. */
export const REST = { files: 1.6, charge: 3.5, record: 5.5 };
/** Where that control is fully shown. */
export const SHOWN: { [Part in keyof typeof REST]: Span } = {
  files: [GATHER[1], POUR[0]],
  charge: [POUR[1], RISE[0]],
  record: [RISE[1], LENGTH],
};

/** From here on, turning the key on is what the scroll does by itself. */
export const KEY_TURNS = mix(...CHARGE, 0.52);

/** How much of each of the three sentences under the stage is seen. */
export function sentencesAt(point: number): [number, number, number] {
  return [
    between(point, GATHER[0] + 0.55, GATHER[1], POUR[0] + 0.1, POUR[0] + 0.4),
    between(point, POUR[0] + 0.45, POUR[1], RISE[0] + 0.1, RISE[0] + 0.4),
    smooth((point - RISE[0] - 0.45) / 0.35),
  ];
}

/** Which stop of the reading the scroll is at. */
export const stopAt = (point: number, stops: number) =>
  Math.min(stops - 1, Math.floor(part(point, READ) * stops));

/**
 * Where the scroll puts the handle of the record, 0 to 1. It walks through the tests, rests between
 * them and the first later change, and then goes on to the end.
 */
export function handleAt(point: number, rest: number): number {
  const played = part(point, PLAY);
  if (played < 0.58) return (rest * smooth((played / 0.58) * 0.85)) / smooth(0.85);
  return mix(rest, 1, smooth((played - 0.72) / 0.28));
}
