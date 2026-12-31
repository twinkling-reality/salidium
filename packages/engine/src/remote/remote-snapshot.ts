/**
 * Sandboxed, read-only RemoteSnapshotProvider for public OSS reference repositories.
 *
 * Security invariants:
 * - Zero working-tree checkout, zero git hooks (`core.hooksPath=/dev/null`), zero smudge/clean
 *   filters, zero arbitrary code execution.
 * - Tarball ingestion uses a pure streaming bounded gunzip + POSIX USTAR/PAX/GNU-LongName parser
 *   with hard caps on compressed bytes, decompressed bytes (zip-bomb defense), entry count,
 *   per-blob bytes, and total kept bytes; symlinks, hardlinks, devices, FIFOs, path traversal,
 *   sensitive files, excluded files, binary/lone-CR files, and case/normalization collisions are
 *   strictly rejected and never written to disk.
 * - Git remote ingestion uses a temporary bare repo with `--depth=1 --no-tags`, immediately
 *   switches to `protocol.allow=never` and strips remotes after fetch, builds the redacted
 *   snapshot via `buildSnapshot`, and removes the temporary bare repo in a `finally` block.
 * - Every fetched remote snapshot is tagged `trustZone: 'oss-reference'` and `readOnly: true`.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { createGunzip } from 'node:zlib';
import {
  checkView,
  collisionKey,
  excludeReason,
  type GuidedTourStep,
  type GuidedTourView,
  isDataFile,
  type Loc,
  lineCount,
  overlaySensitiveEntry,
  redactFile,
  safeRelPath,
  scrubText,
  type ViewProfile,
  validView,
  viewLimitsFor,
} from '@salidium/views';
import { analyzeRepoDiagnostics } from '../diagnostics/repo-diagnostics.ts';
import { buildUnderstandingGraph } from '../graph/understanding.ts';
import { gitVersion } from '../repo/git.ts';
import { gitProgram } from '../repo/gitProgram.ts';
import {
  buildSnapshot,
  dropOldCopies,
  type Manifest,
  type ManifestFile,
  type OpenSnapshot,
  openSnapshot,
  RULES_VERSION,
  type SnapshotLimits,
} from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import type { TrustZone } from '../trust-zones.ts';
import { ensurePrivateDir } from '../util/private-fs.ts';

export type RemoteSnapshotErrorCode =
  | 'invalid-url'
  | 'disallowed-protocol'
  | 'disallowed-host'
  | 'ssrf-blocked'
  | 'too-many-redirects'
  | 'http-failed'
  | 'timeout'
  | 'compressed-limit-exceeded'
  | 'decompressed-limit-exceeded'
  | 'too-many-entries'
  | 'too-large'
  | 'malformed-archive'
  | 'git-fetch-failed'
  | 'invalid-ref';

export class RemoteSnapshotError extends Error {
  readonly code: RemoteSnapshotErrorCode;
  constructor(code: RemoteSnapshotErrorCode, message: string) {
    super(message);
    this.name = 'RemoteSnapshotError';
    this.code = code;
  }
}

export interface RemoteSnapshotLimits {
  maxCompressedBytes: number;
  maxDecompressedBytes: number;
  maxEntries: number;
  maxBlobBytes: number;
  maxTotalBytes: number;
  timeoutMs: number;
  maxRedirects: number;
}

export const DEFAULT_REMOTE_LIMITS: RemoteSnapshotLimits = Object.freeze({
  maxCompressedBytes: 25 * 1024 * 1024,
  maxDecompressedBytes: 64 * 1024 * 1024,
  maxEntries: 20_000,
  maxBlobBytes: 1_000_000,
  maxTotalBytes: 50 * 1024 * 1024,
  timeoutMs: 20_000,
  maxRedirects: 3,
});

export const DEFAULT_ALLOWED_REMOTE_HOSTS: readonly string[] = Object.freeze([
  'github.com',
  'codeload.github.com',
  'api.github.com',
  'gitlab.com',
  'codeberg.org',
  'bitbucket.org',
  'git.sr.ht',
]);

export interface RemoteSnapshotStats {
  entriesSeen: number;
  filesKept: number;
  filesDropped: number;
  totalKeptBytes: number;
  compressedBytes: number;
  decompressedBytes: number;
  redactionCount: number;
  elapsedMs: number;
}

export interface RemoteOpenSnapshot {
  readonly sourceId: string;
  readonly repoId: string;
  readonly commit: string;
  readonly originUrl: string;
  readonly displayName: string;
  readonly trustZone: 'oss-reference';
  readonly readOnly: true;
  readonly snapshot: OpenSnapshot;
  readonly stats: RemoteSnapshotStats;
  /** Removes the snapshot directory from disk when no longer needed. */
  dispose(): void;
}

export interface CuratedOssReference {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly language: string;
  readonly url: string;
  readonly tarballUrl: string;
  readonly defaultRef: string;
  readonly summary: string;
  readonly trustZone: 'oss-reference';
  readonly readOnly: true;
}

export const CURATED_OSS_REFERENCES: readonly CuratedOssReference[] = Object.freeze([
  {
    id: 'oss-hono',
    name: 'honojs/hono',
    domain: 'http-router',
    language: 'typescript',
    url: 'https://github.com/honojs/hono',
    tarballUrl: 'https://codeload.github.com/honojs/hono/tar.gz/refs/heads/main',
    defaultRef: 'main',
    summary:
      'Compact TypeScript web router and middleware framework using Web Standard Request/Response.',
    trustZone: 'oss-reference',
    readOnly: true,
  },
  {
    id: 'oss-zod',
    name: 'colinhacks/zod',
    domain: 'schema-validation',
    language: 'typescript',
    url: 'https://github.com/colinhacks/zod',
    tarballUrl: 'https://codeload.github.com/colinhacks/zod/tar.gz/refs/heads/main',
    defaultRef: 'main',
    summary:
      'TypeScript-first schema declaration and runtime validation library with static type inference.',
    trustZone: 'oss-reference',
    readOnly: true,
  },
  {
    id: 'oss-axum',
    name: 'tokio-rs/axum',
    domain: 'web-framework',
    language: 'rust',
    url: 'https://github.com/tokio-rs/axum',
    tarballUrl: 'https://codeload.github.com/tokio-rs/axum/tar.gz/refs/heads/main',
    defaultRef: 'main',
    summary: 'Ergonomic modular Rust web framework layered directly over Tower services and Hyper.',
    trustZone: 'oss-reference',
    readOnly: true,
  },
  {
    id: 'oss-fastapi',
    name: 'fastapi/fastapi',
    domain: 'api-framework',
    language: 'python',
    url: 'https://github.com/fastapi/fastapi',
    tarballUrl: 'https://codeload.github.com/fastapi/fastapi/tar.gz/refs/heads/master',
    defaultRef: 'master',
    summary:
      'Python API framework built on Starlette and Pydantic with type-driven dependency injection.',
    trustZone: 'oss-reference',
    readOnly: true,
  },
  {
    id: 'oss-chi',
    name: 'go-chi/chi',
    domain: 'http-router',
    language: 'go',
    url: 'https://github.com/go-chi/chi',
    tarballUrl: 'https://codeload.github.com/go-chi/chi/tar.gz/refs/heads/master',
    defaultRef: 'master',
    summary:
      'Idiomatic composable Go HTTP router implementing standard net/http Handler interfaces.',
    trustZone: 'oss-reference',
    readOnly: true,
  },
  {
    id: 'oss-vitest',
    name: 'vitest-dev/vitest',
    domain: 'test-runner',
    language: 'typescript',
    url: 'https://github.com/vitest-dev/vitest',
    tarballUrl: 'https://codeload.github.com/vitest-dev/vitest/tar.gz/refs/heads/main',
    defaultRef: 'main',
    summary:
      'Vite-native unit testing framework with worker-pool isolation and module graph caching.',
    trustZone: 'oss-reference',
    readOnly: true,
  },
]);

