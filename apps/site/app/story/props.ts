import type { Files } from "./files.ts";
import { laneIn } from "./lanesLayout.ts";
import { clamp, mix, part, smooth } from "./numbers.ts";
import type { Orders } from "./orders.ts";
import type { Record } from "./record.ts";
import { isTight } from "./recordLayout.ts";
import type { Scene } from "./scene.ts";
import { GATHER, POUR, RISE, sentencesAt } from "./timeline.ts";
import { CHANGES } from "./words.ts";

/* What stands on the stage as a real element: the names of the files, the switch, the slider, words. */

export type Props = ReturnType<typeof findProps>;

export function findProps(track: HTMLElement) {
  const all = (name: string) => [...track.querySelectorAll<HTMLElement>(name)];
  const one = (name: string) => track.querySelector<HTMLElement>(name)!;
  return {
    pin: one(".story-pin"),
    stage: one(".story-stage"),
    canvas: track.querySelector<HTMLCanvasElement>(".story-stage canvas")!,
    files: all(".story-file"),
    senders: all(".story-sender"),
    results: all(".story-result"),
    toggle: one(".story-switch"),
    groups: all(".story-group"),
    handle: one(".story-handle"),
    told: one("[data-outcome]"),
    sentences: all(".story-sentences .story-line"),
    path: one(".story-path"),
    note: one(".story-note"),
  };
}

const move = (element: HTMLElement, x: number, y: number, more = "") => {
  element.style.transform = `translate(${x.toFixed(2)}px,${y.toFixed(2)}px)${more}`;
};
const show = (element: HTMLElement, alpha: number) => {
  element.style.opacity = alpha.toFixed(3);
};
/** Shown, and only when it is really there does it answer the pointer. */
const offer = (element: HTMLElement, alpha: number, can = true) => {
  show(element, alpha);
  element.style.pointerEvents = can && alpha > 0.5 ? "auto" : "none";
};
const say = (element: HTMLElement, text: string) => {
  if (element.textContent !== text) element.textContent = text;
};
const tell = (element: HTMLElement, name: string, value: string) => {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
};

export function placeProps(props: Props, scene: Scene, files: Files, orders: Orders, record: Record, name: string, shown: number) {
  const { point, width, small, low } = scene;
  const gathered = part(point, GATHER);
  const poured = part(point, POUR);
  const risen = part(point, RISE);

  const named = smooth((gathered - 0.7) / 0.3) * (1 - smooth(poured * 5));
  props.files.forEach((element, n) => {
    const { x, w, open } = files.files[n];
    const waits = files.opened < 0;
    // A name fades while its file is getting wider or narrower.
    const slides = waits ? 0 : smooth(9 * open * (1 - open) - 0.3);
    move(element, x, 0);
    element.style.width = `${w.toFixed(1)}px`;
    offer(element, named * (small ? smooth((open - 0.5) / 0.4) : mix(0.7, 1, waits ? 1 : open) * (1 - slides)), !small);
    element.setAttribute("aria-expanded", String(n === files.opened));
    show(element.lastElementChild as HTMLElement, waits ? 1 : smooth((w - 210 * Math.min(1, width / 1392)) / 60));
  });

  const { card, lanes, dip } = orders;
  const sent = smooth((poured - 0.6) / 0.4) * (1 - smooth(risen * 4));
  props.senders.forEach((element, n) => {
    show(element, sent);
    if (small) move(element, laneIn(lanes, n), 14, " translateX(-50%)");
    else move(element, width * (width < 1132 ? 0.03 : 0.04), lanes.axis + (n ? 1 : -1) * (card.h / 2 + 18) - (n ? 0 : 24));
  });

  offer(props.toggle, smooth((poured - 0.82) / 0.18) * (1 - smooth(risen * 5)));
  props.toggle.setAttribute("aria-checked", String(orders.state.key));
  props.stage.classList.toggle("is-asking", orders.asks);
  const [switchX, switchY] = card.lift
    ? [card.x + card.w - 70, card.y + card.h - 54 + dip]
    : [card.x + card.w - card.pad - 42, card.y + card.h / 2 - 22 + dip * 1.1];
  move(props.toggle, switchX, switchY);

  orders.results().forEach(({ text, tone, shown: there, x, y, size }, n) => {
    const element = props.results[n];
    say(element, text);
    element.className = `story-result${tone && ` is-${tone}`}`;
    show(element, there);
    // Letters set wider by the reader need a second line sooner than the edge of the stage.
    element.style.maxWidth = `${Math.round(small ? 2 * Math.min(lanes.apart, x) : width - x) - 8}px`;
    move(element, x, y, `${small ? " translateX(-50%)" : " translateY(-50%)"} scale(${size.toFixed(3)})`);
  });

  const { line, base, status, x: handle } = record;
  const recorded = smooth((risen - 0.74) / 0.26) * shown;
  offer(props.handle, recorded);
  move(props.handle, handle, base);
  // Once, where the handle comes to rest, and not on its way there.
  if (record.resting) {
    tell(props.handle, "aria-valuenow", String(Math.round(record.position * 100)));
    tell(props.handle, "aria-valuetext", status.spoken);
  }
  if (!orders.state.touched) say(props.told, "");
  // Behind the names stands the claim, at the end of the session. There the agent made it.
  const groups = line.spans.length;
  const reached = handle >= line.end - 6 ? groups : line.spans.findLastIndex(([start]) => handle >= start);
  props.groups.forEach((element, n) => {
    // A phone has room for one name at a time: the one the handle is at.
    const there = small ? n === Math.max(0, reached) : true;
    show(element, there ? recorded * (n <= reached ? 1 : 0.7) : 0);
    const y = base + (low ? 66 : 104);
    if (n === groups) return move(element, line.end, y + (isTight(width) ? 20 : 0), " translateX(-100%)");
    const [start] = line.spans[n];
    move(element, small ? clamp(start, line.start, line.end - element.textContent!.length * 7.3) : start, y);
  });
  const room = line.spans[1][0] - line.spans[0][0];
  show(props.groups[0].lastElementChild as HTMLElement, small || room > 206 ? 1 : 0);

  sentencesAt(point).forEach((alpha, n) => {
    show(props.sentences[n], alpha * (n === 2 ? shown : 1));
    move(props.sentences[n], 0, (1 - alpha) * 10);
  });
  show(props.path, 1 - smooth(gathered * 4));
  if (name) say(props.path, name);
  if (files.opened >= 0) say(props.note, CHANGES[files.opened]);
  show(props.note, files.opened < 0 ? 0 : named * smooth((files.files[files.opened].open - 0.6) / 0.4));
}
