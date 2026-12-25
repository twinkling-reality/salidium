import { isOwnSummary } from '@salidium/core';
import { ROW_GROUPS, type RowGroup, rowGroup } from '@salidium/core/facts';
import {
  type Found,
  ROW_VERSION,
  type SessionLines,
  type SessionRow,
  type SessionSummary,
  type StreamMessage,
} from '@salidium/protocol';
import { useEffect } from 'react';
import { create } from 'zustand';
import { ApiError } from '../../api/client.ts';
import { PageClient } from '../../api/pageClient.ts';
import { useAppStore } from '../../store/appStore.ts';
import { type ConnectionStatus, sortIds } from '../../store/sessionStoreHelpers.ts';

interface ListState {
  /** So many sessions are not read yet. */
  waiting: number;
  /** So many older ones the list leaves out. The search reaches them. */
  hidden: number;
  /** Since when recording is paused. */
  paused?: string;
  /** Presses on Archive and Restore that the list does not have from the daemon yet. */
  pressed: Readonly<Record<string, boolean>>;
  /**
   * The rows under the pointer and the keyboard. They do not go to another group meanwhile. `left`:
   * the row of the keyboard while the person is in another window. It goes where it belongs, and the
   * keyboard goes with it.
   */
  held: { readonly pointer?: string; readonly keyboard?: string; readonly left?: string };
  /** What the person typed into the search. */
  word: string;
  /** What was found, and for which word: that in the field, or the one before while it is searched. */
  found?: { readonly of: string; readonly all: Found };
  /** The word whose search did not come to its end, and why, as a sentence. */
  failed?: { readonly of: string; readonly why: string };
  /** The word whose search goes on for long enough that the page says so. */
  slow?: string;
  /** Folds that the person opened. */
  open: readonly string[];
}

/** What the list knows beside the sessions themselves. */
const EMPTY: ListState = {
  waiting: 0,
  hidden: 0,
  paused: undefined,
  pressed: {},
  held: {},
  word: '',
  found: undefined,
  failed: undefined,
  slow: undefined,
  open: [],
};
/** It outlives the page of the list, so that going back leads to the place where one was. */
export const useList = create<ListState>(() => EMPTY);
/**
 * How far the list was scrolled, on its own page and beside a session, and the session last open.
 * `put`: so far this program scrolled it last. Any other place comes from the person.
 */
export const scrolled: { page: number; beside: number; put?: number; session?: string } = {
  page: 0,
  beside: 0,
};

/** The row of a session, wherever it stands in the list. */
export const rowIn = (box: ParentNode, id: string) =>
  box.querySelector<HTMLElement>(`[data-session=${JSON.stringify(id)}]`);

type Told = Map<string, SessionSummary | undefined>;

/** Takes in what changed, all of it at once and with one sorting. `ids`: no other session stays. */
function take(changed: Told, ids?: readonly string[]): void {
  useAppStore.setState((s) => {
    const sessions: Record<string, SessionSummary> = ids ? {} : { ...s.sessions };
    for (const id of ids ?? []) if (s.sessions[id]) sessions[id] = s.sessions[id];
    for (const [id, one] of changed)
      if (one && !isOwnSummary(one)) sessions[id] = one;
      else delete sessions[id];
    const raw = s.rawOpen?.sessionId;
    return {
      sessions,
      sessionOrder: sortIds(sessions),
      sessionsLoaded: true,
      ...(raw && raw in s.sessions && !(raw in sessions) ? { rawOpen: undefined } : {}),
    };
  });
}

/** What was deleted is no longer among what the search found. */
function forget(isGone: (hit: Found['hits'][number]) => boolean): void {
  const { found } = useList.getState();
  const hits = found?.all.hits.filter((hit) => !isGone(hit));
  if (!found || !hits || hits.length === found.all.hits.length) return;
  const of = found.all.of - (found.all.hits.length - hits.length);
  useList.setState({ found: { ...found, all: { ...found.all, of, hits } } });
}

/** Lines of the stream are gathered so long. Many can come at once, for example while old sessions are read. */
const GATHER = 50;
/** After an answer that is not the last word, the next question comes so much later. */
const READING = 5_000;
/** And so long after a session came or went that the list had left out, because many can do so at once. */
const COUNTING = 1_000;
/** A window that nobody sees any more keeps its stream so long, for a quick look at another one. */
const UNSEEN = 10_000;
/**
 * So long after it is seen again the list may still put itself in order. Up to a second is part of
 * coming back (Nielsen, Usability Engineering, 1993), and later somebody may read or point at a row.
 */
