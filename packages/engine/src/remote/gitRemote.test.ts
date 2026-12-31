import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchRemoteSnapshot } from './remote-snapshot.ts';

/*
 * Git follows no redirect of its own any more, and is given a fixed address. Hosts do redirect: a
 * repository that was renamed, or an address without `.git`. So this is a real server over HTTP.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-git-remote-'));
const backend = join(
  execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(),
  'git-http-backend',
);
let server: Server;
let at = '';

beforeAll(async () => {
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', join(root, 'new'), '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
    );
  mkdirSync(join(root, 'new'));
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'new', 'a.ts'), 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'small');
  git('checkout', '-qb', 'large');
  writeFileSync(join(root, 'new', 'blob.bin'), randomBytes(4 * 1024 * 1024));
  git('add', '-A');
  git('commit', '-qm', 'large');

  server = createServer((req, res) => {
    const { pathname, search } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname.startsWith('/old/')) {
      res.writeHead(301, { location: `/new/${pathname.slice(5)}${search}` }).end();
      return;
    }
    if (pathname.startsWith('/page/')) {
      res.writeHead(302, { location: '/login' }).end();
      return;
    }
    const child = spawn(backend, {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method,
        PATH_INFO: pathname.replace('/new/', '/new/.git/'),
        QUERY_STRING: search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
        GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
      },
    });
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      if (res.headersSent) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const [name = '', value = ''] = line.split(': ');
        if (name === 'Status') res.statusCode = Number.parseInt(value, 10);
        else res.setHeader(name, value);
      }
      res.write(head.subarray(end + 4));
    });
    child.stdout.on('end', () => res.end());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 60_000);

afterAll(() => {
  server?.closeAllConnections();
  server?.close();
  rmSync(root, { recursive: true, force: true });
});

const fetchFrom = (path: string, ref: string, maxCompressedBytes = 1024 * 1024) =>
  fetchRemoteSnapshot({
    url: `${at}${path}`,
    mode: 'git',
    ref,
    snapshotsRoot: join(root, 'snapshots'),
    allowLoopbackForTests: true,
    limits: { maxCompressedBytes },
  });

describe.skipIf(!existsSync(backend))('a repository that git fetches over HTTP', () => {
  it('is found at its own address and through a redirect', async () => {
    for (const path of ['/new', '/new/', '/old']) {
      const remote = await fetchFrom(path, 'main');
      expect(remote.snapshot.read('a.ts')?.text).toBe('export const a = 1;\n');
      expect(remote.originUrl).toBe(`${at}${path}`);
    }
  }, 60_000);

  it('is refused when it is larger than the limit, and taken when it is not', async () => {
    await expect(fetchFrom('/new', 'large')).rejects.toMatchObject({
      code: 'compressed-limit-exceeded',
    });
    const remote = await fetchFrom('/new', 'large', 8 * 1024 * 1024);
    expect(remote.snapshot.read('a.ts')).not.toBeNull();
  }, 60_000);

  it('says so when the address leads to a page', async () => {
    await expect(fetchFrom('/page/x', 'main')).rejects.toThrow(
      'This address leads to a page and not to a repository',
    );
  });
});
