import { LABELS } from '@salidium/core/facts';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { modalIsOpen, singleKeyMayAct } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import { storageGet, storageSet } from '../../store/storagePreferences.ts';
import '../../styles/page.css';
import '../../styles/list.css';
import { FirstRun } from '../FirstRun.tsx';
import { Loading } from '../Loading.tsx';
import { Bar } from '../session/Bar.tsx';
import { More } from '../session/More.tsx';
import { closeLast, say } from '../session/parts.tsx';
import { Find, FindFromHere, useSearch } from './Find.tsx';
import { usePutAway } from './PutAway.tsx';
import { openAround, Rows } from './Rows.tsx';
import { type Group, rowIn, scrolled, useGroups, useList } from './useSessions.ts';

const BY_PROJECT = 'salidium:list-by-project';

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
    const links = () =>
      Array.from(main.current?.querySelectorAll<HTMLElement>('[data-session] > a') ?? []);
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
        // A window, a sheet and a menu answer first, each for itself.
        if (event.defaultPrevented || modalIsOpen() || document.querySelector('.studio-sheet'))
          return;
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
    (link || box).focus({ preventScroll: true });
    if (link) link.scrollIntoView({ block: 'nearest' });
  }, [main, isReady]);
}

function List({ now, main }: { now: number; main: RefObject<HTMLElement | null> }) {
  const groups = useGroups(now);
  const { word, found, searching, waiting, hidden } = useList();
  const listed = useAppStore((s) => s.sessionOrder.length);
  const [byProject, setByProject] = useState(() => storageGet(BY_PROJECT) === '1');
  const choose = (to: boolean) => {
    setByProject(to);
    storageSet(BY_PROJECT, to ? '1' : '');
  };
  useSearch();
  useListKeys(main, groups);
  // Another word begins at the top of what was found for it.
  const of = found?.word;
  const before = useRef(of);
  useLayoutEffect(() => {
    if (before.current !== of && main.current) main.current.scrollTop = 0;
    before.current = of;
  }, [main, of]);
  const isFound = word.trim() !== '' && found !== undefined;
  const count = isFound ? say.found(found) : say.many(listed + hidden, 'session');
  const searched =
    isFound && found.next !== undefined ? say.searching(found.of, listed + hidden) : undefined;
  const unsearched = isFound ? (searched ?? say.unsearched(found)) : undefined;
  const notes = isFound
    ? [say.andMore(found.more ?? 0, 'session')]
    : [say.newest(listed, listed + hidden), say.reading(waiting)];
  return (
    <>
      <div className="sp-view">
        <p role="status" aria-busy={searching}>
          {count}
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
      {unsearched && <p className="sp-note">{unsearched}</p>}
      <Rows box={main} groups={groups} byProject={byProject} found={isFound ? found : undefined} />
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

/** The row of the open session is in sight as a whole, and above it the list begins with a whole row or a title. */
function bringIntoSight(list: HTMLElement, from: number): void {
  list.scrollTop = from;
  const row = list.querySelector<HTMLElement>('[aria-current]');
  if (!row) return;
  const zero = list.getBoundingClientRect().top - list.scrollTop;
  const topOf = (one: Element) => one.getBoundingClientRect().top - zero;
  const top = topOf(row);
  const bottom = top + row.offsetHeight;
  if (top >= list.scrollTop && bottom <= list.scrollTop + list.clientHeight) return;
  const last = list.scrollHeight - list.clientHeight;
  const least = bottom + OVER_TITLE - list.clientHeight;
  const best = Math.min(top - list.clientHeight / 2, last);
  const starts = Array.from(list.querySelectorAll('h2, .sp-row'))
    .map((one) => topOf(one) - (one.matches('h2') ? OVER_TITLE : OVER_ROW))
    .filter((start) => start >= least && start <= best);
  list.scrollTop = Math.max(0, starts.at(-1) ?? Math.max(least, best));
}

/** The same sessions in a narrow column beside the page of one. */
export function SessionsBeside({ current, now }: { current: string; now: number }) {
  const open = useAppStore((s) => s.sidebarOpen);
  const isLoaded = useAppStore((s) => s.sessionsLoaded);
  const groups = useGroups(now);
  const list = useRef<HTMLElement>(null);
  const latest = useRef(groups);
  latest.current = groups;
  useEffect(() => {
    scrolled.session = current;
  }, [current]);
  /** What is folded around the session is open. Its row is drawn with the next look at the list. */
  const [opened, setOpened] = useState<{ around: string }>();
  useLayoutEffect(() => {
    if (!open || !isLoaded) return;
    openAround(latest.current, current);
    setOpened({ around: current });
  }, [open, isLoaded, current]);
  useLayoutEffect(() => {
    const box = list.current;
    if (!opened || !box) return;
    const from = scrolled.beside;
    bringIntoSight(box, from);
    if (document.fonts?.status !== 'loading') return;
    // With their own letters the rows have other heights. Whoever scrolled meanwhile stays there.
    const { scrollTop } = box;
    let isLeft = false;
    void document.fonts.ready.then(() => {
      if (!isLeft && box.scrollTop === scrollTop) bringIntoSight(box, from);
    });
    return () => {
      isLeft = true;
    };
  }, [opened]);
  if (!open) return null;
  return (
    <nav
      className="side is-open sp-beside"
      aria-label={LABELS.sessions}
      ref={list}
      onScroll={(event) => {
        scrolled.beside = event.currentTarget.scrollTop;
      }}
    >
      <FindFromHere />
      <Rows box={list} groups={groups} current={current} />
    </nav>
  );
}