const COMING_BACK = 1_000;

/**
 * Follows the list. The stream tells each session that changes, and at each connection the daemon
 * says what else changed since the last answer, and which sessions there are.
 *
 * A browser opens at most six connections to one address, over all its windows, and a stream holds
 * one of them. So only a window that somebody sees has one. The others say nothing of it: when they
 * are seen again, they ask what changed.
 */
export function followLines(
  from: {
    rows(have?: string): Promise<SessionLines | undefined>;
    stream(
      path: string,
      onMessage: (message: StreamMessage) => void,
      onStatus: (status: ConnectionStatus) => void,
    ): () => void;
  },
  seen: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> = document,
): () => void {
  let stopped = false;
  /** Closes the stream, while there is one. */
  let close: (() => void) | undefined;
  let leaving: ReturnType<typeof setTimeout> | undefined;
  let version: string | undefined;
  let question = 0;
  let gathering: ReturnType<typeof setTimeout> | undefined;
  let reading: ReturnType<typeof setTimeout> | undefined;
  /** What the stream told and the list does not show yet. Nothing for a session: it was removed. */
  let told: Told = new Map();
  /** The same since the last question. It is newer than the answer to it. */
  let since: Told = new Map();
  /** Until then the person is only coming back, unless the first answer is there before. */
  let backAt = 0;
  /** No row moves before the eyes of somebody. While nobody looks, all go where they belong. */
  const order = () => {
    if (seen.visibilityState === 'hidden' || Date.now() < backAt) places = new Map();
  };

  const show = () => {
    clearTimeout(gathering);
    gathering = undefined;
    // One session alone is no list. What comes before the first answer waits for it.
    if (version === undefined || told.size === 0) return;
    const { sessions, sessionOrder } = useAppStore.getState();
    const oldest = sessions[sessionOrder.at(-1) ?? ''];
    // The stream tells the old sessions, too, that the list leaves out.
    if (oldest && useList.getState().hidden > 0)
      for (const [id, one] of told)
        if (one && !sessions[id] && (lastOf(one) ?? '') < (lastOf(oldest) ?? '')) told.delete(id);
    order();
    take(told);
    const { sessions: now } = useAppStore.getState();
    const strange = [...told].filter(([id, one]) => !sessions[id] && (!one || now[id])).length;
    if (useList.getState().hidden > 0 && strange > 0) {
      // Most of them are among those that the list left out, and only the daemon knows about a new one.
      useList.setState(({ hidden }) => ({ hidden: Math.max(0, hidden - strange) }));
      askLater(COUNTING);
    }
    forget(({ id }) => told.has(id) && !told.get(id));
    told = new Map();
  };
  const tell = (id: string, one: SessionSummary | undefined) => {
    told.set(id, one);
    since.set(id, one);
    gathering ??= setTimeout(show, GATHER);
  };
  const ask = async () => {
    question += 1;
    const mine = question;
    show();
    clearTimeout(reading);
    reading = undefined;
    since = new Map();
    let lines: SessionLines | undefined;
    try {
      lines = await from.rows(version);
    } catch (err) {
      if (stopped || mine !== question || (err instanceof ApiError && err.status === 401)) return;
      useAppStore.getState().setDaemonError({
        message: err instanceof Error ? err.message : String(err),
        unreachable: err instanceof ApiError && err.status === 0,
      });
      askLater();
      return;
    }
    if (stopped || mine !== question) return;
    if (lines) {
      version = lines.version;
      told = new Map();
      order();
      take(new Map([...lines.sessions.map((one) => [one.id, one] as const), ...since]), lines.ids);
      const { waiting, total, ids, paused } = lines;
      const hidden = Math.max(0, total - ids.length);
      useList.setState({ waiting, hidden, paused });
      // The list leaves out only older ones. A newer one that it does not name is gone.
      const { sessions, sessionOrder } = useAppStore.getState();
      const oldest = sessions[sessionOrder.at(-1) ?? ''];
      const least = (hidden > 0 && oldest && lastOf(oldest)) || '';
      const there = new Set([...ids, ...sessionOrder]);
      forget(({ id, last = '' }) => !there.has(id) && (hidden === 0 || last > least));
    }
    backAt = 0;
    useAppStore.getState().setDaemonError(undefined);
    if (useList.getState().waiting > 0) askLater();
  };
  const askLater = (after = READING) => {
    if (close) reading ??= setTimeout(() => void ask(), after);
  };

  const connect = () => {
    let isOver = false;
    const stop = from.stream(
      '/api/stream?rows=1',
      (message) => {
        if (isOver) return;
        if (message.type === 'session') tell(message.summary.id, message.summary);
        if (message.type === 'sessionRemoved') tell(message.id, undefined);
        if (message.type === 'paused') void ask();
      },
      (status) => {
        // That it was closed here is no lost connection.
        if (isOver) return;
        useAppStore.getState().setListConnection(status);
        if (status === 'open') void ask();
      },
    );
    close = () => {
      close = undefined;
      isOver = true;
      clearTimeout(reading);
      reading = undefined;
      stop();
    };
  };
  const look = () => {
    clearTimeout(leaving);
    if (seen.visibilityState === 'hidden') {
      leaving = setTimeout(() => close?.(), UNSEEN);
      order();
      useList.setState(({ held }) => ({ held: { left: held.keyboard ?? held.left } }));
      return;
    }
    backAt = Date.now() + COMING_BACK;
    if (!close) return connect();
    // It heard everything meanwhile, and the last of it may not be shown yet.
    show();
    backAt = 0;
  };
  look();
  // Opened behind another window it reads the list once, so that it stands there when it is seen.
  if (!close) void ask();
  seen.addEventListener('visibilitychange', look);
  return () => {
    stopped = true;
    seen.removeEventListener('visibilitychange', look);
    clearTimeout(leaving);
    clearTimeout(gathering);
    clearTimeout(reading);
    close?.();
  };
}