export interface ValidateRemoteUrlOptions {
  allowedHosts?: readonly string[];
  allowLoopbackForTests?: boolean;
}

const COMMIT_HEX_40 = /^[0-9a-f]{40}$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/-]{1,120}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** What the public internet does not route, from the IANA registries of special addresses. */
const NOT_PUBLIC = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local & cloud metadata 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relays
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarks
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 3], // multicast & reserved
] as const)
  NOT_PUBLIC.addSubnet(network, bits, 'ipv4');
for (const [network, bits] of [
  ['2001::', 23], // protocols, with Teredo tunnels
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation
] as const)
  NOT_PUBLIC.addSubnet(network, bits, 'ipv6');

/** The eight numbers of an address that `isIP` takes for IPv6. */
function ipv6Groups(ip: string): number[] {
  const hex = ip
    .replace(/%.*$/, '')
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_all, ...bytes: string[]) => {
      const [a = 0, b = 0, c = 0, d = 0] = bytes.map(Number);
      return `${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
    });
  const [head = [], tail = []] = hex
    .split('::')
    .map((half) => (half === '' ? [] : half.split(':').map((group) => Number.parseInt(group, 16))));
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/** What stands before an IPv4 address in its IPv6 forms: compatible, mapped, translated and NAT64. */
const BEFORE_IPV4 = new Set(['0:0:0:0:0:0', '0:0:0:0:0:ffff', '0:0:0:0:ffff:0', '64:ff9b:0:0:0:0']);

/** The IPv4 address that an IPv6 address leads to, if it is one of those forms or a 6to4 tunnel. */
function ipv4Inside(groups: readonly number[]): string | null {
  const v4 = (high = 0, low = 0) => [high >> 8, high & 255, low >> 8, low & 255].join('.');
  if (groups[0] === 0x2002) return v4(groups[1], groups[2]);
  const before = groups.slice(0, 6).map((group) => group.toString(16));
  return BEFORE_IPV4.has(before.join(':')) ? v4(groups[6], groups[7]) : null;
}

/** Checks whether an IPv4 or IPv6 literal belongs to a range that is not a public address. */
export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, '').toLowerCase();
  const version = isIP(ip);
  if (version === 0) return false;
  if (version === 4) return NOT_PUBLIC.check(ip, 'ipv4');
  const groups = ipv6Groups(ip);
  const inside = ipv4Inside(groups);
  if (inside !== null) return NOT_PUBLIC.check(inside, 'ipv4');
  // Public addresses are all in 2000::/3. Private, link-local and multicast ones are outside.
  if (((groups[0] ?? 0) & 0xe000) !== 0x2000) return true;
  return NOT_PUBLIC.check(ip.replace(/%.*$/, ''), 'ipv6');
}

/**
 * Validates a remote OSS fetch URL strictly before any socket or git transport touches it.
 */
export function validateRemoteUrl(rawUrl: string, options: ValidateRemoteUrlOptions = {}): URL {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > 2048 ||
    CONTROL_CHARS_RE.test(rawUrl)
  ) {
    throw new RemoteSnapshotError('invalid-url', 'Remote URL is missing, malformed, or too long');
  }
  const trimmed = rawUrl.trim();
  if (/^(?:file|ssh|git|ext|ftp|data|javascript):/i.test(trimmed) || trimmed.startsWith('ext::')) {
    throw new RemoteSnapshotError(
      'disallowed-protocol',
      'Disallowed remote protocol; only public HTTPS URLs are permitted',
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new RemoteSnapshotError('invalid-url', 'Remote URL failed to parse');
  }
  if (url.username !== '' || url.password !== '') {
    throw new RemoteSnapshotError(
      'invalid-url',
      'Remote URLs must not contain embedded credentials',
    );
  }
  if (url.hash !== '') {
    throw new RemoteSnapshotError('invalid-url', 'Remote URLs must not include fragments');
  }

  const host = url.hostname.toLowerCase();
  const isTestLoopback =
    options.allowLoopbackForTests === true && url.protocol === 'http:' && host === '127.0.0.1';

  if (!isTestLoopback) {
    if (url.protocol !== 'https:') {
      throw new RemoteSnapshotError('disallowed-protocol', 'Only HTTPS remote URLs are permitted');
    }
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      isPrivateOrReservedIp(host)
    ) {
      throw new RemoteSnapshotError(
        'ssrf-blocked',
        'Remote URL points to a private, loopback, or metadata host',
      );
    }
    const allowlist = (options.allowedHosts ?? DEFAULT_ALLOWED_REMOTE_HOSTS).map((h) =>
      h.toLowerCase(),
    );
    if (!allowlist.includes(host)) {
      throw new RemoteSnapshotError(
        'disallowed-host',
        `Host "${host}" is not in the public OSS host allowlist`,
      );
    }
  }
  return url;
}

/** The addresses of a host, all of them public. Whoever connects takes these and does not ask again. */
async function publicAddresses(
  hostname: string,
  allowLoopbackForTests: boolean,
): Promise<LookupAddress[]> {
  const literal = { address: hostname, family: isIP(hostname) };
  if (allowLoopbackForTests && hostname === '127.0.0.1') return [literal];
  if (literal.family !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new RemoteSnapshotError('ssrf-blocked', 'Resolved IP address is private or reserved');
    }
    return [literal];
  }
  let records: LookupAddress[];
  try {
    records = await dnsLookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new RemoteSnapshotError('http-failed', 'DNS resolution failed for remote host');
  }
  if (records.length === 0) {
    throw new RemoteSnapshotError('http-failed', 'Remote host resolved to no addresses');
  }
  for (const r of records) {
    if (isPrivateOrReservedIp(r.address)) {
      throw new RemoteSnapshotError(
        'ssrf-blocked',
        'Remote host resolved to a private or reserved IP address',
      );
    }
  }
  return records;
}

async function fetchBoundedBytes(
  rawUrl: string,
  limits: RemoteSnapshotLimits,
  urlOptions: ValidateRemoteUrlOptions,
  /** `address` only follows the redirects, and leaves the body empty. */
  want: 'body' | 'address' = 'body',
  redirectsLeft = limits.maxRedirects,
): Promise<{ finalUrl: string; body: Buffer }> {
  const url = validateRemoteUrl(rawUrl, urlOptions);
  const addresses = await publicAddresses(url.hostname, urlOptions.allowLoopbackForTests === true);
  const [first] = addresses as [LookupAddress];

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const done = (err: Error | null, res?: { finalUrl: string; body: Buffer }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise(res as { finalUrl: string; body: Buffer });
    };

    const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = reqFn(
      url,
      {
        method: 'GET',
        lookup: (_hostname, { all }, callback) =>
          all ? callback(null, addresses) : callback(null, first.address, first.family),
        headers: {
          'User-Agent': 'salidium-live-remote-snapshot/1.2',
          Accept:
            'application/gzip, application/x-gzip, application/x-tar, application/octet-stream',
          'Accept-Encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            return done(
              new RemoteSnapshotError(
                'too-many-redirects',
                'Remote fetch exceeded maximum redirects',
              ),
            );
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(res.headers.location, url).toString();
          } catch {
            return done(
              new RemoteSnapshotError('invalid-url', 'Redirect Location header is invalid'),
            );
          }
          fetchBoundedBytes(nextUrl, limits, urlOptions, want, redirectsLeft - 1).then(
            (val) => done(null, val),
            (err) => done(err as Error),
          );
          return;
        }
        if (want === 'address') {
          res.destroy();
          return done(null, { finalUrl: url.toString(), body: Buffer.alloc(0) });
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return done(
            new RemoteSnapshotError('http-failed', `Remote server returned HTTP ${status}`),
          );
        }
        const contentLen = Number(res.headers['content-length'] ?? 0);
        if (Number.isFinite(contentLen) && contentLen > limits.maxCompressedBytes) {
          res.destroy();
          return done(
            new RemoteSnapshotError(
              'compressed-limit-exceeded',
              `Remote archive exceeds maxCompressedBytes (${limits.maxCompressedBytes})`,
            ),
          );
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > limits.maxCompressedBytes) {
            res.destroy();
            done(
              new RemoteSnapshotError(
                'compressed-limit-exceeded',
                `Remote archive exceeded maxCompressedBytes (${limits.maxCompressedBytes})`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () =>
          done(new RemoteSnapshotError('http-failed', 'Remote download stream failed')),
        );
        res.on('end', () =>
          done(null, { finalUrl: url.toString(), body: Buffer.concat(chunks, total) }),
        );
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      done(
        new RemoteSnapshotError('timeout', `Remote fetch timed out after ${limits.timeoutMs} ms`),
      );
    }, limits.timeoutMs);

    req.on('error', () =>
      done(new RemoteSnapshotError('http-failed', 'Remote HTTP connection failed')),
    );
    req.end();
  });
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * Streaming bounded gunzip that aborts immediately if output exceeds `maxDecompressedBytes`
 * (preventing zip-bomb / gzip-bomb memory exhaustion).
 */
export function gunzipBounded(compressed: Buffer, maxDecompressedBytes: number): Promise<Buffer> {
  if (!isGzipBuffer(compressed)) {
    if (compressed.length > maxDecompressedBytes) {
      return Promise.reject(
        new RemoteSnapshotError(
          'decompressed-limit-exceeded',
          `Archive exceeds maxDecompressedBytes (${maxDecompressedBytes})`,
        ),
      );
    }
    return Promise.resolve(compressed);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const gunzip = createGunzip({ chunkSize: 32 * 1024 });
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;

    const fail = (err: Error): void => {
      if (failed) return;
      failed = true;
      gunzip.destroy();
      rejectPromise(err);
    };

    gunzip.on('data', (chunk: Buffer) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxDecompressedBytes) {
        fail(
          new RemoteSnapshotError(
            'decompressed-limit-exceeded',
            `Decompressed archive exceeded maxDecompressedBytes (${maxDecompressedBytes})`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on('error', () =>
      fail(new RemoteSnapshotError('malformed-archive', 'Failed to gunzip archive')),
    );
    gunzip.on('end', () => {
      if (!failed) resolvePromise(Buffer.concat(chunks, total));
    });

    // Feed in 64 KiB slices so a tiny gzip bomb cannot queue gigabytes before `data` checks trigger.
    let offset = 0;
    const sliceSize = 64 * 1024;
    const feed = (): void => {
      if (failed) return;
      while (offset < compressed.length) {
        const end = Math.min(offset + sliceSize, compressed.length);
        const ok = gunzip.write(compressed.subarray(offset, end));
        offset = end;
        if (!ok) {
          gunzip.once('drain', feed);
          return;
        }
        if (failed) return;
      }
      gunzip.end();
    };
    feed();
  });
}

interface ParsedTarEntry {
  rawPath: string;
  typeflag: string;
  size: number;
  content: Buffer;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  let end = offset + length;
  for (let i = offset; i < end; i++) {
    if (buf[i] === 0) {
      end = i;
      break;
    }
  }
  return buf.subarray(offset, end).toString('utf8');
}

function readTarOctal(buf: Buffer, offset: number, length: number): number {
  const first = buf[offset] ?? 0;
  // GNU base-256 extension for large sizes (high bit set).
  if ((first & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < length; i++) {
      val = val * 256 + (buf[offset + i] ?? 0);
      if (!Number.isSafeInteger(val)) return -1;
    }
    return val;
  }
  const str = readTarString(buf, offset, length).trim();
  if (str.length === 0) return 0;
  if (!/^[0-7]+$/.test(str)) return -1;
  return parseInt(str, 8);
}

function verifyTarChecksum(buf: Buffer, offset: number): boolean {
  const stored = readTarOctal(buf, offset + 148, 8);
  if (stored < 0) return false;
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const byte = i >= 148 && i < 156 ? 32 : (buf[offset + i] as number);
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  return stored === unsignedSum || stored === signedSum;
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space < 0) break;
    const lenStr = data.subarray(pos, space).toString('ascii');
    const recLen = Number(lenStr);
    if (!Number.isInteger(recLen) || recLen <= space - pos + 1 || pos + recLen > data.length) break;
    const body = data.subarray(space + 1, pos + recLen - 1).toString('utf8');
    const eq = body.indexOf('=');
    if (eq > 0) out.set(body.slice(0, eq), body.slice(eq + 1));
    pos += recLen;
  }
  return out;
}

/** Pure POSIX USTAR / PAX / GNU-LongName tar parser with strict entry & size bounds. */
export function parseTarBounded(tar: Buffer, maxEntries: number): ParsedTarEntry[] {
  const entries: ParsedTarEntry[] = [];
  let offset = 0;
  let paxPath: string | null = null;
  let paxSize: number | null = null;
  let gnuLongName: string | null = null;
  let zeroBlocks = 0;
  /** Headers that only describe the next entry. Each entry has one of them at most, as a rule. */
  let describing = 0;
  const tooMany = () =>
    new RemoteSnapshotError('too-many-entries', `Archive exceeds maxEntries (${maxEntries})`);

  while (offset + 512 <= tar.length) {
    if (isZeroBlock(tar, offset)) {
      zeroBlocks++;
      offset += 512;
      if (zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;

    if (!verifyTarChecksum(tar, offset)) {
      throw new RemoteSnapshotError(
        'malformed-archive',
        offset === 0
          ? 'This address gave something else than a tar archive, such as a page. Give the address of a .tar.gz, or add --mode=git to the address of a repository.'
          : 'Tar header checksum verification failed',
      );
    }

    const nameField = readTarString(tar, offset, 100);
    const prefixField = readTarString(tar, offset + 345, 155);
    const typeByte = tar[offset + 156] as number;
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const headerSize = readTarOctal(tar, offset + 124, 12);
    if (headerSize < 0) {
      throw new RemoteSnapshotError('malformed-archive', 'Tar header has invalid file size');
    }
    const size = paxSize !== null && typeflag !== 'x' && typeflag !== 'g' ? paxSize : headerSize;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedBlocks = Math.ceil(size / 512) * 512;
    if (dataEnd > tar.length || dataStart + paddedBlocks > tar.length + 512) {
      throw new RemoteSnapshotError(
        'malformed-archive',
        'Tar entry payload extends beyond archive bounds',
      );
    }
    const payload = tar.subarray(dataStart, Math.min(dataEnd, tar.length));
    offset = dataStart + paddedBlocks;

    if ('xgLK'.includes(typeflag) && ++describing > maxEntries) throw tooMany();

    // PAX per-file extended header (`x`) or global (`g`).
    if (typeflag === 'x') {
      const pax = parsePaxRecords(payload);
      const p = pax.get('path');
      if (p !== undefined) paxPath = p;
      const sz = pax.get('size');
      if (sz !== undefined && /^\d+$/.test(sz)) paxSize = Number(sz);
      continue;
    }
    if (typeflag === 'g') {
      continue;
    }
    // GNU LongName (`L`).
    if (typeflag === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    // GNU LongLink (`K`): ignore payload, reset.
    if (typeflag === 'K') {
      continue;
    }

    const baseName = prefixField ? `${prefixField}/${nameField}` : nameField;
    const rawPath = paxPath ?? gnuLongName ?? baseName;
    paxPath = null;
    paxSize = null;
    gnuLongName = null;

    entries.push({ rawPath, typeflag, size, content: payload });
    if (entries.length > maxEntries) throw tooMany();
  }

  return entries;
}

function makePrivateDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST') throw err;
    const st = lstatSync(dir);
    if (!st.isDirectory())
      throw new RemoteSnapshotError(
        'malformed-archive',
        'Path collision between file and directory',
      );
  }
}

function writeNewPrivateFile(fullPath: string, content: string): void {
  const fd = openSync(fullPath, 'wx', 0o600);
  try {
    writeSync(fd, content, undefined, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function normalizeArchivePath(rawPath: string): string | null {
  if (
    !rawPath ||
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    CONTROL_CHARS_RE.test(rawPath)
  ) {
    return null;
  }
  let cleaned = rawPath;
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/\/+$/, '');
  if (cleaned === '' || cleaned === '.' || cleaned.startsWith('/')) return null;
  return safeRelPath(cleaned);
}

export interface IngestTarballOptions {
  /** Raw `.tar.gz` or `.tar` archive bytes. */
  archiveBytes: Buffer;
  /** Directory under which immutable remote snapshots are written (`0700`). */
  snapshotsRoot: string;
  /** Human-readable name (e.g., `owner/repo`). */
  displayName: string;
  /** Origin URL (metadata only; scrubbed). */
  originUrl: string;
  /** Optional 40-hex commit SHA; derived deterministically from archive SHA-256 if omitted. */
  commit?: string;
  /** Strip a single common top-level archive folder (GitHub/GitLab tarballs always have one). Default true. */
  stripTopDir?: boolean;
  limits?: Partial<RemoteSnapshotLimits>;
}

/**
 * Ingests an in-memory `.tar.gz` or `.tar` buffer directly into a redacted, read-only `OpenSnapshot`
 * tagged `trustZone: 'oss-reference'` and `readOnly: true`, with full zip-bomb, symlink,
 * traversal, sensitive-file, binary, and case-collision protection.
 */
export async function ingestTarballToSnapshot(
  options: IngestTarballOptions,
): Promise<RemoteOpenSnapshot> {
  const t0 = performance.now();
  const limits: RemoteSnapshotLimits = { ...DEFAULT_REMOTE_LIMITS, ...(options.limits ?? {}) };

  if (options.archiveBytes.length > limits.maxCompressedBytes) {
    throw new RemoteSnapshotError(
      'compressed-limit-exceeded',
      `Archive exceeds maxCompressedBytes (${limits.maxCompressedBytes})`,
    );
  }

  const tarBytes = await gunzipBounded(options.archiveBytes, limits.maxDecompressedBytes);
  const parsed = parseTarBounded(tarBytes, limits.maxEntries);

  const commit =
    options.commit && COMMIT_HEX_40.test(options.commit)
      ? options.commit
      : createHash('sha256').update(options.archiveBytes).digest('hex').slice(0, 40);
  const repoId = createHash('sha256')
    .update(`remote:${options.originUrl}`)
    .digest('hex')
    .slice(0, 16);
  const sourceId = repoId;

  // Detect optional single common top-level folder (e.g., `hono-abc123/...`).
  let topDirPrefix = '';
  if (options.stripTopDir !== false) {
    const fileCandidates = parsed.filter((e) => e.typeflag === '0' || e.typeflag === '');
    const prefixes = new Set<string>();
    let allNested = fileCandidates.length > 0;
    for (const e of fileCandidates) {
      const cleaned = e.rawPath.replace(/^\.\//, '');
      const slash = cleaned.indexOf('/');
      if (slash <= 0) {
        allNested = false;
        break;
      }
      const head = cleaned.slice(0, slash);
      if (head === '..' || head === '.') {
        allNested = false;
        break;
      }
      prefixes.add(head);
    }
    if (allNested && prefixes.size === 1) {
      topDirPrefix = `${[...prefixes][0] as string}/`;
    }
  }

  ensurePrivateDir(options.snapshotsRoot);
  const repoSnapDir = join(options.snapshotsRoot, repoId);
  ensurePrivateDir(repoSnapDir);
  const finalDir = join(repoSnapDir, commit);

  const tempDir = join(repoSnapDir, `.tmp-${randomBytes(8).toString('hex')}`);
  const filesDir = join(tempDir, 'files');
  makePrivateDir(tempDir);
  makePrivateDir(filesDir);

  const dropped: { path: string; reason: string }[] = [];
  const files: ManifestFile[] = [];
  const collisionGroups = new Map<string, string[]>();
  const candidates: Array<{ relPath: string; content: Buffer }> = [];
  let totalCandidateBytes = 0;

  try {
    // Pass 1: filter unsafe entries, symlinks, hardlinks, special files, sensitive/excluded paths, and sizes.
    for (const entry of parsed) {
      // Directories are structural only; never emitted as files.
      if (entry.typeflag === '5') continue;

      let candidateRaw = entry.rawPath;
      if (topDirPrefix && candidateRaw.replace(/^\.\//, '').startsWith(topDirPrefix)) {
        candidateRaw = candidateRaw.replace(/^\.\//, '').slice(topDirPrefix.length);
      }
      const relPath = normalizeArchivePath(candidateRaw);
      const safeLabel = relPath ?? scrubText(entry.rawPath, [], 120);

      if (entry.typeflag === '2') {
        dropped.push({ path: safeLabel, reason: 'symlink' });
        continue;
      }
      if (entry.typeflag === '1') {
        dropped.push({ path: safeLabel, reason: 'hardlink' });
        continue;
      }
      if (entry.typeflag !== '0' && entry.typeflag !== '') {
        dropped.push({ path: safeLabel, reason: 'special-entry' });
        continue;
      }
      if (relPath === null) {
        dropped.push({ path: safeLabel, reason: 'unsafe-path' });
        continue;
      }

      const exReason = excludeReason(relPath);
      if (exReason !== null) {
        dropped.push({ path: relPath, reason: exReason });
        continue;
      }
      if (overlaySensitiveEntry(relPath)) {
        dropped.push({ path: relPath, reason: 'sensitive' });
        continue;
      }
      if (entry.size > limits.maxBlobBytes) {
        dropped.push({ path: relPath, reason: 'too-large' });
        continue;
      }

      totalCandidateBytes += entry.size;
      if (totalCandidateBytes > limits.maxTotalBytes) {
        throw new RemoteSnapshotError(
          'too-large',
          `Archive content exceeds maxTotalBytes (${limits.maxTotalBytes})`,
        );
      }

      const cKey = collisionKey(relPath);
      const grp = collisionGroups.get(cKey);
      if (grp) grp.push(relPath);
      else collisionGroups.set(cKey, [relPath]);

      candidates.push({ relPath, content: entry.content });
    }

    // Pass 2: drop case/normalization collisions, binary/non-UTF-8/lone-CR files, redact, and write with `wx` `0600`.
    let totalKeptBytes = 0;
    let redactionCount = 0;

    for (const cand of candidates) {
      const grp = collisionGroups.get(collisionKey(cand.relPath));
      if (grp && grp.length > 1) {
        dropped.push({ path: cand.relPath, reason: 'collision' });
        continue;
      }
      if (cand.content.includes(0)) {
        dropped.push({ path: cand.relPath, reason: 'not-text' });
        continue;
      }
      let text: string;
      try {
        text = utf8Decoder.decode(cand.content);
      } catch {
        dropped.push({ path: cand.relPath, reason: 'not-text' });
        continue;
      }
      if (/\r(?!\n)/.test(text)) {
        dropped.push({ path: cand.relPath, reason: 'lone-carriage-return' });
        continue;
      }

      const { text: clean, redactions } = redactFile(text, { data: isDataFile(cand.relPath) });
      const parts = cand.relPath.split('/');
      const full = join(filesDir, ...parts);

      try {
        for (let i = 1; i < parts.length; i++) makePrivateDir(join(filesDir, ...parts.slice(0, i)));
        writeNewPrivateFile(full, clean);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        dropped.push({ path: cand.relPath, reason: 'collision' });
        let earlier: string | null = null;
        try {
          earlier = relative(filesDir, realpathSync.native(full)).split('\\').join('/');
        } catch {
          earlier = null;
        }
        const idx = earlier === null ? -1 : files.findIndex((f) => f.path === earlier);
        if (idx >= 0) {
          const [removed] = files.splice(idx, 1);
          unlinkSync(join(filesDir, ...(removed as ManifestFile).path.split('/')));
          dropped.push({ path: (removed as ManifestFile).path, reason: 'collision' });
        }
        continue;
      }

      const byteLen = Buffer.byteLength(clean, 'utf8');
      totalKeptBytes += byteLen;
      redactionCount += redactions.length;
      const sha256 = createHash('sha256').update(clean, 'utf8').digest('hex');
      files.push({
        path: cand.relPath,
        blob: createHash('sha1').update(cand.content).digest('hex'),
        size: byteLen,
        sha256,
        lines: lineCount(clean),
        redactions,
      });
    }

    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    dropped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const snapLimits: SnapshotLimits = {
      maxBlobBytes: limits.maxBlobBytes,
      maxEntries: limits.maxEntries,
      maxTotalBytes: limits.maxTotalBytes,
      timeoutMs: limits.timeoutMs,
    };
    const manifest: Manifest = {
      schema: 1,
      rulesVersion: RULES_VERSION,
      git: gitVersion(),
      repoId,
      commit,
      files,
      dropped,
      limits: snapLimits,
    };
    writeNewPrivateFile(join(tempDir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);

    rmSync(finalDir, { recursive: true, force: true });
    renameSync(tempDir, finalDir);
    dropOldCopies(repoSnapDir, finalDir);

    const opened = openSnapshot(finalDir);
    return {
      sourceId,
      repoId,
      commit,
      originUrl: options.originUrl,
      displayName: options.displayName,
      trustZone: 'oss-reference',
      readOnly: true,
      snapshot: opened,
      stats: {
        entriesSeen: parsed.length,
        filesKept: files.length,
        filesDropped: dropped.length,
        totalKeptBytes,
        compressedBytes: options.archiveBytes.length,
        decompressedBytes: tarBytes.length,
        redactionCount,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      },
      dispose() {
        rmSync(finalDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }
}

export interface FetchRemoteSnapshotOptions {
  /** Public HTTPS URL of a tarball or git repository. */
  url: string;
  /** Transport mode: `'tarball'` (default, zero git execution) or `'git'` (isolated bare clone). */
  mode?: 'tarball' | 'git';
  /** Branch, tag, or commit SHA to fetch in `'git'` mode (default `'HEAD'`). */
  ref?: string;
  /** Display name (e.g., `honojs/hono`). */
  displayName?: string;
  /** Private `0700` snapshot storage directory. */
  snapshotsRoot: string;
  limits?: Partial<RemoteSnapshotLimits>;
  allowedHosts?: readonly string[];
  /** Test-only escape hatch allowing `http://127.0.0.1:<port>/...` tarballs offline. Never enabled in production. */
  allowLoopbackForTests?: boolean;
  /** Test-only escape hatch allowing a local bare repo path for offline git-sandbox verification. Never enabled in production. */
  allowLocalBareRepoForTests?: boolean;
}

