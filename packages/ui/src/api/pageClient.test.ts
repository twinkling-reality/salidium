import { examplePages } from '@salidium/core/testing/examplePages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './client.ts';
import { OtherFormat, PageClient } from './pageClient.ts';

const { page } = examplePages.passed;

/** A client whose daemon gives this one answer, and what it was asked. */
function asking(answer: () => Response | Promise<Response>) {
  const asked = vi.fn(async (_path: string, _init: RequestInit) => answer());
  const refused = vi.fn();
  vi.stubGlobal('fetch', asked);
  return { client: new PageClient('key', refused), asked, refused };
}

afterEach(() => vi.unstubAllGlobals());

describe('PageClient', () => {
  it('asks with its key, and says which page it has already', async () => {
    const { client, asked } = asking(() => Response.json(page));
    expect(await client.page('claude-code:a/b', '7')).toEqual(page);
    const [path, init] = asked.mock.calls[0] ?? [];
    expect(path).toBe('/api/sessions/claude-code%3Aa%2Fb/page?have=7');
    expect(init).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer key' } });
  });

  it('gives nothing when the page is still the same', async () => {
    const { client } = asking(() => new Response(null, { status: 204 }));
    expect(await client.page('x', '7')).toBeUndefined();
  });

  it('does not take a page of another format for one that it can print', async () => {
    const { client } = asking(() => Response.json({ ...page, format: 2 }));
    await expect(client.page('x')).rejects.toBeInstanceOf(OtherFormat);
  });

  it('asks for the steps of a request, or of the one that holds a step', async () => {
    const { client, asked } = asking(() => Response.json({ turn: 't', steps: [] }));
    await client.steps('x', { turn: 't', after: 's 9' });
    await client.steps('x', { step: 's 1' });
    expect(asked.mock.calls.map(([path]) => path)).toEqual([
      '/api/sessions/x/page/steps?turn=t&after=s+9',
      '/api/sessions/x/page/steps?step=s+1',
    ]);
  });

  it('says that its key was refused', async () => {
    const { client, refused } = asking(() => new Response(null, { status: 401 }));
    await expect(client.steps('x', { turn: 'turn-1' })).rejects.toMatchObject({ status: 401 });
    expect(refused).toHaveBeenCalledOnce();
  });

  it('gives the reason why no other agent can be asked, and nothing when one was started', async () => {
    const busy = asking(() => Response.json({ because: 'busy' }, { status: 409 }));
    expect(await busy.client.askAnother('x')).toBe('busy');
    const begun = asking(() => new Response(null, { status: 202 }));
    expect(await begun.client.askAnother('x')).toBeUndefined();
  });

  it('puts a session away and takes it back', async () => {
    const { client, asked } = asking(() => new Response(null, { status: 204 }));
    await client.putAway('x', true);
    await client.putAway('x', false);
    expect(asked.mock.calls.map(([path, init]) => `${init.method} ${path}`)).toEqual([
      'PUT /api/sessions/x/put-away',
      'DELETE /api/sessions/x/put-away',
    ]);
  });

  it('tells a daemon that does not answer from a request that was called back', async () => {
    const { client } = asking(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(client.page('x')).rejects.toMatchObject({ status: 0 });
    const stop = AbortSignal.abort();
    await expect(client.page('x', undefined, stop)).rejects.not.toBeInstanceOf(ApiError);
  });
});
