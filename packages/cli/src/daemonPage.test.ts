import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { examplePages } from '@salidium/core/testing/examplePages';
import type { SessionPage } from '@salidium/protocol';
import { expect, it, onTestFinished } from 'vitest';
import { daemonPage } from './daemonPage.ts';

const { page } = examplePages.passed;
const uncompared = (n: number): SessionPage => ({
  ...page,
  version: `v${n}`,
  facts: { ...page.facts, ...(n ? { uncompared: n } : {}) },
});

/** A daemon that gives these answers one after the other, and the addresses it was asked for. */
async function answering(...answers: Array<[status: number, body?: unknown]>) {
  const asked: string[] = [];
  const listener: RequestListener = (request, response) => {
    asked.push(request.url ?? '');
    const [status, body] = answers[Math.min(asked.length, answers.length) - 1] ?? [500];
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { asked, get: () => daemonPage({ port, token: 'made-up' }, page.id) };
}

const ROUTE = `/api/sessions/${encodeURIComponent(page.id)}/page`;

it('says what to do when an older or a newer Salidium is still running', async () => {
  for (const answer of [
    [404, { error: 'not found' }],
    [404, undefined],
    [200, { ...page, format: 99 }],
  ] as Array<[number, unknown]>)
    await expect((await answering(answer)).get()).rejects.toThrow(
      /another version of Salidium .* run `npx salidium restart`$/,
    );
});

it('tells a session that is gone from a daemon without pages', async () => {
  for (const answer of [[404, { error: 'unknown session' }], [410]] as Array<[number, unknown]>)
    await expect((await answering(answer)).get()).rejects.toThrow(`no session ${page.id}`);
});

it('takes the page of now and not the one that the daemon had at hand', async () => {
  const { asked, get } = await answering(
    [200, { ...page, version: 'old' }],
    [200, { ...page, version: 'new' }],
  );
  expect((await get()).version).toBe('new');
  expect(asked).toEqual([ROUTE, `${ROUTE}?have=old`]);
});

it('asks again until the other sessions of the project are compared', async () => {
  const { asked, get } = await answering([200, uncompared(2)], [200, uncompared(0)]);
  expect((await get()).facts.uncompared).toBeUndefined();
  expect(asked).toEqual([ROUTE, `${ROUTE}?have=v2`]);
});

it('stops when nothing changes any more, and after a few times', async () => {
  const still = await answering([200, uncompared(2)], [204]);
  expect((await still.get()).facts.uncompared).toBe(2);
  expect(still.asked).toHaveLength(3);
  const busy = await answering([200, uncompared(2)]);
  expect((await busy.get()).facts.uncompared).toBe(2);
  expect(busy.asked).toHaveLength(5);
});