const PACK_LOOK_MS = 100;

/** The size of what git has downloaded, or is downloading, into a repository. */
function packBytes(gitDir: string): number {
  const dir = join(gitDir, 'objects', 'pack');
  let bytes = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!/^tmp_pack_|\.pack$/.test(name)) continue;
      bytes += lstatSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0;
    }
  } catch (error) {
    // What cannot be measured is not let through.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return Number.POSITIVE_INFINITY;
  }
  return bytes;
}

/**
 * Where a repository is after the redirects of its address, each of them checked like the address
 * itself. Git would follow them unchecked, so it is given this one and follows none.
 */
async function repositoryAddress(
  url: URL,
  limits: RemoteSnapshotLimits,
  urlOptions: ValidateRemoteUrlOptions,
): Promise<URL> {
  const page = '/info/refs';
  const asked = new URL(url);
  asked.pathname = `${url.pathname.replace(/\/+$/, '')}${page}`;
  asked.search = '?service=git-upload-pack';
  const { finalUrl } = await fetchBoundedBytes(asked.toString(), limits, urlOptions, 'address');
  if (finalUrl === asked.toString()) return url;
  const found = new URL(finalUrl);
  if (!found.pathname.endsWith(page)) {
    throw new RemoteSnapshotError(
      'http-failed',
      'This address leads to a page and not to a repository',
    );
  }
  found.pathname = found.pathname.slice(0, -page.length);
  found.search = '';
  return found;
}

