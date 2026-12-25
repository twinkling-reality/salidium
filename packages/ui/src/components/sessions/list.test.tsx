import { LABELS, ROW_GROUPS, rowGroup } from '@salidium/core/facts';
import {
  EXAMPLE_NOW,
  exampleFound,
  examplePages,
  exampleSummary,
  unreadableSummary,
} from '@salidium/core/testing/examplePages';
import type { Found, SessionLines, SessionSummary, StreamMessage } from '@salidium/protocol';
import { act, useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiClient } from '../../api/client.ts';
import { useAppStore } from '../../store/appStore.ts';
import { sortIds } from '../../store/sessionStoreHelpers.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { Pages } from '../Pages.tsx';
import { say } from '../session/parts.tsx';
import { twoLines } from './Row.tsx';
import { followLines, scrolled, useGroups, useList } from './useSessions.ts';

vi.mock('../../store/sessionStoreHelpers.ts', async (load) => {
  const real = await load<typeof import('../../store/sessionStoreHelpers.ts')>();
  return { ...real, sortIds: vi.fn(real.sortIds) };
});

const NOW = Date.parse(EXAMPLE_NOW);
/** Some examples are the same session at another moment. */
const all = [...new Map(Object.values(examplePages).map((one) => [one.page.id, one])).values()];
const summaries = all.map(exampleSummary);
const { passed, failed, atWork, blank } = examplePages;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' };
const textOf = (html: string) =>
  html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot);/g, (_, name) => ENTITIES[name] ?? '');

let close: (() => Promise<void>) | undefined;

/** The new list in front of a daemon that a test plays. */
async function open(
  sessions: readonly SessionSummary[],
  {
    total,
    waiting = 0,
    now = NOW,
    find,
  }: {
    total?: number;
    waiting?: number;
    now?: number;
    find?: (word: string, after: string | null) => Found | Promise<Found> | undefined;
  } = {},
) {
  const held = new Map(sessions.map((one) => [one.id, one]));
  const daemon = {
    paused: undefined as string | undefined,
    waiting,
    total,
    version: 1,
    /** What was asked, without the address of the machine. */
    asked: [] as string[],
    /** Answers to Archive and Restore. */
    putAway: 204,
    changed: [...held.keys()],
    tell(...messages: StreamMessage[]) {
      for (const one of messages) stream?.enqueue(new TextEncoder().encode(line(one)));
    },
    change(session: SessionSummary) {
      held.set(session.id, session);
      this.tell({ type: 'session', summary: session });
    },
    remove(id: string) {
      this.forget(id);
      this.tell({ type: 'sessionRemoved', id });
    },
    /** Without a word to the stream. */
    forget: (id: string) => held.delete(id),
    /** The connection breaks. The browser comes back by itself. */
    drop: () => stream?.close(),
  };
  const line = (one: StreamMessage) => `data: ${JSON.stringify(one)}\n\n`;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const { pathname, searchParams } = new URL(path, 'http://daemon.test');
    if (pathname === '/api/stream') {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
      });
      return new Response(body);
    }
    daemon.asked.push(`${init.method} ${path.replace('/api/sessions/', '')}`);
    if (pathname === '/api/sessions/rows') {
      const isFirst = searchParams.get('have') === null;
      const lines: SessionLines = {
        version: String(daemon.version),
        total: daemon.total ?? held.size,
        waiting: daemon.waiting,
        ...(daemon.paused ? { paused: daemon.paused } : {}),
        ids: [...held.keys()],
        sessions: [...held.values()].filter(({ id }) => isFirst || daemon.changed.includes(id)),
      };
      return Response.json(lines);
    }
    if (pathname === '/api/sessions/find') {
      const found = await find?.(searchParams.get('q') ?? '', searchParams.get('after'));
      return found ? Response.json(found) : new Response(null, { status: 500 });
    }
    if (pathname.endsWith('/put-away')) return new Response(null, { status: daemon.putAway });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  useAppStore.setState({ api: new ApiClient('key') });
  await close?.();
  let go: (hash: string) => void = () => {};
  function Shown() {
    const [hash, setHash] = useState('#/');
    go = setHash;
    return <Pages hash={hash} now={now} replace={() => {}} />;
  }
  const page = await mountWithMiniDom(<Shown />);
  close = page.unmount;
  const until = async (isSo: () => boolean) => {
    const end = Date.now() + 4_000;
    while (!isSo()) {
      if (Date.now() > end) throw new Error(`it did not come to that: ${isSo}`);
      await act(() => new Promise<void>((done) => setTimeout(done, 5)));
    }
  };
  await until(() => useAppStore.getState().sessionsLoaded);
  return { ...page, daemon, until, go: (hash: string) => act(async () => go(hash)) };
}

// The small document finds no rows, so nothing here speaks of their places. A real browser does.
beforeAll(async () => {
  const page = await mountWithMiniDom(<i />);
  Object.assign(Object.getPrototypeOf(document.body), { querySelectorAll: () => [] });
  await page.unmount();
  vi.unstubAllGlobals();
});

afterEach(async () => {
  await close?.();
  close = undefined;
  vi.unstubAllGlobals();
  useAppStore.setState({
    api: undefined,
    authRealm: 'owner',
    sessions: {},
    sessionOrder: [],
    sessionsLoaded: false,
    daemonError: undefined,
  });
  vi.mocked(sortIds).mockClear();
});

/** The titles on the page with the sessions under each, as they stand there. */
function groupsOf(html: string): Array<[title: string, ids: string[]]> {
  return html
    .split(/<section class="sp-group"[^>]*>/)
    .slice(1)
    .map((part) => [
      textOf(/<h2>(.*?)<\/h2>/.exec(part)?.[1] ?? ''),
      Array.from(part.matchAll(/data-session="([^"]+)"/g), ([, id]) => id ?? ''),
    ]);
}
const rowIn = (html: string, id: string) =>
  html.split('<li class="sp-row').find((part) => part.includes(`data-session="${id}"`)) ?? '';
const example = (id: string, more: Partial<SessionSummary> = {}): SessionSummary => ({
  ...exampleSummary(passed),
  id,
  ...more,
});

