/*
 * What reading one command may cost. Every reader of commands counts here what it does, and all that
 * is asked about one command counts together, so that none of them can hold the daemon, not even
 * where one is slow for a text that nobody thought of. A step is a letter that is looked at, or a
 * turn of a loop. No clock is asked: the same command is stored alike on every computer.
 */

/** A command of any length may take so many. An ordinary one takes less than a hundredth. */
const LEAST = 20_000_000;
/** A longer one takes more, as each of its letters is read many times. */
const FOR_A_LETTER = 100;
/** No shell can be given a longer command than about this. */
const MOST_LETTERS = 1_000_000;

let left = Number.POSITIVE_INFINITY;

export class TooManySteps extends Error {}

/** Counts steps, and throws when the command has taken all that it may. */
export function spend(steps: number): void {
  left -= steps;
  if (left < 0) throw new TooManySteps('This command takes too long to read.');
}

/**
 * Reads a command, or what it printed, with a bound to the steps. What is read within counts for the
 * one around it, and once all are taken nothing more of that command can be read.
 */
export function withinSteps<T>(length: number, read: () => T): T {
  if (left !== Number.POSITIVE_INFINITY) return read();
  left = LEAST + FOR_A_LETTER * Math.min(length, MOST_LETTERS);
  try {
    const found = read();
    // A reader within may have caught that all are taken. What it found is not the whole then.
    spend(0);
    return found;
  } finally {
    left = Number.POSITIVE_INFINITY;
  }
}
