import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBuilder } from '@salidium/core/testing';
import {
  type CanonicalEvent,
  type DaemonInfo,
  type Found,
  ROW_VERSION,
  type SessionLines,
  SessionLinesSchema,
  type SessionPage,
  type SessionSummary,
  SessionSummarySchema,
  type StreamMessage,
} from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { type AnotherAgent, SessionPages } from '../sessions/sessionPage.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { sessionWords } from '../sessions/sessionWords.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { createHttpServer, type HttpServerDeps } from './httpServer.ts';
import { type PageAnswer, PageRoutes } from './pageRoutes.ts';

const NOW = Date.parse('2026-08-20T12:00:00.000Z');
const DAY = 24 * 60 * 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

let dir: string;
let store: SqliteStore;
let registry: SessionRegistry;
let routes: PageRoutes;
const servers: Server[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-page-routes-'));
  store = new SqliteStore(join(dir, 'test.db'));
  registry = new SessionRegistry(store, { now: () => NOW });
  routes = new PageRoutes(registry, () => NOW);
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  registry.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const summary = (id: string, at: string): SessionSummary =>
  ({
    id,
    provider: 'claude-code',
    providerSessionId: id,
    cwd: '/made-up/shop',
    title: `Session ${id}`,
    status: 'ended',
    startedAt: at,
    lastEventAt: at,
    latestSeq: 3,
    counts: {
      turns: 1,
      toolCalls: 0,
      filesChanged: 0,
      linesAdded: 0,
      linesRemoved: 0,
      reviewOpen: 0,
      remaining: 0,
    },
  }) as SessionSummary;

/** `count` sessions, the last one `newestMs` old and each before it a second older. */
function add(prefix: string, count: number, newestMs: number): void {
  store.transaction(() => {
    for (let i = 0; i < count; i++)
      store.upsertSession(summary(`${prefix}${i}`, ago(newestMs + (count - 1 - i) * 1_000)));
  });
}

let events = 0;
const event = (sessionId: string, ts: string, more: object) =>
  ({
    id: `e${events++}`,
    sessionId,
    ts,
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'hook' },
    ...more,
  }) as CanonicalEvent;

function work(sessionId: string, ts = ago(0)): void {
  registry.ingest(sessionId, [
    event(sessionId, ts, { kind: 'turn.started', turnId: `t${events}`, prompt: 'Go on' }),
  ]);
}

/** The list and the archive are answered at once. */
const atOnce = (answer: ReturnType<PageRoutes['answer']>): PageAnswer | undefined => {
  if (answer instanceof Promise) throw new Error('this answer comes later');
  return answer;
};

function ask(have?: string, of = routes): SessionLines | undefined {
  const url = new URL('http://127.0.0.1/api/sessions/rows');
  if (have !== undefined) url.searchParams.set('have', have);
  const answer = atOnce(of.answer('GET', url));
  expect(answer?.status).toBe(answer?.body ? 200 : 204);
  return answer?.body as SessionLines | undefined;
}

/** What the answer must hold something of, because the question before it got everything. */
function mustAsk(have?: string): SessionLines {
  const lines = ask(have);
  if (!lines) throw new Error('nothing new');
  return lines;
}

const press = (method: string, id: string) =>
  atOnce(routes.answer(method, new URL(`http://127.0.0.1/api/sessions/${id}/put-away`)))?.status;

const lineOf = (id: string) => mustAsk().sessions.find((session) => session.id === id);
const idsOf = (lines: SessionLines) => lines.sessions.map(({ id }) => id);