/**
 * Follows the list of sessions while one of the new pages is open. It is called once, around these
 * pages. Nothing else in the program follows the list meanwhile.
 */
export function useFollowedSessions(): void {
  const api = useAppStore((s) => s.api);
  useEffect(() => {
    if (!api) return;
    // A refusal that comes late must not hit the client after this one.
    const client = new PageClient(api.authToken, () => {
      const { api: current, unauthorized } = useAppStore.getState();
      if (current === api) unauthorized();
    });
    return followLines({
      rows: (have) => client.rows(have),
      stream: (path, onMessage, onStatus) => api.stream(path, onMessage, onStatus),
    });
  }, [api]);
  useEffect(
    () => () => {
      // Behind the gate of the owner the pages only rest. Everything is as it was when they come back.
      if (useAppStore.getState().authRejected !== 'owner') forgetPlaces();
    },
    [],
  );
}

/** The name of a session's project, as its page has it. */
export function projectOf({ worktree, repoRoot, cwd }: SessionSummary): {
  name: string;
  root: string;
} {
  const root = worktree?.mainRoot ?? repoRoot ?? cwd;
  return { name: root.slice(root.lastIndexOf('/') + 1), root };
}

/**
 * How these projects are called in one list: by the name of their folder, and where several have the
 * same one, with as much of the path before it as tells them apart. Editors name their tabs so.
 */
export function namesOf(roots: ReadonlySet<string>): ReadonlyMap<string, string> {
  const same = new Map<string, string[]>();
  for (const root of roots) {
    const name = root.slice(root.lastIndexOf('/') + 1);
    same.set(name, [...(same.get(name) ?? []), root]);
  }
  const names = new Map<string, string>();
  for (const all of same.values())
    for (const root of all) {
      let at = root.lastIndexOf('/');
      const isShared = () =>
        all.some((one) => one !== root && `/${one}`.endsWith(`/${root.slice(at + 1)}`));
      while (at >= 0 && isShared()) at = at > 0 ? root.lastIndexOf('/', at - 1) : -1;
      names.set(root, root.slice(at + 1));
    }
  return names;
}

/** When something last happened in a session. */
export const lastOf = ({ lastEventAt, startedAt }: SessionSummary) => lastEventAt ?? startedAt;

/** A session in the list. */
export interface Placed {
  session: SessionSummary;
  /** Absent: its record could not be read, or was not read yet. */
  row?: SessionRow;
  /** What it is, also while its row still stands in another group. */
  group: RowGroup | 'away';
}

