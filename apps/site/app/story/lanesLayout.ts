import { clamp, glide, mix } from "./numbers.ts";

/*
 * Two lanes to Stripe, one from checkout and one from the retry worker. The card with the switch
 * lies over them. With the key on, they run into one behind it. On a phone they go down the stage.
 */

export type Card = {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Room to the left of the code, its size, and the height of one line. */
  pad: number;
  font: number;
  line: number;
  /** The frame around the line with the key. */
  frame: { x: number; w: number };
  /** How far the code stands above the middle, to leave room for the switch. */
  lift: number;
};

export function cardAt(width: number, height: number): Card {
  const box = (x: number, w: number, tall: number, pad: number, font: number, line: number) => {
    // The names of the two senders stand above and below it, in a low window too.
    const h = Math.min(tall, height - 150);
    return {
    x,
    y: height / 2 - h / 2,
    w,
    h,
    pad,
    font,
    line,
    frame: { x: -pad * 0.57, w: w - 0.075 * w },
    lift: 0,
    };
  };
  if (width < 780) {
    // As large as the longest of the three lines allows.
    const font = clamp((width - 60) / 23.9, 9.2, 18);
    const line = font * 2.29;
    const w = Math.min(width - 28, 500);
    // On a narrow one the switch stands under the code, otherwise beside its line.
    const isNarrow = w < 500;
    return {
      ...box((width - w) / 2, w, line * (isNarrow ? 6.5 : 5), isNarrow ? 16 : 34, font, line),
      y: height * 0.36,
      frame: { x: isNarrow ? -8 : -20, w: w - (isNarrow ? 16 : 28) },
      lift: isNarrow ? line * -0.63 : 0,
    };
  }
  if (width < 1133) return box(width / 2 - 370, 440, 270, 32, 14.5, 54);
  if (width < 1363) return box(width / 2 - 450, 536, 296, 42, 18, 58);
  return box(width / 2 - 516, 592, 300, 48, 20, 58);
}

export type Lanes = {
  down: boolean;
  /** The middle between the lanes, and how far each is from it. */
  axis: number;
  apart: number;
  /** Where the card begins and ends along the way. */
  cardStart: number;
  cardEnd: number;
  bendStart: number;
  bendEnd: number;
  /** Where the orders stop. */
  end: number;
};

/** How far each lane is from the middle between them. */
export const apartAt = (width: number, height: number) =>
  width < 780 ? clamp(width * 0.222, 60, 150) : Math.min(82, height * 0.2);

/** `arrived` pulls the end of the lanes in from beyond the edge, 0 to 1. */
export function lanesAt(width: number, height: number, card: Card, arrived: number): Lanes {
  const down = width < 780;
  const cardStart = down ? card.y : card.x;
  const cardEnd = cardStart + (down ? card.h : card.w);
  const stop = down
    ? height - 112
    : cardEnd + (width - cardEnd) * mix(0.34, 0.36, clamp((width - 976) / 416));
  const end = mix((down ? height : width) + 90, stop, glide(arrived));
  const bendStart = cardEnd + (down ? 6 : 14);
  return {
    down,
    axis: down ? width / 2 : height / 2,
    apart: apartAt(width, height),
    cardStart,
    cardEnd,
    bendStart,
    bendEnd: Math.min(end - 24, bendStart + (down ? 96 : 132)),
    end,
  };
}

/** The side of a lane before the bend. Lane 0 is checkout, lane 1 the retry worker. */
export const laneIn = (lanes: Lanes, lane: number) => lanes.axis + (lane ? lanes.apart : -lanes.apart);

/** And after it: `joined` is 1 when the key has made them one. */
export const laneOut = (lanes: Lanes, lane: number, joined: number) =>
  mix(laneIn(lanes, lane), lanes.axis, joined);

/** From along-and-across to the stage's x and y. */
export const place = (lanes: Lanes, along: number, across: number): [number, number] =>
  lanes.down ? [across, along] : [along, across];

/** How far along a bend its curve has crossed over, for a share of the way. */
function crossed(share: number): number {
  let low = 0;
  let high = 1;
  for (let turn = 0; turn < 12; turn++) {
    const t = (low + high) / 2;
    if (1.5 * t * (1 - t) + t ** 3 < share) low = t;
    else high = t;
  }
  const t = (low + high) / 2;
  return t * t * (3 - 2 * t);
}

/** Where an order is that has come `along` its lane. */
export function orderAt(lanes: Lanes, lane: number, along: number, joined: number): [number, number] {
  const { bendStart, bendEnd } = lanes;
  if (along < bendStart) return place(lanes, along, laneIn(lanes, lane));
  const after = laneOut(lanes, lane, joined);
  if (along > bendEnd) return place(lanes, along, after);
  const share = crossed((along - bendStart) / (bendEnd - bendStart));
  return place(lanes, along, mix(laneIn(lanes, lane), after, share));
}