describe('the list', () => {
  it('gives everything at the first question and then only what changed', () => {
    add('s', 3, 60_000);
    const first = mustAsk();
    expect(first.ids).toEqual(['s2', 's1', 's0']);
    expect(idsOf(first)).toEqual(first.ids);
    expect(first.total).toBe(3);
    expect(ask(first.version)).toBeUndefined();

    store.upsertSession({ ...summary('s0', ago(0)), title: 'Another name' });
    const second = mustAsk(first.version);
    expect(second.ids).toEqual(['s0', 's2', 's1']);
    expect(second.sessions.map(({ title }) => title)).toEqual(['Another name']);
    expect(ask(second.version)).toBeUndefined();
    // Who was away longer hears of it too.
    expect(idsOf(mustAsk(first.version))).toEqual(['s0']);
  });

  it('gives everything again to a version that is not of this run', () => {
    add('s', 3, 60_000);
    const { version } = mustAsk();
    const [run, change] = version.split('.');
    expect(ask(version, new PageRoutes(registry, () => NOW))?.sessions).toHaveLength(3);
    for (const have of ['', 'x', run ?? '', `${run}.`, `${run}.-1`, `${run}.99`, `x.${change}`])
      expect(ask(have)?.sessions, have).toHaveLength(3);
  });

  it('says since when recording is paused, and is asked for once more at both ends of it', () => {
    add('s', 2, 60_000);
    const first = mustAsk();
    expect(first).not.toHaveProperty('paused');
    registry.setPauses([], ago(1_000));
    const second = mustAsk(first.version);
    expect(second).toMatchObject({ paused: ago(1_000), sessions: [] });
    expect(ask(second.version)).toBeUndefined();
    registry.setPauses([{ from: ago(1_000), to: ago(0) }], undefined);
    expect(mustAsk(second.version)).not.toHaveProperty('paused');
  });

  it('answers an empty store', () => {
    const lines = mustAsk();
    expect(lines).toMatchObject({ total: 0, waiting: 0, ids: [], sessions: [] });
    expect(ask(lines.version)).toBeUndefined();
  });

  it('brings one line of 2,000 when one changed', () => {
    add('s', 2_000, 60_000);
    const first = mustAsk();
    expect(first.sessions).toHaveLength(2_000);
    work('s7');
    const second = mustAsk(first.version);
    expect(idsOf(second)).toEqual(['s7']);
    expect(second.ids).toHaveLength(2_000);
    const size = (lines: SessionLines) => JSON.stringify(lines).length;
    expect(size(second) / size(first)).toBeLessThan(0.05);
  });

  it('holds the 500 newest, however old they are', () => {
    add('old', 700, 30 * DAY);
    add('new', 10, 60_000);
    const lines = mustAsk();
    expect(lines.ids).toHaveLength(500);
    expect(lines.ids.slice(0, 11)).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `new${9 - i}`),
      'old699',
    ]);
    expect(lines.total).toBe(710);
  });

  it('holds all of the last 14 days beyond that, and 2,000 at most', () => {
    add('old', 100, 14 * DAY + 1_000);
    add('new', 600, 60_000);
    expect(mustAsk().ids).toHaveLength(600);
    add('more', 1_500, 60_000);
    const lines = mustAsk();
    expect(lines.ids).toHaveLength(2_000);
    expect(lines.total).toBe(2_200);
  });

  it('names a removed session no more, and brings the one that takes its place', () => {
    add('old', 501, 30 * DAY);
    const first = mustAsk();
    expect(first.ids).not.toContain('old0');
    registry.forget('old500');
    const second = mustAsk(first.version);
    expect(second.ids).not.toContain('old500');
    expect(idsOf(second)).toEqual(['old0']);
    expect(second.total).toBe(500);
  });

  it('counts the sessions that are not read yet, and not one that is at its first request', () => {
    add('s', 2, 60_000);
    expect(mustAsk().waiting).toBe(2);
    work('claude-code:new');
    registry.flushAll();
    const lines = mustAsk();
    expect(lines.ids[0]).toBe('claude-code:new');
    expect(lines.waiting).toBe(2);
  });
});

describe('a line', () => {
  it('holds the row of the present version', () => {
    add('s', 1, 60_000);
    const before = mustAsk();
    expect(before.sessions[0]).not.toHaveProperty('row');
    const row = { v: ROW_VERSION, made: 'up' };
    registry.pages.writeRow('s0', { v: ROW_VERSION, seq: 3, json: JSON.stringify(row) });
    const [line] = mustAsk(before.version).sessions;
    expect(line?.row).toEqual(row);
    expect(SessionSummarySchema.parse(line).row).toEqual(row);

    registry.pages.writeRow('s0', { v: ROW_VERSION + 1, seq: 3, json: '{}' });
    expect(lineOf('s0')).toEqual(before.sessions[0]);
    registry.pages.writeRow('s0', { v: ROW_VERSION, seq: 3, json: '{"v":' });
    expect(lineOf('s0')).toEqual(before.sessions[0]);
  });

  it('says no result of an older row, unless the new one comes in a moment', () => {
    add('s', 1, 60_000);
    const row = JSON.stringify({ v: ROW_VERSION, made: 'up' });
    registry.pages.writeRow('s0', { v: ROW_VERSION, seq: 2, json: row });
    expect(lineOf('s0')).not.toHaveProperty('row');
    const pages = new SessionPages(registry, { now: () => NOW });
    pages.follow();
    routes = new PageRoutes(registry, () => NOW, pages);
    expect(lineOf('s0')).not.toHaveProperty('row');
    pages.renewRowLater('s0');
    expect(lineOf('s0')).toHaveProperty('row');
    pages.close();
    expect(lineOf('s0')).not.toHaveProperty('row');
  });

  it('says that a record could not be read', () => {
    add('s', 2, 60_000);
    registry.setUnreadable('s1');
    expect(mustAsk().sessions.map(({ unreadable }) => unreadable)).toEqual([true, undefined]);
  });
});

