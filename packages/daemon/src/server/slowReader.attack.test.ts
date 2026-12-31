import { get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DaemonInfo, SemanticChange, StoredEvent } from '@salidium/protocol';
import { afterEach, expect, it } from 'vitest';
import type { HookIngress } from '../ingest/hookIngress.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { createHttpServer } from './httpServer.ts';

const TOKEN = 'testtoken';
let server: Server;
let live: ReturnType<typeof setInterval> | undefined;
afterEach(async () => {
  clearInterval(live);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const event = (seq: number, bytes: number) =>
  ({ seq, id: `e${seq}`, text: 'x'.repeat(bytes) }) as unknown as StoredEvent;
const change = (seq: number) => ({ seq, ordinal: 0 }) as unknown as SemanticChange;

/** A tablet on slow Wi-Fi that comes back to a session: it reads all the time, a little at once. */
it.each([
  [200, 3_000, 2_048],
  [1_500, 6_000, 6_144],
  [20_000, 6_000, 6_144],
])(
  'gives a reader that takes %i kB a second all of %i events of %i bytes and their changes',
  { timeout: 120_000 },
  async (kb, EVENTS, EVENT_BYTES) => {
    const events = Array.from({ length: EVENTS }, (_, seq) => event(seq, EVENT_BYTES));
    let tell: ((e: StoredEvent[], c: SemanticChange[]) => void) | undefined;
    const registry = {
      ready: async () => {},
      snapshot: () => ({ seq: events.length - 1 }),
      subscribe: (_id: string, to: typeof tell) => {
        tell = to;
        return () => {
          tell = undefined;
        };
      },
      eventsAfter: (_id: string, after: number) => events.slice(after + 1),
      changesRange: (_id: string, after: number, until: number) =>
        events.slice(after + 1, until + 1).map((e) => change(e.seq)),
    };
    server = createHttpServer({
      registry: registry as unknown as SessionRegistry,
      hooks: { handle: () => 0 } as unknown as HookIngress,
      token: TOKEN,
      port: () => (server.address() as AddressInfo).port,
      info: () => ({}) as DaemonInfo,
      uiDist: '/nonexistent',
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    live = setInterval(() => {
      const next = event(events.length, EVENT_BYTES);
      events.push(next);
      tell?.([next], [change(next.seq)]);
    }, 1_000);

    // As the page does it: go on after the last event that arrived.
    let last = -1;
    let cuts = 0;
    const changes = new Set<number>();
    const target = EVENTS + 3;
    while (last < target && cuts < 12) {
      await new Promise<void>((done) => {
        get(
          {
            port,
            path: `/api/sessions/s1/stream?after=${last}`,
            headers: { Authorization: `Bearer ${TOKEN}` },
            highWaterMark: 64 * 1024,
          } as object,
          (response: IncomingMessage) => {
            let text = '';
            response.pause();
            const timer = setInterval(() => {
              const chunk = response.read(
                Math.min(response.readableLength, Math.round((kb * 1024) / 50)),
              ) as Buffer | null;
              if (chunk) text += chunk.toString();
              for (let end = text.indexOf('\n\n'); end !== -1; end = text.indexOf('\n\n')) {
                const line = text.slice(0, end);
                text = text.slice(end + 2);
                if (!line.startsWith('data: ')) continue;
                const m = JSON.parse(line.slice(6));
                if (m.type === 'event') last = Math.max(last, m.event.seq);
                if (m.type === 'changes') for (const c of m.changes) changes.add(c.seq);
              }
              if (last >= target && changes.has(target)) {
                clearInterval(timer);
                response.destroy();
                done();
              }
            }, 20);
            const cut = () => {
              clearInterval(timer);
              cuts++;
              done();
            };
            response.on('error', cut);
            response.on('end', cut);
          },
        );
      });
    }
    const missing = Array.from({ length: target + 1 }, (_, seq) => seq).filter(
      (seq) => !changes.has(seq),
    ).length;
    expect({ cuts, missing }).toEqual({ cuts: 0, missing: 0 });
  },
);
