import type { StreamResnapshotRequired } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClient,
  clearToken,
  getAuthRealm,
  readToken,
  rememberToken,
  resolveToken,
  tokenAccepted,
  tokenRefused,
} from './client.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ApiClient.stream', () => {
  it('recognizes the typed pre-SSE refusal and asks its owner for a fresh snapshot', async () => {
    const refusal: StreamResnapshotRequired = {
      error: 'resnapshot-required',
      reason: 'backlog-exceeded',
      sessionId: 'codex:s1',
      after: 4,
      latestSeq: 50_005,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(refusal), { status: 409 })),
    );
    const client = new ApiClient('token');
    const states: string[] = [];
    await new Promise<void>((resolve) => {
      client.stream(
        '/api/sessions/codex%3As1/stream?after=4',
        () => undefined,
        (status) => states.push(status),
        resolve,
      );
    });

    expect(states).toEqual(['connecting', 'closed']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('goes past the cache, where Firefox lets a second window wait for the end of an equal stream', () => {
    const fetch = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetch);
    const stop = new ApiClient('token').stream(
      '/api/stream?rows=1',
      () => undefined,
      () => undefined,
    );
    expect(fetch.mock.calls.map(([, init]) => init?.cache)).toEqual(['no-store']);
    stop();
  });

  it('resolves the stream URL again with the newest received cursor on reconnect', async () => {
    vi.useFakeTimers();
    const paths: string[] = [];
    let resolveFirstMessage: () => void = () => undefined;
    const firstMessage = new Promise<void>((resolve) => {
      resolveFirstMessage = resolve;
    });
    let resolveSecondFetch: () => void = () => undefined;
    const secondFetch = new Promise<void>((resolve) => {
      resolveSecondFetch = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string | URL | Request, init?: RequestInit) => {
        paths.push(String(path));
        if (paths.length === 1) {
          const event = {
            type: 'event',
            event: {
              id: 'codex:s1#notice',
              sessionId: 'codex:s1',
              seq: 5,
              ts: '2026-08-19T12:34:56.000Z',
              tsSource: 'ingest',
              source: { provider: 'codex', channel: 'salidium' },
              kind: 'notification',
              message: 'hello',
            },
          };
          return new Response(`data: ${JSON.stringify(event)}\n\n`, { status: 200 });
        }
        resolveSecondFetch();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted')));
        });
      }),
    );
    const client = new ApiClient('token');
    let after = 4;
    const stop = client.stream(
      () => `/api/sessions/codex%3As1/stream?after=${after}`,
      (message) => {
        if (message.type === 'event') after = message.event.seq;
        resolveFirstMessage();
      },
      () => undefined,
    );

    await firstMessage;
    await vi.advanceTimersByTimeAsync(1000);
    await secondFetch;
    expect(paths).toEqual([
      '/api/sessions/codex%3As1/stream?after=4',
      '/api/sessions/codex%3As1/stream?after=5',
    ]);
    stop();
  });
});

describe('ApiClient.sessionLinks', () => {
  const links = {
    format: 'salidium.execution-links',
    version: 0,
    experimental: true,
    generatedAt: '2026-10-02T12:00:00.000Z',
    sessionId: 'codex:s1',
    anchors: { atStart: null, atLatestTurnEnd: null },
    repositories: [],
    files: [],
    filesTotal: 0,
    filesOmitted: 0,
    mapElementsWithheld: 0,
    modules: [],
    modulesTruncated: false,
  };

  it('reads the owner route with the owner token and an encoded session id', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string | URL | Request, init?: RequestInit) => {
        calls.push([String(path), init]);
        return new Response(JSON.stringify(links), { status: 200 });
      }),
    );
    expect(await new ApiClient('token').sessionLinks('codex:s1')).toEqual(links);
    expect(calls[0]?.[0]).toBe('/api/sessions/codex%3As1/links');
    expect(calls[0]?.[1]?.headers).toEqual({ Authorization: 'Bearer token' });
  });

  it('refuses a document of another shape rather than half-reading it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ...links, version: 1 }), { status: 200 })),
    );
    await expect(new ApiClient('token').sessionLinks('codex:s1')).rejects.toThrow();
  });

  it('preserves valid crossLaneOverlaps and freshness attached to execution links', async () => {
    const payload = {
      ...links,
      crossLaneOverlaps: [
        {
          sessionId: 'claude-code:peer-1',
          sessionTitle: 'Refactor auth middleware',
          status: 'working' as const,
          sameWorktree: true,
          worktreeRoot: '/repo',
          worktreeName: 'main',
          branch: 'feat/auth',
          sharedFiles: ['packages/daemon/src/auth.ts'],
          sharedDependents: ['packages/cli/src/open.ts'],
        },
      ],
      freshness: {
        state: 'concurrent-collision' as const,
        epistemic: 'observed' as const,
        summary: 'Concurrent session editing packages/daemon/src/auth.ts in the same worktree',
        concurrentCollisions: [
          {
            sessionId: 'claude-code:peer-1',
            sessionTitle: 'Refactor auth middleware',
            status: 'working',
            sameWorktree: true,
            worktreeRoot: '/repo',
            worktreeName: 'main',
            branch: 'feat/auth',
            sharedFiles: ['packages/daemon/src/auth.ts'],
            sharedDependents: ['packages/cli/src/open.ts'],
          },
        ],
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 })),
    );
    const parsed = await new ApiClient('token').sessionLinks('codex:s1');
    expect(parsed.crossLaneOverlaps).toEqual(payload.crossLaneOverlaps);
    expect(parsed.freshness).toEqual(payload.freshness);
  });
});

