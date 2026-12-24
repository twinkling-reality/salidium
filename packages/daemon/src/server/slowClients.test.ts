import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonInfo, SessionSummary } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { createHttpServer, STALLED_READER_MS } from './httpServer.ts';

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
  vi.restoreAllMocks();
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

describe('a stream of the page', () => {
  // Together far more than the system itself keeps for a reader, which is up to ten megabytes.
  const MESSAGES = 480;
  const MESSAGE_BYTES = 64 * 1024;

  /** A stream whose reader takes the first bytes and then nothing more until `resume`. */
  async function stream() {
    let say: ((summary: SessionSummary) => void) | undefined;
    const ended = vi.fn();
    const port = await serve({
      listSessions: () => [],
      subscribeSummaries: (subscriber) => {
        say = subscriber;
        return ended;
      },
      subscribeRemovals: () => () => {},
    });
    let socket: Socket | undefined;
    server.once('connection', (opened) => {
      socket = opened;
    });
    const response = await new Promise<IncomingMessage>((resolve) =>
      get({ port, path: '/api/stream', headers: { Authorization: `Bearer ${TOKEN}` } }, resolve),
    );
    response.on('error', () => {});
    const summary = { id: 'codex:s1', cwd: 'x'.repeat(MESSAGE_BYTES) } as SessionSummary;
    const sayMuch = () => {
      for (let i = 0; i < MESSAGES; i++) say?.(summary);
    };
    const later = (ms: number) => {
      const now = Date.now() + ms;
      vi.spyOn(Date, 'now').mockReturnValue(now);
    };
    /** Until the system keeps all it can for the reader, so that nothing more is taken. */
    const full = async () => {
      for (let before = -1; before !== socket?.bytesWritten; ) {
        before = socket?.bytesWritten ?? 0;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    return { response, sayMuch, later, full, ended };
  }

  it('ends when its reader has taken nothing for long, instead of holding all of it', async () => {
    const { sayMuch, later, full, ended } = await stream();
    sayMuch();
    await full();
    later(STALLED_READER_MS - 1_000);
    sayMuch();
    await full();
    expect(ended).not.toHaveBeenCalled();
    later(2_000);
    sayMuch();
    await expect.poll(() => ended.mock.calls.length).toBe(1);
  });

  it('goes on for a reader that is far behind and slow, as long as it reads', async () => {
    const { response, sayMuch, later, full, ended } = await stream();
    let taken = 0;
    let allowed = 0;
    response.on('data', (chunk: Buffer) => {
      taken += chunk.length;
      if (taken > allowed) response.pause();
    });
    sayMuch();
    for (let round = 1; round <= 4; round++) {
      // Less than half of what waits, so there is no moment at which it has everything.
      allowed += 4 * 1024 * 1024;
      response.resume();
      await expect.poll(() => taken).toBeGreaterThan(allowed);
      await full();
      later(STALLED_READER_MS - 1_000);
      sayMuch();
    }
    expect(ended).not.toHaveBeenCalled();
  });

  it('goes on for a reader that keeps up, however much comes at once', async () => {
    const { response, sayMuch, later, ended } = await stream();
    let taken = 0;
    response.on('data', (chunk: Buffer) => {
      taken += chunk.length;
    });
    for (let round = 1; round <= 3; round++) {
      sayMuch();
      await expect.poll(() => taken).toBeGreaterThan(round * MESSAGES * MESSAGE_BYTES);
      later(STALLED_READER_MS * 2);
    }
    expect(ended).not.toHaveBeenCalled();
  });
});