describe('Archive and Restore', () => {
  it('archives a session and restores it', () => {
    add('s', 2, 60_000);
    const first = mustAsk();
    expect(press('PUT', 's0')).toBe(204);
    const second = mustAsk(first.version);
    expect(second.sessions).toEqual([{ ...summary('s0', ago(61_000)), away: ago(0) }]);
    expect(press('DELETE', 's0')).toBe(204);
    expect(mustAsk(second.version).sessions).toEqual([summary('s0', ago(61_000))]);
    expect(press('DELETE', 's0')).toBe(204);
  });

  it('does not know a session that is not there, and leaves other ways alone', () => {
    expect(press('PUT', 'gone')).toBe(404);
    expect(press('DELETE', 'gone')).toBe(404);
    expect(press('PUT', '%E0%A4%A')).toBe(400);
    expect(press('GET', 'gone')).toBeUndefined();
    expect(press('POST', 'gone')).toBeUndefined();
  });

  it('archives a session that the store does not have yet', () => {
    work('claude-code:new');
    expect(press('PUT', 'claude-code%3Anew')).toBe(204);
    expect(lineOf('claude-code:new')?.away).toBe(ago(0));
  });

  it('brings a session back by work and not by what Salidium records itself', () => {
    const id = 'claude-code:a';
    work(id, ago(60_000));
    expect(press('PUT', 'claude-code%3Aa')).toBe(204);
    registry.ingest(id, [
      event(id, ago(0), { kind: 'ingest.warning', message: 'A line could not be read' }),
      event(id, ago(0), { kind: 'git.snapshot', repoRoot: '/made-up/shop' }),
    ]);
    expect(registry.summaryOf(id)?.latestSeq).toBe(2);
    expect(lineOf(id)?.away).toBeDefined();

    work(id, ago(0));
    expect(lineOf(id)).not.toHaveProperty('away');
    // It can be archived again, with the work that brought it back.
    expect(press('PUT', 'claude-code%3Aa')).toBe(204);
    expect(lineOf(id)?.away).toBeDefined();
  });

  const ID = 'claude-code:a';
  const archived = () => {
    work(ID, ago(60_000));
    expect(press('PUT', 'claude-code%3Aa')).toBe(204);
  };
  const isAway = () => lineOf(ID)?.away !== undefined;
  const note = (type: string) => ({ kind: 'notification', notificationType: type, message: 'Hm' });

  it.each([
    ['its terminal is closed', { kind: 'session.ended', reason: 'prompt_input_exit' }],
    ['it is opened again', { kind: 'session.started', cwd: '/made-up/shop' }],
    ['it gets another title', { kind: 'session.updated', title: 'The shop' }],
    ['it is made shorter', { kind: 'compaction', trigger: 'manual' }],
    ['it says that it waits', note('idle_prompt')],
  ])('leaves an archived session where it is when %s', (_, what) => {
    archived();
    registry.ingest(ID, [event(ID, ago(30_000), what)]);
    expect(registry.summaryOf(ID)?.lastEventAt).toBe(ago(30_000));
    expect(isAway()).toBe(true);
    // Also for a program that only opens the store afterwards.
    registry.release(ID);
    expect(new PageRoutes(registry, () => NOW).line(summary(ID, ago(30_000)))).toHaveProperty(
      'away',
      ago(0),
    );
    // And the next work brings it back.
    work(ID, ago(20_000));
    expect(isAway()).toBe(false);
  });

  it.each([
    ['asks for a permission', note('permission_prompt')],
    ['ends the request', { kind: 'turn.ended', turnId: 't', outcome: 'completed' }],
    ['says something', { kind: 'agent.message', text: 'It is done.' }],
  ])('brings an archived session back when it %s', (_, what) => {
    archived();
    registry.ingest(ID, [
      event(ID, ago(30_000), what),
      event(ID, ago(29_000), { kind: 'session.ended' }),
    ]);
    expect(isAway()).toBe(false);
    // What comes after the work does not archive it once more.
    registry.ingest(ID, [event(ID, ago(10_000), note('idle_prompt'))]);
    expect(isAway()).toBe(false);
  });

  it('records what happens in an archived session while the store takes no writes', () => {
    archived();
    const full = Object.assign(new Error('database or disk is full'), { errcode: 13 });
    const write = vi.spyOn(store.pages, 'putAway').mockImplementation(() => {
      throw full;
    });
    const ended = event(ID, ago(30_000), { kind: 'session.ended' });
    expect(registry.ingest(ID, [ended])).toBe(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(registry.summaryOf(ID)?.latestSeq).toBe(1);
  });

  it('says that it cannot archive while the store takes no writes', () => {
    const full = Object.assign(new Error('database or disk is full'), { errcode: 13 });
    const insert = vi.spyOn(store, 'insertEvents').mockImplementation(() => {
      throw full;
    });
    const pressed = () =>
      atOnce(
        routes.answer('PUT', new URL('http://127.0.0.1/api/sessions/claude-code%3Aa/put-away')),
      );
    work(ID);
    expect(pressed()).toEqual({ status: 503, body: { error: 'the session is not stored yet' } });
    insert.mockRestore();
    expect(pressed()?.status).toBe(204);

    const write = vi.spyOn(store.pages, 'putAway').mockImplementation(() => {
      throw full;
    });
    expect(pressed()).toEqual({ status: 503, body: { error: 'the store takes no writes' } });
    write.mockImplementation(() => {
      throw new Error('something else');
    });
    expect(pressed).toThrow('something else');
  });
});

const TOKEN = 'testtoken';
const DEVICE = 'devicetoken';

async function serve(more: Partial<HttpServerDeps> = {}): Promise<string> {
  const server = createHttpServer({
    registry,
    hooks: { handle: () => 0 } as unknown as HookIngress,
    token: TOKEN,
    port: () => (server.address() as AddressInfo).port,
    info: () => ({}) as unknown as DaemonInfo,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    ...more,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const as = (token: string, method = 'GET') => ({
  method,
  headers: { Authorization: `Bearer ${token}` },
});

/** The listener for paired devices. */
const WITH_DEVICE = {
  companion: { config: () => ({ enabled: true, port: 0, allowedHosts: [] }) },
  companionAuth: {
    verify: (token: string) => (token === DEVICE ? { id: 'd1' } : undefined),
    stillValid: () => true,
  },
} as unknown as Partial<HttpServerDeps>;

describe('over HTTP', () => {
  it('answers with the list, and with nothing when nothing is new', async () => {
    add('s', 2, 60_000);
    const base = await serve();
    const first = await fetch(`${base}/api/sessions/rows`, as(TOKEN));
    expect(first.status).toBe(200);
    const { version, ids } = SessionLinesSchema.parse(await first.json());
    expect(ids).toEqual(['s1', 's0']);
    const second = await fetch(`${base}/api/sessions/rows?have=${version}`, as(TOKEN));
    expect(second.status).toBe(204);
    expect(await second.text()).toBe('');
    expect((await fetch(`${base}/api/sessions/rows`)).status).toBe(401);
  });

  it('streams lines without the first wave, also for what is no event', async () => {
    add('s', 2, 60_000);
    const base = await serve();
    const stream = await fetch(`${base}/api/stream?rows=1`, as(TOKEN));
    const reader = stream.body?.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    const heard = async (enough: number): Promise<StreamMessage[]> => {
      for (;;) {
        const whole = text.split('\n\n').slice(0, -1);
        const messages = whole.filter((part) => part.startsWith('data: '));
        if (messages.length >= enough) return messages.map((part) => JSON.parse(part.slice(6)));
        const { value, done } = (await reader?.read()) ?? { done: true };
        if (done) throw new Error(`the stream ended after ${messages.length} messages`);
        text += value;
      }
    };
    expect((await fetch(`${base}/api/sessions/s0/put-away`, as(TOKEN, 'PUT'))).status).toBe(204);
    const [archived] = await heard(1);
    expect(archived).toMatchObject({ type: 'session', summary: { id: 's0' } });
    expect(archived).toHaveProperty('summary.away');

    work('s0');
    const back = (await heard(2))[1];
    expect(back).toMatchObject({ type: 'session', summary: { id: 's0', status: 'working' } });
    expect(back).not.toHaveProperty('summary.away');
    registry.setPauses([], ago(0));
    expect((await heard(3))[2]).toEqual({ type: 'paused' });
    await reader?.cancel();
  });

  it('lets a paired device read the list and nothing else', async () => {
    add('s', 1, 60_000);
    const base = await serve(WITH_DEVICE);
    const lines = await fetch(`${base}/api/sessions/rows`, as(DEVICE));
    expect(lines.status).toBe(200);
    expect(((await lines.json()) as SessionLines).ids).toEqual(['s0']);
    const stream = await fetch(`${base}/api/stream?rows=1`, as(DEVICE));
    expect(stream.status).toBe(200);
    await stream.body?.cancel();
    for (const method of ['PUT', 'DELETE', 'GET'])
      expect(
        (await fetch(`${base}/api/sessions/s0/put-away`, as(DEVICE, method))).status,
        method,
      ).toBe(403);
    expect(lineOf('s0')).not.toHaveProperty('away');
  });
});

describe('the search over HTTP', () => {
  const HOME = '/made-up/harbour';
  /** A session with one word of its own in each place, stored with its words. */
  function put(name: string, over: { cwd?: string; prompt?: string; ts?: string } = {}): string {
    const id = `claude-code:${name}`;
    const b = new EventBuilder(id, over.ts ?? ago(DAY));
    registry.ingest(id, [
      b.sessionStarted(over.cwd ?? '/made-up/shop'),
      b.turnStarted(over.prompt ?? 'Paint the pier'),
      ...b.command('c1', 'npm run lanterns', 'three seagulls', { exitCode: 0 }),
      ...b.edit('e1', `${over.cwd ?? '/made-up/shop'}/src/anchor.ts`, 1, 0, ['+const buoy = 1']),
      b.turnEnded('The lighthouse shines.'),
    ]);
    registry.release(id);
    return id;
  }
  function keepWords(id: string): void {
    const read = registry.readSession(id, { keep: false });
    if (!read) throw new Error(`${id} is not there`);
    store.pages.writeWords(id, sessionWords(read.state));
  }
  const search = (q: string, more: Record<string, string> = {}, of = routes) =>
    of.answer('GET', new URL(`http://x/api/sessions/find?${new URLSearchParams({ q, ...more })}`));
  async function find(q: string, more: Record<string, string> = {}): Promise<Found> {
    const answer = await search(q, more);
    expect(answer?.status).toBe(200);
    return answer?.body as Found;
  }
  const hits = (found: Found) => found.hits.map((hit) => [hit.id, hit.in]);

  it('finds a word wherever it stands', async () => {
    const id = put('4f1c-22', { cwd: `${HOME}/deck` });
    // Its names are found before its words are there.
    expect(await find('pier')).toMatchObject({ of: 1, hits: [{ id, in: 'name' }], waiting: 0 });
    expect(hits(await find('harbour'))).toEqual([[id, 'project']]);
    expect(hits(await find('4f1c'))).toEqual([[id, 'id']]);
    expect(await find('seagulls')).toMatchObject({ of: 0, hits: [], waiting: 1 });
    registry.setUnreadable(id);
    expect(await find('seagulls')).toMatchObject({ of: 1, hits: [], part: 1, waiting: 0 });
    expect(hits(await find('4f1c'))).toEqual([[id, 'id']]);

    const other = put('b', {
      prompt: `Look at the pier.\n\n${'And paint it. '.repeat(20)} Whale.`,
    });
    keepWords(other);
    for (const [word, place] of [
      ['whale', 'request'],
      ['lighthouse', 'answer'],
      ['lanterns', 'command'],
      ['anchor', 'file'],
      ['buoy', 'line'],
      ['seagulls', 'printed'],
    ] as const)
      expect(hits(await find(word)), word).toEqual([[other, place]]);
  });

  it('goes on with the next sessions, and its numbers add up', async () => {
    add('s', 300, DAY);
    store.transaction(() => {
      for (let i = 0; i < 300; i += 1)
        store.pages.writeWords(`s${i}`, {
          seq: 3,
          words: i % 100 === 0 ? 'the anchor' : 'nothing',
        });
    });
    const first = await find('anchor');
    const second = await find('anchor', { after: first.next ?? '' });
    expect([first.of, second.of, second.next]).toEqual([250, 50, undefined]);
    expect([...first.hits, ...second.hits].map(({ id }) => id)).toEqual(['s200', 's100', 's0']);
  });

  it('looks into as many words at once in a large store as in a small one', async () => {
    const words = 'one line of what an agent said and did\n'.repeat(400);
    const fill = (sessions: number) => {
      add('s', sessions, DAY);
      store.transaction(() => {
        for (let i = 0; i < sessions; i += 1) store.pages.writeWords(`s${i}`, { seq: 3, words });
      });
    };
    const cost = async () => {
      const times = [];
      for (let i = 0; i < 5; i += 1) {
        const before = process.threadCpuUsage();
        expect(await find('anchor')).toMatchObject({ of: 250, waiting: 0 });
        const { user, system } = process.threadCpuUsage(before);
        times.push(user + system);
      }
      return Math.min(...times);
    };
    fill(300);
    const small = await cost();
    fill(3_000);
    // A look into all words costs ten times as much each time, a busy machine makes one round long.
    let grown = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3 && grown >= 3; round += 1)
      grown = Math.min(grown, (await cost()) / small);
    expect(grown).toBeLessThan(3);
  });

  it('tells the truth of a session that changes while the search goes on', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => put(`s${i}`, { ts: ago(DAY + i * 60_000) }));
    for (const id of ids) keepWords(id);
    const [gone = '', cleaned = '', named = '', wentOn = ''] = ids.slice(-4);
    const answer = search('seagulls');
    registry.forget(gone);
    store.pages.dropDerived(cleaned);
    registry.ingest(named, [
      event(named, ago(0), { kind: 'session.updated', title: 'Seagulls', titleSource: 'provider' }),
    ]);
    registry.ingest(wentOn, [event(wentOn, ago(0), { kind: 'session.ended' })]);
    registry.flushAll();
    const found = (await answer)?.body as Found;
    const left = ids.filter((id) => id !== gone && id !== cleaned);
    expect(new Set(found.hits.map(({ id }) => id))).toEqual(new Set(left));
    // None is counted that is not there any more, and none as searched that had no words then.
    expect(found).toMatchObject({ of: left.length, part: 0, waiting: 1 });
    expect(found).not.toHaveProperty('next');
    const again = await find('seagulls');
    expect(again).toMatchObject({ of: left.length, part: 0, waiting: 1 });
    expect(again.hits[0]).toMatchObject({ id: named, in: 'name', title: 'Seagulls' });
  });

  it('ends when its reader goes', async () => {
    add('s', 200, DAY);
    store.transaction(() => {
      for (let i = 0; i < 200; i += 1)
        store.pages.writeWords(`s${i}`, { seq: 3, words: 'nothing' });
    });
    const read = vi.spyOn(store.pages, 'wordsOf');
    const base = await serve();
    const reader = new AbortController();
    read.mockImplementationOnce(() => {
      reader.abort();
      return [];
    });
    const url = `${base}/api/sessions/find?q=anchor`;
    await expect(fetch(url, { ...as(TOKEN), signal: reader.signal })).rejects.toThrow('abort');
    // The next question of the same person is answered, and the one before asks for nothing more.
    expect((await fetch(url, as(TOKEN))).status).toBe(200);
    const all = 200 / 5;
    expect(read.mock.calls.length).toBeLessThan(all + all / 2);
  });

  it('says that it failed when the store does, and answers again', async () => {
    keepWords(put('a'));
    const base = await serve();
    const url = `${base}/api/sessions/find?q=seagulls`;
    const locked = Object.assign(new Error('database is locked'), { errcode: 5 });
    for (const what of ['withWords', 'wordsOf'] as const) {
      const broken = vi.spyOn(store.pages, what).mockImplementationOnce(() => {
        throw locked;
      });
      expect((await fetch(url, as(TOKEN))).status, what).toBe(500);
      broken.mockRestore();
    }
    const answer = await fetch(url, as(TOKEN));
    expect([answer.status, ((await answer.json()) as Found).hits.length]).toEqual([200, 1]);
  });

  it('is open to a paired device, as the search in the names is', async () => {
    keepWords(put('a'));
    const base = await serve(WITH_DEVICE);
    for (const [who, method, status] of [
      [DEVICE, 'GET', 200],
      [DEVICE, 'POST', 403],
      ['nobody', 'GET', 401],
    ] as const)
      for (const what of ['find', 'search'])
        expect(
          (await fetch(`${base}/api/sessions/${what}?q=pier`, as(who, method))).status,
          `${who} ${method} ${what}`,
        ).toBe(status);
  });
});

describe('the page over HTTP', () => {
  const S = 'claude-code:s';
  const of = (base: string, path: string) =>
    `${base}/api/sessions/${encodeURIComponent(S)}/${path}`;
  const command = { toolName: 'Bash', callId: 'c1', turnId: 't1' };

  beforeEach(() => {
    registry.ingest(S, [
      event(S, ago(9_000), { kind: 'session.started', cwd: '/made-up/shop' }),
      event(S, ago(8_000), { kind: 'turn.started', turnId: 't1', prompt: 'Show the price' }),
      event(S, ago(7_000), {
        kind: 'tool.called',
        ...command,
        title: 'Run the tests',
        input: { kind: 'command', command: 'npm test' },
      }),
      event(S, ago(6_000), {
        kind: 'tool.completed',
        ...command,
        isError: false,
        result: {
          kind: 'command',
          exit: { code: 0, observation: 'explicit' },
          outputExcerpt: 'all is well',
          outputChars: 11,
          truncated: false,
        },
      }),
      event(S, ago(5_000), {
        kind: 'turn.ended',
        turnId: 't1',
        outcome: 'completed',
        lastMessage: 'The price is shown.',
      }),
    ]);
  });

  it('answers with the page, and with nothing when the reader has it', async () => {
    const base = await serve();
    const res = await fetch(of(base, 'page'), as(TOKEN));
    expect(res.status).toBe(200);
    const page = (await res.json()) as SessionPage;
    expect(page).toMatchObject({ id: S, turns: [{ answer: { text: 'The price is shown.' } }] });
    const again = await fetch(of(base, `page?have=${page.version}`), as(TOKEN));
    expect([again.status, await again.text()]).toEqual([204, '']);
    expect((await fetch(of(base, 'page'))).status).toBe(401);
  });

  it.each([
    ['page/steps?turn=t1', { turn: 't1', entries: [{ id: 'c1' }], more: 0 }],
    ['page/steps?step=c1', { turn: 't1', entries: [{ id: 'c1' }] }],
    ['page/step?id=c1', { id: 'c1', printed: { text: 'all is well' } }],
    ['page/turn?id=t1', { id: 't1', asked: { text: 'Show the price' } }],
    ['page/more?of=turns&after=t1', { turns: [], more: 0 }],
    ['page/more?of=files&after=0', { files: [], more: 0 }],
  ])('answers a press: %s', async (path, expected) => {
    const res = await fetch(of(await serve(), path), as(TOKEN));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(expected);
  });

  it.each([
    ['page/steps', 400],
    ['page/step', 400],
    ['page/turn', 400],
    ['page/lines', 400],
    ['page/more?of=turns', 400],
    ['page/more?of=commands&after=t1', 400],
    ['page/more?of=files&after=src/price.ts', 400],
    ['page/steps?turn=t9', 404],
    ['page/steps?step=c9', 404],
    ['page/step?id=c9', 404],
    ['page/turn?id=t9', 404],
    ['page/lines?path=src/price.ts', 404],
    // What stands behind an entry that is gone has to be asked for from the beginning.
    ['page/steps?turn=t1&after=c9', 409],
    ['page/more?of=turns&after=t9', 409],
    ['page/nothing', 404],
  ])('says why there is no answer: %s, %i', async (path, status) => {
    const base = await serve();
    expect((await fetch(of(base, path), as(TOKEN))).status).toBe(status);
    const unknown = `${base}/api/sessions/claude-code%3Anobody/${path}`;
    expect((await fetch(unknown, as(TOKEN))).status).toBe(404);
  });

  it('knows no page of a session that is not there', async () => {
    const base = await serve();
    const unknown = `${base}/api/sessions/claude-code%3Anobody/page`;
    expect((await fetch(unknown, as(TOKEN))).status).toBe(404);
    // One that was here is told apart from it, and a helper of Salidium never was.
    work('claude-code:deleted');
    registry.flushAll();
    registry.forget('claude-code:deleted');
    store.refuseHelper('claude-code:helper');
    const ask = (of: string) => fetch(`${base}/api/sessions/claude-code%3A${of}`, as(TOKEN));
    for (const [of, status] of [
      ['deleted/page', 410],
      ['deleted/page/turn?id=t1', 410],
      ['helper/page', 404],
    ] as const)
      expect((await ask(of)).status, of).toBe(status);
    expect((await fetch(`${base}/api/sessions/%E0%A4%A/page`, as(TOKEN))).status).toBe(400);
  });

  it('closes an open question when its reader goes', async () => {
    let gone = () => {};
    let begun = () => {};
    const waits = new Promise<void>((resolve) => (begun = resolve));
    const hasGone = new Promise<void>((resolve) => (gone = resolve));
    const pages = new SessionPages(registry, {
      clock: () => 0,
      wait: (_, reader) =>
        new Promise((resolve) => {
          begun();
          reader?.addEventListener('abort', () => {
            gone();
            resolve();
          });
        }),
    });
    const base = await serve({ pages });
    const { version } = (await (await fetch(of(base, 'page'), as(TOKEN))).json()) as SessionPage;
    work(S);
    const reader = new AbortController();
    const question = fetch(of(base, `page?have=${version}`), {
      ...as(TOKEN),
      signal: reader.signal,
    });
    await waits;
    reader.abort();
    await expect(question).rejects.toThrow();
    await hasGone;
    pages.close();
  });

  it('lets a paired device read all of it, and start and stop nothing', async () => {
    const pressed: string[] = [];
    const another: AnotherAgent = {
      ask: () => ({ can: 'start', file: '/made-up/s.jsonl' }),
      start: async (id) => void pressed.push(id),
      stop: (id = '') => void pressed.push(id),
      isClosed: () => false,
    };
    const pages = new SessionPages(registry);
    pages.another = another;
    const base = await serve({ ...WITH_DEVICE, pages });
    const res = await fetch(of(base, 'page'), as(DEVICE));
    expect(res.status).toBe(200);
    const page = (await res.json()) as SessionPage;
    expect(page.ask).toEqual({ can: 'none', because: 'paired' });
    expect(page.written).toEqual({ state: 'not-here' });
    for (const path of ['page/steps?turn=t1', 'page/step?id=c1', 'page/turn?id=t1'])
      expect((await fetch(of(base, path), as(DEVICE))).status, path).toBe(200);
    for (const method of ['POST', 'DELETE'])
      expect((await fetch(of(base, 'another-agent'), as(DEVICE, method))).status, method).toBe(403);
    expect(pressed).toEqual([]);
    pages.close();
  });

  it('has a place for another agent', async () => {
    const pages = new SessionPages(registry);
    const base = await serve({ pages });
    const press = async (method: string, path = of(base, 'another-agent')) => {
      const res = await fetch(path, as(TOKEN, method));
      return [res.status, res.status === 409 ? await res.json() : undefined];
    };
    const askIn = async () =>
      ((await (await fetch(of(base, 'page'), as(TOKEN))).json()) as SessionPage).ask;
    expect(await askIn()).toEqual({ can: 'copy' });
    expect((await press('POST'))[0]).toBe(409);
    expect((await press('DELETE'))[0]).toBe(204);

    const calls: string[] = [];
    let because: 'busy' | undefined;
    pages.another = {
      ask: ({ id }) => ({ can: 'start', file: `/made-up/${id}.jsonl` }),
      start: async (id) => {
        calls.push(`start ${id}`);
        return because;
      },
      stop: (id) => void calls.push(`stop ${id}`),
      isClosed: () => false,
    };
    expect(await askIn()).toEqual({ can: 'start', file: `/made-up/${S}.jsonl` });
    expect(await press('POST')).toEqual([202, undefined]);
    because = 'busy';
    expect(await press('POST')).toEqual([409, { because: 'busy' }]);
    expect(await press('DELETE')).toEqual([204, undefined]);
    expect(calls).toEqual([`start ${S}`, `start ${S}`, `stop ${S}`]);
    const unknown = `${base}/api/sessions/claude-code%3Anobody/another-agent`;
    expect((await press('POST', unknown))[0]).toBe(404);
    expect((await press('GET'))[0]).toBe(404);
    pages.close();
  });
});
