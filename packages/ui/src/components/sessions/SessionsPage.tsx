import { LABELS } from '@salidium/core/facts';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { keyboardIsIn, modalIsOpen, singleKeyMayAct } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import { storageGet, storageSet } from '../../store/storagePreferences.ts';
import '../../styles/page.css';
import '../../styles/list.css';
import { FirstRun } from '../FirstRun.tsx';
import { Loading } from '../Loading.tsx';
import { Bar } from '../session/Bar.tsx';
import { More } from '../session/More.tsx';
import { NoticeLine } from '../session/NoticeLine.tsx';
import { closeLast, say } from '../session/parts.tsx';
import { Find, FindFromHere, useFound, useSearch } from './Find.tsx';
import { usePutAway } from './PutAway.tsx';
import { Rows } from './Rows.tsx';
import { type Group, rowIn, scrolled, useGroups, useList } from './useSessions.ts';

const BY_PROJECT = 'salidium:list-by-project';
/** What was chosen in the list of 0.9 counts until somebody chooses here. */
const isByProject = () =>
  (storageGet(BY_PROJECT) ??
    (storageGet('salidium:sidebar-group-mode') === 'project' ? '1' : '')) === '1';

/** Esc closes what is open, the nearest first, and never leaves the page. */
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

/** The keys of the list. Esc cannot be switched off. */
function useListKeys(main: RefObject<HTMLElement | null>, groups: readonly Group[]): void {
  const putAway = usePutAway();
  const latest = useRef({ groups, putAway });
  latest.current = { groups, putAway };
  useEffect(() => {
    // The rows in a fold can still be there after it was closed, and then none takes the keyboard.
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
        // A panel and a menu answer first, each for itself.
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

function Keys() {
  const on = useAppStore((s) => s.singleKeyShortcuts);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  if (!on) return null;
  const keys = [
    ['j k', LABELS.keyMove],
    ['Enter', LABELS.keyOpen],
    ...(paired ? [] : [['e', LABELS.keyAway]]),
    ['/', LABELS.keyFind],
    ['Esc', LABELS.keyEmpty],
  ] as const;
  return (
    <p className="sp-keys">
      {keys.map(([names, what]) => (
        <span key={names}>
          {names?.split(' ').map((key) => (
            <kbd key={key}>{key}</kbd>
          ))}{' '}
          {what}
        </span>
      ))}
    </p>
  );
}

/**
 * Goes back to where one was: as far down, and with the keyboard on the session one comes from.
 * It belongs to the part that draws `main`, because its children are drawn before `main` is known.
 */
function useSamePlace(main: RefObject<HTMLElement | null>, isReady: boolean): void {
  useLayoutEffect(() => {
    const box = main.current;
    if (!box || !isReady) return;
    box.scrollTop = scrolled.page;
    const link = scrolled.session && rowIn(box, scrolled.session)?.querySelector('a');
    // Whoever came to search has the keyboard in the field already.
    if (!keyboardIsIn('.sp-find')) (link || box).focus({ preventScroll: true });
    if (link) link.scrollIntoView({ block: 'nearest' });
    // The browser tells later that somebody scrolled. Who leaves before that comes back here too.
    return () => {
      scrolled.page = box.scrollTop;
    };
  }, [main, isReady]);
}

function List({ now, main }: { now: number; main: RefObject<HTMLElement | null> }) {
  const groups = useGroups(now);
  const { waiting, hidden, paused } = useList();
  const { answer, why, isRunning, isSlow, shown } = useFound();
  const listed = useAppStore((s) => s.sessionOrder.length);
  const [byProject, setByProject] = useState(isByProject);
  const choose = (to: boolean) => {
    setByProject(to);
    storageSet(BY_PROJECT, to ? '1' : '');
  };
  useSearch();
  useListKeys(main, groups);
  // Another word begins at the top of what was found for it.
  const of = shown?.of;
  const before = useRef(of);
  useLayoutEffect(() => {
    if (before.current !== of && main.current) main.current.scrollTop = 0;
    before.current = of;
  }, [main, of]);
  const all = listed + hidden;
  // Until there is an answer, or it takes long, the page goes on to say what the rows below are.
  const known = answer ?? (isRunning && !isSlow ? shown?.all : undefined);
  const count = known
    ? say.found(known)
    : isSlow
      ? say.searching(0, all)
      : why
        ? say.unfound(listed, all)
        : say.many(all, 'session');
  const isWhole = answer?.next === undefined;
  const unsearched = answer && isWhole ? say.unsearched(answer) : undefined;
  // Over the rows stands only what explains why there are none, or why more are still to come.
  const over = answer && !isWhole ? (why || isSlow) && say.searching(answer.of, all) : unsearched;
  const isOver = !isWhole || answer?.hits.length === 0;
  const notes = shown
    ? [say.andMore(shown.all.more ?? 0, 'session'), isOver ? undefined : unsearched]
    : [say.newest(listed, all), say.reading(waiting)];
  const today = say.shownAt({ at: new Date(now).toISOString() });
  return (
    <>
      {paused && <p className="sp-note">{say.paused({ paused }, today)}</p>}
      <div className="sp-view">
        <p role="status" aria-busy={isRunning}>
          {[why, count].filter(Boolean).join(' ')}
        </p>
        {[false, true].map((one) => (
          <button
            key={String(one)}
            type="button"
            aria-pressed={byProject === one}
            onClick={() => choose(one)}
          >
            {one ? LABELS.byProject : LABELS.waitsFirst}
          </button>
        ))}
      </div>
      {isOver && over && <p className="sp-note">{over}</p>}
      <Rows
        box={main}
        groups={groups}
        now={now}
        byProject={byProject}
        found={shown?.all}
        around={scrolled.session}
      />
      {notes.map(
        (note) =>
          note && (
            <p className="sp-note sp-rest-of" key={note}>
              {note}
            </p>
          ),
      )}
      <Keys />
    </>
  );
}

/** All sessions, on a page of their own. */
export function SessionsPage({ now }: { now: number }) {
  const main = useRef<HTMLElement>(null);
  const isLoaded = useAppStore((s) => s.sessionsLoaded);
  const isFirst = useAppStore((s) => s.sessionsLoaded && s.sessionOrder.length === 0);
  useSamePlace(main, isLoaded && !isFirst);
  if (isFirst) return <FirstRun />;
  return (
    <div className="sp">
      <Bar>
        <Find />
        <More />
      </Bar>
      <NoticeLine />
      <main
        className="sp-main sp-list session-content"
        tabIndex={-1}
        ref={main}
        onScroll={(event) => {
          scrolled.page = event.currentTarget.scrollTop;
        }}
      >
        <h1 className="sr-only">{LABELS.sessions}</h1>
        {isLoaded ? <List now={now} main={main} /> : <Loading label={LABELS.loadingList} />}
      </main>
    </div>
  );
}

/** The space over a title, and over a row, when the list begins with it. */
const [OVER_TITLE, OVER_ROW] = [14, 2];

/** Where the row of the open session begins and ends in the list, and whether all of it is in sight. */
function openIn(list: HTMLElement) {
  const row = list.querySelector<HTMLElement>('[aria-current]');
  if (!row) return undefined;
  const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
  const bottom = top + row.offsetHeight;
  const inSight = top >= list.scrollTop && bottom <= list.scrollTop + list.clientHeight;
  return { top, bottom, inSight };
}

/** The row of the open session is in sight as a whole, and above it the list begins with a whole row or a title. */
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
    // Behind a high row none may begin at or over the best place. Then the next one below it does.
    const start = starts.findLast((one) => one <= best) ?? starts[0];
    list.scrollTop = Math.max(0, start ?? Math.max(least, best));
  }
  scrolled.put = list.scrollTop;
}

/** The same sessions in a narrow column beside the page of one. */
export function SessionsBeside({ current, now }: { current: string; now: number }) {
  const open = useAppStore((s) => s.sidebarOpen);
  const isLoaded = useAppStore((s) => s.sessionsLoaded);
  const groups = useGroups(now);
  const list = useRef<HTMLElement>(null);
  /** The person scrolled since the session was opened. From then on the list stays as it is. */
  const isTheirs = useRef(false);
  useEffect(() => {
    scrolled.session = current;
  }, [current]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another session begins anew.
  useLayoutEffect(() => {
    const box = list.current;
    if (!box || !open || !isLoaded) return;
    const from = scrolled.beside;
    isTheirs.current = false;
    bringIntoSight(box, from);
    // With their own letters the rows have other heights. Some browsers begin to load them only later,
    // and Safari says when that begins but not when it is done.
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
  }, [open, isLoaded, current]);
  // The session goes to another group, for example when what is known of it comes after the list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: new groups are what moves the rows.
  useLayoutEffect(() => {
    const box = list.current;
    const { pointer, keyboard } = useList.getState().held;
    if (!box || isTheirs.current || pointer || keyboard) return;
    if (openIn(box)?.inSight === false) bringIntoSight(box, box.scrollTop);
  }, [groups]);
  if (!open) return null;
  return (
    <nav
      className="side is-open sp-beside"
      aria-label={LABELS.sessions}
      ref={list}
      onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => {
        scrolled.beside = scrollTop;
        // When the list gets shorter the browser moves it to its new end. Nobody scrolled then.
        const last = scrollHeight - clientHeight;
        const isMoved = (scrolled.put ?? 0) > last && scrollTop > last - 1;
        if (scrollTop !== scrolled.put && !isMoved) isTheirs.current = true;
      }}
    >
      <FindFromHere />
      <Rows box={list} groups={groups} now={now} current={current} />
    </nav>
  );
}
