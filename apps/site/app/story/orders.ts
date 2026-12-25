import { density } from "./cutType.ts";
import { between, type Colour, paint, roundShadow, type Shadow } from "./ink.ts";
import { type Card, cardAt, laneIn, laneOut, type Lanes, lanesAt, orderAt, place } from "./lanesLayout.ts";
import { type Spring, spring } from "./motion.ts";
import { between as during, clamp, mix, part, settle, smooth } from "./numbers.ts";
import { MONO, SANS, type Scene } from "./scene.ts";
import { ORDER, ORDER_KEY } from "./session.ts";
import { CHARGE, KEY_TURNS, POUR, RISE } from "./timeline.ts";

/*
 * One order reaches Stripe twice, from checkout and from the retry worker. A round sends both and
 * then rests. Turning the key on or off
 * sends the same order again, so that only the key makes the difference.
 */

const ROUND = 26;
const LANE = 68;
/** The retry worker comes half a second later. */
const LATER = 0.5;
const TRAVEL = 1.25;

type Order = {
  lane: 0 | 1;
  round: number;
  born: number;
  way: number;
  withKey: boolean;
  passed: boolean;
  arrived: number | null;
  /** When it was taken off the stage by a new round. */
  dropped: number | null;
};

export type Result = { text: string; tone: "" | "warn" | "ok"; shown: number; x: number; y: number; size: number };

