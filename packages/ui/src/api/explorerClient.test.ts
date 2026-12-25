import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExplorerApiError, ExplorerClient } from './explorerClient.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ExplorerClient', () => {
  it('throws explorer-unavailable instead of returning null when an older daemon serves HTML fallback', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<!doctype html><html lang="en"><body>SPA</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const client = new ExplorerClient('token');
    await expect(client.listRepos()).rejects.toMatchObject({
      name: 'ExplorerApiError',
      status: 200,
      code: 'explorer-unavailable',
    });
  });

  it('throws explorer-unavailable when /api/explorer/repos returns 404 not found', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }),
      ),
    );
    const client = new ExplorerClient('token');
    await expect(client.listRepos()).rejects.toMatchObject({
      name: 'ExplorerApiError',
      status: 404,
      code: 'explorer-unavailable',
    });
  });

  it('throws invalid-response when a 200 response has an empty or non-JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const client = new ExplorerClient('token');
    await expect(client.listRepos()).rejects.toMatchObject({
      name: 'ExplorerApiError',
      status: 200,
      code: 'invalid-response',
    });
  });

  it('returns parsed repository payload on valid JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ repos: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }),
      ),
    );
    const client = new ExplorerClient('token');
    await expect(client.listRepos()).resolves.toEqual({ repos: [] });
  });

  it('goes past the cache with its stream, so that a second window does not wait for the first', () => {
    const fetch = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetch);
    const stop = new ExplorerClient('token').subscribeEvents('repo123', {});
    expect(fetch.mock.calls.map(([, init]) => init?.cache)).toEqual(['no-store']);
    stop();
  });

  it('reports explorer-unavailable from subscribeEvents when HTML fallback is returned', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<!doctype html><html></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const client = new ExplorerClient('token');
    const error = await new Promise<Error>((resolve) => {
      client.subscribeEvents('repo123', {
        onError: (err) => resolve(err),
      });
    });
    expect(error).toBeInstanceOf(ExplorerApiError);
    expect((error as ExplorerApiError).code).toBe('explorer-unavailable');
  });
});
