import { WORKING_STALE_MS } from '@salidium/core';
import type { SessionPage } from '@salidium/protocol';
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiError } from '../../api/client.ts';
import { OtherFormat } from '../../api/pageClient.ts';
import { useAppStore } from '../../store/appStore.ts';
import { useAround } from './parts.tsx';
import { STOPS } from './useKeyboardStays.ts';

const OWN_PAUSE = 1_000;
const OTHERS_PAUSE = 10_000;
/** The daemon makes a page at most so often, so what came last may not be in its answer yet. */
const ONCE_MORE = 4_000;
/** After an error it is asked again at the latest after so long, until the daemon answers. */
const AFTER_ERROR = 10_000;

/**
 * Asks at once, or when the pause since the last time is over. After the last sign it asks once
 * more, because the last entry of a request is the one that must not be missed. The clock of the
 * computer can be set back while the page is open, so this one counts from when it was loaded.
 */
export function pace(ask: () => Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let busy = false;
  let stopped = false;
  const plan = (at: number, more: boolean) => {
    if (stopped || at >= due) return;
    clearTimeout(timer);
    const wait = at - performance.now();
    if (wait <= 0 && !busy) {
      void run(more);
      return;
    }
    due = at;
    // While an answer is on its way, a new question waits for it.
    timer = setTimeout(() => void run(more), Math.max(busy ? 50 : 0, wait));
  };
  const run = async (more: boolean) => {
    due = Number.POSITIVE_INFINITY;
    if (busy) return plan(performance.now(), more);
    busy = true;
    last = performance.now();
    await ask();
    busy = false;
    if (more) plan(performance.now() + ONCE_MORE, false);
  };
  return {
    /** Something may have changed. It asks not sooner than `pause` after the last time. */
    sign: (pause: number) => plan(Math.max(performance.now(), last + pause), true),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** "At work" ends by the clock, also when no further entry comes and no daemon answers. */
export function atNow(page: SessionPage, now: number): SessionPage {
  if (page.state !== 'works' || !page.last) return page;
  if (now - Date.parse(page.last) <= WORKING_STALE_MS) return page;
  const turns = page.turns.map((turn, at) =>
    at === page.turns.length - 1 ? { ...turn, end: turn.end ?? { how: 'silent' as const } } : turn,
  );
  return { ...page, state: 'ended', turns };
}

const isNewRequest = (old: SessionPage, next: SessionPage) =>
  old.turns.at(-1)?.id !== next.turns.at(-1)?.id;

const BLOCKS = 'p, pre, h2, h3, li, tr, dt, summary, .sp-ln';
/** Below this the page counts as standing at its top. */
const TOP = 40;

/** So many blocks are remembered: the first of them that is still there holds the place. */
const HELD = 12;

/** The words, and the record beside them. Each of them scrolls by itself. */
const boxesOf = (main: HTMLElement): HTMLElement[] => [
  main,
  ...(main.closest('.sp-shell')?.querySelectorAll<HTMLElement>('.sp-track') ?? []),
];

interface Place {
  box: HTMLElement;
  blocks: Array<{ block: HTMLElement; top: number }>;
}

/**
 * What holds its place in a new page: what the person pressed or opened last while it is in sight,
 * else the first blocks in sight, each with its distance from the top. At its top a box shows its
 * top.
 */
function placeIn(box: HTMLElement, touched?: HTMLElement): Place {
  const blocks: Place['blocks'] = [];
  const { top: edge, bottom: end } = box.getBoundingClientRect();
  if (touched?.isConnected && box.contains(touched)) {
    const { height, bottom, top } = touched.getBoundingClientRect();
    if (height > 0 && bottom > edge && top < end) blocks.push({ block: touched, top });
  }
  if (box.scrollTop < TOP) return { box, blocks };
  for (const block of box.querySelectorAll<HTMLElement>(BLOCKS)) {
    // Its own words say where a point stands. A list inside it can reach far below them.
    if (block.matches('li') && block.querySelector('p')) continue;
    const { height, bottom, top } = block.getBoundingClientRect();
    if (height > 0 && bottom > edge) blocks.push({ block, top });
    if (blocks.length > HELD) break;
  }
  return { box, blocks };
}

/**
 * Whether somebody holds the page as it is: a folded part or a line of the record is open, or the
 * keyboard stands on something. A click with the mouse leaves no visible frame and holds nothing.
 */
const isHeld = (main: HTMLElement) =>
  boxesOf(main).some((box) => box.querySelector('details[open], :focus-visible') !== null);

/** What went wrong when no page could be had. 'deleted': it was there, on this page or in the daemon. */
export interface Failed {
  kind: 'deleted' | 'not-found' | 'unreachable' | 'failed' | 'format';
  message: string;
}
const failed = (error: unknown): Failed => {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof OtherFormat) return { kind: 'format', message };
  if (!(error instanceof ApiError)) return { kind: 'failed', message };
  if (error.status === 404) return { kind: 'not-found', message };
  if (error.status === 410) return { kind: 'deleted', message };
  return { kind: error.status === 0 ? 'unreachable' : 'failed', message };
};

/**
 * The page of a session, and each new one while it is open. What somebody reads stays at its place.
 * A new request takes the place of the old one only at the top of the page. Further down, or while
 * somebody holds it, it waits as `fresh` until `show` is pressed.
 */
export function useSessionPage(id: string, main: RefObject<HTMLElement | null>, now: number) {
  const { client } = useAround();
  const [recorded, setPage] = useState<SessionPage>();
  const [fresh, setFresh] = useState<SessionPage>();
  const [error, setError] = useState<Failed>();
  const known = useRef<{ page?: SessionPage; version?: string }>({});
  const places = useRef<Place[]>([]);
  /** What the person pressed last in the page, or the place to which a press led. */
  const touched = useRef<HTMLElement>(undefined);
  const pacing = useRef<ReturnType<typeof pace>>(undefined);
  const depth = useRef(0);

  const take = useCallback((next: SessionPage) => {
    known.current.page = next;
    setPage(next);
    setFresh(undefined);
  }, []);

  useEffect(() => {
    const stop = new AbortController();
    // With a new key it asks for the whole page again. What is shown stays until the answer is there.
    known.current = { page: known.current.page };
    const ask = async () => {
      try {
        const next = await client.page(id, known.current.version, stop.signal);
        if (stop.signal.aborted) return;
        setError(undefined);
        if (!next) return;
        const { page: shown } = known.current;
        known.current.version = next.version;
        const at = main.current;
        const isNew = shown !== undefined && isNewRequest(shown, next);
        if (isNew && at && (at.scrollTop > TOP || isHeld(at))) {
          setFresh(next);
          return;
        }
        // Nothing that was pressed at the top moves a new request away, or hides that the agent waits.
        const begins = isNew || (next.state === 'waits' && shown?.state !== 'waits');
        const showsTop = begins && (at?.scrollTop ?? 0) < TOP;
        places.current =
          shown && at && !showsTop ? boxesOf(at).map((box) => placeIn(box, touched.current)) : [];
        take(next);
      } catch (err) {
        if (stop.signal.aborted) return;
        const what = failed(err);
        const gone = what.kind === 'not-found' || what.kind === 'deleted';
        if (!gone || !known.current.page) {
          setError((last) => (gone && last?.kind === 'deleted' ? last : what));
          if (what.kind === 'failed' || what.kind === 'unreachable') paced.sign(AFTER_ERROR);
          return;
        }
        known.current = {};
        setPage(undefined);
        setFresh(undefined);
        setError({ ...what, kind: 'deleted' });
      }
    };
    const paced = pace(ask);
    pacing.current = paced;
    paced.sign(0);
    return () => {
      stop.abort();
      paced.stop();
    };
  }, [client, id, main, take]);

  useEffect(() => {
    const page = main.current;
    const at = page?.closest<HTMLElement>('.sp-shell') ?? page;
    if (!at) return;
    const onTouch = ({ target }: Event) => {
      // Safari gives the keyboard to no button that is pressed with the mouse, so a click counts too.
      const stop = (target as Element).closest<HTMLElement>(STOPS);
      if (stop && stop !== page) touched.current = stop;
    };
    at.addEventListener('click', onTouch);
    at.addEventListener('focusin', onTouch);
    return () => {
      at.removeEventListener('click', onTouch);
      at.removeEventListener('focusin', onTouch);
    };
  }, [main]);

  // Behind the gate the page is not drawn, and then a browser may forget how far down it was.
  useLayoutEffect(() => {
    const at = main.current;
    if (!at) return;
    at.scrollTop = depth.current;
    return () => {
      depth.current = at.scrollTop;
    };
  }, [main]);

  // Safari does not hold the place by itself when something above it grows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page is what moves the words.
  useLayoutEffect(() => {
    const all = places.current;
    places.current = [];
    for (const { box, blocks } of all) {
      const held = blocks.find(({ block }) => block.isConnected);
      if (held) box.scrollTop += held.block.getBoundingClientRect().top - held.top;
    }
  }, [recorded]);

  const page = useMemo(() => recorded && atNow(recorded, now), [recorded, now]);
  // By the clock the agent is not at work any more. The daemon knows more of how that ended.
  const isOver = page !== recorded;
  useEffect(() => {
    if (isOver) pacing.current?.sign(0);
  }, [isOver]);

  const summary = useAppStore((s) => s.sessions[id]);
  const connected = useAppStore((s) => s.listConnection === 'open');
  const folder = summary && (summary.repoRoot ?? summary.cwd);
  /** Grows with each entry of another session in the same folder. */
  const others = useAppStore((s) => {
    let entries = 0;
    for (const one of Object.values(s.sessions))
      if (one.id !== id && (one.repoRoot ?? one.cwd) === folder) entries += one.latestSeq;
    return entries;
  });
  const status = summary?.status;
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are the signs that the page may be another one.
  useEffect(() => pacing.current?.sign(0), [status, connected]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
  useEffect(() => pacing.current?.sign(OWN_PAUSE), [summary]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
  useEffect(() => pacing.current?.sign(OTHERS_PAUSE), [others]);

  const show = useCallback(() => {
    if (!fresh) return;
    take(fresh);
    touched.current = undefined;
    main.current?.scrollTo({ top: 0 });
    main.current?.focus({ preventScroll: true });
  }, [fresh, main, take]);
  return { page, fresh, error, show, again: useCallback(() => pacing.current?.sign(0), []) };
}
