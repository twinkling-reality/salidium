import { clamp, scatter } from "./numbers.ts";
import { CHANGED_FILES, TESTED_AFTER, TESTS } from "./session.ts";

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

export const GROUPS = [
  ...CHANGED_FILES.slice(0, TESTED_AFTER).map((file) => file.name),
  `${TESTS} tests`,
  ...CHANGED_FILES.slice(TESTED_AFTER).map((file) => file.name),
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
    const later = n > TEST_GROUP;
    for (const line of CHANGED_FILES[later ? n - 1 : n].lines) {
      if (line[0] === " ") continue;
      const height = 5 + clamp((line.length - 1) / 62) * tall;
      all.push({
        group: n,
        up: line[0] === "+" ? height : 0,
        down: line[0] === "-" ? height : 0,
        tone: later ? "warn" : "ink",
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

/** Spreads the strokes over a stage of this width. */
export function track(width: number, all: readonly Stroke[]): Track {
  const small = width < 780;
  const start = small ? 18 : 60;
  const end = width - start;
  const gap = small ? 10 : 50;
  const tail = small ? 8 : 150;
  // Two names side by side need a little more room on a middle-sized stage.
  const extra = small || width > 1131 ? 0 : 18;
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

export type Status = {
  passed: number;
  /** Lines of the last code file that have changed by then. */
  broken: number;
  text: string;
  spoken: string;
  tone: Tone | "muted";
};

const WORDS = ["No", "One", "Two"];

/** What the record says with the handle at `position`, 0 to 1. */
export function statusAt(position: number, line: Track, all: readonly Stroke[]): Status {
  const x = line.start + (line.end - line.start) * position;
  let passed = 0;
  let broken = 0;
  let changed = 0;
  let seen = -1;
  all.forEach((stroke, n) => {
    if (line.xs[n] > x) return;
    if (stroke.group === TEST_GROUP) passed++;
    else if (stroke.group === CODE_GROUP) broken++;
    if (stroke.group > TEST_GROUP && stroke.group !== seen) {
      seen = stroke.group;
      changed++;
    }
  });
  if (!passed) return { passed, broken, text: "No test run yet", spoken: "before the tests", tone: "muted" };
  if (passed < TESTS)
    return {
      passed,
      broken,
      text: `${passed} of ${TESTS} passed`,
      spoken: `during the tests, ${passed} of ${TESTS} passed`,
      tone: "ok",
    };
  if (!changed)
    return {
      passed,
      broken,
      text: `${TESTS} of ${TESTS} passed`,
      spoken: `after ${TESTS} tests, all passed, nothing changed since`,
      tone: "ok",
    };
  const files = `${changed === 1 ? "file" : "files"} changed since`;
  return {
    passed,
    broken,
    text: `${changed} ${files}`,
    spoken: `after ${TESTS} tests, ${WORDS[changed].toLowerCase()} ${files}`,
    tone: "warn",
  };
}
