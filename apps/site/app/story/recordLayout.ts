import { clamp, scatter } from "./numbers.ts";
import { type ChangedFile, CHANGED_FILES, TESTED_AFTER, TESTS } from "./session.ts";

/*
 * The record of the session as a row of strokes: one for every changed line, up when it is new and
 * down when it is gone, and one for every test, in the order in which they happened.
 */

export type Tone = "ink" | "ok" | "warn";

export type Stroke = {
  /** Which group it belongs to: two files, the tests, two files. */
  group: number;
  up: number;
  down: number;
  tone: Tone;
  chance: number;
};

/** The stand-in for Stripe has the name of the real thing, so its folder is said with it. */
const nameOf = ({ name, folder }: ChangedFile) => (folder.endsWith("__mocks__") ? `__mocks__/${name}` : name);

export const GROUPS = [
  ...CHANGED_FILES.slice(0, TESTED_AFTER).map(nameOf),
  `${TESTS} tests`,
  ...CHANGED_FILES.slice(TESTED_AFTER).map(nameOf),
];
const TEST_GROUP = TESTED_AFTER;
/** The group of the last code file. Changing it is what takes the sentence apart. */
const CODE_GROUP = CHANGED_FILES.length;
const TEST_HEIGHT = 11;

/** Every stroke, with its height for a stage where the longest line is `tall` high. */
export function strokes(tall: number): Stroke[] {
  const all: Stroke[] = [];
  for (let n = 0; n < GROUPS.length; n++) {
    if (n === TEST_GROUP) {
      for (let i = 0; i < TESTS; i++)
        all.push({ group: n, up: TEST_HEIGHT, down: TEST_HEIGHT, tone: "ok", chance: scatter(i + 71) });
      continue;
    }
    for (const line of CHANGED_FILES[n > TEST_GROUP ? n - 1 : n].lines) {
      if (line[0] === " ") continue;
      const height = 5 + clamp((line.length - 1) / 62) * tall;
      all.push({
        group: n,
        up: line[0] === "+" ? height : 0,
        down: line[0] === "-" ? height : 0,
        // A document that changed later does not make the tests old. Code does.
        tone: n === CODE_GROUP ? "warn" : "ink",
        chance: scatter(all.length),
      });
    }
  }
  return all;
}

export type Track = {
  start: number;
  end: number;
  step: number;
  xs: number[];
  /** First and last stroke of each group. */
  spans: [number, number][];
};

/** Below this width the stage is that of a phone. */
export const PHONE = 780;
/** A stage between a phone and a wide one. */
export const isTight = (width: number) => width >= PHONE && width < 1132;

/** Spreads the strokes over a stage of this width. */
export function track(width: number, all: readonly Stroke[]): Track {
  const small = width < PHONE;
  const start = small ? 24 : 60;
  const end = width - start;
  const gap = small ? 10 : 50;
  // On a wide stage the last name and the claim stand side by side behind the last stroke.
  const tail = small ? 8 : isTight(width) ? 150 : 230;
  // Two names side by side need a little more room on a middle-sized stage.
  const extra = isTight(width) ? 18 : 0;
  const step = (end - start - tail - gap * (GROUPS.length - 1) - extra) / all.length;
  const xs: number[] = [];
  const spans: [number, number][] = [];
  let x = start;
  all.forEach((stroke, n) => {
    if (n > 0 && all[n - 1].group !== stroke.group) x += gap + (stroke.group === TEST_GROUP ? extra : 0);
    xs.push(x);
    if (!spans[stroke.group]) spans[stroke.group] = [x, x];
    spans[stroke.group][1] = x;
    x += step;
  });
  return { start, end, step, xs, spans };
}

/** Where the handle rests: after the tests, before the first later change. */
export const restOf = ({ start, end, spans }: Track) =>
  ((spans[TEST_GROUP][1] + spans[TEST_GROUP + 1][0]) / 2 - start) / (end - start);

/** The rows of the claim on a stage of this width. A wide one has a single row, which the tests fill from left to right. */
export function rowsOfClaim<Way extends { size: number }>(ways: readonly Way[], width: number): Way {
  if (width >= PHONE) return ways[0];
  // Another row has to be worth it.
  return ways.reduce((best, way) => (way.size > best.size * 1.05 ? way : best));
}

/** So many changed lines of the last code file take the word "pass." apart. */
const BREAKS_AT = 12;
export const isBroken = ({ broken }: Pick<Status, "broken">) => broken >= BREAKS_AT;

/** A piece of the sentence: `weak` in the word that a later change takes apart, `turn` its own chance. */
export type Piece = { weak: boolean; turn: number };

/**
 * What a piece of the sentence does. `place` is where it stands in the sentence and `passed` the share
 * of the tests that have passed, both 0 to 1. `broke` is how far the word has come apart.
 */
export function pieceAt({ weak, turn }: Piece, place: number, passed: number, broke: number) {
  if (passed < 1 && passed <= place * 0.96 + 0.02) return "waits";
  return weak && turn < clamp((broke - 0.3) / 0.7) * 0.45 ? "falls out" : "holds";
}

/** The places of the handle that say something new, 0 to 1, for the arrow keys. */
export function stopsOf(line: Track): number[] {
  const after = (group: number) => (line.spans[group][1] + 0.5 - line.start) / (line.end - line.start);
  return [0, after(0), after(1), restOf(line), after(TEST_GROUP + 1), 1];
}

export type Status = {
  passed: number;
  /** Lines of the last code file that have changed by then. */
  broken: number;
  text: string;
  spoken: string;
  tone: Tone | "muted";
};

const WORDS = ["no", "one", "two"];

/** What the record says with the handle at `position`, 0 to 1. */
export function statusAt(position: number, line: Track, all: readonly Stroke[]): Status {
  const x = line.start + (line.end - line.start) * position;
  let passed = 0;
  let broken = 0;
  let last = -1;
  all.forEach(({ group }, n) => {
    if (position <= 0 || line.xs[n] > x) return;
    if (group === TEST_GROUP) passed++;
    else if (group === CODE_GROUP) broken++;
    last = group;
  });
  const changed = Math.max(0, last - TEST_GROUP);
  if (!passed) {
    const files = `${WORDS[last + 1]} ${last ? "files" : "file"} changed`;
    const spoken = last < 0 ? "before the first change" : `${files}, no test run yet`;
    return { passed, broken, text: "No test run yet", spoken, tone: "muted" };
  }
  if (passed < TESTS)
    return {
      passed,
      broken,
      text: `${passed} of ${TESTS} passed`,
      spoken: `${passed} of ${TESTS} tests passed`,
      tone: "ok",
    };
  if (!changed)
    return {
      passed,
      broken,
      text: `${TESTS} of ${TESTS} passed`,
      spoken: `all ${TESTS} tests passed, no file changed after them`,
      tone: "ok",
    };
  const files = `${changed === 1 ? "file" : "files"} changed after the tests`;
  return {
    passed,
    broken,
    text: `${changed} ${files}`,
    spoken: `all ${TESTS} tests passed, ${WORDS[changed]} ${files}`,
    tone: broken ? "warn" : "muted",
  };
}
