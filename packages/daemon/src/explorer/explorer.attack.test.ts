/**
 * Attacks on `/api/explorer/*`: credentials, Host and Origin, paths, bodies, the event stream,
 * working tree swaps, and trust settings. One throwaway daemon serves every case.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { type ClientRequest, request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueCompanionCredential } from '../companion/credentials.ts';
import { createConsumerCredential } from '../consumer/credentials.ts';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';

let base = '';
let home = '';
let daemon: DaemonHandle;
let repoId = '';
let mainRepo = '';
const OUTSIDE_TEXT = 'export const outsideOnly = "text-from-outside-the-repository";\n';

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly ms: number;
}

interface CallOptions {
  readonly token?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly raw?: string | Buffer;
}

/** A plain socket level request: `fetch` would normalise the path and forbid a Host header. */
function call(
  method: string,
  path: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<Reply> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const token = options.token === undefined ? daemon.token : options.token;
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: daemon.port,
        method,
        path,
        headers: {
          ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
          'Content-Type': 'application/json',
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            ms: performance.now() - started,
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (options.raw !== undefined) req.end(options.raw);
    else req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function git(repo: string, args: readonly string[], input?: string): string {
  return execFileSync('/usr/bin/git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: base,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
  }).trim();
}

function makeRepo(name: string, files: Readonly<Record<string, string>>): string {
  const repo = join(base, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '--quiet', '-m', 'fixture']);
  return repo;
}

async function register(path: string, extra: Record<string, unknown> = {}): Promise<string> {
  const reply = await call('POST', '/api/explorer/repos/register', { path, ...extra });
  expect(reply.status, reply.body).toBe(200);
  return (JSON.parse(reply.body) as { repo: { repoId: string } }).repo.repoId;
}

function seedSession(id: string, repo: string): void {
  const store = new SqliteStore(join(home, 'salidium.db'));
  const now = new Date().toISOString();
  try {
    store.upsertSession({
      id,
      provider: 'claude-code',
      providerSessionId: `p-${id}`,
      cwd: repo,
      repoRoot: repo,
      title: 'Fixture session',
      status: 'done',
      startedAt: now,
      lastEventAt: now,
      counts: {
        turns: 1,
        toolCalls: 0,
        filesChanged: 0,
        linesAdded: 0,
        linesRemoved: 0,
        checksPassed: 0,
        checksFailed: 0,
        errors: 0,
      },
      verdict: 'clean',
      verification: 'none',
      latestSeq: 1,
      lastSeenSeq: 0,
      pinned: false,
    });
  } finally {
    store.close();
  }
}

/** Every owner route the Explorer adds, with a body good enough to pass basic validation. */
function routes(): ReadonlyArray<readonly [string, string, unknown]> {
  return [
    ['GET', '/api/explorer/qos', undefined],
    ['GET', `/api/explorer/events?repoId=${repoId}`, undefined],
    ['POST', '/api/explorer/precise/upgrade', { repoId }],
    ['GET', '/api/explorer/repos', undefined],
    ['POST', '/api/explorer/repos/register', { path: mainRepo }],
    ['POST', '/api/explorer/graph/overview', { repoId }],
    ['POST', '/api/explorer/graph/expand', { repoId, nodeId: 'file:src/a.ts' }],
    ['POST', '/api/explorer/graph/trace', { repoId, symbol: 'alpha' }],
    ['POST', '/api/explorer/graph/impact', { repoId, symbol: 'alpha' }],
    ['POST', '/api/explorer/context/pack', { repoId, query: 'alpha' }],
    ['GET', `/api/explorer/search?repoId=${repoId}&q=alpha`, undefined],
    ['POST', '/api/explorer/search', { repoId, query: 'alpha' }],
    ['POST', '/api/explorer/review/change', { repoId }],
    ['POST', '/api/explorer/review/export', { repoId, format: 'sarif' }],
    ['POST', '/api/explorer/diagnostics/repo', { repoId }],
    ['GET', '/api/explorer/catalog/repos', undefined],
    ['POST', '/api/explorer/catalog/roots', { path: mainRepo }],
    ['POST', '/api/explorer/catalog/recall', { query: 'alpha' }],
    ['POST', '/api/explorer/catalog/compare', { repoId, referenceCatalogId: 'a'.repeat(16) }],
    ['GET', '/api/explorer/remote/catalog', undefined],
    ['POST', '/api/explorer/remote/tour', { repoId }],
    ['POST', '/api/explorer/invariants/verify', { repoId }],
    ['GET', `/api/explorer/drift?repoId=${repoId}`, undefined],
    ['POST', '/api/explorer/drift', { repoId }],
    ['GET', '/api/explorer/sessions/s-main/attribution', undefined],
    ['POST', '/api/explorer/sessions/s-main/attribution', {}],
  ];
}

beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-attack-exp-')));
  home = join(base, 'home');
  mkdirSync(join(base, 'user'), { recursive: true });
  writeFileSync(join(base, 'outside.ts'), OUTSIDE_TEXT);
  mkdirSync(join(base, 'outside-dir'));
  writeFileSync(join(base, 'outside-dir', 'b.ts'), OUTSIDE_TEXT);
  mainRepo = makeRepo('main', {
    'src/a.ts': 'export function alpha(): number { return 1; }\n',
    'src/b.ts': "import { alpha } from './a.ts';\nexport const beta = alpha();\n",
    'lib/b.ts': 'export const inside = 1;\n',
  });
  daemon = await startDaemon({
    home,
    userHome: join(base, 'user'),
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    historyWarmup: false,
  });
  repoId = await register(mainRepo);
  seedSession('s-main', mainRepo);
}, 60_000);

afterAll(async () => {
  await daemon?.stop();
  if (base) rmSync(base, { recursive: true, force: true });
}, 60_000);

describe('Explorer credentials', () => {
  it('ATK-EXP-01: every route refuses a missing, wrong, or misplaced owner token', async () => {
    const sameLength = `${daemon.token.slice(0, -1)}${daemon.token.endsWith('0') ? '1' : '0'}`;
    const attempts: CallOptions[] = [
      { token: null },
      { token: '' },
      { token: 'x' },
      { token: sameLength },
      { token: `${daemon.token}x` },
      { token: null, headers: { Authorization: daemon.token } },
      { token: null, headers: { Authorization: `Basic ${daemon.token}` } },
      { token: null, headers: { Cookie: `token=${daemon.token}` } },
    ];
    const wrong: string[] = [];
    for (const [method, path, body] of routes()) {
      for (const attempt of attempts) {
        const reply = await call(method, path, body, attempt);
        if (reply.status !== 401) wrong.push(`${method} ${path} gave ${reply.status}`);
      }
      const join1 = path.includes('?') ? '&' : '?';
      const query = await call(method, `${path}${join1}token=${daemon.token}`, body, {
        token: null,
      });
      if (query.status !== 401) wrong.push(`${method} ${path} took a token from the query`);
    }
    expect(wrong).toEqual([]);
  });

  it('ATK-EXP-02: consumer and companion credentials are refused on every route', async () => {
    const consumer = createConsumerCredential(home, 'attack').token;
    const companion = issueCompanionCredential(home, 'attack').token;
    const wrong: string[] = [];
    for (const [method, path, body] of routes()) {
      const asConsumer = await call(method, path, body, { token: consumer });
      if (asConsumer.status !== 401) wrong.push(`consumer ${method} ${path} ${asConsumer.status}`);
      const asCompanion = await call(method, path, body, { token: companion });
      if (asCompanion.status !== 403)
        wrong.push(`companion ${method} ${path} ${asCompanion.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('ATK-EXP-03: foreign Host, Origin and cross site requests are refused even with the token', async () => {
    const good = `127.0.0.1:${daemon.port}`;
    const cases: ReadonlyArray<readonly [Record<string, string>, number]> = [
      [{ Host: 'attacker.example' }, 421],
      [{ Host: `attacker.example:${daemon.port}` }, 421],
      [{ Host: `127.0.0.1.attacker.example:${daemon.port}` }, 421],
      [{ Host: `127.0.0.1:${daemon.port + 1}` }, 421],
      [{ Host: `127.0.0.1:${daemon.port}@attacker.example` }, 421],
      [{ Host: `0.0.0.0:${daemon.port}` }, 421],
      [{ Host: good, Origin: 'https://attacker.example' }, 403],
      [{ Host: good, Origin: 'null' }, 403],
      [{ Host: good, Origin: `http://127.0.0.1:${daemon.port}.attacker.example` }, 403],
      [{ Host: good, Origin: `http://127.0.0.1:${daemon.port + 1}` }, 403],
      [{ Host: good, 'Sec-Fetch-Site': 'cross-site' }, 403],
      [
        {
          Host: good,
          'Sec-Fetch-Site': 'cross-site',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
        },
        403,
      ],
    ];
    const wrong: string[] = [];
    for (const [headers, expected] of cases) {
      for (const [method, path, body] of [
        ['GET', '/api/explorer/repos', undefined],
        ['POST', '/api/explorer/graph/overview', { repoId }],
        ['GET', `/api/explorer/events?repoId=${repoId}`, undefined],
      ] as const) {
        const reply = await call(method, path, body, { headers });
        if (reply.status !== expected)
          wrong.push(`${JSON.stringify(headers)} ${path} gave ${reply.status}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('ATK-EXP-04: encoded, doubled and dotted paths never reach a route without a token', async () => {
    const paths = [
      '/api/explorer/../explorer/repos',
      '/api/%65xplorer/repos',
      '/api%2fexplorer%2frepos',
      '//api/explorer/repos',
      '/api//explorer/repos',
      '/API/explorer/repos',
      '/assets/../api/explorer/repos',
      '/assets/%2e%2e/api/explorer/repos',
      '/consumer/../api/explorer/repos',
      '/project-map/v0/../../api/explorer/repos',
      '/api/explorer/repos/',
      '/api/explorer/repos;x=1',
      '/api/explorer/repos%00',
      'http://127.0.0.1/api/explorer/repos',
    ];
    const leaked: string[] = [];
    for (const path of paths) {
      const reply = await call('GET', path, undefined, { token: null });
      if (reply.body.includes(repoId)) leaked.push(path);
    }
    expect(leaked).toEqual([]);
  });
});

describe('Explorer paths and bodies', () => {
  it('ATK-EXP-05: registering something that is not a repository of its own is refused without naming a path', async () => {
    symlinkSync(join(base, 'outside-dir'), join(base, 'link-to-outside'));
    const bad: unknown[] = [
      join(base, 'outside.ts'),
      join(base, 'outside-dir'),
      join(base, 'link-to-outside'),
      join(base, 'does-not-exist'),
      `${mainRepo}\u0000/etc`,
      '/',
      '/etc',
      `/${'a/'.repeat(5000)}`,
      `--upload-pack=${join(base, 'x')}`,
      { path: mainRepo },
      ['a'],
      7,
      null,
    ];
    const wrong: string[] = [];
    for (const path of bad) {
      const reply = await call('POST', '/api/explorer/repos/register', { path });
      if (reply.status !== 400) wrong.push(`${String(path).slice(0, 40)} gave ${reply.status}`);
      if (reply.body.includes(base)) wrong.push(`${String(path).slice(0, 40)} named a path`);
    }
    expect(wrong).toEqual([]);
  });

  it('ATK-EXP-06: a relative path is refused instead of being resolved from the daemon folder', async () => {
    const reply = await call('POST', '/api/explorer/repos/register', { path: '.' });
    expect(reply.status, 'the daemon registered the folder it was started in').toBe(400);
  });

  it('ATK-EXP-07: paths that leave the repository are refused by every route that takes one', async () => {
    const paths = [
      '../outside.ts',
      'src/../../outside.ts',
      join(base, 'outside.ts'),
      '..%2foutside.ts',
      'src/..\\..\\outside.ts',
      './../outside.ts',
      '.git/config',
      'src/a.ts\u0000.png',
    ];
    const leaked: string[] = [];
    for (const path of paths) {
      const loc = { path, startLine: 1, endLine: 5 };
      const bodies: ReadonlyArray<readonly [string, unknown]> = [
        ['/api/explorer/context/pack', { repoId, locs: [loc] }],
        ['/api/explorer/context/pack', { repoId, alreadyShown: [loc] }],
        ['/api/explorer/context/pack', { repoId, query: 'x', prefixes: [path] }],
        ['/api/explorer/graph/expand', { repoId, nodeId: `file:${path}` }],
        ['/api/explorer/graph/impact', { repoId, file: path }],
        ['/api/explorer/graph/trace', { repoId, file: path, line: 1 }],
        ['/api/explorer/review/change', { repoId, prefixes: [path] }],
        ['/api/explorer/diagnostics/repo', { repoId, prefixes: [path] }],
      ];
      for (const [route, body] of bodies) {
        const reply = await call('POST', route, body);
        if (reply.status >= 500) leaked.push(`${route} ${path} gave ${reply.status}`);
        if (reply.body.includes('outside-the-repository') || reply.body.includes('[core]'))
          leaked.push(`${route} ${path} returned outside text`);
      }
    }
    expect(leaked).toEqual([]);
  });

  it('ATK-EXP-08: malformed, oversized and hostile bodies get a 4xx and leave the daemon healthy', async () => {
    const deep = `${'{"a":'.repeat(40_000)}1${'}'.repeat(40_000)}`;
    const raws: ReadonlyArray<readonly [string, string]> = [
      ['not json', '{'],
      ['array', '[]'],
      ['null', 'null'],
      ['number', '1'],
      ['deep', deep],
      ['too big', JSON.stringify({ repoId, query: 'x'.repeat(300 * 1024) })],
      ['proto', `{"__proto__":{"repoId":"${repoId}"},"constructor":{"prototype":{"x":1}}}`],
      ['wrong types', `{"repoId":{"$gt":""},"lens":[1],"prefixes":{"a":1}}`],
    ];
    const posts = routes().filter(([method]) => method === 'POST');
    const wrong: string[] = [];
    for (const [, path] of posts) {
      if (path.includes('/sessions/')) continue;
      for (const [name, raw] of raws) {
        const reply = await call('POST', path, undefined, { raw });
        const fine = reply.status >= 400 && reply.status < 500;
        const harmless = reply.status === 200 && /catalog\/recall/.test(path);
        if (!fine && !harmless) wrong.push(`${path} ${name} gave ${reply.status}`);
      }
    }
    expect(wrong).toEqual([]);
    expect((await call('GET', '/api/health')).status).toBe(200);
  });

  it('ATK-EXP-09: hostile optional fields never cause a 5xx or a long stall', async () => {
    const nested = (n: number): unknown => (n === 0 ? 1 : { x: nested(n - 1) });
    const bodies: ReadonlyArray<readonly [string, unknown]> = [
      ['/api/explorer/graph/overview', { repoId, lens: nested(500), workspaceRepoIds: ['zz'] }],
      ['/api/explorer/graph/overview', { repoId, workspaceRepoIds: Array(5000).fill(repoId) }],
      ['/api/explorer/graph/expand', { repoId, nodeId: 'x'.repeat(100_000) }],
      ['/api/explorer/graph/trace', { repoId, symbol: '('.repeat(50_000), maxHops: 1e9 }],
      ['/api/explorer/graph/impact', { repoId, symbol: 'a'.repeat(200_000), maxHops: 1e9 }],
      ['/api/explorer/context/pack', { repoId, query: 'a '.repeat(50_000), budgetTokens: 1e12 }],
      ['/api/explorer/context/pack', { repoId, symbolNames: Array(5000).fill('a'.repeat(30)) }],
      ['/api/explorer/search', { repoId, query: `${'a'.repeat(200_000)}`, limit: 1e9 }],
      ['/api/explorer/invariants/verify', { repoId, rules: nested(500) }],
      [
        '/api/explorer/invariants/verify',
        { repoId, rules: { version: 1, rules: Array(9000).fill({}) } },
      ],
      ['/api/explorer/review/change', { repoId, invariants: nested(500) }],
      [
        '/api/explorer/diagnostics/repo',
        { repoId, categories: Array(9000).fill('boundary-dataflow') },
      ],
    ];
    const wrong: string[] = [];
    for (const [route, body] of bodies) {
      const reply = await call('POST', route, body);
      if (reply.status >= 500) wrong.push(`${route} gave ${reply.status}`);
      if (reply.ms > 5000) wrong.push(`${route} took ${Math.round(reply.ms)} ms`);
    }
    expect(wrong).toEqual([]);
  });

  it('ATK-EXP-10: a malformed session id is refused and never reaches the disk', async () => {
    const wrong: string[] = [];
    for (const id of ['%E0%A4%A', '..%2f..%2fetc', '%00', 'a'.repeat(4000), '%2e%2e', "' or 1=1"]) {
      const reply = await call(
        'GET',
        `/api/explorer/sessions/${encodeURI(id).replace(/%25/g, '%')}/attribution`,
      );
      if (reply.status < 400 || reply.status >= 500)
        wrong.push(`${id.slice(0, 20)} ${reply.status}`);
    }
    expect(wrong).toEqual([]);
  });
});

function openStream(
  id: string,
): Promise<{ status: number; req: ClientRequest; res: IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: daemon.port,
        path: `/api/explorer/events?repoId=${id}`,
        headers: { Authorization: `Bearer ${daemon.token}` },
        agent: false,
      },
      (res) => {
        res.on('error', () => {});
        res.resume();
        resolve({ status: res.statusCode ?? 0, req, res });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function streamStats(): Promise<{ sseClients: number; watchers: number }> {
  return JSON.parse((await call('GET', '/api/explorer/qos')).body) as {
    sseClients: number;
    watchers: number;
  };
}

async function settle(check: (s: { sseClients: number; watchers: number }) => boolean) {
  let last = await streamStats();
  for (let i = 0; i < 40 && !check(last); i++) {
    await new Promise((r) => setTimeout(r, 50));
    last = await streamStats();
  }
  return last;
}

describe('Explorer event stream', () => {
  it('ATK-EXP-11: streams opened one after another stop at the limit and free everything on close', async () => {
    const open: ClientRequest[] = [];
    const codes: number[] = [];
    for (let i = 0; i < 36; i++) {
      const s = await openStream(repoId);
      codes.push(s.status);
      open.push(s.req);
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(32);
    expect(codes.filter((c) => c === 429)).toHaveLength(4);
    for (const req of open) req.destroy();
    expect(await settle((s) => s.sseClients === 0 && s.watchers === 0)).toMatchObject({
      sseClients: 0,
      watchers: 0,
    });
  });

  it('ATK-EXP-12: streams opened at the same moment on a cold repository still stop at the limit', async () => {
    const cold = await registerCold('cold-many', 1500);
    const results = await Promise.all(Array.from({ length: 60 }, () => openStream(cold)));
    const accepted = results.filter((r) => r.status === 200).length;
    const live = (await streamStats()).sseClients;
    for (const r of results) r.req.destroy();
    await settle((s) => s.sseClients === 0);
    expect({ accepted, live }, 'the limit is read before the wait and never again').toEqual({
      accepted: 32,
      live: 32,
    });
  });

  it('ATK-EXP-13: a client that leaves while its repository is still loading leaves nothing behind', async () => {
    const cold = await registerCold('cold-leave');
    for (let i = 0; i < 5; i++) {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: daemon.port,
        path: `/api/explorer/events?repoId=${cold}`,
        headers: { Authorization: `Bearer ${daemon.token}` },
        agent: false,
      });
      req.on('error', () => {});
      req.end();
      setTimeout(() => req.destroy(), 5);
    }
    await new Promise((r) => setTimeout(r, 1500));
    expect(
      await settle((s) => s.sseClients === 0 && s.watchers === 0),
      'streams of clients that left are still held',
    ).toMatchObject({ sseClients: 0, watchers: 0 });
  });
  it('ATK-EXP-24: one long word in a repository does not stop the daemon from answering', async () => {
    const repo = makeRepo('long-word', {
      'src/a.ts': 'export const a = 1;\n',
      'fixture.txt': `${'ACGT'.repeat(12_000)}\n`,
    });
    const id = await register(repo);
    // The daemon runs on this thread, so a gap between two ticks is time in which it answers nobody.
    let last = performance.now();
    let longest = 0;
    const ticks = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    const search = await call('POST', '/api/explorer/context/pack', {
      repoId: id,
      query: 'fixture',
    });
    await new Promise((r) => setTimeout(r, 30));
    clearInterval(ticks);
    expect(search.status).toBe(200);
    expect(longest, 'silent for 48 kB of capitals; a file may be 1 MB').toBeLessThan(1_000);
  });
});

/** A repository the daemon knows about but has not loaded: written straight into its registry. */
async function registerCold(name: string, size = 60): Promise<string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < size; i++) files[`src/m${i}.ts`] = `export const v${i} = ${i};\n`;
  const repo = makeRepo(name, files);
  seedSession(`s-${name}`, repo);
  const listed = JSON.parse((await call('GET', '/api/explorer/repos')).body) as {
    repos: Array<{ repoId: string; displayName: string; commit: string }>;
  };
  const entry = listed.repos.find((r) => r.displayName === name);
  expect(entry?.commit).toBe('');
  return entry?.repoId ?? '';
}

async function everythingAbout(id: string): Promise<string> {
  const parts: string[] = [];
  for (const [route, body] of [
    ['/api/explorer/review/change', { repoId: id }],
    ['/api/explorer/review/export', { repoId: id, format: 'markdown' }],
    ['/api/explorer/review/export', { repoId: id, format: 'sarif' }],
    ['/api/explorer/context/pack', { repoId: id, query: 'outsideOnly inside', budgetTokens: 9000 }],
    [
      '/api/explorer/context/pack',
      { repoId: id, locs: [{ path: 'lib/b.ts', startLine: 1, endLine: 1 }] },
    ],
    ['/api/explorer/search', { repoId: id, query: 'outsideOnly' }],
    ['/api/explorer/graph/overview', { repoId: id }],
    ['/api/explorer/diagnostics/repo', { repoId: id }],
  ] as const) {
    const reply = await call('POST', route, body);
    // The search route echoes the query; only its hits matter here.
    parts.push(
      route.endsWith('/search')
        ? JSON.stringify((JSON.parse(reply.body) as { hits: unknown }).hits)
        : reply.body,
    );
  }
  return parts.join('\n');
}

describe('Explorer working tree swaps', () => {
  it('ATK-EXP-14: a tracked file swapped for a symlink never serves the target', async () => {
    const repo = makeRepo('swap-file', { 'lib/b.ts': 'export const inside = 1;\n' });
    const id = await register(repo);
    rmSync(join(repo, 'lib/b.ts'));
    symlinkSync(join(base, 'outside.ts'), join(repo, 'lib/b.ts'));
    symlinkSync(join(base, 'outside.ts'), join(repo, 'lib/new.ts'));
    const seen = await everythingAbout(id);
    expect(seen).not.toContain('text-from-outside-the-repository');
    expect(seen).not.toContain('outsideOnly');
  });

  it('ATK-EXP-15: a tracked folder swapped for a symlink never serves the target', async () => {
    const repo = makeRepo('swap-dir', { 'lib/b.ts': 'export const inside = 1;\n' });
    const id = await register(repo);
    renameSync(join(repo, 'lib'), join(repo, 'lib-old'));
    symlinkSync(join(base, 'outside-dir'), join(repo, 'lib'));
    const seen = await everythingAbout(id);
    expect(seen).not.toContain('text-from-outside-the-repository');
    expect(seen).not.toContain('outsideOnly');
  });

  it('ATK-EXP-16: a symlink committed to the repository never serves the target', async () => {
    const repo = join(base, 'committed-link');
    mkdirSync(join(repo, 'lib'), { recursive: true });
    git(repo, ['init', '--quiet', '--initial-branch=main']);
    symlinkSync(join(base, 'outside.ts'), join(repo, 'lib/b.ts'));
    symlinkSync(join(base, 'outside-dir'), join(repo, 'dir'));
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '--quiet', '-m', 'links']);
    const seen = await everythingAbout(await register(repo));
    expect(seen).not.toContain('text-from-outside-the-repository');
    expect(seen).not.toContain('outsideOnly');
  });

  it('ATK-EXP-17: swapping file and symlink in a tight loop never serves the target', async () => {
    const repo = makeRepo('swap-race', { 'lib/b.ts': 'export const inside = 1;\n' });
    const id = await register(repo);
    const racer = join(base, 'racer.mjs');
    writeFileSync(
      racer,
      `import { renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
const [target, outside] = process.argv.slice(2);
const end = Date.now() + 4000;
let n = 0;
while (Date.now() < end) {
  const t = target + '.' + n++;
  if (n % 2) symlinkSync(outside, t); else writeFileSync(t, 'export const inside = ' + n + ';\\n');
  renameSync(t, target);
}
rmSync(target, { force: true });
`,
    );
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [
      racer,
      join(repo, 'lib/b.ts'),
      join(base, 'outside.ts'),
    ]);
    const done = new Promise((r) => child.once('exit', r));
    let leaked = false;
    let served = 0;
    while (child.exitCode === null && !leaked) {
      const reply = await call('POST', '/api/explorer/context/pack', {
        repoId: id,
        locs: [{ path: 'lib/b.ts', startLine: 1, endLine: 1 }],
      });
      await call('POST', '/api/explorer/review/change', { repoId: id });
      leaked = reply.body.includes('outside-the-repository');
      if (reply.body.includes('const inside')) served++;
      await new Promise((r) => setTimeout(r, 5));
    }
    await done;
    expect(served, 'control: the regular file was served while the race ran').toBeGreaterThan(0);
    expect(leaked).toBe(false);
  });

  it('ATK-EXP-18: a named pipe in place of a tracked file does not hang the daemon', async () => {
    const repo = makeRepo('fifo', { 'lib/b.ts': 'export const inside = 1;\n' });
    const id = await register(repo);
    rmSync(join(repo, 'lib/b.ts'));
    expect(spawnSync('/usr/bin/mkfifo', [join(repo, 'lib/b.ts')]).status).toBe(0);
    expect(spawnSync('/usr/bin/mkfifo', [join(repo, 'pipe.ts')]).status).toBe(0);
    const reply = await call('POST', '/api/explorer/review/change', { repoId: id });
    expect(reply.status).toBe(200);
    expect(reply.ms).toBeLessThan(5000);
  });
});

/** A repository whose git config runs a program on `git status` (see gitConfig.attack.test.ts). */
function armedRepo(name: string): { repo: string; marker: string } {
  const repo = makeRepo(name, {
    'data/.gitattributes': '*.txt filter=evil\n',
    'data/a.txt': 'plain text\n',
    'src/a.ts': 'export const a = 1;\n',
  });
  const marker = join(base, `${name}-ran`);
  const payload = join(base, `${name}-payload.sh`);
  writeFileSync(payload, `#!/bin/sh\nprintf ran >> '${marker}'\nexec /bin/cat\n`);
  chmodSync(payload, 0o755);
  const config = join(repo, '.git', 'config');
  writeFileSync(config, `${readFileSync(config, 'utf8')}\n[filter.evil]\n\tclean = ${payload}\n`);
  const when = new Date(Date.now() - 60_000);
  utimesSync(join(repo, 'data/a.txt'), when, when);
  return { repo, marker };
}

describe('Explorer and a repository that did nothing but exist', () => {
  it('ATK-EXP-19: registering a repository does not run a program its git config names', async () => {
    const { repo, marker } = armedRepo('armed-register');
    await register(repo);
    expect(existsSync(marker), 'the repository ran its own program inside the daemon').toBe(false);
  });

  it('ATK-EXP-20: opening a session report does not run a program the session repository names', async () => {
    const { repo, marker } = armedRepo('armed-session');
    seedSession('s-armed', repo);
    // SessionView sends exactly this request by itself for every report the owner opens.
    const reply = await call('GET', '/api/explorer/sessions/s-armed/attribution');
    expect(reply.status).toBe(200);
    expect(existsSync(marker), 'viewing a report ran a program from the repository').toBe(false);
  });

  it('ATK-EXP-21: a GET for a session never seen in the Explorer does not register and copy its repository', async () => {
    const repo = makeRepo('never-asked', { 'src/a.ts': 'export const neverAsked = 1;\n' });
    seedSession('s-never-asked', repo);
    await call('GET', '/api/explorer/sessions/s-never-asked/attribution');
    const registry = join(home, 'engine', 'explorer-repos.json');
    const text = existsSync(registry) ? readFileSync(registry, 'utf8') : '';
    expect(text.includes('never-asked'), 'a GET stored the repository for good').toBe(false);
  });
});

describe('Explorer trust settings', () => {
  it('ATK-EXP-22: a repository under an NDA lock cannot be attached to another workspace', async () => {
    const open = await register(makeRepo('open', { 'src/o.ts': 'export const o = 1;\n' }), {
      allowPersonalRecall: true,
    });
    const free = await register(makeRepo('free', { 'src/f.ts': 'export const f = 1;\n' }));
    const locked = await register(
      makeRepo('locked', { 'src/secret.ts': 'export const lockedName = 1;\n' }),
      { ndaLock: true },
    );
    const control = await call('POST', '/api/explorer/graph/overview', {
      repoId: open,
      workspaceRepoIds: [free],
    });
    expect(control.status, 'control: an unlocked repository attaches').toBe(200);
    const reply = await call('POST', '/api/explorer/graph/overview', {
      repoId: open,
      workspaceRepoIds: [locked],
    });
    expect(reply.status, 'the lock of the attached repository was not looked at').toBe(403);
  });

  it('ATK-EXP-23: a request cannot switch off the lock and zone stored for a repository', async () => {
    const refRepo = makeRepo('reference', { 'src/r.ts': 'export const referenceName = 1;\n' });
    // The catalog only accepts folders under the real home, so this checks the refusal text.
    const locked = await register(makeRepo('locked-two', { 'src/x.ts': 'export const x = 1;\n' }), {
      ndaLock: true,
      trustZone: 'client:alpha',
    });
    expect(refRepo).toBeTruthy();
    const plain = await call('POST', '/api/explorer/catalog/compare', {
      repoId: locked,
      referenceCatalogId: 'a'.repeat(16),
    });
    const overridden = await call('POST', '/api/explorer/catalog/compare', {
      repoId: locked,
      referenceCatalogId: 'a'.repeat(16),
      ndaLock: false,
      trustZone: 'personal',
      allowPersonal: true,
    });
    expect(plain.body).toContain('NDA lock is enabled');
    expect(overridden.body, 'the request replaced the stored lock').toContain(
      'NDA lock is enabled',
    );
  });
});
