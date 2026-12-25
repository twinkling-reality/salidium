import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CanonicalEvent,
  type DaemonInfo,
  ROW_VERSION,
  type SessionSummary,
} from '@salidium/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { createHttpServer } from './httpServer.ts';

/**
 * Programs beside the interface read these answers, and one of them gives up on a list above a
 * fixed size. So they are held here byte for byte: what the page of a session or the new list needs
 * goes over ways of its own.
 */
const TOKEN = 'testtoken';
const NOW = Date.parse('2026-08-01T12:00:00.000Z');
const LIVE = 'claude-code:live';

const COUNTS =
  '"counts":{"turns":1,"toolCalls":2,"filesChanged":1,"linesAdded":3,"linesRemoved":0,"reviewOpen":0,"remaining":0}';
const FIRST = `{"id":"codex:first","provider":"codex","providerSessionId":"first","cwd":"/made-up/shop","title":"Fix the basket","status":"ended","startedAt":"2026-08-01T09:00:00.000Z","lastEventAt":"2026-08-01T09:10:00.000Z","latestSeq":4,${COUNTS}}`;
const SECOND = `{"id":"claude-code:second","provider":"claude-code","providerSessionId":"second","cwd":"/made-up/shop","title":"Add a coupon","status":"idle","startedAt":"2026-08-01T10:00:00.000Z","lastEventAt":"2026-08-01T10:10:00.000Z","latestSeq":6,${COUNTS}}`;
const live = (status: string, latestSeq: number) =>
  `{"id":"claude-code:live","provider":"claude-code","providerSessionId":"live","cwd":"/made-up/shop","title":"Show the price","titleSource":"prompt","status":"${status}","startedAt":"2026-08-01T11:59:50.000Z","lastEventAt":"2026-08-01T11:59:50.000Z","latestSeq":${latestSeq},"counts":{"turns":1,"toolCalls":0,"filesChanged":0,"linesAdded":0,"linesRemoved":0,"linesRemovedExact":true,"reviewOpen":0,"remaining":0},"trust":{"state":"read-only","warningGroups":0},"explanationStatus":"disabled"}`;

let dir: string;
let store: SqliteStore;
let registry: SessionRegistry;
let server: Server;

const at = (path: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
const headers = { Authorization: `Bearer ${TOKEN}` };
const answer = async (path: string) => (await fetch(at(path), { headers })).text();

const event = (id: string, more: object) =>
  ({
    id,
    sessionId: LIVE,
    ts: '2026-08-01T11:59:50.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'hook' },
    ...more,
  }) as CanonicalEvent;

/** What a stream sends: `length` characters, and then what `meanwhile` causes, up to its last word. */
async function streamed(
  path: string,
  length: number,
  meanwhile: () => void,
  last: string,
): Promise<string> {
  const stop = new AbortController();
  const reader = (await fetch(at(path), { headers, signal: stop.signal })).body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const readUntil = async (enough: () => boolean) => {
    while (reader && !enough()) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  };
  await readUntil(() => text.length >= length);
  meanwhile();
  await readUntil(() => text.includes(last));
  stop.abort();
  return text;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-answers-'));
  store = new SqliteStore(join(dir, 'test.db'));
  registry = new SessionRegistry(store, { now: () => NOW });
  for (const line of [FIRST, SECOND]) store.upsertSession(JSON.parse(line) as SessionSummary);
  registry.ingest(LIVE, [
    event('start', { kind: 'session.started', cwd: '/made-up/shop' }),
    event('ask', {
      kind: 'turn.started',
      turnId: 't1',
      prompt: 'Show the price',
    }),
  ]);
  registry.flushAll();
  // None of this may show in the answers.
  registry.pages.putAway('codex:first', '2026-08-01T11:00:00.000Z', '2026-08-01T09:10:00.000Z');
  for (const id of ['codex:first', 'claude-code:second', LIVE])
    registry.pages.writeRow(id, { v: ROW_VERSION, seq: 9, json: `{"v":${ROW_VERSION}}` });
  for (const { id } of registry.listSessions()) registry.setUnreadable(id);
  server = createHttpServer({
    registry,
    hooks: { handle: () => 0 } as unknown as HookIngress,
    token: TOKEN,
    port: () => (server.address() as AddressInfo).port,
    info: () => ({}) as unknown as DaemonInfo,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  registry.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const LIST = `[${live('working', 1)},${SECOND},${FIRST}]`;

it('answers the list', async () => {
  expect(await answer('/api/sessions')).toBe(LIST);
});

it('answers the search', async () => {
  expect(await answer('/api/sessions/search')).toBe(
    `{"sessions":${LIST},"matched":3,"total":3,"query":""}`,
  );
  expect(await answer('/api/sessions/search?q=coupon&limit=1')).toBe(
    `{"sessions":[${SECOND}],"matched":1,"total":3,"query":"coupon"}`,
  );
});

it('streams every session first and then what changes', async () => {
  const message = (line: string) => `data: {"type":"session","summary":${line}}\n\n`;
  const first = `: salidium ${' '.repeat(2048)}\n\n${[live('working', 1), SECOND, FIRST].map(message).join('')}`;
  const end = () => {
    registry.announce('codex:first');
    registry.ingest(LIVE, [
      event('end', { kind: 'turn.ended', turnId: 't1', outcome: 'completed' }),
    ]);
  };
  expect(await streamed('/api/stream', first.length, end, '"latestSeq":2')).toBe(
    first + message(live('idle', 2)),
  );
});