/** Sessions that stand under one title. `day`: a moment on the day of such a group. */
export interface Group {
  key: string;
  name: RowGroup | 'away';
  day?: string;
  list: Placed[];
}

const two = (n: number) => String(n).padStart(2, '0');
/** The day in the time zone of this computer. Later days come later in the alphabet. */
function dayKey(iso: string | undefined): string {
  if (!iso) return 'day:';
  const date = new Date(iso);
  return `day:${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** In which group each session stood when the list was last put in order, and the order in each. */
let places: ReadonlyMap<string, readonly string[]> = new Map();
let known: { from: readonly unknown[]; groups: Group[] } | undefined;

function forgetPlaces(): void {
  places = new Map();
  known = undefined;
  Object.assign(scrolled, { page: 0, beside: 0, put: undefined, session: undefined });
  useList.setState(EMPTY);
}

/** Those that stood here keep their order. The others go in where their last entry puts them. */
function merge(list: Placed[], before: readonly string[] = []): Placed[] {
  if (before.length === 0) return list;
  const here = new Map(list.map((one) => [one.session.id, one]));
  const stood = new Set(before);
  const fresh = list.filter((one) => !stood.has(one.session.id));
  const time = ({ session }: Placed) => lastOf(session) ?? '';
  const out: Placed[] = [];
  for (const id of before) {
    const one = here.get(id);
    if (!one) continue;
    while (fresh[0] && time(fresh[0]) >= time(one)) out.push(fresh.shift() as Placed);
    out.push(one);
  }
  return [...out, ...fresh];
}

/** A moment on the day of such a group. */
const dayOf = (key: string) =>
  key.length > 4 ? new Date(`${key.slice(4)}T12:00:00`).toISOString() : undefined;

/**
 * Puts the list in order. `rowGroup` says where a session belongs, from its row and the clock. A
 * session at work gets new entries all the time, so within its group it stays where it stands, and
 * a row that the person is on stays in its group, too, unless it is put away or taken back.
 */
function arrange(
  sessions: readonly SessionSummary[],
  pressed: ListState['pressed'],
  now: number,
  held: ListState['held'],
): Group[] {
  const lists = new Map<string, Placed[]>();
  for (const session of sessions) {
    const { id } = session;
    const row = session.row?.v === ROW_VERSION ? session.row : undefined;
    const last = lastOf(session);
    const away = pressed[id] ?? session.away !== undefined;
    const group = away ? 'away' : row ? rowGroup(row, last, now) : 'day';
    const stood =
      !away && (id === held.pointer || id === held.keyboard)
        ? [...places].find(([key, ids]) => key !== 'away' && ids.includes(id))?.[0]
        : undefined;
    const key = stood ?? (group === 'day' ? dayKey(last) : group);
    const list = lists.get(key) ?? [];
    list.push({ session, row, group });
    lists.set(key, list);
  }
  const groups = [...lists].map(([key, list]): Group => {
    const isDay = key.startsWith('day:');
    return {
      key,
      name: isDay ? 'day' : (key as Group['name']),
      ...(isDay ? { day: dayOf(key) } : {}),
      list: merge(list, places.get(key)),
    };
  });
  const rank = ({ name }: Group) =>
    name === 'away' ? ROW_GROUPS.length : ROW_GROUPS.indexOf(name);
  groups.sort((a, b) => rank(a) - rank(b) || b.key.localeCompare(a.key));
  places = new Map(groups.map(({ key, list }) => [key, list.map(({ session }) => session.id)]));
  return groups;
}

/** The groups of the list in their order. All parts of a page that ask get the same ones. */
export function useGroups(now: number): Group[] {
  const sessions = useAppStore((s) => s.sessions);
  const order = useAppStore((s) => s.sessionOrder);
  const pressed = useList((s) => s.pressed);
  const held = useList((s) => s.held);
  const from = [sessions, order, pressed, now, held];
  if (!known?.from.every((one, at) => one === from[at])) {
    const list = order.flatMap((id) => sessions[id] ?? []);
    known = { from, groups: arrange(list, pressed, now, held) };
  }
  return known?.groups ?? [];
}

/** The sessions in the order in which the list shows them. Those that were put away come last. */
export function useSessions(): SessionSummary[] {
  const now = (known?.from[3] as number | undefined) ?? Date.now();
  return useGroups(now).flatMap(({ list }) => list.map(({ session }) => session));
}
