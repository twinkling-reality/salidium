import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { DaemonInfo, SessionSummary } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { createHttpServer } from './httpServer.ts';

/**
 * A path segment that is not valid percent-encoding is the caller's mistake. Every owner route that
 * decodes one answers 400 in the plain `{ error }` shape, and reaches nothing behind the decode.
 */
const TOKEN = 'testtoken';
const MALFORMED = ['%E0%A4%A', '%', 'claude-code%3A%ZZ'];
/** The files that the interface is served with as they are, beside what is built. */
const PUBLIC = join(import.meta.dirname, '../../../ui/public');
let dir: string;
let store: SqliteStore;
let registry: SessionRegistry;
let server: Server;
let base: string;
const acknowledgeAlert = vi.fn();
const disconnect = vi.fn();
const warn = vi.fn();

async function send(method: string, path: string) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-encoding-'));
  const ui = join(dir, 'ui');
  mkdirSync(ui);
  writeFileSync(join(ui, 'index.html'), '<!doctype html>');
  cpSync(PUBLIC, ui, { recursive: true });
  store = new SqliteStore(join(dir, 'test.db'));
  store.upsertSession({
    id: 'claude-code:known',
    provider: 'claude-code',
    providerSessionId: 'known',
    cwd: '/repo',
    title: 'known',
    status: 'ended',
    startedAt: '2026-08-01T00:00:00.000Z',
    lastEventAt: '2026-08-01T00:00:00.000Z',
    latestSeq: 0,
    counts: {},
  } as unknown as SessionSummary);
  registry = new SessionRegistry(store);
  server = createHttpServer({
    registry,
    hooks: { handle: () => 0 } as unknown as HookIngress,
    token: TOKEN,
    port: () => (server.address() as AddressInfo).port,
    uiDist: ui,
    info: () => ({}) as unknown as DaemonInfo,
    collection: { status: vi.fn(), set: vi.fn(), disconnect } as never,
    operations: { acknowledgeAlert } as never,
    log: { info: () => {}, warn, debug: () => {} },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  registry.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('malformed percent-encoding in an owner path', () => {
  const routes: [string, (segment: string) => string][] = [
    ['GET', (s) => `/api/sessions/${s}/snapshot`],
    ['GET', (s) => `/api/sessions/${s}/state`],
    ['GET', (s) => `/api/sessions/${s}/stream`],
    ['DELETE', (s) => `/api/sessions/${s}`],
    ['POST', (s) => `/api/sessions/${s}/personalized-presentation`],
    ['GET', (s) => `/api/sessions/claude-code%3Aknown/raw/${s}`],
    ['POST', (s) => `/api/operations/alerts/${s}/acknowledge`],
    ['DELETE', (s) => `/api/collection/hooks/${s}`],
    ['GET', (s) => `/assets/${s}.js`],
  ];

  for (const [method, path] of routes)
    it(`answers 400 for ${method} ${path(':segment')}`, async () => {
      for (const segment of MALFORMED) {
        const { status, body } = await send(method, path(segment));
        expect(status, segment).toBe(400);
        expect(body).toEqual({ error: 'invalid percent-encoding in path' });
      }
    });

  it('reaches no handler and logs no failure', () => {
    expect(acknowledgeAlert).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('still decodes a well-formed segment', async () => {
    disconnect.mockReturnValueOnce(undefined);
    expect((await send('DELETE', '/api/collection/hooks/claude%2Dcode')).status).toBe(404);
    expect(disconnect).toHaveBeenCalledWith('claude-code');
    disconnect.mockClear();
    expect((await send('GET', '/api/sessions/claude-code%3Anone/snapshot')).status).toBe(404);
  });
});

/*
 * A session id that decodes cleanly but is long or holds control characters is simply one the
 * daemon has not seen. Nothing between the route and the store validates its shape, so it must
 * reach the same 404 as any other unknown id rather than a failure.
 */
describe('an unusual but well-encoded session id', () => {
  const ids = {
    'over 512 characters': `claude-code:${'a'.repeat(600)}`,
    'over 512 with no provider': 'a'.repeat(513),
    'a control character': 'claude-code:a\u0001b',
    'a NUL': 'claude-code:a\u0000b',
    'a DEL': 'a\u007fb',
    'a newline': 'claude-code:a\nb',
  };
  const routes: [string, string, string][] = [
    ['snapshot', '/snapshot', 'unknown session'],
    ['view', '/view', 'unknown session'],
    ['state', '/state', 'unknown session'],
    ['state at a time', '/state?atTime=2026-08-01T00:00:00.000Z', 'unknown session'],
    ['stream', '/stream', 'unknown session'],
    ['raw record', '/raw/e1', 'unknown event'],
  ];

  for (const [name, id] of Object.entries(ids))
    it(`answers an unknown session with ${name} as not found`, async () => {
      warn.mockClear();
      const segment = encodeURIComponent(id);
      for (const [route, rest, error] of routes) {
        const { status, body } = await send('GET', `/api/sessions/${segment}${rest}`);
        expect(status, route).toBe(404);
        expect(body, route).toEqual({ error });
      }
      expect(warn).not.toHaveBeenCalled();
    });
});

/* The interface only sends whole numbers here, so anything else is a mistake to name. */
describe('a number in the query of a session that is not one', () => {
  const session = '/api/sessions/claude-code%3Aknown';

  it.each([
    ['snapshot?changes', 0],
    ['view?at', -1],
    ['brief?at', -1],
    ['state?at', -1],
    ['events?after', -1],
    ['events?until', -1],
    ['events?limit', 0],
    ['changes?after', -1],
    ['changes?until', -1],
    ['stream?after', -1],
  ])('answers 400 for %s, and names it', async (query, least) => {
    warn.mockClear();
    const name = query.slice(query.indexOf('?') + 1);
    for (const value of ['abc', '1.5', '1e999', '0x', String(least - 1)]) {
      const { status, body } = await send('GET', `${session}/${query}=${value}`);
      expect(status, value).toBe(400);
      expect(body).toEqual({ error: `${name} must be a whole number, at least ${least}` });
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('still answers whole numbers, and none', async () => {
    for (const query of [
      'snapshot',
      'snapshot?changes=0',
      'view?at=0',
      'state?at=0',
      'events?after=-1&until=4&limit=2',
      'changes?after=-1&until=4',
    ])
      expect((await send('GET', `${session}/${query}`)).status, query).toBe(200);
  });
});

it('serves every file of the interface with a type of its own', async () => {
  const files = readdirSync(PUBLIC, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(PUBLIC, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
  expect(files).toContain('manifest.webmanifest');
  for (const file of files) {
    const response = await fetch(`${base}/${file}`);
    await response.arrayBuffer();
    expect(response.headers.get('content-type'), file).not.toBe('application/octet-stream');
  }
  expect((await fetch(`${base}/manifest.webmanifest`)).headers.get('content-type')).toBe(
    'application/manifest+json',
  );
});