/** The part of a document that says whether somebody sees the window. */
function windowThatIs(is: DocumentVisibilityState) {
  const seen = Object.assign(new EventTarget(), { visibilityState: is });
  const turn = (to: DocumentVisibilityState) => {
    seen.visibilityState = to;
    seen.dispatchEvent(new Event('visibilitychange'));
  };
  return { seen: seen as unknown as Document, turn };
}

describe('the list of sessions', () => {
  it('shows first what needs the person, then the days, then what was archived', async () => {
    const away = { ...exampleSummary(passed), id: 'away', away: EXAMPLE_NOW };
    const page = await open([...summaries, away]);
    const groups = groupsOf(page.html());
    const expected = new Map<string, string[]>();
    for (const { page: one, row } of all.filter(({ page }) => !page.away)) {
      const group = rowGroup(row, one.last, NOW);
      if (group === 'blank') continue;
      const title = group === 'day' ? say.day(one.last ?? '') : say.group(group);
      expected.set(title, [...(expected.get(title) ?? []), one.id]);
    }
    const names = ROW_GROUPS.filter((name) => name !== 'day' && name !== 'blank');
    const titles = names.map((name) => say.group(name)).filter((title) => expected.has(title));
    expect(groups.map(([title]) => title)).toEqual([
      ...titles,
      say.day(EXAMPLE_NOW),
      ...groups.map(([title]) => title).slice(titles.length + 1, -1),
      say.group('away'),
    ]);
    for (const [title, ids] of groups.slice(0, titles.length))
      if (ids.length < 10) expect(new Set(ids), title).toEqual(new Set(expected.get(title)));
    const archived = summaries.filter((one) => one.away).map(({ id }) => id);
    expect(new Set(groups.at(-1)?.[1])).toEqual(new Set([...archived, 'away']));
    // The newest stands first in each group.
    const lastOf = new Map(summaries.map(({ id, lastEventAt }) => [id, lastEventAt ?? '']));
    for (const [, ids] of groups) {
      const times = ids.map((id) => lastOf.get(id) ?? '');
      expect(times).toEqual(times.toSorted().reverse());
    }
  });

  it('keeps how far one was, also when the page goes before the browser told it', async () => {
    const page = await open(summaries);
    Object.assign(page.findByAttr('class', 'sp-main sp-list session-content') ?? {}, {
      scrollTop: 300,
    });
    await page.go(`#/s/${encodeURIComponent(passed.page.id)}`);
    expect(page.html()).not.toContain('sp-list');
    expect(scrolled.page).toBe(300);
  });

  it('gives in each row the time as short as it can be under its title', async () => {
    const page = await open(summaries);
    const last = new Map(summaries.map(({ id, lastEventAt }) => [id, lastEventAt ?? '']));
    const times = new Map(
      [...page.html().matchAll(/<li [^>]*data-session="([^"]+)".*?<time[^>]*>([^<]*)</gs)].map(
        ([, id = '', time]) => [id, time],
      ),
    );
    const over = new Set<string>(
      ROW_GROUPS.filter((name) => name !== 'day' && name !== 'blank').map((name) =>
        say.group(name),
      ),
    );
    let [today, before] = [0, 0];
    for (const [title, ids] of groupsOf(page.html()))
      for (const id of ids) {
        const at = last.get(id) ?? '';
        expect(times.get(id), title).toBe(say.listed(at, NOW, over.has(title) ? undefined : at));
        if (!over.has(title)) continue;
        if (say.day(at) === say.day(EXAMPLE_NOW)) today += 1;
        else before += 1;
      }
    expect(Math.min(today, before)).toBeGreaterThan(0);
  });

  it.each(Object.entries(examplePages))(
    'says of the example %s what its row holds',
    async (_, one) => {
      const page = await open([exampleSummary(one)]);
      useList.setState({ open: ['blank'] });
      await page.until(() => page.html().includes('data-session'));
      const html = page.html();
      const text = textOf(html);
      const { row } = one;
      const last = one.page.last ?? '';
      for (const sentence of [
        say.changedAfter(row),
        say.ends(row),
        say.open(row),
        say.latest(row),
        say.needs(row),
        say.fact(row, last),
        row.waits || row.questions ? undefined : say.rowEnded(row, last),
        say.andMore(row.more, 'check'),
        say.noRequest(row.name ?? row.first),
        say.clock(last),
      ])
        if (sentence) expect(text).toContain(sentence);
      for (const quoted of row.questions?.list ?? [])
        expect(text.replaceAll('`', '')).toContain(quoted.slice(0, 40).replaceAll('`', ''));
      // Red is only what a run printed as failed.
      const red = Array.from(html.matchAll(/<b class="sp-bad">(.*?)<\/b>/g), ([, word]) => word);
      const printed = row.run?.counts?.failed || row.run?.end === 'failed';
      if (!printed) expect(red).toEqual([]);
      for (const word of red) expect(word).toMatch(/failed$/);
    },
  );

  it('tells what limits a result as plainly as a late change', async () => {
    for (const [one, isLimited] of [
      [examplePages.odd, true],
      [examplePages.blind, true],
      [examplePages.passed, false],
      [examplePages.whichFailed, false],
    ] as const) {
      const page = await open([exampleSummary(one)]);
      const fact = say.fact(one.row, one.page.last ?? '');
      const lines = Array.from(page.html().matchAll(/<p class="sp-late">(.*?)<\/p>/g), ([, line]) =>
        textOf(line ?? ''),
      );
      expect(lines.includes(fact ?? 'none'), one.page.id).toBe(isLimited);
    }
  });

  it('names the program only where there are several', async () => {
    const one = await open([exampleSummary(passed), exampleSummary(failed)]);
    expect(one.html()).not.toContain('sp-by');
    const two = await open([
      exampleSummary(passed),
      { ...exampleSummary(failed), provider: 'codex' },
    ]);
    expect(textOf(two.html())).toContain('Codex');
  });

  it.each([
    ['ledger', 'ledger', ''],
    ['salidium-understanding', 'salidium-', 'understanding'],
    ['understandinglane', 'understandingl', 'ane'],
    ['lane-understanding-b-e32bcc', 'lane-understan', 'ding-b-e32bcc'],
    ['a-very-long-name-of-a-project-with-an-end', 'a-very-long-n…', 't-with-an-end'],
    // Large and wide letters take more room.
    ['WWWWWWWWWWWW', 'WWWWWWW', 'WWWWW'],
    ['W'.repeat(40), 'WWWWWW…', 'WWWWWWW'],
    ['潮汐表の週番号を計算する', '潮汐表の週番号を', '計算する'],
  ])('gives the project %j two lines at most', (name, ...lines) => {
    expect(twoLines(name)).toEqual(lines);
  });

  it('says to the ear where the words of the session end and what was recorded begins', async () => {
    const page = await open([exampleSummary(passed)]);
    const text = textOf(rowIn(page.html(), passed.page.id));
    const [marks] = say.marks(passed.row, exampleSummary(passed).lastEventAt ?? '');
    expect(text).toContain(`${LABELS.recorded}: ${marks?.text}`);
  });

  it('keeps a session without a row at its day, with title and time, and says why', async () => {
    const unread = { ...exampleSummary(passed), id: 'unread', row: undefined, title: 'Older work' };
    const old = { ...exampleSummary(failed), row: { ...failed.row, v: 0 }, title: 'Made before' };
    const page = await open([unreadableSummary, unread, old]);
    const [day] = groupsOf(page.html());
    expect(day?.[0]).toBe(say.day(unread.lastEventAt ?? ''));
    for (const [id, title] of [
      [unreadableSummary.id, unreadableSummary.title],
      ['unread', 'Older work'],
      [old.id, 'Made before'],
    ] as const) {
      expect(textOf(rowIn(page.html(), id))).toContain(title);
      expect(rowIn(page.html(), id)).toContain('<time');
      expect(rowIn(page.html(), id)).toContain('sp-fact');
    }
  });

  it('says how many sessions it leaves out, and how many are still being read', async () => {
    const page = await open(summaries, { total: 5_000, waiting: 12 });
    const text = textOf(page.html());
    expect(text).toContain(say.many(5_000, 'session'));
    expect(text).toContain(say.newest(summaries.length, 5_000));
    expect(text).toContain(say.reading(12));
  });

  it('keeps five rows of a group over the days in sight, and all that wait or work', async () => {
    const many = (what: string, one: typeof passed, minutes = 1) =>
      Array.from({ length: 12 }, (_, at) => ({
        ...exampleSummary(one),
        id: `${what}${at}`,
        lastEventAt: new Date(NOW - at * minutes * 60_000).toISOString(),
      }));
    const lists = [
      many('failed', failed),
      many('waits', examplePages.permission),
      many('works', atWork),
      many('asks', examplePages.questions),
    ];
    const page = await open(lists.flat());
    const inSight = (what: string) =>
      groupsOf(page.html()).flatMap(([, ids]) => ids.filter((id) => id.startsWith(what))).length;
    expect(inSight('failed')).toBe(5);
    expect(inSight('asks')).toBe(5);
    expect(inSight('waits')).toBe(12);
    expect(inSight('works')).toBe(12);
    expect(textOf(page.html()).split(say.andMore(7, 'session') ?? '')).toHaveLength(3);
  });

  it('keeps ten rows of a day and three days in sight, and says how many more there are', async () => {
    const days = Array.from({ length: 60 }, (_, at) =>
      example(`s${at}`, {
        lastEventAt: new Date(NOW - (at < 14 ? at : at * 60 * 24) * 60_000).toISOString(),
      }),
    );
    const page = await open(days);
    const groups = groupsOf(page.html());
    expect(groups).toHaveLength(3);
    expect(groups[0]?.[1]).toHaveLength(10);
    const inSight = groups.slice(1).reduce((n, [, ids]) => n + ids.length, 0);
    expect(textOf(page.html())).toContain(say.andMore(4, 'session'));
    expect(textOf(page.html())).toContain(say.andMore(60 - 14 - inSight, 'session'));
  });

  it('keeps the row on which the person is in sight, and leaves it in a fold that is open', async () => {
    const page = await open(
      Array.from({ length: 30 }, (_, at) =>
        example(`s${at}`, { lastEventAt: new Date(NOW - at * 60_000).toISOString() }),
      ),
    );
    const before = () => page.html().split('<details')[0] ?? '';
    // Swedish writes a day as the list does.
    const key = `day:${new Date(NOW).toLocaleDateString('sv')}`;
    for (const held of [{ pointer: 's20' }, { left: 's20' }, { keyboard: 's20' }]) {
      await act(async () => useList.setState({ held: {} }));
      expect(before()).not.toContain('data-session="s20"');
      await act(async () => useList.setState({ held }));
      expect(before()).toContain('data-session="s20"');
    }
    await act(async () => useList.setState({ open: [key] }));
    expect(before()).not.toContain('data-session="s10"');
    expect(page.html()).toContain('data-session="s20"');
  });

  it('holds no row any more once its list is gone', async () => {
    const page = await open([example('a')]);
    await act(async () => useList.setState({ held: { keyboard: 'a' } }));
    await act(async () => page.daemon.tell({ type: 'sessionRemoved', id: 'a' }));
    await page.until(() => useAppStore.getState().sessionOrder.length === 0);
    expect(useList.getState().held).toEqual({});
  });

  it('folds the sessions without activity into one line', async () => {
    const page = await open([
      exampleSummary(passed),
      exampleSummary(blank),
      { ...exampleSummary(blank), id: 'blank-2' },
    ]);
    expect(page.html()).toContain(`<summary>${say.blank(2)}</summary>`);
    expect(page.html()).not.toContain('data-session="blank-2"');
    await act(async () => useList.setState({ open: ['blank'] }));
    expect(page.html()).toContain('data-session="blank-2"');
  });

  it('puts the same rows under the names of their projects', async () => {
    const page = await open([
      ...summaries,
      // Another folder with a name that is there already.
      example('twin', { cwd: '/Users/sam/old/ledger', repoRoot: '/Users/sam/old/ledger' }),
    ]);
    const before = groupsOf(page.html()).flatMap(([, ids]) => ids);
    await act(async () => page.findButtonByText('By project')?.dispatchClick());
    const groups = groupsOf(page.html());
    const titles = groups.map(([title]) => title);
    expect(new Set(titles).size).toBe(titles.length);
    expect(titles.filter((title) => title.startsWith('ledger '))).toHaveLength(
      titles.some((title) => title === 'ledger') ? 0 : 2,
    );
    for (const { id, repoRoot, cwd } of summaries) {
      const group = groups.slice(0, -1).find(([, ids]) => ids.includes(id));
      if (group) expect(group[0].split(' ')[0]).toBe((repoRoot ?? cwd).split('/').at(-1));
    }
    // The first project is the one whose session stands first among all.
    expect(groups[0]?.[1][0]).toBe(before[0]);
  });

  it('tells two projects with the same folder name apart in each row', async () => {
    const roots = ['/Users/sam/dev/shop', '/Users/sam/work/shop', '/Volumes/disk/dev/shop'];
    const page = await open([
      ...[...roots, '/Users/sam/dev/ledger'].map((root, at) =>
        example(`p${at}`, { cwd: root, repoRoot: root }),
      ),
      example('again', { cwd: `${roots[1]}/src`, repoRoot: roots[1] }),
    ]);
    const name = (id: string) =>
      textOf(rowIn(page.html(), id).match(/<p class="sp-meta"><b[^>]*>(.*?)<\/b>/)?.[1] ?? '');
    expect(['p0', 'p1', 'p2', 'p3', 'again'].map(name)).toEqual([
      'sam/dev/shop',
      'work/shop',
      'disk/dev/shop',
      'ledger',
      'work/shop',
    ]);
    // Under the names of the projects no row repeats it, except for what was archived.
    const archived = { cwd: '/Users/sam/work/shop', repoRoot: '/Users/sam/work/shop' };
    await act(async () => page.daemon.change(example('p1', { ...archived, away: EXAMPLE_NOW })));
    await act(async () => page.findButtonByText('By project')?.dispatchClick());
    await page.until(() => name('p1') === 'work/shop' && name('again') === '');
    expect(name('p0')).toBe('');
  });

  it.each([false, true])(
    'shows how to begin where no session is recorded yet, paired: %s',
    async (paired) => {
      if (paired) useAppStore.setState({ authRealm: 'companion-readonly' });
      const page = await open([], { waiting: 12 });
      expect(page.html()).toContain('first-run');
      await page.until(() => page.html().includes(say.reading(12) ?? ''));
      // The bar of the list stands over it.
      for (const name of [LABELS.sessions, LABELS.more]) expect(page.html()).toContain(name);
      for (const line of [LABELS.noSessions, say.begin(), LABELS.documentation])
        expect(page.html()).toContain(line);
      // A paired device is not where the agent works.
      for (const line of [say.connect(), LABELS.copySetup])
        expect(page.html().includes(line), line).toBe(!paired);
      await act(async () => page.daemon.change(exampleSummary(passed)));
      await page.until(() => page.html().includes('data-session'));
      expect(page.html()).not.toContain('first-run');
    },
  );
});

