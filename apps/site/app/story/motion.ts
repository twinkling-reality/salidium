import { approach } from "./numbers.ts";

export type Spring = { at: number; speed: number };
export const spring = (at = 0): Spring => ({ at, speed: 0 });

/**
 * Time, and whether anything still moves. Whatever changes from frame to frame goes through here.
 * When a whole frame passes without `busy`, the story stops computing until somebody does something.
 */
export class Motion {
  /** Length of this frame, time since the start, and since the reader last did something. */
  seconds = 0;
  clock = 0;
  quiet = 0;
  busy = false;

  /** Within `enough` of the goal it is there. For pixels that is more than for shares. */
  approach(now: number, goal: number, rate: number, enough = 0.0005): number {
    const next = approach(now, goal, this.seconds, rate, enough);
    if (next !== goal) this.busy = true;
    return next;
  }

  /** `strength` is how hard it pulls. With `damping` below 1 it goes too far and settles. */
  pull(spring: Spring, goal: number, strength: number, damping = 0.6): number {
    const half = this.seconds / 2;
    const drag = 2 * Math.sqrt(strength) * damping;
    for (let step = 0; step < 2; step++) {
      spring.speed += ((goal - spring.at) * strength - spring.speed * drag) * half;
      spring.at += spring.speed * half;
    }
    if (Math.abs(goal - spring.at) < 0.002 && Math.abs(spring.speed) < 0.02) {
      spring.at = goal;
      spring.speed = 0;
    } else this.busy = true;
    return spring.at;
  }
}
