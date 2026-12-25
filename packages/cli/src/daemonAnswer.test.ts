import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { askDaemon } from './daemonAnswer.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each<[string, RequestListener]>([
  ['before its answer', () => {}],
  ['in the middle of it', (_, response) => response.write('{"sessions":[')],
])('ends a request when the daemon is silent %s', async (_, listener) => {
  const server = createServer(listener).listen(0, '127.0.0.1');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await expect(askDaemon({ port, token: 'x' }, '/api/sessions', 200)).rejects.toMatchObject({
    name: 'TimeoutError',
  });
});

it('takes a whole answer, however long it takes, while parts of it come', async () => {
  vi.useFakeTimers();
  let send: ReadableStreamDefaultController<Uint8Array> | undefined;
  let ended = false;
  vi.stubGlobal('fetch', async (_: string, { signal }: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        send = controller;
        signal?.addEventListener('abort', () => {
          ended = true;
          controller.error(signal.reason);
        });
      },
    });
    return new Response(body);
  });
  const answer = askDaemon({ port: 1, token: 'x' }, '/api/sessions', 1_000);
  await vi.advanceTimersByTimeAsync(900);
  for (const part of ['[1', ',2', ',3]']) {
    send?.enqueue(new TextEncoder().encode(part));
    await vi.advanceTimersByTimeAsync(900);
  }
  send?.close();
  expect(await (await answer).json()).toEqual([1, 2, 3]);
  // Nothing is left that would end a request later.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(ended).toBe(false);
});