describe('how the list follows the daemon', () => {
  it('takes in 2,000 sessions with one sorting, and a burst of the stream with one more', async () => {
    const many = Array.from({ length: 2_000 }, (_, at) =>
      example(`s${at}`, { lastEventAt: new Date(NOW - at * 60_000).toISOString() }),
    );
    const page = await open(many);
    expect(Object.keys(useAppStore.getState().sessions)).toHaveLength(2_000);
    expect(sortIds).toHaveBeenCalledTimes(1);
    const at = new Date(NOW).toISOString();
    await act(async () => {
      page.daemon.tell(
        ...many.slice(-200).map(
          (one): StreamMessage => ({
            type: 'session',
            summary: { ...one, lastEventAt: at },
          }),
        ),
      );
    });
    await page.until(() => useAppStore.getState().sessions.s1999?.lastEventAt === at);
    expect(sortIds).toHaveBeenCalledTimes(2);
  });

  it('asks at each connection only for what changed, and drops what is gone', async () => {
    const page = await open(summaries);
    expect(page.daemon.asked).toEqual(['GET rows']);
    const { daemon } = page;
    // While the connection is lost, one session changes and one is deleted.
    Object.assign(daemon, { version: 2, changed: [passed.page.id] });
    const later = { ...exampleSummary(passed), row: { ...passed.row, name: 'Another name' } };
    daemon.change(later);
    daemon.remove(failed.page.id);
    await act(async () => daemon.drop());
    await page.until(() => daemon.asked.length > 1);
    await page.until(() => textOf(page.html()).includes('Another name'));
    expect(daemon.asked[1]).toBe('GET rows?have=1');
    expect(useAppStore.getState().sessions[failed.page.id]).toBeUndefined();
    expect(Object.keys(useAppStore.getState().sessions)).toHaveLength(summaries.length - 1);
  });

  it('puts what the stream tells during a question over the answer to it', async () => {
    let answer: (lines: SessionLines) => void = () => undefined;
    let tell: (message: StreamMessage) => void = () => undefined;
    const [gone, changed, later] = ['gone', 'changed', 'later'].map((id) => example(id));
    if (!gone || !changed || !later) throw new Error('three sessions');
    const newer = { ...changed, title: 'Its new title' };
    const stop = followLines(
      {
        rows: () => new Promise((done) => (answer = done)),
        stream: (_, onMessage, onStatus) => {
          tell = onMessage;
          onStatus('open');
          return () => undefined;
        },
      },
      windowThatIs('visible').seen,
    );
    // The daemon wrote its answer before these three, and it arrives after them.
    tell({ type: 'sessionRemoved', id: gone.id });
    tell({ type: 'session', summary: newer });
    tell({ type: 'session', summary: later });
    expect(useAppStore.getState().sessionsLoaded).toBe(false);
    const sessions = [gone, changed];
    answer({ version: '1', total: 2, waiting: 0, ids: sessions.map(({ id }) => id), sessions });
    await vi.waitFor(() => expect(useAppStore.getState().sessionsLoaded).toBe(true));
    expect(useAppStore.getState().sessions).toEqual({ changed: newer, later });
    stop();
  });

  it('keeps its rows when the daemon does not answer, and asks again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const lines = (...ids: string[]): SessionLines => {
      const sessions = ids.map((id) => example(id));
      return { version: String(ids.length), total: ids.length, waiting: 0, ids, sessions };
    };
    const listed = () => useAppStore.getState().sessionOrder.toSorted();
    const rows = vi.fn(async () => lines('gone', 'stays'));
    let connect: () => void = () => undefined;
    const stop = followLines(
      {
        rows,
        stream: (_, _onMessage, onStatus) => {
          connect = () => onStatus('open');
          connect();
          return () => undefined;
        },
      },
      windowThatIs('visible').seen,
    );
    onTestFinished(stop);
    await vi.advanceTimersByTimeAsync(0);
    expect(listed()).toEqual(['gone', 'stays']);

    rows.mockRejectedValueOnce(new Error('no answer'));
    connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(listed()).toEqual(['gone', 'stays']);
    expect(useAppStore.getState().daemonError?.message).toBe('no answer');

    rows.mockResolvedValueOnce(lines('stays'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listed()).toEqual(['stays']);
    expect(useAppStore.getState().daemonError).toBeUndefined();
  });

  it('takes no answer any more once nobody follows it', async () => {
    let answer: (lines: SessionLines) => void = () => undefined;
    const stop = followLines(
      {
        rows: () => new Promise((done) => (answer = done)),
        stream: (_, _onMessage, onStatus) => {
          onStatus('open');
          return () => undefined;
        },
      },
      windowThatIs('visible').seen,
    );
    stop();
    answer({ version: '1', total: 1, waiting: 0, ids: ['other'], sessions: [example('other')] });
    await new Promise<void>((done) => queueMicrotask(done));
    expect(useAppStore.getState().sessionOrder).toEqual([]);
    expect(useAppStore.getState().sessionsLoaded).toBe(false);
  });

  describe('in a window that nobody sees', () => {
    const second = 1_000;
    /** The list in a window, with what it asked and how often it opened and closed its stream. */
    function follow(is: DocumentVisibilityState, waiting = 0) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const window = windowThatIs(is);
      const did = { asked: [] as Array<string | undefined>, opened: 0, closed: 0 };
      const said: string[] = [];
      const unsubscribe = useAppStore.subscribe(({ listConnection }) => said.push(listConnection));
      const stop = followLines(
        {
          rows: async (have) => {
            did.asked.push(have);
            return { version: `${did.asked.length}`, total: 0, waiting, ids: [], sessions: [] };
          },
          stream: (_, __, onStatus) => {
            did.opened += 1;
            onStatus('connecting');
            onStatus('open');
            return () => {
              did.closed += 1;
              onStatus('closed');
            };
          },
        },
        window.seen,
      );
      onTestFinished(() => {
        stop();
        unsubscribe();
        vi.useRealTimers();
      });
      return { ...window, did, said, stop };
    }

    it('keeps its stream for ten seconds, and asks what changed when it is seen again', async () => {
      const { did, said, turn } = follow('visible');
      turn('hidden');
      await vi.advanceTimersByTimeAsync(9 * second);
      expect(did).toEqual({ asked: [undefined], opened: 1, closed: 0 });
      await vi.advanceTimersByTimeAsync(2 * second);
      expect(did).toEqual({ asked: [undefined], opened: 1, closed: 1 });
      await vi.advanceTimersByTimeAsync(3_600 * second);
      turn('visible');
      await vi.advanceTimersByTimeAsync(second);
      expect(did).toEqual({ asked: [undefined, '1'], opened: 2, closed: 1 });
      // Nobody is told that a connection was lost.
      expect(said).not.toContain('closed');
      expect(said).not.toContain('reconnecting');
    });

    it('changes nothing after a quick look at another window', async () => {
      const { did, turn } = follow('visible');
      for (const _ of [1, 2, 3]) {
        turn('hidden');
        await vi.advanceTimersByTimeAsync(6 * second);
        turn('visible');
      }
      await vi.advanceTimersByTimeAsync(60 * second);
      expect(did).toEqual({ asked: [undefined], opened: 1, closed: 0 });
    });

    it('reads the list once when it is opened behind another, and follows it when it is seen', async () => {
      const { did, turn } = follow('hidden', 3);
      await vi.advanceTimersByTimeAsync(60 * second);
      expect(did).toEqual({ asked: [undefined], opened: 0, closed: 0 });
      expect(useAppStore.getState().sessionsLoaded).toBe(true);
      turn('visible');
      await vi.advanceTimersByTimeAsync(second);
      expect(did).toEqual({ asked: [undefined, '1'], opened: 1, closed: 0 });
    });

    it('asks no more for older sessions that are still being read', async () => {
      const { did, turn } = follow('visible', 3);
      await vi.advanceTimersByTimeAsync(6 * second);
      expect(did.asked).toHaveLength(2);
      turn('hidden');
      await vi.advanceTimersByTimeAsync(11 * second);
      const { length } = did.asked;
      await vi.advanceTimersByTimeAsync(60 * second);
      expect(did.asked).toHaveLength(length);
    });

    it('opens nothing any more after the list was left', async () => {
      const { did, turn, stop } = follow('visible');
      turn('hidden');
      stop();
      turn('visible');
      await vi.advanceTimersByTimeAsync(60 * second);
      expect(did).toEqual({ asked: [undefined], opened: 1, closed: 1 });
    });
  });

  it('asks again while older sessions are still being read', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
      shouldAdvanceTime: true,
      advanceTimeDelta: 50,
    });
    const page = await open(summaries, { waiting: 3 });
    page.daemon.waiting = 0;
    page.daemon.version = 2;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await page.until(() => !textOf(page.html()).includes(say.reading(3) ?? ''));
    expect(page.daemon.asked).toEqual(['GET rows', 'GET rows?have=1']);
    vi.useRealTimers();
  });

  it('says over the rows that recording is paused, as soon as the stream tells it', async () => {
    const page = await open(summaries);
    const text = () => textOf(page.html());
    expect(text()).not.toContain('paused');
    const pause = async (paused?: string) => {
      page.daemon.paused = paused;
      page.daemon.version += 1;
      await act(async () => page.daemon.tell({ type: 'paused' }));
    };
    await pause(EXAMPLE_NOW);
    const line = say.paused({ paused: EXAMPLE_NOW }, say.shownAt({ at: EXAMPLE_NOW })) ?? '';
    expect(line).toMatch(/^Recording has been paused since \d\d:\d\d\. /);
    await page.until(() => text().includes(line));
    expect(text().indexOf(line)).toBeLessThan(
      text().indexOf(say.many(summaries.length, 'session')),
    );
    await pause();
    await page.until(() => !text().includes(line));
  });

  it('leaves out old sessions that the stream tells, when it leaves out some already', async () => {
    const page = await open([exampleSummary(passed), exampleSummary(failed)], { total: 900 });
    await act(async () => {
      page.daemon.tell(
        { type: 'session', summary: example('old', { lastEventAt: '2025-01-01T00:00:00.000Z' }) },
        { type: 'session', summary: example('new', { lastEventAt: EXAMPLE_NOW }) },
      );
    });
    await page.until(() => 'new' in useAppStore.getState().sessions);
    expect(useAppStore.getState().sessions.old).toBeUndefined();
  });

  it('says the right number when one that it leaves out goes on, or is deleted', async () => {
    const page = await open([exampleSummary(passed), exampleSummary(failed)], { total: 561 });
    const says = (n: number) => textOf(page.html()).includes(say.many(n, 'session'));
    expect(says(561)).toBe(true);
    // At once, and also after the next answer. A new one counts with that.
    await act(async () => page.daemon.change(example('old', { lastEventAt: EXAMPLE_NOW })));
    await page.until(() => 'old' in useAppStore.getState().sessions);
    expect(says(561)).toBe(true);
    expect(page.daemon.asked).toHaveLength(1);
    page.daemon.total = 562;
    await act(async () => page.daemon.change(example('new', { lastEventAt: EXAMPLE_NOW })));
    await page.until(() => says(562));
    expect(page.daemon.asked).toHaveLength(2);
    page.daemon.total = 561;
    await act(async () => page.daemon.remove('one that it leaves out'));
    await page.until(() => says(561));
    expect(page.daemon.asked).toHaveLength(2);
    await page.until(() => page.daemon.asked.length === 3);
    expect(says(561)).toBe(true);
  });

  it('moves a session at work only when its group changes', async () => {
    const works = (id: string, minutes: number): SessionSummary => ({
      ...exampleSummary(atWork),
      id,
      lastEventAt: new Date(NOW - minutes * 60_000).toISOString(),
    });
    const page = await open([works('a', 1), works('b', 2), works('c', 3)]);
    const orderOf = (name: Parameters<typeof say.group>[0]) =>
      groupsOf(page.html()).find(([title]) => title === say.group(name))?.[1];
    expect(orderOf('atWork')).toEqual(['a', 'b', 'c']);
    await act(async () => page.daemon.change(works('c', 0)));
    await page.until(() => useAppStore.getState().sessions.c?.lastEventAt === EXAMPLE_NOW);
    expect(orderOf('atWork')).toEqual(['a', 'b', 'c']);
    // Under the pointer it stays, too, although it waits for the person now.
    const waits = { ...works('c', 0), row: examplePages.permission.row };
    await act(async () => useList.setState({ held: { pointer: 'c' } }));
    await act(async () => page.daemon.change(waits));
    await page.until(() => useAppStore.getState().sessions.c?.row?.state === 'waits');
    expect(orderOf('atWork')).toEqual(['a', 'b', 'c']);
    await act(async () => useList.setState({ held: {} }));
    expect(orderOf('atWork')).toEqual(['a', 'b']);
    expect(orderOf('waiting')).toEqual(['c']);
  });

  it('puts itself in order while nobody looks, and moves no row before the eyes of somebody', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    onTestFinished(() => void vi.useRealTimers());
    const at = (id: string, minutes: number) =>
      example(id, { lastEventAt: new Date(NOW - minutes * 60_000).toISOString() });
    const Order = () => useGroups(NOW).flatMap(({ list }) => list.map(({ session }) => session.id));
    const shown = await mountWithMiniDom(<Order />);
    close = shown.unmount;
    const order = () => textOf(shown.html());
    const { seen, turn } = windowThatIs('visible');
    let answers: Array<(sessions: SessionSummary[]) => void> = [];
    let tell: (message: StreamMessage) => void = () => undefined;
    const stop = followLines(
      {
        rows: () =>
          new Promise((done) =>
            answers.push((sessions) => {
              const ids = ['a', 'b', 'c'];
              done({ version: 'some', total: 3, waiting: 0, ids, sessions });
            }),
          ),
        stream: (_, onMessage, onStatus) => {
          tell = onMessage;
          onStatus('open');
          return () => undefined;
        },
      },
      seen,
    );
    onTestFinished(stop);
    const after = (ms: number, what: () => void = () => undefined) =>
      act(async () => {
        what();
        await vi.advanceTimersByTimeAsync(ms);
      });
    const answer = (...sessions: SessionSummary[]) => {
      for (const one of answers) one(sessions);
      answers = [];
    };
    const goesOn = (id: string, minutes: number) =>
      tell({ type: 'session', summary: at(id, minutes) });
    await after(0, () => answer(at('a', 9), at('b', 8), at('c', 7)));
    expect(order()).toBe('cba');
    await after(100, () => goesOn('a', 6));
    expect(order()).toBe('cba');
    await after(0, () => turn('hidden'));
    expect(order()).toBe('acb');
    await after(100, () => goesOn('b', 5));
    expect(order()).toBe('bac');
    // The last that it heard is shown with the first look.
    await after(0, () => {
      goesOn('c', 4);
      turn('visible');
    });
    expect(order()).toBe('cba');
    await after(100, () => goesOn('a', 3));
    expect(order()).toBe('cba');

    // After a longer while the answer puts it in order, but not when it comes late.
    await after(11_000, () => turn('hidden'));
    await after(500, () => turn('visible'));
    await after(0, () => answer(at('b', 2)));
    expect(order()).toBe('bac');
    await after(11_000, () => turn('hidden'));
    await after(1_500, () => turn('visible'));
    await after(0, () => answer(at('c', 1)));
    expect(order()).toBe('bac');
  });

  it('leaves out what Salidium itself ran, also a row that came before that was known', async () => {
    const own = '[salidium-explainer] Explain this session';
    const row = (id: string, more: Partial<SessionSummary>) => ({
      ...example(id),
      title: id,
      ...more,
    });
    const early = row('early', { title: undefined });
    const tellers: Array<(message: StreamMessage) => void> = [];
    const stop = followLines(
      {
        rows: async () => ({
          version: '1',
          total: 1,
          waiting: 0,
          ids: ['early'],
          sessions: [early],
        }),
        stream: (_, onMessage, onStatus) => {
          tellers.push(onMessage);
          onStatus('open');
          return () => undefined;
        },
      },
      windowThatIs('visible').seen,
    );
    onTestFinished(stop);
    await vi.waitFor(() => expect(Object.keys(useAppStore.getState().sessions)).toEqual(['early']));
    for (const summary of [
      row('early', { title: own, cwd: '/home/me/.salidium/explainer' }),
      row('told', { internal: true }),
      row('quoted', { title: `Why is "${own}" in my list?` }),
      row('denied', { title: own, internal: false }),
    ])
      tellers[0]?.({ type: 'session', summary });
    await vi.waitFor(() =>
      expect(Object.keys(useAppStore.getState().sessions).sort()).toEqual(['denied', 'quoted']),
    );
  });
});

