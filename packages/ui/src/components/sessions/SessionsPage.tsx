import { LABELS } from '@salidium/core/facts';
import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { keyboardIsIn, modalIsOpen, singleKeyMayAct } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import '../../styles/page.css';
import '../../styles/list.css';
import { BrandMark } from '../Brand.tsx';
import { FirstRun } from '../FirstRun.tsx';
import { Loading } from '../Loading.tsx';
import { Behind } from '../session/Behind.tsx';
import { NoticeLine } from '../session/NoticeLine.tsx';
import { closeLast, say } from '../session/parts.tsx';
import { Find, useFound, useSearch } from './Find.tsx';
import { usePutAway } from './PutAway.tsx';
import { Rows } from './Rows.tsx';
import { needsNow } from './sections.ts';
import { Top } from './Top.tsx';
import { type Group, lastOf, rowIn, scrolled, useGroups, useList } from './useSessions.ts';

function closeNearest(): void {
  if (closeLast()) return;
  if (useList.getState().word) {
    useList.setState({ word: '' });
    return;
  }
  const fold = document.activeElement?.closest<HTMLDetailsElement>('.sp-list details[open]');
  if (!fold) return;
  fold.open = false;
  fold.querySelector('summary')?.focus({ preventScroll: true });
}

function useListKeys(main: RefObject<HTMLElement | null>, groups: readonly Group[]): void {
  const putAway = usePutAway();
  const latest = useRef({ groups, putAway });
  latest.current = { groups, putAway };
  useEffect(() => {
    const links = () =>
      Array.from(main.current?.querySelectorAll<HTMLElement>('[data-session] > a') ?? []).filter(
        (one) => !one.closest('details:not([open])'),
      );
    const placeOf = (all: HTMLElement[]) => all.findIndex((one) => one.matches(':focus'));
    const idOf = (link?: HTMLElement) => link?.parentElement?.dataset.session;
    const go = (link?: HTMLElement) => {
      link?.focus({ preventScroll: true });
      link?.scrollIntoView({ block: 'nearest' });
    };
    const step = (by: 1 | -1) => {
      const all = links();
      const at = placeOf(all);
      go(all[Math.min(all.length - 1, Math.max(0, at + by))]);
    };
    const archive = () => {
      const all = links();
      const at = placeOf(all);
      const id = idOf(all[at]);
      const placed = latest.current.groups
        .flatMap(({ list }) => list)
        .find(({ session }) => session.id === id);
      if (!placed || !latest.current.putAway) return;
      const { session, row, group } = placed;
      const next = idOf(all[at + 1] ?? all[at - 1]);
      const title = row?.name ?? row?.first ?? session.title ?? '';
      flushSync(() => latest.current.putAway?.(session, title, group !== 'away'));
      go(links().find((link) => idOf(link) === next));
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented || modalIsOpen() || document.querySelector('.sp-panel')) return;
        closeNearest();
        return;
      }
      if (!singleKeyMayAct(event)) return;
      const act = {
        j: () => step(1),
        k: () => step(-1),
        e: () => event.repeat || archive(),
        '/': () => document.querySelector<HTMLElement>('.sp-find input')?.focus(),
      }[event.key];
      if (!act) return;
      event.preventDefault();
      act();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [main]);
}

function useSamePlace(main: RefObject<HTMLElement | null>, isReady: boolean): void {
  useLayoutEffect(() => {
    const box = main.current;
    if (!box || !isReady) return;
    box.scrollTop = scrolled.page;
    const link = scrolled.session && rowIn(box, scrolled.session)?.querySelector('a');
    if (!keyboardIsIn('.sp-find')) (link || box).focus({ preventScroll: true });
    if (link) link.scrollIntoView({ block: 'nearest' });
    return () => {
      scrolled.page = box.scrollTop;
    };
  }, [main, isReady]);
}

/** The rows with what is known of the whole list and of the search. */
function List({
  now,
  box,
  groups,
  current,
  repo,
}: {
  now: number;
  box: RefObject<HTMLElement | null>;
  groups: readonly Group[];
  current?: string;
  repo?: string;
}) {
  const { waiting, hidden, paused } = useList();
  const { answer, why, isRunning, isSlow, shown } = useFound();
  const listed = useAppStore((s) => s.sessionOrder.length);
  useSearch();
  const of = shown?.of;
  const before = useRef(of);
  useLayoutEffect(() => {
    if (before.current !== of && box.current) box.current.scrollTop = 0;
    before.current = of;
  }, [box, of]);
  const all = listed + hidden;
  const known = answer ?? (isRunning && !isSlow ? shown?.all : undefined);
  const count = known
    ? say.found(known)
    : isSlow
      ? say.searching(0, all)
      : why
        ? say.unfound(listed, all)
        : say.many(all, 'session');
  const isWhole = answer?.next === undefined;
  const isNothing = answer?.hits.length === 0;
  const unsearched = answer && isWhole ? say.unsearched(answer) : undefined;
  const over = answer && !isWhole ? (why || isSlow) && say.searching(answer.of, all) : unsearched;
  const isOver = !isWhole || isNothing;
  const notes = shown
    ? [say.andMore(shown.all.more ?? 0, 'session'), isOver ? undefined : unsearched]
    : [say.newest(listed, all), say.reading(waiting)];
  const today = say.shownAt({ at: new Date(now).toISOString() });
  return (
    <>
      {paused && <p className="sp-note">{say.paused({ paused }, today)}</p>}
      {/* How many there are is said to those who hear the page. The others see the rows. */}
      <div className={`sp-view ${isSlow || why || isNothing ? '' : 'sr-only'}`.trim()}>
        <p className="sp-note" role="status" aria-busy={isRunning}>
          {[why, count].filter(Boolean).join(' ')}
        </p>
      </div>
      {isOver && over && <p className="sp-note">{over}</p>}
      <Rows
        box={box}
        groups={groups}
        now={now}
        found={shown?.all}
        current={current}
        around={current ?? scrolled.session}
        repo={repo}
      />
      {notes.map(
        (note) =>
          note && (
            <p className="sp-note" key={note}>
              {note}
            </p>
          ),
      )}
    </>
  );
}