export function createOrders(scene: Scene) {
  let orders: Order[] = [];
  let round = 0;
  let due: number | null = null;
  let twice: number | null = null;
  let flash = 0;
  let shadow: Shadow | null = null;
  const joined = spring();
  const press = spring();
  const nudge = spring();
  const sizes: [Spring, Spring] = [spring(1), spring(1)];
  const state = { key: false, touched: false };
  let card: Card = cardAt(1392, 700);
  let lanes: Lanes = lanesAt(1392, 700, card, 0);

  function turn(key: boolean) {
    const { clock } = scene.motion;
    state.key = key;
    press.speed = 46;
    // A round that has only just begun goes on, and is judged with the new key.
    const young = new Set(orders.filter((order) => order.lane === 0 && order.way < 0.3).map((order) => order.round));
    for (const order of orders) if (!young.has(order.round)) order.dropped ??= clock;
    if (!young.size) due = clock + 0.3;
  }

  function schedule(live: boolean) {
    const { motion, point } = scene;
    if (!live) {
      if (point < CHARGE[0] - 0.32 || point > CHARGE[1] + 0.3) {
        orders = [];
        twice = null;
        if (point < POUR[0] || point > RISE[1]) state.touched = false;
      }
      due = orders.length ? null : motion.clock + 0.3;
      return;
    }
    if (!state.touched) {
      const wanted = point > KEY_TURNS;
      // The double charge is seen before the scroll repairs it.
      if (wanted !== state.key && (!wanted || (twice !== null && motion.clock - twice > 0.8))) turn(wanted);
      else if (wanted !== state.key) motion.busy = true;
    }
    // The page can open in the middle of this part, after a reload or a jump.
    if (!orders.length) due ??= motion.clock + 0.3;
    if (due === null) return;
    motion.busy = true;
    if (motion.clock < due) return;
    due = null;
    round += 1;
    for (const lane of [0, 1] as const)
      orders.push({ lane, round, born: motion.clock + lane * LATER, way: 0, withKey: false, passed: false, arrived: null, dropped: null });
  }

  /** The two grooves, under everything that moves in them. */
  function grooves(depth: number) {
    const { g, ink } = scene;
    const path = new Path2D();
    const to = (along: number, across: number) => place(lanes, along, across);
    for (const lane of [0, 1]) {
      const before = laneIn(lanes, lane);
      const after = laneOut(lanes, lane, clamp(joined.at, 0, 1.06));
      const middle = (lanes.bendStart + lanes.bendEnd) / 2;
      path.moveTo(...to(-60, before));
      path.lineTo(...to(lanes.bendStart, before));
      path.bezierCurveTo(...to(middle, before), ...to(middle, after), ...to(lanes.bendEnd, after));
      path.lineTo(...to(lanes.end, after));
    }
    const [edge, floor, light] = ink.groove;
    g.save();
    g.globalAlpha = smooth(depth * 1.6);
    g.lineCap = "round";
    g.lineJoin = "round";
    g.lineWidth = LANE * depth;
    g.translate(0, 1.25);
    g.strokeStyle = light;
    g.stroke(path);
    g.translate(0, -1.25);
    for (let n = 0; n < 14; n++) {
      g.lineWidth = Math.max(1, LANE * depth - n * 0.9);
      g.strokeStyle = paint(between(edge, floor, settle(n / 13)), 1);
      g.stroke(path);
      g.translate(0, 0.32);
    }
    g.restore();
  }

  function drawOrder(order: Order, shown: number): boolean {
    const { g, motion, ink } = scene;
    const { clock } = motion;
    const age = clock - order.born;
    if (age < 0) {
      motion.busy = true;
      return true;
    }
    order.way = clamp(age / TRAVEL);
    const gone = order.dropped === null ? 0 : clamp((clock - order.dropped) / 0.2);
    if (gone >= 1) return false;
    const along = mix(-40, lanes.end, 1 - (1 - order.way) ** 1.8);
    if (!order.passed && along > (lanes.cardStart + lanes.cardEnd) / 2) {
      order.passed = true;
      if (state.key) flash = 1;
    }
    if (order.way >= 1 && order.arrived === null) {
      order.arrived = clock;
      order.withKey = state.key;
      if (order.lane) {
        if (state.key) nudge.speed = 190;
        else twice ??= clock;
      }
      sizes[order.lane].at = 0.82;
    }
    const since = order.arrived === null ? -1 : clock - order.arrived;
    if (since < 0.8 || gone) motion.busy = true;
    const alpha = (1 - gone) * shown;
    if (alpha <= 0) return true;

    let [x, y] = orderAt(lanes, order.lane, along, clamp(joined.at, 0, 1.06));
    if (since >= 0 && lanes.down) y += nudge.at;
    else if (since >= 0) x += nudge.at;
    const again = since >= 0 && order.lane === 1;
    const tone: Colour = again ? (order.withKey ? ink.ok : ink.warn) : ink.ink;
    const squash = since >= 0 && since < 0.5 ? 0.1 * Math.exp(-since * 9) * Math.cos(since * 26) * (lanes.down ? -1 : 1) : 0;
    const size = mix(1, 0.7, gone);
    const circle = (r: number) => {
      g.beginPath();
      g.arc(0, 0, r, 0, 7);
    };
    g.save();
    g.globalAlpha = alpha;
    g.translate(x, y);
    g.scale(size * (1 - squash), size * (1 + squash));
    shadow = roundShadow(ink, ROUND, density(), shadow);
    g.drawImage(shadow.image, -shadow.size / 2, 7 - shadow.size / 2, shadow.size, shadow.size);
    circle(ROUND);
    g.fillStyle = paint(ink.paper, 1);
    g.fill();
    g.lineWidth = 1;
    g.strokeStyle = paint(ink.ink, ink.rim);
    g.stroke();
    const filled = since < 0 ? 0 : clamp(since / 0.26);
    if (filled) {
      circle(ROUND * mix(0.2, 1, settle(filled)));
      g.fillStyle = paint(tone, 1);
      g.fill();
    }
    g.font = `500 19px ${SANS}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = paint(filled > 0.4 ? ink.onTone : ink.ink, 1);
    g.fillText(ORDER, 0, 0.5);
    if (again && order.withKey && since < 0.7) {
      circle(ROUND + 26 * settle(since / 0.7));
      g.lineWidth = 2;
      g.strokeStyle = paint(ink.ok, 0.5 * (1 - since / 0.7));
      g.stroke();
    }
    g.restore();
    if (state.key && order.passed && since < 0 && !lanes.down) {
      const seen = clamp((along - lanes.cardEnd - ROUND) / 40) * clamp((lanes.end - along) / 60) * shown;
      g.font = '14px "IBM Plex Mono"';
      g.textAlign = "center";
      g.fillStyle = paint(ink.ink, 0.75 * seen);
      g.fillText(ORDER_KEY, x, y + (order.lane ? 1 : -1) * (LANE / 2 + 18));
    }
    return true;
  }

  return {
    state,
    get card() { return card; },
    get lanes() { return lanes; },
    get sides(): [number, number] { return [laneIn(lanes, 0), laneIn(lanes, 1)]; },
    get asks() { return !state.touched && !state.key && twice !== null; },
    get dip() { return press.at; },
    get flash() { return flash; },
    get key() { return clamp(joined.at); },
    turn(key: boolean) {
      state.touched = true;
      turn(key);
    },

    move() {
      const { motion, width, height, point } = scene;
      card = cardAt(width, height);
      lanes = lanesAt(width, height, card, (part(point, POUR) - 0.62) / 0.38);
      motion.pull(joined, state.key ? 1 : 0, 90, 0.78);
      motion.pull(press, 0, 420, 0.42);
      motion.pull(nudge, 0, 300, 0.35);
      flash = motion.approach(flash, 0, 4);
      sizes.forEach((size) => motion.pull(size, 1, 260, 0.5));
    },

    draw() {
      const { point } = scene;
      const depth = smooth((part(point, POUR) - 0.22) / 0.4) * (1 - smooth((part(point, RISE) - 0.3) / 0.4));
      if (depth > 0) grooves(depth);
      return () => {
        schedule(point > CHARGE[0] - 0.06 && point < CHARGE[1] + 0.1);
        const shown = during(point, CHARGE[0] - 0.22, CHARGE[0] - 0.08, CHARGE[1], CHARGE[1] + 0.2);
        orders = orders.filter((order) => drawOrder(order, shown));
      };
    },

    /** What stands at the end of the two lanes. */
    results(): [Result, Result] {
      const { point, width } = scene;
      const shown = during(point, CHARGE[0] - 0.22, CHARGE[0] - 0.08, CHARGE[1], CHARGE[1] + 0.2);
      const there = [0, 1].map((lane) => orders.some((o) => o.lane === lane && o.arrived !== null && o.dropped === null));
      const once = state.key && there[1];
      return [0, 1].map((lane) => {
        const [x, y] = place(lanes, lanes.end, laneOut(lanes, lane, clamp(joined.at, 0, 1.06)));
        return {
          text: lane ? "Charged again" : once ? "Charged once" : "Charged",
          tone: lane ? "warn" : once ? "ok" : "",
          shown: there[lane] && !(lane && state.key) ? shown : 0,
          x: lanes.down ? x : x + (width < 1132 ? 40 : 60) + nudge.at * 0.5,
          y: lanes.down ? y + 40 : y,
          size: sizes[lane].at,
        };
      }) as [Result, Result];
    },
  };
}

export type Orders = ReturnType<typeof createOrders>;
