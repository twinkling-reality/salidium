import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DaemonInfo,
  SemanticChange,
  SessionSnapshot,
  SessionSummary,
  StoredEvent,
  StreamMessage,
} from '@salidium/protocol';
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
    registry: { ready: async () => {}, ...registry } as SessionRegistry,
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

async function open(port: number, path: string): Promise<IncomingMessage> {
  const response = await new Promise<IncomingMessage>((resolve) =>
    get({ port, path, headers: { Authorization: `Bearer ${TOKEN}` } }, resolve),
  );
  response.on('error', () => {});
  return response;
}

function read(response: IncomingMessage, hear: (message: StreamMessage) => void): void {
  let rest = '';
  response.setEncoding('utf8').on('data', (chunk: string) => {
    const frames = (rest + chunk).split('\n\n');
    rest = frames.pop() ?? '';
    for (const frame of frames)
      if (frame.startsWith('data: ')) hear(JSON.parse(frame.slice(6)) as StreamMessage);
  });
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
    const response = await open(port, '/api/stream');
    const cwd = 'x'.repeat(MESSAGE_BYTES);
    const sayMuch = () => {
      for (let i = 0; i < MESSAGES; i++) say?.({ id: `codex:s${i}`, cwd } as SessionSummary);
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
    return { response, say: (s: SessionSummary) => say?.(s), sayMuch, later, full, ended };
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

  it('tells a reader that was behind only the last word on each session', async () => {
    const { response, say, full } = await stream();
    const cwd = 'x'.repeat(MESSAGE_BYTES);
    const LAST = 600;
    for (let latestSeq = 0; latestSeq <= LAST; latestSeq++)
      for (const id of ['codex:a', 'codex:b']) say({ id, cwd, latestSeq } as SessionSummary);
    await full();
    const heard: SessionSummary[] = [];
    read(response, (message) => {
      if (message.type === 'session') heard.push(message.summary);
    });
    const last = (id: string) => heard.findLast((summary) => summary.id === id)?.latestSeq;
    await expect.poll(() => [last('codex:a'), last('codex:b')]).toEqual([LAST, LAST]);
    // The rest was in the hands of the system before it stopped taking more.
    expect(heard.length).toBeLessThan(LAST);
  });
});