/** What stands beside the list while no session is open. */
function Start({ groups, now }: { groups?: readonly Group[]; now: number }) {
  // Before they are known the sheet is there already, so that nothing jumps when they come.
  if (!groups) return <div className="sp-pane sp-start" />;
  const n = groups
    .flatMap(({ name, list }) => list.map(({ session }) => needsNow(name, lastOf(session), now)))
    .filter(Boolean).length;
  return (
    <div className="sp-pane sp-start">
      <BrandMark size={30} decorative />
      <p>
        {n > 0 ? `${n} ${n === 1 ? 'session needs' : 'sessions need'} you` : 'Nothing needs you'}
      </p>
    </div>
  );
}

/** All sessions, with nothing open. */
export function SessionsPage({ now }: { now: number }) {
  const main = useRef<HTMLElement>(null);
  const isLoaded = useAppStore((s) => s.sessionsLoaded);
  const isFirst = useAppStore((s) => s.sessionsLoaded && s.sessionOrder.length === 0);
  const groups = useGroups(now);
  useSamePlace(main, isLoaded && !isFirst);
  useListKeys(main, groups);
  if (isFirst) return <FirstRun />;
  return (
    <div className="sp sp-shell is-list">
      <div className="sp-nav">
        <Top />
        <Behind />
        <Find />
        <main
          className="sp-main sp-list session-content"
          tabIndex={-1}
          ref={main}
          onScroll={(event) => {
            scrolled.page = event.currentTarget.scrollTop;
          }}
        >
          <h1 className="sr-only">{LABELS.sessions}</h1>
          {isLoaded ? (
            <List now={now} box={main} groups={groups} />
          ) : (
            <Loading label={LABELS.loadingList} />
          )}
        </main>
      </div>
      <NoticeLine />
      <Start groups={isLoaded ? groups : undefined} now={now} />
    </div>
  );
}

const [OVER_TITLE, OVER_ROW] = [14, 2];

function openIn(list: HTMLElement) {
  const row = list.querySelector<HTMLElement>('[aria-current]');
  if (!row) return undefined;
  const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
  const bottom = top + row.offsetHeight;
  const inSight = top >= list.scrollTop && bottom <= list.scrollTop + list.clientHeight;
  return { top, bottom, inSight };
}

function bringIntoSight(list: HTMLElement, from: number): void {
  list.scrollTop = from;
  const row = openIn(list);
  if (row && !row.inSight) {
    const zero = list.getBoundingClientRect().top - list.scrollTop;
    const last = list.scrollHeight - list.clientHeight;
    const least = row.bottom + OVER_TITLE - list.clientHeight;
    const best = Math.min(row.top - list.clientHeight / 2, last);
    const starts = Array.from(list.querySelectorAll('h2, .sp-row'))
      .map((one) => {
        const over = one.matches('h2') ? OVER_TITLE : OVER_ROW;
        return one.getBoundingClientRect().top - zero - over;
      })
      .filter((start) => start >= least && start <= Math.min(row.top, last));
    const start = starts.findLast((one) => one <= best) ?? starts[0];
    list.scrollTop = Math.max(0, start ?? Math.max(least, best));
  }
  scrolled.put = list.scrollTop;
}

/** The same list beside a session, or beside the code of a project. */
export function SessionsBeside({
  current,
  repo,
  now,
}: {
  current?: string;
  /** The id of the project whose code is open. */
  repo?: string;
  now: number;
}) {
  const open = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const isLoaded = useAppStore((s) => s.sessionsLoaded);
  const groups = useGroups(now);
  const list = useRef<HTMLDivElement>(null);
  const isTheirs = useRef(false);

  useEffect(() => {
    if (current) scrolled.session = current;
  }, [current]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset scroll anchoring on session change.
  useLayoutEffect(() => {
    const box = list.current;
    if (!box || !open || !isLoaded) return;
    const from = scrolled.beside;
    isTheirs.current = false;
    bringIntoSight(box, from);
    let isLeft = false;
    const again = () => {
      if (!isLeft && !isTheirs.current) bringIntoSight(box, from);
    };
    const { fonts } = document;
    const onLoading = () => void fonts.ready.then(again);
    fonts?.addEventListener('loading', onLoading);
    if (fonts) onLoading();
    return () => {
      isLeft = true;
      fonts?.removeEventListener('loading', onLoading);
    };
  }, [open, isLoaded, current, repo]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: keep active session visible when groups shift.
  useLayoutEffect(() => {
    const box = list.current;
    const { pointer, keyboard } = useList.getState().held;
    if (!box || isTheirs.current || pointer || keyboard) return;
    if (openIn(box)?.inSight === false) bringIntoSight(box, box.scrollTop);
  }, [groups]);

  if (!open) return null;
  return (
    <nav className="sp-nav sp-beside" aria-label={LABELS.sessions}>
      <Top fold={toggleSidebar} />
      <Find />
      <div
        className="sp-beside-scroll"
        ref={list}
        onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => {
          scrolled.beside = scrollTop;
          const last = scrollHeight - clientHeight;
          const isMoved = (scrolled.put ?? 0) > last && scrollTop > last - 1;
          if (scrollTop !== scrolled.put && !isMoved) isTheirs.current = true;
        }}
      >
        <List now={now} box={list} groups={groups} current={current} repo={repo} />
      </div>
    </nav>
  );
}
