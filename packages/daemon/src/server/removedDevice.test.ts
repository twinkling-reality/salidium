import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBuilder } from '@salidium/core/testing';
import type { DaemonInfo, SessionPage } from '@salidium/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { SessionPages } from '../sessions/sessionPage.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { createHttpServer, type HttpServerDeps } from './httpServer.ts';

const S = 'claude-code:s';
let dir: string;
let store: SqliteStore;
let registry: SessionRegistry;
let pages: SessionPages;
let server: Server;
let isPaired = true;
/** What happens while a question for the page waits. */
let meanwhile = () => {};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-removed-device-'));
  store = new SqliteStore(join(dir, 'test.db'));
  registry = new SessionRegistry(store);
  isPaired = true;
  let time = 0;
  pages = new SessionPages(registry, {
    clock: () => time,
    wait: async (ms) => {
      meanwhile();
      time += ms;
    },
  });
  server = createHttpServer({
    registry,
    pages,
    hooks: { handle: () => 0 } as unknown as HookIngress,
    token: 'owner',
    port: () => (server.address() as AddressInfo).port,
    info: () => ({}) as unknown as DaemonInfo,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    companion: { config: () => ({ enabled: true, port: 0, allowedHosts: [] }) },
    companionAuth: { verify: () => ({ id: 'd1' }), stillValid: () => isPaired },
  } as unknown as HttpServerDeps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  pages.close();
  registry.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it.each([true, false])(
  'answers a question that waited only to a device that is still paired: %s',
  async (stays) => {
    const b = new EventBuilder(S);
    registry.ingest(S, [b.sessionStarted('/made-up/shop'), b.turnStarted('Show the price')]);
    const { port } = server.address() as AddressInfo;
    const ask = (have = '') =>
      fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(S)}/page${have}`, {
        headers: { Authorization: 'Bearer device' },
      });
    const { version } = (await (await ask()).json()) as SessionPage;
    registry.ingest(S, [b.message('Written later')]);
    let waited = 0;
    meanwhile = () => {
      waited += 1;
      isPaired = stays;
    };
    const answer = ask(`?have=${version}`).then((res) => res.text());
    if (stays) expect(await answer).toContain('Written later');
    else await expect(answer).rejects.toThrow();
    expect(waited).toBe(1);
  },
);