describe('the search in all sessions', () => {
  const type = (word: string) => act(async () => useList.setState({ word }));
  const hit = (id: string, more: Partial<Found['hits'][number]> = {}): Found['hits'][number] => ({
    id,
    in: 'answer',
    text: 'The rounding of cents is now the same everywhere.',
    project: 'ledger',
    ...more,
  });
  const found = (hits: Found['hits'], more: Partial<Found> = {}): Found => ({
    word: 'cent',
    of: 28,
    hits,
    part: 0,
    waiting: 0,
    ...more,
  });

  it('shows only the sessions with the word, in their groups, and the place where it stands', async () => {
    const answer = found([hit(passed.page.id), hit(failed.page.id)]);
    const page = await open(summaries, { find: () => answer });
    await type('cent');
    await page.until(() => page.html().includes('<mark>'));
    const ids = groupsOf(page.html()).flatMap(([, list]) => list);
    expect(new Set(ids)).toEqual(new Set([passed.page.id, failed.page.id]));
    expect(textOf(page.html())).toContain(say.found(answer));
    expect(page.html()).toContain('<mark>cent</mark>');
    await type('');
    await page.until(() => !page.html().includes('<mark>'));
    expect(textOf(page.html())).toContain(say.many(summaries.length, 'session'));
  });

  it('gives a session that is not in the list its own title, project and time', async () => {
    const last = '2025-03-04T09:00:00.000Z';
    const answer = found([
      hit('older', { title: 'Round the tide table', project: 'harbor', last }),
      hit('oldest', { title: 'First sums', last: '2024-01-02T09:00:00.000Z' }),
      hit(passed.page.id),
    ]);
    const page = await open([exampleSummary(passed)], { find: () => answer });
    await type('cent');
    await page.until(() => page.html().includes('data-session="older"'));
    const groups = groupsOf(page.html());
    expect(groups.flatMap(([, list]) => list)).toEqual([passed.page.id, 'older', 'oldest']);
    expect(groups[1]?.[0]).toBe(say.day(last));
    const row = textOf(rowIn(page.html(), 'older'));
    for (const part of ['Round the tide table', 'harbor', say.clock(last)])
      expect(row).toContain(part);
  });

  it('puts what the list leaves out under its own project when two have the same name', async () => {
    const at = (root: string) => ({ cwd: root, repoRoot: root });
    const [mine, theirs] = ['/Users/sam/dev/shop', '/Users/sam/work/shop'];
    const older = { project: 'shop', last: '2025-03-04T09:00:00.000Z' };
    const page = await open([example('a', at(mine)), example('b', at(theirs))], {
      total: 900,
      find: () =>
        found([
          hit('a'),
          hit('b'),
          hit('c', { ...older, root: theirs }),
          hit('d', { ...older, root: '/Users/sam/old/shop' }),
        ]),
    });
    await act(async () => page.findButtonByText('By project')?.dispatchClick());
    await type('cent');
    await page.until(() => page.html().includes('data-session="d"'));
    expect(groupsOf(page.html()).map(([, ids]) => ids)).toEqual([['a'], ['b', 'c'], ['d']]);
  });

  it('shows no session any more that was deleted since it was found', async () => {
    const [one, two] = [passed.page.id, failed.page.id];
    const older = { title: 'Round the tide table', last: '2025-03-04T09:00:00.000Z' };
    let goOn: (rest: Found) => void = () => undefined;
    const page = await open(summaries, {
      total: 900,
      find: (_, after) =>
        after
          ? new Promise<Found>((done) => {
              goOn = done;
            })
          : found([hit(one), hit(two), hit('older', older)], { of: 250, next: 'x' }),
    });
    await type('cent');
    await page.until(() => page.html().includes('data-session="older"'));
    // Another window deletes them, one of the list and one that it leaves out.
    await act(async () => page.daemon.remove(one));
    await act(async () => page.daemon.remove('older'));
    await page.until(() => !page.html().includes('data-session="older"'));
    const ids = () => groupsOf(page.html()).flatMap(([, list]) => list);
    expect(ids()).toEqual([two]);
    // Nor does the rest of the search bring them back.
    await act(async () => goOn(found([hit('oldest', { last: older.last })], { of: 650 })));
    await page.until(() => page.html().includes('data-session="oldest"'));
    expect(ids()).toEqual([two, 'oldest']);
    expect(textOf(page.html())).toContain(say.found(found([hit(two), hit('oldest')], { of: 898 })));
  });

  it.each([0, 400])(
    'finds none that was deleted while the connection was gone, with %s left out',
    async (left) => {
      const [one, two] = [passed.page.id, failed.page.id];
      const answer = found([hit(one, { last: EXAMPLE_NOW }), hit(two), hit('older')]);
      const page = await open([exampleSummary(passed), exampleSummary(failed)], {
        total: 2 + left,
        find: () => answer,
      });
      await type('cent');
      await page.until(() => page.html().includes('data-session="older"'));
      page.daemon.drop();
      page.daemon.forget(one);
      page.daemon.total = 1 + left;
      await page.until(() => !useAppStore.getState().sessions[one]);
      // Of an older one the list cannot know, as long as it leaves some out.
      expect(groupsOf(page.html()).flatMap(([, list]) => list)).toEqual(
        left ? [two, 'older'] : [two],
      );
    },
  );

  it('marks the word in a title that holds it, and does not repeat the title', async () => {
    const title = 'Round the tide table';
    const line = 'Round the tide table to whole centimetres.';
    const answer = found([
      hit('named', { in: 'name', text: title, title }),
      hit('told', { in: 'request', text: title, title }),
      hit('longer', { in: 'request', text: line, title }),
      // What the search found is in a part of the name that the row does not show.
      hit('apart', { in: 'name', text: title, title: 'Tables' }),
    ]);
    const page = await open(summaries, { find: () => ({ ...answer, word: 'tide' }) });
    await type('tide');
    await page.until(() => page.html().includes('data-session="apart"'));
    for (const [id, inTitle] of [
      ['named', true],
      ['told', true],
      ['longer', false],
      ['apart', false],
    ] as const) {
      const row = rowIn(page.html(), id);
      expect(row.split('<mark>').length, id).toBe(2);
      expect(row.includes('sp-hit'), id).toBe(!inTitle);
      expect(row, id).toContain('<mark>tide</mark>');
      if (inTitle) expect(textOf(row).split(title).length, id).toBe(2);
    }
  });

  it('goes on until all sessions are searched, and adds the numbers', async () => {
    const answers: Record<string, Found> = {
      start: found([hit(passed.page.id, { text: 'half a cent' })], {
        of: 250,
        next: 'x',
        part: 1,
        waiting: 4,
        more: 2,
      }),
      x: found([hit(failed.page.id)], { of: 50, part: 2, waiting: 4 }),
    };
    const page = await open(summaries, { find: (_, after) => answers[after ?? 'start'] });
    await type('  cent ');
    const whole = found([hit(passed.page.id), hit(failed.page.id)], {
      of: 300,
      more: 2,
      part: 3,
      waiting: 4,
    });
    await page.until(() => textOf(page.html()).includes(say.found(whole)));
    const text = textOf(page.html());
    // What was not searched matters less than what was found, so it is the last to be said.
    const order = [
      say.found(whole),
      'half a cent',
      say.andMore(2, 'session'),
      say.unsearched(whole),
    ];
    const places = order.map((one) => text.indexOf(one ?? 'none'));
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(places).not.toContain(-1);
    expect(page.daemon.asked.filter((one) => one.includes('find'))).toEqual([
      'GET find?q=cent',
      'GET find?q=cent&after=x',
    ]);
  });

  it('says "not found" and "not searched yet" in two different sentences', async () => {
    const { none } = exampleFound;
    const page = await open(summaries, { find: () => none });
    await type('dollar');
    await page.until(() => textOf(page.html()).includes(say.found(none)));
    expect(page.html()).not.toContain('sp-group');
    expect(say.unsearched(none)).toBeUndefined();
    const unread = { ...none, waiting: 12 };
    const later = await open(summaries, { find: () => unread });
    await type('dollar');
    await later.until(() => textOf(later.html()).includes(say.found(unread)));
    expect(textOf(later.html())).toContain(say.unsearched(unread));
  });

  it('asks once for a word that is typed quickly, and drops the answer to an older one', async () => {
    const answers: Record<string, Found> = {
      cent: found([hit(passed.page.id)]),
      euro: { ...found([hit(failed.page.id)]), word: 'euro' },
    };
    const page = await open(summaries, { find: (word) => answers[word] });
    for (const word of ['c', 'ce', 'cen', 'cent']) await type(word);
    await page.until(() => page.html().includes('<mark>'));
    expect(page.daemon.asked.filter((one) => one.includes('find'))).toEqual(['GET find?q=cent']);
    await type('euro');
    // The rows of the word before stay until there are new ones, and the line over them names it.
    expect(page.html()).toContain('<mark>cent</mark>');
    expect(textOf(page.html())).toContain(say.found(answers.cent as Found));
    expect(page.html()).toContain('aria-busy="true"');
    await page.until(() => textOf(page.html()).includes(say.found(answers.euro as Found)));
  });

  it('says how far a search is only when it takes long', async () => {
    const first = found([hit(passed.page.id)], { of: 2, next: 'x' });
    const waits: Array<(answer: Found) => void> = [];
    const page = await open(summaries, {
      find: () => new Promise((done) => waits.push(done)),
    });
    const text = () => textOf(page.html());
    const nothing = say.searching(0, summaries.length) ?? 'none';
    const begins = Date.now();
    await type('cent');
    await page.until(() => waits.length === 1);
    expect(text()).toContain(say.many(summaries.length, 'session'));
    expect(text()).not.toContain(nothing);
    await page.until(() => text().includes(nothing));
    expect(Date.now() - begins).toBeGreaterThanOrEqual(1_000);
    // A part of the answer says how far it is at once now, because it is slow already.
    await act(async () => waits[0]?.(first));
    await page.until(() => waits.length === 2);
    expect(text()).toContain(say.found(first));
    expect(text()).toContain(say.searching(2, summaries.length));
    await act(async () => waits[1]?.(found([], { of: 1 })));
    await page.until(() => !page.html().includes('aria-busy="true"'));
    expect(text()).not.toContain(say.searching(2, summaries.length));
  });

  it('says that the search failed, over all sessions, as long as its word stands in the field', async () => {
    const answers: Record<string, Found> = { cent: found([hit(passed.page.id)]) };
    const page = await open(summaries, { find: (word) => answers[word] });
    const why = say.notDone('search', 'error');
    const rows = () => groupsOf(page.html()).flatMap(([, list]) => list).length;
    const every = rows();
    await type('euro');
    expect(textOf(page.html())).toContain(say.many(summaries.length, 'session'));
    await page.until(() => textOf(page.html()).includes(why));
    expect(textOf(page.html())).toContain(say.unfound(summaries.length, summaries.length));
    expect(rows()).toBe(every);
    await type('cent');
    expect(textOf(page.html())).not.toContain(why);
    await page.until(() => rows() === 1);
    // What was found for the word before is no answer to this one.
    await type('euro');
    await page.until(() => textOf(page.html()).includes(why));
    expect(rows()).toBe(every);
    await type('');
    expect(textOf(page.html())).not.toContain(why);
  });

  it('keeps what was found when the rest of the sessions could not be searched', async () => {
    const first = found([hit(passed.page.id)], { of: 2, next: 'x' });
    const page = await open(summaries, { find: (_, after) => (after ? undefined : first) });
    await type('cent');
    await page.until(() => textOf(page.html()).includes(say.notDone('search', 'error')));
    const text = textOf(page.html());
    expect(text).toContain(say.found(first));
    expect(text).toContain(say.searching(2, summaries.length));
    expect(page.html()).toContain('<mark>cent</mark>');
  });
});
