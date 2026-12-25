import { KEY_LINE } from "./lines.ts";
import { clamp } from "./numbers.ts";
import { findProps } from "./props.ts";
import { CHANGED_FILES } from "./session.ts";
import { changesOf } from "./filesLayout.ts";
import { createStage } from "./stage.ts";
import { POUR, REST, RISE } from "./timeline.ts";

/*
 * Plays the story: the scroll, the pointer and the keyboard say where it is, and a frame is painted
 * for as long as something moves. When nothing does, nothing runs.
 */

const FONTS = ['12px "IBM Plex Mono"', '500 14px "Instrument Sans"', '520 100px "Instrument Sans"'];
/** Moments that are painted once before the reader is there, so that nothing is left to prepare. */
const REHEARSED = [0.1, 0.9, 1.6, 2.1, 2.7, 3.5, 4.6, 5.7];
const whenIdle = (work: () => void) =>
  "requestIdleCallback" in window ? requestIdleCallback(work, { timeout: 150 }) : setTimeout(work, 30);

export async function play(track: HTMLElement): Promise<() => void> {
  await Promise.allSettled(FONTS.map((font) => document.fonts.load(font)));
  const page = track.parentElement!;
  const props = findProps(track);
  const name = page.querySelector<HTMLElement>(".ending-name")!;
  const stage = createStage(props, page.querySelector<HTMLCanvasElement>(".fall")!, name);
  const { scene, files, orders, record, fall } = stage;
  const { motion, pointer } = scene;
  const ended = new AbortController();
  const { signal } = ended;

  const stick = () => parseFloat(getComputedStyle(props.pin).top) || 0;
  let top = stick();
  const unit = () => (track.offsetHeight - props.pin.offsetHeight) / stage.end;
  const scrolled = () => top - track.getBoundingClientRect().top;

  let started = false;
  let request = 0;
  let before = 0;
  let released = 0;
  let drawnOutside = false;

  function frame(now: number) {
    request = 0;
    motion.seconds = clamp((now - before) / 1000, 0, 0.05);
    motion.clock += motion.seconds;
    motion.quiet += motion.seconds;
    motion.busy = false;
    before = now;

    const way = scrolled();
    const goal = clamp(way / unit(), 0, stage.end);
    if (Math.abs(goal - released) > 0.04) {
      // The scroll takes the story back from the pointer.
      released = goal;
      pointer.leads = false;
      if (!drag.on) record.state.hand = null;
      if (goal > POUR[0]) files.hold(null);
    }
    scene.point = motion.approach(scene.point, goal, 11);
    const box = props.pin.getBoundingClientRect();
    const seen = box.bottom > -40 && box.top < innerHeight + 40;
    const past = way - unit() * stage.end;
    if (seen || !drawnOutside) stage.draw(past);
    drawnOutside = !seen;
    if (past > 0 || !seen) fall.draw(past, props.stage);
    else fall.draw(0, props.stage);
    if (motion.busy) request = requestAnimationFrame(frame);
  }

  /** Something happened. */
  function wake() {
    motion.quiet = 0;
    if (request || !started) return;
    before = performance.now();
    request = requestAnimationFrame(frame);
  }

  /* the pointer */
  const drag = { on: false, from: null as null | { x: number; y: number } };
  const last = { x: -1, y: -1 };
  const recording = () => scene.point > RISE[1];
  const place = (event: PointerEvent) => {
    const box = props.canvas.getBoundingClientRect();
    pointer.x = event.clientX - box.left;
    pointer.y = event.clientY - box.top;
    pointer.inside = true;
  };
  /** The line with the key answers like the switch beside it. */
  const onKey = () => {
    const { card } = orders;
    if (scene.point < POUR[1] || scene.point > RISE[0]) return false;
    const x = pointer.x - card.x - card.pad - card.frame.x;
    return x > 0 && x < card.frame.w && Math.abs(pointer.y - card.y - card.h / 2 - card.lift) < card.line / 2;
  };
  const turnKey = () => {
    orders.turn(!orders.state.key);
    props.told.textContent = orders.state.key ? "With the key, the customer is charged once." : "Without the key, the customer is charged twice.";
    wake();
  };
  const listen = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    kind: K,
    then: (event: HTMLElementEventMap[K]) => void,
  ) => target.addEventListener(kind, then, { signal });

  listen(props.stage, "pointerdown", (event) => {
    place(event);
    if (event.pointerType !== "mouse" && recording()) drag.from = { x: event.clientX, y: event.clientY };
    wake();
  });
  listen(props.stage, "pointermove", (event) => {
    // A page that scrolls under a resting pointer sends moves too.
    if (event.screenX === last.x && event.screenY === last.y) return;
    Object.assign(last, { x: event.screenX, y: event.screenY });
    place(event);
    pointer.leads = true;
    if (event.pointerType === "mouse") files.hold(null);
    if (drag.from && !drag.on) {
      const across = Math.abs(event.clientX - drag.from.x);
      // A finger that goes up or down scrolls the page. Only one that goes sideways takes the handle.
      if (across > 6 && across > Math.abs(event.clientY - drag.from.y)) {
        drag.on = true;
        props.stage.setPointerCapture(event.pointerId);
      }
    }
    if (recording() && (drag.on || event.pointerType === "mouse"))
      record.state.hand = clamp((pointer.x - record.line.start) / (record.line.end - record.line.start));
    props.stage.style.cursor = onKey() ? "pointer" : "";
    wake();
  });
  for (const kind of ["pointerup", "pointercancel"] as const)
    listen(props.stage, kind, () => Object.assign(drag, { on: false, from: null }));
  listen(props.stage, "pointerleave", () => {
    pointer.inside = pointer.leads = false;
    wake();
  });
  listen(props.stage, "click", (event) => {
    place(event);
    if (props.toggle.contains(event.target as Node) || onKey()) turnKey();
  });
  listen(name, "pointermove", (event) => {
    const box = name.getBoundingClientRect();
    Object.assign(fall.pointer, { x: event.clientX - box.left, y: event.clientY - box.top, inside: true });
    wake();
  });
  listen(name, "pointerleave", () => {
    fall.pointer.inside = false;
    wake();
  });

  /* the keyboard */
  const goTo = (point: number) => {
    if (Math.abs(scene.point - point) > 0.7) scrollTo({ top: scrollY - scrolled() + point * unit() });
    wake();
  };
  const reached = (element: HTMLElement, point: number) =>
    listen(element, "focus", () => element.matches(":focus-visible") && goTo(point));
  props.files.forEach((element, n) => {
    const changes = changesOf(CHANGED_FILES[n].lines);
    const first = CHANGED_FILES[n].name === "ChargeService.ts" ? changes.findIndex((at) => at > KEY_LINE - 8) : 0;
    const open = () => {
      files.hold(n, changes[Math.max(0, first)]);
      wake();
    };
    reached(element, REST.files);
    listen(element, "focus", () => element.matches(":focus-visible") && open());
    listen(element, "click", open);
    listen(element, "blur", () => {
      files.hold(null);
      wake();
    });
    listen(element, "keydown", (event) => {
      const by = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (!by || !files.held) return;
      event.preventDefault();
      files.hold(n, changes[clamp(changes.indexOf(files.held.at) + by, 0, changes.length - 1)]);
      wake();
    });
  });
  reached(props.toggle, REST.charge);
  reached(props.handle, REST.record);
  listen(props.handle, "keydown", (event) => {
    const by = { ArrowLeft: -0.04, ArrowDown: -0.04, ArrowRight: 0.04, ArrowUp: 0.04, Home: -1, End: 1 }[event.key];
    if (!by) return;
    event.preventDefault();
    record.state.hand = clamp((record.state.hand ?? record.position) + by);
    wake();
  });

  /* the page */
  const sizeNow = () => [props.stage.clientWidth, props.stage.clientHeight, name.clientWidth, page.clientHeight].join();
  let size = "";
  const settle = () => {
    size = sizeNow();
    top = stick();
    return stage.measure() ? stage.settle : [];
  };
  const resize = () => {
    if (sizeNow() === size) return;
    for (const part of settle()) part();
    drawnOutside = false;
    wake();
  };
  addEventListener("scroll", wake, { signal, passive: true });
  const sizes = new ResizeObserver(resize);
  const theme = new MutationObserver(() => {
    stage.repaint();
    drawnOutside = false;
    wake();
  });
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });

  /** One piece of work at a time, so that the page goes on scrolling. */
  const prepare = (parts: (() => void)[], moments: number[]) => {
    if (signal.aborted) return;
    if (parts.length) parts[0]();
    else if (!moments.length || props.pin.getBoundingClientRect().top < innerHeight) return start();
    else {
      scene.point = moments[0];
      motion.seconds = 0.016;
      stage.draw(0);
    }
    whenIdle(() => prepare(parts.slice(1), parts.length ? moments : moments.slice(1)));
  };
  const start = () => {
    started = true;
    for (const element of [props.stage, name, page]) sizes.observe(element);
    scene.point = released = clamp(scrolled() / unit(), 0, stage.end);
    track.dataset.ready = "";
    drawnOutside = false;
    wake();
  };
  prepare(settle(), REHEARSED);

  return () => {
    ended.abort();
    sizes.disconnect();
    theme.disconnect();
    cancelAnimationFrame(request);
    delete track.dataset.ready;
    page.removeAttribute("data-landing");
  };
}
