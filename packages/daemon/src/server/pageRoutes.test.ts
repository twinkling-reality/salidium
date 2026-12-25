import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CanonicalEvent,
  type DaemonInfo,
  ROW_VERSION,
  type SessionLines,
  SessionLinesSchema,
  type SessionSummary,
  SessionSummarySchema,
  type StreamMessage,
} from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { createHttpServer, type HttpServerDeps } from './httpServer.ts';
import { PageRoutes } from './pageRoutes.ts';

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

function ask(have?: string, of = routes): SessionLines | undefined {
  const url = new URL('http://127.0.0.1/api/sessions/rows');
  if (have !== undefined) url.searchParams.set('have', have);
  const answer = of.answer('GET', url);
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
  routes.answer(method, new URL(`http://127.0.0.1/api/sessions/${id}/put-away`))?.status;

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

  it('says that a record could not be read', () => {
    add('s', 2, 60_000);
    registry.isUnreadable = (id) => id === 's1';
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
    await reader?.cancel();
  });

  it('lets a paired device read the list and nothing else', async () => {
    add('s', 1, 60_000);
    const base = await serve({
      companion: { config: () => ({ enabled: true, port: 0, allowedHosts: [] }) },
      companionAuth: {
        verify: (token: string) => (token === DEVICE ? { id: 'd1' } : undefined),
        stillValid: () => true,
      },
    } as unknown as Partial<HttpServerDeps>);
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
