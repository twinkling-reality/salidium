/**
 * Attack tests for remote snapshots (`remote_tour`, `salidium tour`, `/api/explorer/remote/tour`).
 *
 * Every test asserts the secure behaviour, so a failing test is an attack that worked. No test
 * leaves this machine: servers listen on 127.0.0.1 and DNS answers are stubbed in process.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dns, { type LookupAddress } from 'node:dns';
import dnsPromises from 'node:dns/promises';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { type LookupFunction, Socket, type TcpNetConnectOpts } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchRemoteSnapshot,
  gunzipBounded,
  ingestTarballToSnapshot,
  isPrivateOrReservedIp,
  parseTarBounded,
  RemoteSnapshotError,
  validateRemoteUrl,
} from './remote-snapshot.ts';

const tempDirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-atk-net-')));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

async function listen(handler: RequestListener): Promise<{ port: number; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { port: (server.address() as { port: number }).port, server };
}

interface TarItem {
  name: string;
  type?: string;
  body?: Buffer | string;
  link?: string;
  /** Overrides the size written in the header. */
  size?: number;
}

function tarHeader(item: TarItem, length: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(item.name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100, 'ascii');
  h.write('0000000\0', 108, 'ascii');
  h.write('0000000\0', 116, 'ascii');
  h.write(`${length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  h.write('00000000000\0', 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write(item.type ?? '0', 156, 'ascii');
  if (item.link) h.write(item.link.slice(0, 100), 157, 'utf8');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return h;
}

function tar(items: readonly TarItem[]): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    const body = Buffer.isBuffer(item.body) ? item.body : Buffer.from(item.body ?? '', 'utf8');
    parts.push(tarHeader(item, item.size ?? body.length), body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function pax(records: Record<string, string>): Buffer {
  const out: Buffer[] = [];
  for (const [key, value] of Object.entries(records)) {
    const tail = Buffer.byteLength(` ${key}=${value}\n`);
    let len = tail + String(tail).length;
    len = tail + String(len).length;
    out.push(Buffer.from(`${len} ${key}=${value}\n`, 'utf8'));
  }
  return Buffer.concat(out);
}

const ingest = (root: string, archiveBytes: Buffer, originUrl = 'https://github.com/a/b') =>
  ingestTarballToSnapshot({
    archiveBytes,
    snapshotsRoot: root,
    displayName: 'a/b',
    originUrl,
  });

async function errorCode(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'resolved';
  } catch (err) {
    return err instanceof RemoteSnapshotError ? err.code : `raw:${(err as Error).name}`;
  }
}

function urlCode(url: string): string {
  try {
    validateRemoteUrl(url);
    return 'accepted';
  } catch (err) {
    return err instanceof RemoteSnapshotError ? err.code : `raw:${(err as Error).name}`;
  }
}

function walk(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    out.push(join(entry.parentPath, entry.name));
  }
  return out;
}

describe('remote URL and address checks', () => {
  it('ATK-NET-01: odd IPv4 notations, trailing dots, userinfo and encoded hosts are refused', () => {
    for (const url of [
      'https://2130706433/x',
      'https://0x7f.1/x',
      'https://0177.0.0.1/x',
      'https://127.1/x',
      'https://0/x',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost./x',
      'https://github.com./x',
      'https://github.com@127.0.0.1/x',
      'https://user:pw@github.com/x',
      'https://github.com%2eevil.example/x',
      'https://evil.example/github.com',
      'https://github.com.evil.example/x',
      'https://evil.example#github.com',
      'http://github.com/x',
      'ext::sh -c id',
      'file:///etc/passwd',
      ' file:///etc/passwd',
      '--upload-pack=touch /tmp/x',
      'https://github.com/x\r\nHost: evil',
    ]) {
      expect([url, urlCode(url)]).not.toEqual([url, 'accepted']);
    }
  });

  it('ATK-NET-02: IPv4-mapped IPv6 in the hex form that URL parsing produces counts as private', () => {
    const parsed = new URL('https://[::ffff:127.0.0.1]/x').hostname;
    expect(parsed).toBe('[::ffff:7f00:1]');
    expect(isPrivateOrReservedIp(parsed)).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:a9fe:a9fe')).toBe(true);
    expect(isPrivateOrReservedIp('0:0:0:0:0:ffff:7f00:1')).toBe(true);
  });

  it('ATK-NET-03: translated and compatible IPv6 forms of private IPv4 count as private', () => {
    const missed = [
      '64:ff9b::7f00:1',
      '64:ff9b::169.254.169.254',
      '2002:7f00:1::',
      '2002:a9fe:a9fe::1',
      '::127.0.0.1',
      '::7f00:1',
      '0:0:0:0:0:0:0:1',
      'fec0::1',
    ].filter((ip) => !isPrivateOrReservedIp(ip));
    expect(missed).toEqual([]);
    // A network without IPv4 gives every IPv4 host such an address, so the public ones stay open.
    const refused = [
      '64:ff9b::8c52:7904',
      '::ffff:140.82.121.4',
      '2a00:1450:4001:80b::200e',
    ].filter(isPrivateOrReservedIp);
    expect(refused).toEqual([]);
  });

  it('ATK-NET-04: reserved IPv4 ranges outside the common private ones count as reserved', () => {
    const missed = [
      '192.0.0.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.1',
      '240.0.0.1',
      '255.255.255.255',
    ].filter((ip) => !isPrivateOrReservedIp(ip));
    expect(missed).toEqual([]);
    const refused = ['192.0.1.1', '198.17.0.1', '198.20.0.1', '203.0.112.1', '223.255.255.255'];
    expect(refused.filter(isPrivateOrReservedIp)).toEqual([]);
  });

  it('ATK-NET-05: IP literals and extra ports never pass the host allowlist', () => {
    for (const url of [
      'https://[::ffff:127.0.0.1]/x',
      'https://[64:ff9b::7f00:1]/x',
      'https://198.18.0.1/x',
      'https://[::1]/x',
    ]) {
      expect(['ssrf-blocked', 'disallowed-host']).toContain(urlCode(url));
    }
  });

  it('ATK-NET-06: the address that was checked is the address that gets connected (DNS rebinding)', async () => {
    // The connection stops where it knows its address, so nothing goes to the public one.
    const connects: string[] = [];
    const realConnect = Socket.prototype.connect;
    Socket.prototype.connect = function (this: Socket, options: TcpNetConnectOpts) {
      const ask = options.lookup ?? (dns.lookup as unknown as LookupFunction);
      ask(options.host as string, { all: true }, (_error, found) => {
        connects.push(...(found as LookupAddress[]).map(({ address }) => address));
        setImmediate(() => this.destroy(new Error('stopped by the test')));
      });
      return this;
    } as typeof realConnect;

    const realPromise = dnsPromises.lookup;
    const realCallback = dns.lookup;
    // First answer (the check) is public, second answer (the connect) is loopback.
    dnsPromises.lookup = (async () => [
      { address: '140.82.121.4', family: 4 },
    ]) as unknown as typeof dnsPromises.lookup;
    dns.lookup = ((_host: string, opts: unknown, cb: unknown) => {
      const done = (typeof opts === 'function' ? opts : cb) as (...args: unknown[]) => void;
      const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all;
      if (all) done(null, [{ address: '127.0.0.1', family: 4 }]);
      else done(null, '127.0.0.1', 4);
    }) as unknown as typeof dns.lookup;
    syncBuiltinESMExports();
    try {
      await errorCode(
        fetchRemoteSnapshot({
          url: 'https://github.com/a/b.tar.gz',
          snapshotsRoot: join(makeTempDir(), 'remote'),
          limits: { timeoutMs: 3_000 },
        }),
      );
    } finally {
      Socket.prototype.connect = realConnect;
      dnsPromises.lookup = realPromise;
      dns.lookup = realCallback;
      syncBuiltinESMExports();
    }
    expect(connects).toEqual(['140.82.121.4']);
  });
});

describe('redirects, timeouts and transfer limits', () => {
  const get = (port: number, limits: Record<string, number> = {}, path = '/a.tar.gz') =>
    fetchRemoteSnapshot({
      url: `http://127.0.0.1:${port}${path}`,
      snapshotsRoot: join(makeTempDir(), 'remote'),
      allowLoopbackForTests: true,
      limits,
    });

  it('ATK-NET-07: redirects to private, foreign, plain http and odd-scheme targets are refused', async () => {
    let target = '';
    const { port } = await listen((_req, res) => {
      res.writeHead(302, { location: target });
      res.end();
    });
    for (const next of [
      'http://169.254.169.254/latest/meta-data',
      'http://localhost:1/x',
      'http://[::1]:1/x',
      'https://evil.example/x',
      'http://github.com/x',
      '//evil.example/x',
      'file:///etc/passwd',
      'https://user:pw@github.com/x',
    ]) {
      target = next;
      expect(['disallowed-protocol', 'ssrf-blocked', 'disallowed-host', 'invalid-url']).toContain(
        await errorCode(get(port)),
      );
    }
  });

  it('ATK-NET-08: a redirect loop stops at the redirect limit', async () => {
    let hits = 0;
    const { port } = await listen((_req, res) => {
      hits++;
      res.writeHead(302, { location: '/again' });
      res.end();
    });
    expect(await errorCode(get(port))).toBe('too-many-redirects');
    expect(hits).toBe(4);
  });

  it('ATK-NET-09: slow hops and a slow drip share one total deadline', async () => {
    const { port } = await listen((req, res) => {
      if (req.url === '/drip') {
        res.writeHead(200);
        const timer = setInterval(() => res.write('x'), 40);
        res.on('close', () => clearInterval(timer));
        return;
      }
      setTimeout(() => {
        res.writeHead(302, { location: '/again' });
        res.end();
      }, 300);
    });
    const started = performance.now();
    expect(await errorCode(get(port, { timeoutMs: 700 }))).toBe('timeout');
    expect(performance.now() - started).toBeLessThan(1_200);
    const dripStarted = performance.now();
    expect(await errorCode(get(port, { timeoutMs: 500 }, '/drip'))).toBe('timeout');
    expect(performance.now() - dripStarted).toBeLessThan(1_000);
  });

  it('ATK-NET-10: lying lengths, early close and an endless body are refused', async () => {
    const { port } = await listen((req, res) => {
      if (req.url === '/huge') res.writeHead(200, { 'content-length': '99999999999' });
      else if (req.url === '/short') res.writeHead(200, { 'content-length': '5000' });
      else res.writeHead(200);
      if (req.url === '/short') {
        res.write('abc');
        setTimeout(() => res.destroy(), 30);
        return;
      }
      if (req.url === '/huge') {
        res.write('abc');
        return;
      }
      const chunk = Buffer.alloc(64 * 1024, 1);
      let sent = 0;
      const pump = (): void => {
        while (sent < 8 * 1024 * 1024 && !res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    const limits = { maxCompressedBytes: 1024 * 1024, timeoutMs: 5_000 };
    expect(await errorCode(get(port, limits, '/huge'))).toBe('compressed-limit-exceeded');
    expect(await errorCode(get(port, limits, '/endless'))).toBe('compressed-limit-exceeded');
    expect(await errorCode(get(port, limits, '/short'))).toBe('http-failed');
  });

  it('ATK-NET-11: gzip bombs stop at the output limit, also when split over many members', async () => {
    const mb = Buffer.alloc(1024 * 1024);
    const single = gzipSync(Buffer.alloc(32 * 1024 * 1024));
    const members = Buffer.concat(Array.from({ length: 32 }, () => gzipSync(mb)));
    for (const bomb of [single, members]) {
      const before = process.memoryUsage().rss;
      expect(await errorCode(gunzipBounded(bomb, 2 * 1024 * 1024))).toBe(
        'decompressed-limit-exceeded',
      );
      expect(process.memoryUsage().rss - before).toBeLessThan(24 * 1024 * 1024);
    }
  });
});

describe('hostile archives', () => {
  it('ATK-NET-12: traversal, absolute, link, pax and long-name paths never leave the snapshot', async () => {
    const base = makeTempDir();
    const root = join(base, 'remote');
    const sentinel = join(base, 'sentinel.ts');
    writeFileSync(sentinel, 'original');
    const evil = 'pwned\n';
    const snap = await ingest(
      root,
      gzipSync(
        tar([
          { name: 'top/ok.ts', body: 'export const ok = 1;\n' },
          { name: 'top/../../../../sentinel.ts', body: evil },
          { name: 'top//etc/passwd', body: evil },
          { name: 'top/a/../../x.ts', body: evil },
          { name: 'top/./../x.ts', body: evil },
          { name: 'top/back\\..\\..\\x.ts', body: evil },
          { name: 'top/link', type: '2', link: '../../..' },
          { name: 'top/link/sentinel.ts', body: evil },
          { name: 'top/hard.ts', type: '1', link: sentinel },
          { name: 'top/fifo', type: '6' },
          { name: 'top/dev', type: '3' },
          { name: 'x', type: 'x', body: pax({ path: `top/../../../../../${sentinel}` }) },
          { name: 'top/pax.ts', body: evil },
          { name: 'x', type: 'x', body: pax({ path: sentinel }) },
          { name: 'top/pax2.ts', body: evil },
          { name: 'L', type: 'L', body: 'top/../../../sentinel.ts\0' },
          { name: 'top/long.ts', body: evil },
          { name: 'g', type: 'g', body: pax({ path: '../../g.ts' }) },
          { name: 'top/last.ts', body: 'export const last = 1;\n' },
        ]),
      ),
    );
    expect(readFileSync(sentinel, 'utf8')).toBe('original');
    expect(readdirSync(base).sort()).toEqual(['remote', 'sentinel.ts']);
    for (const path of walk(root)) {
      const stat = lstatSync(path);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isFile() || stat.isDirectory()).toBe(true);
      expect(stat.nlink === 1 || stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o077).toBe(0);
    }
    for (const file of snap.snapshot.manifest.files) {
      expect(file.path.split('/')).not.toContain('..');
      expect(file.path.startsWith('/')).toBe(false);
    }
  });

  it('ATK-NET-13: pax size, negative, base-256 and overlong sizes are refused or bounded', async () => {
    const root = join(makeTempDir(), 'remote');
    const withSize = (size: string) =>
      tar([
        { name: 'x', type: 'x', body: pax({ size }) },
        { name: 'top/a.ts', body: 'export const a = 1;\n' },
      ]);
    for (const size of ['999999999999', '9'.repeat(400), '4096']) {
      expect(await errorCode(ingest(root, withSize(size)))).toBe('malformed-archive');
    }
    const base256 = tarHeader({ name: 'top/a.ts' }, 0);
    base256.fill(0xff, 124, 136);
    base256.write('        ', 148, 'ascii');
    let sum = 0;
    for (const byte of base256) sum += byte;
    base256.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    expect(await errorCode(ingest(root, Buffer.concat([base256, Buffer.alloc(1024)])))).toBe(
      'malformed-archive',
    );
    expect(() => parseTarBounded(tar([{ name: 'a', size: 5_000_000 }]), 10)).toThrow(
      RemoteSnapshotError,
    );
  });

  it('ATK-NET-14: a file and a directory of one name, and folding names, never overwrite each other', async () => {
    const root = join(makeTempDir(), 'remote');
    expect(
      await errorCode(
        ingest(
          root,
          tar([
            { name: 'top/a', body: 'one\n' },
            { name: 'top/a/b.ts', body: 'two\n' },
          ]),
        ),
      ),
    ).toMatch(/^(malformed-archive|resolved)$/);
    const nfc = String.fromCharCode(0xe9);
    const nfd = `e${String.fromCharCode(0x301)}`;
    const snap = await ingest(
      root,
      tar([
        { name: 'top/README.ts', body: 'upper\n' },
        { name: 'top/readme.ts', body: 'lower\n' },
        { name: `top/${nfc}.ts`, body: 'nfc\n' },
        { name: `top/${nfd}.ts`, body: 'nfd\n' },
        { name: `top/stra${String.fromCharCode(0xdf)}e.ts`, body: 'sharp\n' },
        { name: 'top/strasse.ts', body: 'plain\n' },
        { name: `top/${String.fromCharCode(0x212a)}.ts`, body: 'kelvin\n' },
        { name: 'top/k.ts', body: 'k\n' },
        { name: 'top/Dir/x.ts', body: 'Dir x\n' },
        { name: 'top/dir/y.ts', body: 'dir y\n' },
        { name: 'top/ok.ts', body: 'ok\n' },
        { name: 'top/ok.ts', body: 'second ok\n' },
      ]),
    );
    const expected: Record<string, string> = {
      'Dir/x.ts': 'Dir x\n',
      'dir/y.ts': 'dir y\n',
      'strasse.ts': 'plain\n',
      'k.ts': 'k\n',
    };
    for (const file of snap.snapshot.manifest.files) {
      const read = snap.snapshot.read(file.path);
      expect([file.path, read === null]).toEqual([file.path, false]);
      const want = expected[file.path];
      if (want !== undefined) expect(read?.text).toBe(want);
    }
    expect(snap.snapshot.manifest.files.map((f) => f.path)).not.toContain('ok.ts');
  });

  it('ATK-NET-15: entry count bombs stop at the limit and leave nothing behind', async () => {
    const root = join(makeTempDir(), 'remote');
    const items = Array.from({ length: 2_000 }, (_, i) => ({ name: `top/f${i}.ts`, body: 'x\n' }));
    expect(
      await errorCode(
        ingestTarballToSnapshot({
          archiveBytes: gzipSync(tar(items)),
          snapshotsRoot: root,
          displayName: 'x',
          originUrl: 'https://github.com/a/b',
          limits: { maxEntries: 1_000 },
        }),
      ),
    ).toBe('too-many-entries');
    expect(existsSync(root) ? walk(root).filter((p) => p.endsWith('.ts')) : []).toEqual([]);
  });

  it('ATK-NET-16: header-only metadata entries count toward the entry limit', () => {
    // 20,000 pax, long-name and global headers with no file behind them.
    const block = tar([{ name: 'g', type: 'g' }]).subarray(0, 512);
    const buf = Buffer.concat([...Array.from({ length: 20_000 }, () => block), Buffer.alloc(1024)]);
    expect(() => parseTarBounded(buf, 100)).toThrow(RemoteSnapshotError);
  });

  it('ATK-NET-17: deep and overlong names fail with a safe error that names no local path', async () => {
    const base = makeTempDir();
    const root = join(base, 'remote');
    const deep = `top/${'d/'.repeat(900)}x.ts`;
    const wide = `top/${'w'.repeat(300)}.ts`;
    for (const path of [deep, wide]) {
      let message = '';
      try {
        const snap = await ingest(
          root,
          tar([
            { name: 'top/ok.ts', body: 'ok\n' },
            { name: 'x', type: 'x', body: pax({ path }) },
            { name: 'top/a.ts', body: 'a\n' },
          ]),
        );
        expect(snap.snapshot.read('ok.ts')?.text).toBe('ok\n');
      } catch (err) {
        message = (err as Error).message;
        expect(err).toBeInstanceOf(RemoteSnapshotError);
      }
      expect(message).not.toContain(base);
    }
  });

  it('ATK-NET-18: a very long dropped name does not stall ingestion or bloat the manifest', async () => {
    const root = join(makeTempDir(), 'remote');
    const items: TarItem[] = [{ name: 'top/ok.ts', body: 'ok\n' }];
    for (const filler of ['a', 'a.', '/Users/x', 'A1_', '-----BEGIN ']) {
      const path = `/${filler.repeat(Math.ceil(1_000_000 / filler.length))}`;
      items.push({ name: 'x', type: 'x', body: pax({ path }) }, { name: 'l', type: '2' });
    }
    const started = performance.now();
    const snap = await ingest(root, gzipSync(tar(items)));
    expect(performance.now() - started).toBeLessThan(5_000);
    for (const drop of snap.snapshot.manifest.dropped) {
      expect(drop.path.length).toBeLessThanOrEqual(200);
    }
  });
});

describe('snapshot storage and git mode', () => {
  it('ATK-NET-19: one origin cannot replace the snapshot of another, or of a local repository', async () => {
    const root = join(makeTempDir(), 'remote');
    const bytes = tar([{ name: 'top/a.ts', body: 'first\n' }]);
    const first = await ingest(root, bytes, 'https://github.com/good/repo');
    const second = await ingest(root, bytes, 'https://github.com/evil/repo');
    const third = await ingest(root, bytes, 'https://github.com/good/repo/');
    expect(new Set([first.repoId, second.repoId, third.repoId]).size).toBe(3);
    second.dispose();
    third.dispose();
    expect(first.snapshot.read('a.ts')?.text).toBe('first\n');
  });

  it('ATK-NET-20: repeated tours of a changing archive do not grow the disk without a cap', async () => {
    const root = join(makeTempDir(), 'remote');
    const rounds = 12;
    let repoId = '';
    for (let i = 0; i < rounds; i++) {
      const snap = await ingest(
        root,
        tar([{ name: 'top/a.ts', body: `export const v = ${i};\n` }]),
      );
      repoId = snap.repoId;
      // One of the last half hour stays: another program can be reading it.
      const anHourAgo = new Date(Date.now() - 3_600_000);
      utimesSync(snap.snapshot.dir, anHourAgo, anHourAgo);
    }
    expect(readdirSync(join(root, repoId)).length).toBeLessThanOrEqual(3);
  });

  function makeOrigin(files: Record<string, string | Buffer>): string {
    const dir = join(makeTempDir(), 'origin');
    mkdirSync(dir);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], {
        stdio: 'ignore',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
    git('init', '-q', '-b', 'main');
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
    return dir;
  }

  it('ATK-NET-21: git mode refuses option-like, range, refspec and traversal refs', async () => {
    const url = makeOrigin({ 'a.ts': 'export const a = 1;\n' });
    for (const ref of [
      '--upload-pack=touch x',
      '-c',
      'main..other',
      'main:refs/heads/x',
      '+main',
      'main main',
      'main\nx',
      '../../x',
      '$(id)',
      '',
    ]) {
      const code = await errorCode(
        fetchRemoteSnapshot({
          url,
          mode: 'git',
          ref,
          snapshotsRoot: join(makeTempDir(), 'remote'),
          allowLocalBareRepoForTests: true,
        }),
      );
      expect([ref, code]).toEqual([ref, 'invalid-ref']);
    }
  });

  it('ATK-NET-22: git mode applies the download limit to what it fetches', async () => {
    const url = makeOrigin({
      'a.ts': 'export const a = 1;\n',
      'blob.bin': randomBytes(8 * 1024 * 1024),
    });
    const code = await errorCode(
      fetchRemoteSnapshot({
        url,
        mode: 'git',
        ref: 'main',
        snapshotsRoot: join(makeTempDir(), 'remote'),
        allowLocalBareRepoForTests: true,
        limits: { maxCompressedBytes: 1024 * 1024, maxDecompressedBytes: 1024 * 1024 },
      }),
    );
    expect(code).not.toBe('resolved');
  });

  it('ATK-NET-23: git mode does not follow a redirect to a host that the URL check refuses', async () => {
    const inner: string[] = [];
    const internal = await listen((req, res) => {
      inner.push(req.url ?? '');
      res.writeHead(404);
      res.end();
    });
    const front = await listen((req, res) => {
      res.writeHead(302, { location: `http://localhost:${internal.port}/internal${req.url}` });
      res.end();
    });
    await errorCode(
      fetchRemoteSnapshot({
        url: `http://127.0.0.1:${front.port}/a/b`,
        mode: 'git',
        ref: 'main',
        snapshotsRoot: join(makeTempDir(), 'remote'),
        allowLoopbackForTests: true,
        limits: { timeoutMs: 8_000 },
      }),
    );
    expect(inner).toEqual([]);
  });

  it('ATK-NET-24: a failed or hostile git fetch leaves no scratch repository behind', async () => {
    const root = join(makeTempDir(), 'remote');
    const code = await errorCode(
      fetchRemoteSnapshot({
        url: makeOrigin({ 'a.ts': 'export const a = 1;\n' }),
        mode: 'git',
        ref: 'no-such-branch',
        snapshotsRoot: root,
        allowLocalBareRepoForTests: true,
      }),
    );
    expect(code).toBe('git-fetch-failed');
    expect(readdirSync(root)).toEqual([]);
  });
});