/** A Storage stand-in: one per origin for localStorage, one per tab for sessionStorage. */
function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, String(value));
    },
  };
}

/** One browser tab on the interface's origin: its own sessionStorage, the origin's localStorage. */
function openTab(origin: Storage, hash: string) {
  const location = { hash, pathname: '/' };
  const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
    location.hash = url.slice(location.pathname.length);
  });
  vi.stubGlobal('window', { location });
  vi.stubGlobal('history', { replaceState });
  vi.stubGlobal('localStorage', origin);
  vi.stubGlobal('sessionStorage', memoryStorage());
  return location;
}

describe('owner token storage', () => {
  const TOKEN = 'a1b2c3d4e5f60718';

  it('signs in every tab of this interface once, so a link can open a session directly', () => {
    const origin = memoryStorage();
    const first = openTab(origin, `#token=${TOKEN}`);
    expect(resolveToken()).toBe(TOKEN);
    // The token leaves the address bar as soon as it is read.
    expect(first.hash).toBe('');

    // A second tab, opened by a link that names a session and carries no token.
    const second = openTab(origin, '#/s/claude-code%3Aabc');
    expect(resolveToken()).toBe(TOKEN);
    expect(second.hash).toBe('#/s/claude-code%3Aabc');
  });

  it.each([
    ['#/explore&token=', '#/explore'],
    ['#/explore?repoId=0123456789abcdef&token=', '#/explore?repoId=0123456789abcdef'],
  ])('signs in from %s and leaves the rest of the address', (address, left) => {
    const tab = openTab(memoryStorage(), `${address}${TOKEN}`);
    expect(resolveToken()).toBe(TOKEN);
    expect(tab.hash).toBe(left);
  });

  it('keeps a pasted token for the other tabs too, and forgets it everywhere at once', () => {
    const origin = memoryStorage();
    openTab(origin, '');
    expect(resolveToken()).toBeUndefined();
    rememberToken(TOKEN);
    openTab(origin, '#/s/codex%3As1');
    expect(resolveToken()).toBe(TOKEN);
    clearToken();
    openTab(origin, '');
    expect(resolveToken()).toBeUndefined();
  });

  it('keeps the saved token until the daemon accepts the one from a link', () => {
    const origin = memoryStorage();
    openTab(origin, `#token=${TOKEN}`);
    expect(resolveToken()).toBe(TOKEN);

    const WRONG = 'salv_wrong_or_old_key';
    openTab(origin, `#token=${WRONG}`);
    expect(resolveToken()).toBe(WRONG);
    expect(getAuthRealm()).toBe('companion-readonly');
    // Another tab reads the storage, and a later look at the address keeps trying the link's token.
    expect(origin.getItem('salidium_token')).toBe(TOKEN);
    expect(resolveToken()).toBe(WRONG);
    expect(tokenRefused(WRONG)).toBe(TOKEN);
    expect(resolveToken()).toBe(TOKEN);
    expect(getAuthRealm()).toBe('owner');

    const NEXT = 'ffffeeeeddddcccc';
    openTab(origin, `#token=${NEXT}`);
    resolveToken();
    tokenAccepted(NEXT);
    expect(origin.getItem('salidium_token')).toBe(NEXT);
    expect(tokenRefused(NEXT)).toBeUndefined();
    expect(origin.getItem('salidium_token')).toBeNull();
  });

  it('bootstraps #companion=<token> and salv_ tokens into companion-readonly realm and scrubs the hash', () => {
    const origin = memoryStorage();
    const COMP_TOKEN = 'salv_9a8b7c6d5e4f3a2b';
    const tab = openTab(origin, `#companion=${COMP_TOKEN}`);
    expect(resolveToken()).toBe(COMP_TOKEN);
    expect(getAuthRealm()).toBe('companion-readonly');
    expect(origin.getItem('salidium_token')).toBe(COMP_TOKEN);
    expect(origin.getItem('salidium_auth_realm')).toBe('companion-readonly');
    expect(tab.hash).toBe('');

    expect(readToken(COMP_TOKEN)).toBe(COMP_TOKEN);
    expect(readToken(`http://127.0.0.1:4173/#companion=${COMP_TOKEN}`)).toBe(COMP_TOKEN);
  });
});
