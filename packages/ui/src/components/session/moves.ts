import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { create } from 'zustand';

/** The lines of the record that open to code or to printed text. One of them is open at a time. */
const LINES = '.sp-ln-of.is-wide';
/** What can hold the place in the words while they break anew. */
const WORDS = 'h1, h2, h3, h4, p, li, pre, tr, .sp-name';

/** The files whose lines are open in the record. Their names in the words say so. */
export const useOpened = create<{ places: ReadonlySet<string> }>(() => ({ places: new Set() }));
/**
 * On a narrow window the record is one line. A press that leads into it brings the rest out. `of`:
 * the page for which that was said.
 */
export const useRecordFold = create<{ open?: boolean; of?: object }>(() => ({}));

/**
 * Whether the reader wants the record out or in, as long as this page stands. A page that rests
 * behind the gate keeps it, and another one begins anew.
 */
export function useRecordWanted(): boolean | undefined {
  const [page] = useState(() => ({}));
  const { open, of } = useRecordFold();
  useLayoutEffect(() => {
    if (useRecordFold.getState().of !== page) useRecordFold.setState({ of: page, open: undefined });
  }, [page]);
  return of === page ? open : undefined;
}
/** The line that is left of the record on a narrow window. */
const RECORD_LINE = '.sp-finding-press';

/** The two that scroll beside each other, by the titles that stand in them. */
const sheetOf = () => document.getElementById('session')?.closest<HTMLElement>('.sp-session');
const recordOf = () => document.getElementById('recorded')?.closest<HTMLElement>('.sp-record');

export const isFold = (one?: Element | null): one is HTMLDetailsElement =>
  one?.tagName === 'DETAILS';

/** The press that brings out the record, on a narrow window. On a wide one there is none. */
export const recordLine = () => recordOf()?.querySelector<HTMLElement>(RECORD_LINE) ?? undefined;
export const isRecordOut = () => recordLine()?.getAttribute('aria-expanded') === 'true';

export function noteOpened(): void {
  const open = recordOf()?.querySelectorAll('details[open][id]') ?? [];
  useOpened.setState({ places: new Set(Array.from(open, ({ id }) => id)) });
}

const mayMove = () => !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const timing = (): KeyframeAnimationOptions => {
  const style = getComputedStyle(document.documentElement);
  return {
    duration: Number.parseFloat(style.getPropertyValue('--slow')) || 0,
    easing: style.getPropertyValue('--ease-out').trim() || 'ease-out',
  };
};

interface Held {
  box: HTMLElement;
  line: Element;
  top: number;
}

/** The line that stays at its height: the one that was pressed, or the first in sight. */
function lineIn(box: HTMLElement, pressed?: Element | null): Held | undefined {
  const { top: edge, bottom: end } = box.getBoundingClientRect();
  const isSeen = (one: Element) => {
    const { top, bottom, height } = one.getBoundingClientRect();
    return height > 0 && top >= edge && bottom <= end;
  };
  const line =
    pressed && box.contains(pressed) && isSeen(pressed)
      ? pressed
      : Array.from(box.querySelectorAll(WORDS)).find(isSeen);
  return line && { box, line, top: line.getBoundingClientRect().top };
}

const innerOf = (box: HTMLElement) =>
  box.firstElementChild instanceof HTMLElement ? box.firstElementChild : undefined;

function hold({ box, line, top }: Held): void {
  const now = line.getBoundingClientRect();
  // It may be gone, or hidden by what took its place.
  if (!line.isConnected || now.height === 0) return;
  const by = now.top - top;
  const room = box.scrollHeight - box.clientHeight - box.scrollTop;
  const inner = innerOf(box);
  if (by > room && inner) {
    const own = Number.parseFloat(getComputedStyle(inner).paddingBottom) || 0;
    inner.style.paddingBottom = `${own + by - room}px`;
  }
  box.scrollTop += by;
}

let end: (() => void) | undefined;

/** The words have their new width at once. Only the edge between them and the record travels. */
function travel(record: HTMLElement, words: HTMLElement, from: number, to: number): void {
  const inner = innerOf(words);
  if (!inner || !record.animate) return;
  const edge = Number.parseFloat(getComputedStyle(words).paddingLeft) || 0;
  const left = inner.getBoundingClientRect().left - words.getBoundingClientRect().left - edge;
  inner.style.width = `${inner.offsetWidth}px`;
  inner.style.marginLeft = `${left}px`;
  const run = record.animate([{ width: `${from}px` }, { width: `${to}px` }], timing());
  end = () => {
    end = undefined;
    run.cancel();
    inner.style.width = '';
    inner.style.marginLeft = '';
  };
  run.onfinish = () => end?.();
}

