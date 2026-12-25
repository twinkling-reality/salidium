import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonInfo, ExplainerSettings, PersonalizationSettings } from '@salidium/protocol';
import { CanonicalEventSchema, PersonalizationSettingsSchema } from '@salidium/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { NO_TERMS } from '../config/personalization.ts';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { createHttpServer } from './httpServer.ts';

const TOKEN = 'profile-token';
let directory: string;
let store: SqliteStore;
let registry: SessionRegistry;
let server: Server;
let base: string;
let saved: PersonalizationSettings = { ...NO_TERMS, revision: 'saved' };

const EXPLAINER: ExplainerSettings = {
  cadence: 'off',
  backend: 'auto',
  model: null,
  envOff: false,
  backendLocked: false,
  modelLocked: false,
  activeBackend: 'auto',
  activeModel: null,
  availableBackends: [],
  routes: {
    claudeCode: { backend: null, model: null },
    codex: { backend: null, model: null },
  },
};

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'salidium-personalization-route-'));
  store = new SqliteStore(join(directory, 'test.db'));
  registry = new SessionRegistry(store);
  server = createHttpServer({
    registry,
    hooks: { handle: () => 0 } as unknown as HookIngress,
    token: TOKEN,
    port: () => (server.address() as AddressInfo).port,
    info: () => ({}) as DaemonInfo,
    settings: {
      explainer: () => EXPLAINER,
      setExplainerSettings: () => EXPLAINER,
      personalization: () => saved,
      deletePersonalization: () => {
        saved = NO_TERMS;
        return saved;
      },
    },
    log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as never,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  registry.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

function call(method: string, path = '/api/settings/personalization', body?: string) {
  return fetch(`${base}${path}`, {
    method,
    // A page of 0.9.0 sends the number that the terms had.
    headers: { Authorization: `Bearer ${TOKEN}`, 'If-Match': 'a1' },
    ...(body === undefined ? {} : { body }),
  });
}

it('says whether terms are saved, deletes them, and takes no new ones', async () => {
  const read = async () =>
    PersonalizationSettingsSchema.parse(
      await (await call('GET', '/api/settings/personalization?saved=1')).json(),
    );
  expect((await read()).revision).toBe('saved');
  expect((await call('PUT', undefined, '{"enabled":false,"profile":{"guidance":""}}')).status).toBe(
    405,
  );
  expect((await read()).revision).toBe('saved');
  expect((await fetch(`${base}/api/settings/personalization`)).status).toBe(401);
  // A page of 0.9.0 took an answer without words for the terms, and called them not saved.
  expect((await call('GET')).status).toBe(410);
  expect((await call('DELETE')).status).toBe(200);
  expect(await read()).toEqual(NO_TERMS);
});

it.each([
  ['POST', '/ask', 405],
  ['POST', '/personalized-presentation', 405],
  ['GET', '/state?atTime=2026-08-19T12:34:56.000Z', 410],
])(
  'refuses what a page of 0.9.0 still asks, and does not hang: %s %s',
  async (method, way, status) => {
    const answer = await call(
      method,
      `/api/sessions/codex%3As1${way}`,
      method === 'POST' ? '{}' : undefined,
    );
    expect(answer.status).toBe(status);
    expect(await answer.json()).toEqual({ error: expect.any(String) });
  },
);

it('still gives a page of 0.9.0 the whole history of a session', async () => {
  registry.ingest('codex:s1', [
    CanonicalEventSchema.parse({
      id: 'one',
      sessionId: 'codex:s1',
      ts: '2026-08-19T12:34:56.000Z',
      tsSource: 'provider',
      source: { provider: 'codex', channel: 'transcript' },
      kind: 'session.started',
      cwd: '/made-up/shop',
    }),
  ]);
  registry.flush('codex:s1');
  const answer = await call('GET', '/api/sessions/codex%3As1/changes?after=-1');
  expect([answer.status, await answer.json()]).toEqual([
    200,
    [expect.objectContaining({ sessionId: 'codex:s1', seq: 0 })],
  ]);
});
