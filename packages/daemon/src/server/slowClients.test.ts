import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonInfo } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { createHttpServer } from './httpServer.ts';

const TOKEN = 'testtoken';
let dist: string;
let server: Server;

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'salidium-slow-clients-'));
  mkdirSync(join(dist, 'assets'));
  // Larger than what the system buffers, so that the server is still at it when the client leaves.
  writeFileSync(join(dist, 'assets', 'app.js'), Buffer.alloc(16 * 1024 * 1024, 'x'));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dist, { recursive: true, force: true });
});

async function serve(registry: Partial<SessionRegistry> = {}): Promise<number> {
  server = createHttpServer({
    registry: registry as SessionRegistry,
    hooks: { handle: () => 0 } as unknown as HookIngress,
    token: TOKEN,
    port: () => (server.address() as AddressInfo).port,
    info: () => ({}) as DaemonInfo,
    uiDist: dist,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe.skipIf(process.platform === 'win32')('a file of the page', () => {
  it('is closed when the page goes away before it has all of it', async () => {
    const port = await serve();
    const open = () => readdirSync('/dev/fd').length;
    const before = open();
    for (let i = 0; i < 20; i++)
      await new Promise<void>((resolve) => {
        const request = get({ port, path: '/assets/app.js' }, (response) => {
          response.once('data', () => {
            request.destroy();
            resolve();
          });
        });
        request.on('error', () => {});
      });
    await expect.poll(open, { timeout: 5_000 }).toBeLessThan(before + 5);
  });

  it.skipIf(process.getuid?.() === 0)('that cannot be opened ends only its request', async () => {
    const port = await serve();
    chmodSync(join(dist, 'assets', 'app.js'), 0o000);
    await expect(fetch(`http://127.0.0.1:${port}/assets/app.js`)).rejects.toThrow();
    writeFileSync(join(dist, 'index.html'), '<!doctype html>');
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
  });
});