/**
 * Does something after which the record can be wider or narrower. The line that is read, or the one
 * that was pressed, stays where it is although the words around it break anew.
 */
export function steady(change: () => void, pressed?: Element | null): void {
  const record = recordOf();
  const words = sheetOf();
  const rows = record?.querySelector<HTMLElement>('.sp-track');
  if (!record || !words || !rows) {
    change();
    return;
  }
  const from = record.offsetWidth;
  const held = [lineIn(words, pressed), lineIn(rows, pressed)];
  end?.();
  for (const box of [words, rows]) {
    const inner = innerOf(box);
    if (inner) inner.style.paddingBottom = '';
  }
  change();
  for (const one of held) if (one) hold(one);
  noteOpened();
  const to = record.offsetWidth;
  if (from !== to && mayMove()) travel(record, words, from, to);
}

/** Brings something into sight, where the change before moved it out of it. */
export const bringIntoSight = (one?: Element | null): void =>
  one?.scrollIntoView({ block: 'nearest', behavior: mayMove() ? 'smooth' : 'auto' });

/** Opens a fold with all that it stands in, or closes it. Another line of its kind closes for it. */
export function turn(fold: HTMLDetailsElement, open: boolean, pressed: Element = fold): void {
  const inside = fold.querySelector<HTMLElement>(':scope > .sp-inside');
  const wasOpen = fold.open;
  let height = 0;
  steady(() => {
    if (open && fold.closest(LINES) === fold)
      for (const other of recordOf()?.querySelectorAll<HTMLDetailsElement>(`${LINES}[open]`) ?? [])
        if (!other.contains(fold) && !fold.contains(other)) other.open = false;
    fold.open = open;
    for (let at = open ? fold.parentElement : null; at; at = at.parentElement)
      if (isFold(at)) at.open = true;
    height = inside?.offsetHeight ?? 0;
  }, pressed);
  if (open && !wasOpen && height && inside?.animate && mayMove())
    inside.animate(
      [
        { height: '0px', opacity: 0 },
        { height: `${height}px`, opacity: 1 },
      ],
      timing(),
    );
}

/** From where the keyboard went into a line. Whoever closes it gives the keyboard back. */
let origin: { fold: Element; from: Element } | undefined;

export function wentInto(fold: Element, from: Element): void {
  origin = { fold, from };
}

/** Puts the record of a narrow window back into its line. The keyboard that was in it goes there. */
export function foldRecord(): void {
  const line = recordLine();
  const wasInside = recordOf()?.querySelector('.sp-track')?.contains(document.activeElement);
  flushSync(() => useRecordFold.setState({ open: false }));
  if (wasInside) line?.focus({ preventScroll: true });
}

/**
 * Closes the fold in which the keyboard is, or else the open line of the record, or else the record
 * of a narrow window. False: nothing is open. Closed with the keyboard in it, it gives the keyboard
 * back to where that came from.
 */
export function closeFold(): boolean {
  const at = document.activeElement;
  const fold =
    at?.closest<HTMLDetailsElement>(':is(.sp-main, .sp-record) details[open]') ??
    recordOf()?.querySelector<HTMLDetailsElement>(`${LINES}[open]`);
  if (!fold) {
    const isOut = isRecordOut();
    if (isOut) foldRecord();
    return isOut;
  }
  const isInside = fold.contains(at);
  const from = origin?.fold === fold && origin.from.isConnected ? origin.from : undefined;
  origin = undefined;
  turn(fold, false);
  const stop = isInside ? (from ?? fold.querySelector('summary')) : undefined;
  if (stop instanceof HTMLElement) stop.focus({ preventScroll: true });
  return true;
}

/** Brings a line of the record into sight with as much of what is open in it as there is room for. */
export function showLine(line: HTMLElement): void {
  const box = line.closest<HTMLElement>('.sp-track');
  if (!box) {
    line.scrollIntoView({ block: 'center' });
    return;
  }
  const { top: edge, bottom: last } = box.getBoundingClientRect();
  const { top, bottom } = line.getBoundingClientRect();
  const space = 12;
  if (top < edge + space) box.scrollTop += top - edge - space;
  else if (bottom > last - space)
    box.scrollTop += Math.min(bottom - last + space, top - edge - space);
}