describe('the stream of a session', () => {
  it('leaves in the store what its reader is not ready for, and gives it all in order', async () => {
    const text = 'x'.repeat(8 * 1024);
    const events = Array.from(
      { length: 6_000 },
      (_, seq) => ({ seq, text }) as unknown as StoredEvent,
    );
    const changesOf = (some: StoredEvent[]) =>
      some.map(({ seq }) => ({ seq, ordinal: 0 }) as unknown as SemanticChange);
    let looked = 0;
    let tell: Parameters<SessionRegistry['subscribe']>[1] | undefined;
    const port = await serve({
      snapshot: () => ({ seq: events.length - 1 }) as SessionSnapshot,
      eventsAfter: (_id, after, _until, limit = events.length) => {
        const page = events.slice(after + 1, after + 1 + limit);
        looked = Math.max(looked, after + 1 + page.length);
        return page;
      },
      changesRange: (_id, after, until) => changesOf(events.slice(after + 1, until + 1)),
      subscribe: (_id, subscriber) => {
        tell = subscriber;
        return () => {};
      },
    });
    const response = await open(port, '/api/sessions/codex:s1/stream');
    const work = () => {
      const more = Array.from({ length: 50 }, (_, i) => ({ seq: events.length + i, text }));
      events.push(...(more as unknown as StoredEvent[]));
      tell?.(more as unknown as StoredEvent[], changesOf(more as unknown as StoredEvent[]));
    };
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (let i = 0; i < 20; i++) work();
    // The system itself keeps up to ten megabytes for a reader.
    expect(looked).toBeLessThan(3_000);

    const seen: number[] = [];
    const changed: number[] = [];
    read(response, (message) => {
      if (message.type === 'event') seen.push(message.event.seq);
      if (message.type === 'changes') changed.push(...message.changes.map(({ seq }) => seq));
      // While it catches up, the session goes on.
      if (message.type === 'event' && message.event.seq % 1_000 === 0) work();
    });
    await expect.poll(() => seen.length === events.length, { timeout: 15_000 }).toBe(true);
    work();
    await expect.poll(() => changed.length).toBe(events.length);
    const all = events.map(({ seq }) => seq);
    expect(seen).toEqual(all);
    expect(changed).toEqual(all);
  });

  it('gives the events whose changes cannot be read, so that the page gets on', async () => {
    const events = Array.from({ length: 50 }, (_, seq) => ({ seq }) as StoredEvent);
    const port = await serve({
      snapshot: () => ({ seq: events.length - 1 }) as SessionSnapshot,
      eventsAfter: (_id, after) => events.slice(after + 1),
      changesRange: () => {
        throw new Error('disk I/O error');
      },
      subscribe: () => () => {},
    });
    const seen: number[] = [];
    const response = await open(port, '/api/sessions/codex:s1/stream');
    read(response, (message) => {
      if (message.type === 'event') seen.push(message.event.seq);
    });
    await once(response, 'close');
    expect(seen).toEqual(events.map(({ seq }) => seq));
  });

  it('asks again for events that the store could not write when it was read', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const events = Array.from({ length: 140 }, (_, seq) => ({ seq }) as StoredEvent);
      let stored = 30;
      let tell: Parameters<SessionRegistry['subscribe']>[1] | undefined;
      const port = await serve({
        snapshot: () => ({ seq: 99 }) as SessionSnapshot,
        eventsAfter: (_id, after, _until, limit = events.length) =>
          events.slice(after + 1, Math.min(stored, after + 1 + limit)),
        changesRange: () => [],
        subscribe: (_id, subscriber) => {
          tell = subscriber;
          return () => {};
        },
      });
      const seen: number[] = [];
      read(await open(port, '/api/sessions/codex:s1/stream'), (message) => {
        if (message.type === 'event') seen.push(message.event.seq);
      });
      await expect.poll(() => seen.length).toBe(30);
      tell?.(events.slice(100), []);
      vi.advanceTimersByTime(15_000);
      stored = events.length;
      vi.advanceTimersByTime(15_000);
      await expect.poll(() => seen.length).toBe(events.length);
      expect(seen).toEqual(events.map(({ seq }) => seq));
    } finally {
      vi.useRealTimers();
    }
  });

  /** The page asks again from the last event that it has, so a stream must not end without giving it. */
  it.each([
    ['an event is missing in it', (seq: number) => seq !== 700],
    ['it cannot be read', undefined],
  ])('gives what it has before it ends because further on %s', async (_what, kept) => {
    const events = Array.from({ length: 1_000 }, (_, seq) => ({ seq }) as StoredEvent);
    const ended = vi.fn();
    const port = await serve({
      snapshot: () => ({ seq: events.length - 1 }) as SessionSnapshot,
      eventsAfter: (_id, after, _until, limit = events.length) => {
        const page = events.slice(after + 1, after + 1 + limit);
        if (!kept && page.some(({ seq }) => seq === 700)) throw new Error('disk I/O error');
        return page.filter(({ seq }) => kept?.(seq) ?? true);
      },
      changesRange: () => [],
      subscribe: () => ended,
    });
    let after = -1;
    let status: number | undefined;
    for (let connections = 0; connections < 5; connections++) {
      const response = await open(port, `/api/sessions/codex:s1/stream?after=${after}`);
      status = response.statusCode;
      if (status !== 200) break;
      read(response, (message) => {
        if (message.type === 'event') after = message.event.seq;
      });
      await once(response, 'close');
    }
    expect(after).toBeGreaterThan(500);
    expect(after).toBeLessThan(700);
    expect(status).toBe(kept ? 409 : 500);
    expect(ended).toHaveBeenCalled();
  });
});