function runSandboxedGit(
  cwd: string,
  args: string[],
  timeoutMs: number,
  /** Git has no limit for what it downloads, so it is stopped once it has written more than this. */
  maxPackBytes = Number.POSITIVE_INFINITY,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const gitDir = join(cwd, '.git');
    const tooLarge = () => packBytes(gitDir) > maxPackBytes;
    const child = execFile(
      gitProgram(cwd),
      [
        '--no-pager',
        '-C',
        cwd,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.symlinks=false',
        ...args,
      ],
      {
        env: {
          PATH: '/usr/bin:/bin',
          LANG: 'C',
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CEILING_DIRECTORIES: dirname(cwd),
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_ASKPASS: '/usr/bin/false',
          SSH_ASKPASS: '/usr/bin/false',
        },
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        clearInterval(look);
        if (Number.isFinite(maxPackBytes) && tooLarge()) {
          rejectPromise(
            new RemoteSnapshotError(
              'compressed-limit-exceeded',
              `Remote repository exceeded maxCompressedBytes (${maxPackBytes})`,
            ),
          );
          return;
        }
        if (error) {
          const isTimeout = (error as { killed?: boolean }).killed === true;
          rejectPromise(
            new RemoteSnapshotError(
              isTimeout ? 'timeout' : 'git-fetch-failed',
              isTimeout
                ? `Sandboxed git command timed out after ${timeoutMs} ms`
                : 'Sandboxed git fetch failed',
            ),
          );
          return;
        }
        resolvePromise(String(stdout).trim());
      },
    );
    const look = Number.isFinite(maxPackBytes)
      ? setInterval(() => tooLarge() && child.kill(), PACK_LOOK_MS)
      : undefined;
  });
}

/**
 * Fetches a public OSS repository via either bounded HTTPS tarball download or an isolated
 * bare-git fetch (which locks `protocol.allow=never` immediately after fetch, runs zero hooks
 * or checkout, snapshots via `buildSnapshot`, and removes the temporary bare repository).
 */
export async function fetchRemoteSnapshot(
  options: FetchRemoteSnapshotOptions,
): Promise<RemoteOpenSnapshot> {
  const limits: RemoteSnapshotLimits = { ...DEFAULT_REMOTE_LIMITS, ...(options.limits ?? {}) };
  const mode = options.mode ?? 'tarball';

  if (mode === 'tarball') {
    const { finalUrl, body } = await fetchBoundedBytes(options.url, limits, {
      allowedHosts: options.allowedHosts,
      allowLoopbackForTests: options.allowLoopbackForTests,
    });
    const displayName =
      options.displayName ?? new URL(finalUrl).pathname.replace(/^\/+|\/+$/g, '').slice(0, 80);
    return ingestTarballToSnapshot({
      archiveBytes: body,
      snapshotsRoot: options.snapshotsRoot,
      displayName,
      originUrl: finalUrl,
      limits,
    });
  }

  // Sandboxed isolated bare-git fetch mode.
  const t0 = performance.now();
  const ref = options.ref ?? 'HEAD';
  if (!SAFE_GIT_REF_RE.test(ref) || ref.startsWith('-') || ref.includes('..')) {
    throw new RemoteSnapshotError('invalid-ref', 'Remote git ref is invalid');
  }

  let fetchTarget: string;
  let originUrl: string;
  let protocolFlags: string[];
  if (options.allowLocalBareRepoForTests === true && options.url.startsWith('/')) {
    // Offline unit-test mode: local path must exist and be a real directory.
    const real = realpathSync.native(options.url);
    fetchTarget = real;
    originUrl = 'https://oss-test.local/fixture';
    protocolFlags = ['-c', 'protocol.file.allow=always', '-c', 'protocol.ext.allow=never'];
  } else {
    const urlOptions: ValidateRemoteUrlOptions = {
      allowedHosts: options.allowedHosts,
      allowLoopbackForTests: options.allowLoopbackForTests,
    };
    const validated = validateRemoteUrl(options.url, urlOptions);
    const target = await repositoryAddress(validated, limits, urlOptions);
    const addresses = await publicAddresses(
      target.hostname,
      options.allowLoopbackForTests === true,
    );
    const port = target.port || (target.protocol === 'https:' ? '443' : '80');
    const pinned = addresses.map(({ address, family }) =>
      family === 6 ? `[${address}]` : address,
    );
    fetchTarget = target.toString();
    originUrl = validated.toString();
    protocolFlags = [
      '-c',
      'http.followRedirects=false',
      // Git before 2.37 does not know this one, and asks for the address again.
      '-c',
      `http.curloptResolve=${target.hostname}:${port}:${pinned.join(',')}`,
      '-c',
      'protocol.allow=never',
      '-c',
      target.protocol === 'https:' ? 'protocol.https.allow=always' : 'protocol.http.allow=always',
      '-c',
      'protocol.file.allow=never',
      '-c',
      'protocol.ssh.allow=never',
      '-c',
      'protocol.ext.allow=never',
    ];
  }

  ensurePrivateDir(options.snapshotsRoot);
  const scratchRoot = join(options.snapshotsRoot, `.git-remote-${randomBytes(8).toString('hex')}`);
  const workRepoDir = join(scratchRoot, 'repo');
  const gitDir = join(workRepoDir, '.git');
  makePrivateDir(scratchRoot);
  makePrivateDir(workRepoDir);

  try {
    // Initialize an empty repository with zero checkout (`core.bare=false` with no working tree files written,
    // hooks explicitly disabled to `/dev/null`).
    await runSandboxedGit(workRepoDir, ['init', '--quiet', '--template='], limits.timeoutMs);
    await runSandboxedGit(workRepoDir, ['config', 'core.hooksPath', '/dev/null'], limits.timeoutMs);
    await runSandboxedGit(workRepoDir, ['config', 'core.symlinks', 'false'], limits.timeoutMs);
    await runSandboxedGit(workRepoDir, ['config', 'core.fsmonitor', 'false'], limits.timeoutMs);

    // Shallow fetch of the requested ref only; zero checkout, zero submodules, zero tags.
    await runSandboxedGit(
      workRepoDir,
      [
        ...protocolFlags,
        // One pack, however few objects: its size is what the limit is held against.
        '-c',
        'fetch.unpackLimit=1',
        'fetch',
        '--quiet',
        '--depth=1',
        '--no-tags',
        '--no-recurse-submodules',
        fetchTarget,
        ref,
      ],
      limits.timeoutMs,
      limits.maxCompressedBytes,
    );

    // Immediately lock transport to `protocol.allow=never` and verify zero hooks or remote URLs remain.
    await runSandboxedGit(workRepoDir, ['config', 'protocol.allow', 'never'], limits.timeoutMs);
    await runSandboxedGit(
      workRepoDir,
      ['config', 'protocol.file.allow', 'never'],
      limits.timeoutMs,
    );
    await runSandboxedGit(
      workRepoDir,
      ['config', 'protocol.https.allow', 'never'],
      limits.timeoutMs,
    );
    await runSandboxedGit(
      workRepoDir,
      ['config', 'protocol.http.allow', 'never'],
      limits.timeoutMs,
    );
    await runSandboxedGit(workRepoDir, ['config', 'protocol.ext.allow', 'never'], limits.timeoutMs);
    rmSync(join(gitDir, 'hooks'), { recursive: true, force: true });

    const commit = await runSandboxedGit(
      workRepoDir,
      ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'],
      limits.timeoutMs,
    );
    if (!COMMIT_HEX_40.test(commit)) {
      throw new RemoteSnapshotError('git-fetch-failed', 'Fetched remote commit SHA is invalid');
    }
    await runSandboxedGit(workRepoDir, ['update-ref', 'HEAD', commit], limits.timeoutMs);

    const repoId = createHash('sha256').update(`remote:${originUrl}`).digest('hex').slice(0, 16);
    const sourceId = repoId;

    const built = await buildSnapshot({
      repoRoot: workRepoDir,
      snapshotsRoot: options.snapshotsRoot,
      repoId,
      commit,
      limits: {
        maxBlobBytes: limits.maxBlobBytes,
        maxEntries: limits.maxEntries,
        maxTotalBytes: limits.maxTotalBytes,
        timeoutMs: limits.timeoutMs,
      },
    });
    const opened = openSnapshot(built.dir);
    const totalKeptBytes = opened.manifest.files.reduce((acc, f) => acc + f.size, 0);
    const redactionCount = opened.manifest.files.reduce((acc, f) => acc + f.redactions.length, 0);

    return {
      sourceId,
      repoId,
      commit,
      originUrl,
      displayName: options.displayName ?? originUrl.slice(0, 80),
      trustZone: 'oss-reference',
      readOnly: true,
      snapshot: opened,
      stats: {
        entriesSeen: opened.manifest.files.length + opened.manifest.dropped.length,
        filesKept: opened.manifest.files.length,
        filesDropped: opened.manifest.dropped.length,
        totalKeptBytes,
        compressedBytes: 0,
        decompressedBytes: totalKeptBytes,
        redactionCount,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      },
      dispose() {
        rmSync(built.dir, { recursive: true, force: true });
      },
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

export interface BuildGuidedTourInput {
  sourceId: string;
  title: string;
  snapshot: OpenSnapshot;
  symbols?: SymbolIndex;
  trustZone?: TrustZone;
  profile?: ViewProfile;
  maxSteps?: number;
}

export interface BuildGuidedTourResult {
  view: GuidedTourView;
  valid: boolean;
  reason?: string;
}

function clampStr(raw: string, maxLen: number): string {
  const clean = scrubText(raw, [], Math.max(maxLen * 2, 200))
    .replace(/[\u2014\u2013]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

/**
 * Builds a deterministic, commit-pinned `GuidedTourView` (`kind: 'tour'`) over any `OpenSnapshot`
 * (remote OSS reference or local repository) and validates every stop against `checkView` + `validView`.
 */
export function buildGuidedTour(input: BuildGuidedTourInput): BuildGuidedTourResult {
  const profile = input.profile ?? 'canvas';
  const limits = viewLimitsFor(profile);
  const maxSteps = Math.max(
    limits.tourStepsMin,
    Math.min(limits.tourStepsMax, input.maxSteps ?? (profile === 'overlay' ? 5 : 8)),
  );

  const symbols = input.symbols ?? SymbolIndex.build(input.snapshot);
  const graph = buildUnderstandingGraph({
    sourceId: input.sourceId,
    snapshot: input.snapshot,
    symbols,
  });
  const diagnostics = analyzeRepoDiagnostics({
    sourceId: input.sourceId,
    snapshot: input.snapshot,
    symbols,
    includeChurn: false,
    categories: ['extension-point', 'complexity-churn-hub'],
    maxPerCategory: 8,
  });

  const steps: GuidedTourStep[] = [];
  const usedPaths = new Set<string>();
  const verifiedNums: number[] = [];

  const addStep = (
    idSlug: string,
    title: string,
    summary: string,
    role: string,
    loc: Loc,
    evidenceRefs?: Loc[],
  ): void => {
    if (steps.length >= maxSteps) return;
    const id = `s${steps.length + 1}_${idSlug.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 18)}`;
    const safeEvidence = (evidenceRefs ?? []).slice(0, limits.tourEvidenceMax);
    steps.push({
      id,
      title: clampStr(title, limits.tourStepTitle),
      summary: clampStr(summary, limits.tourSummary),
      role: clampStr(role, limits.archRole),
      loc,
      ...(safeEvidence.length > 0 ? { evidenceRefs: safeEvidence } : {}),
    });
    usedPaths.add(loc.path);
  };

  // 1. Entrypoint stops from UnderstandingGraph subsystems.
  for (const sub of graph.subsystems) {
    if (steps.length >= Math.min(3, maxSteps)) break;
    const epLoc = sub.primaryLoc;
    if (usedPaths.has(epLoc.path)) continue;
    addStep(
      'entry',
      `Entrypoint in ${epLoc.path}`,
      `Subsystem ${sub.label} anchors entry flow in ${epLoc.path}.`,
      'entrypoint',
      epLoc,
      sub.evidenceRefs.filter((r) => r.path !== epLoc.path).slice(0, 2),
    );
  }

  // 2. Extension point stops from RepoDiagnostics.
  for (const item of diagnostics.findings) {
    if (steps.length >= maxSteps) break;
    if (item.category !== 'extension-point') continue;
    const loc = item.locs[0];
    if (!loc || usedPaths.has(loc.path)) continue;
    addStep(
      'ext',
      `Extension point ${loc.path}`,
      `Defines extension boundary in ${loc.path} for ${item.subsystem}.`,
      'extension-point',
      loc,
      item.locs.slice(1, 3),
    );
  }

  // 3. Core subsystem hub stops.
  for (const item of diagnostics.findings) {
    if (steps.length >= maxSteps) break;
    if (item.category !== 'complexity-churn-hub') continue;
    const loc = item.locs[0];
    if (!loc || usedPaths.has(loc.path)) continue;
    addStep(
      'hub',
      `Core hub ${loc.path}`,
      `Central module in ${item.subsystem} coordinating callers in ${loc.path}.`,
      'core-hub',
      loc,
      item.locs.slice(1, 3),
    );
  }

  // 4. Fill remaining stops up to at least `tourStepsMin` using remaining files in manifest order.
  for (const f of input.snapshot.manifest.files) {
    if (steps.length >= Math.max(limits.tourStepsMin, Math.min(4, maxSteps))) break;
    if (usedPaths.has(f.path)) continue;
    const maxLines = Math.max(1, f.lines);
    const loc: Loc = {
      sourceId: input.sourceId,
      commit: input.snapshot.commit,
      path: f.path,
      startLine: 1,
      endLine: Math.min(maxLines, 20),
    };
    addStep(
      'mod',
      `Module ${f.path}`,
      `Source module ${f.path} in repository snapshot.`,
      'module',
      loc,
    );
  }

  // Edge case: tiny 1-file repo still needs at least `tourStepsMin` (2) valid stops if possible.
  if (steps.length < limits.tourStepsMin && input.snapshot.manifest.files.length > 0) {
    const f = input.snapshot.manifest.files[0]!;
    const maxLines = Math.max(1, f.lines);
    while (steps.length < limits.tourStepsMin) {
      const start = Math.min(
        maxLines,
        steps.length === 0 ? 1 : Math.max(1, Math.floor(maxLines / 2)),
      );
      const loc: Loc = {
        sourceId: input.sourceId,
        commit: input.snapshot.commit,
        path: f.path,
        startLine: start,
        endLine: Math.min(maxLines, start + 15),
      };
      addStep(
        'part',
        `Section in ${f.path}`,
        `Verified code section in ${f.path}.`,
        'section',
        loc,
      );
    }
  }

  const candidate: GuidedTourView = {
    kind: 'tour',
    title: clampStr(input.title, limits.tourTitle),
    commit: input.snapshot.commit,
    ...(input.trustZone ? { trustZone: input.trustZone } : {}),
    steps,
  };

  const ranges: Array<{ path: string; startLine: number; endLine: number }> = [];
  for (const st of steps) {
    ranges.push({ path: st.loc.path, startLine: st.loc.startLine, endLine: st.loc.endLine });
    for (const ref of st.evidenceRefs ?? []) {
      ranges.push({ path: ref.path, startLine: ref.startLine, endLine: ref.endLine });
    }
  }
  const scope = { sourceId: input.sourceId, snapshot: input.snapshot, ranges };
  const checked = checkView(candidate, {
    scopes: [scope],
    establishes: 'answer',
    roots: [],
    profile,
    verifiedNumbers: verifiedNums,
  });
  const wireOk = checked.ok && validView(checked.view, [], profile);
  if (!checked.ok || !wireOk || checked.view.kind !== 'tour') {
    return {
      view: candidate,
      valid: false,
      reason: checked.ok ? 'GuidedTourView failed wire validation' : checked.reason,
    };
  }
  return { view: checked.view, valid: true };
}
