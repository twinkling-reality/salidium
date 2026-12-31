/**
 * Persistent digest-checked binary index cache (`SLIX` v1) for `SymbolIndex` and `SourceLinks`,
 * plus a cross-commit blob-SHA `LinkFileCache` container (`SLLK` v1).
 *
 * Security invariants (fail-closed everywhere):
 * - Written atomically with `openSync(tmp, 'wx', 0o600)` inside `0700` parent dirs, then renamed.
 * - Opened without following a link or waiting on a pipe, and used only when it is a regular file of
 *   this user that nobody else can read, in a folder that nobody else can write.
 * - Keyed by SHA-256 of `INDEX_VERSION + sourceId + commit + rulesVersion + manifestSha256`
 *   (timing-safe compare). The first names the scanners, so an index that an earlier scanner made is
 *   made again, under the same file name.
 * - Integrity-checked by SHA-256 of the full uncompressed payload (timing-safe compare). That finds
 *   damage. It does not find a change by a program of the same user, which can write the digest too
 *   (`SECURITY.md`, "Security boundary").
 * - Bounded zstd decompression (`maxOutputLength` + `ZSTD_d_windowLogMax: 25`).
 * - Any corruption, truncation, hash mismatch, or schema anomaly fails closed, unlinks the
 *   non-symlink corrupt file, and cleanly rebuilds from the verified snapshot.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  deserializePackageDecl,
  type ExtractOptions,
  extractLinks,
  getSharedLinkFileCache,
  type LinkFileCache,
  type SerializedLinkFileCache,
  type SerializedPackageDecl,
  serializePackageDecl,
} from '../links/extract.ts';
import type { Endpoint, SourceLinks } from '../links/types.ts';
import { LINK_BLOB_CACHE_FILENAME, type OpenSnapshot, RULES_VERSION } from '../repo/snapshot.ts';
import {
  type SerializedSymbolIndexMeta,
  type BuildOptions as SymbolBuildOptions,
  SymbolIndex,
} from '../symbols/symbols.ts';
import {
  ensurePrivateDir,
  isPrivateFile,
  isPrivateFolder,
  READ_NO_LINK,
} from '../util/private-fs.ts';

export const INDEX_CACHE_FILENAME = 'index-cache.slix';

/**
 * What the stored index and the stored links hold: a date and a number. Raise it when a scanner would
 * read the same file differently; `indexVersion.test.ts` fails when one of their files changed.
 */
export const INDEX_VERSION = '2026-12-30.1';

const SLIX_MAGIC = Buffer.from('SLIX', 'ascii');
const SLLK_MAGIC = Buffer.from('SLLK', 'ascii');
const CACHE_VERSION = 1;
const CODEC_RAW = 0;
const CODEC_ZSTD = 1;
const RAW_CODEC_MAX_BYTES = 32 * 1024 * 1024;
const HEADER_BYTES = 80; // 4 magic + 1 ver + 1 codec + 2 rsv + 32 keySha + 32 payloadSha + 4 uncomp + 4 comp
const MAX_COMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const SAFE_REPO_ID = /^[0-9a-f]{16}$/;

interface SerializedSourceLinks {
  readonly sourceId: string;
  readonly commit: string;
  readonly packages: SerializedPackageDecl[];
  readonly endpoints: Endpoint[];
  readonly stats: SourceLinks['stats'];
}

interface SlixJsonEnvelope {
  /** 4 keeps the names a file exports on. Schema 3 lost them, and the index then failed when used. */
  readonly schema: 4;
  readonly symbolMeta: SerializedSymbolIndexMeta;
  readonly sourceLinks: SerializedSourceLinks;
}

export type IndexCacheMissReason =
  | 'missing'
  | 'symlink'
  | 'permissions'
  | 'corrupt-header'
  | 'key-mismatch'
  | 'size-exceeded'
  | 'decompress-failed'
  | 'hash-mismatch'
  | 'corrupt-payload'
  | 'io-error';

export type LoadIndexCacheResult =
  | {
      readonly hit: true;
      readonly symbols: SymbolIndex;
      readonly sourceLinks: SourceLinks;
      readonly loadMs: number;
      readonly bytesRead: number;
    }
  | {
      readonly hit: false;
      readonly reason: IndexCacheMissReason;
      readonly loadMs: number;
    };

export interface LoadOrBuildIndexCacheOptions {
  readonly sourceId: string;
  readonly snapshot: OpenSnapshot;
  /** Override path for the per-snapshot `SLIX` cache file (defaults to `<snapshot.dir>/index-cache.slix`). */
  readonly cachePath?: string;
  /** Optional path for the cross-commit blob-SHA `LinkFileCache` file (`links-blobs.slix`). */
  readonly linkBlobCachePath?: string;
  readonly symbolOptions?: SymbolBuildOptions;
  readonly linkOptions?: ExtractOptions;
  /** Bypass reading cache and force a fresh build + rewrite (default false). */
  readonly forceRebuild?: boolean;
}

export interface LoadOrBuildIndexCacheResult {
  readonly symbols: SymbolIndex;
  readonly sourceLinks: SourceLinks;
  readonly cacheHit: boolean;
  readonly missReason?: IndexCacheMissReason;
  readonly saved: boolean;
  readonly loadMs: number;
}

export function snapshotIndexCachePath(snapshotDir: string): string {
  return join(snapshotDir, INDEX_CACHE_FILENAME);
}

export function repoLinkBlobCachePath(snapshotsRoot: string, repoId: string): string | null {
  if (!SAFE_REPO_ID.test(repoId)) return null;
  return join(snapshotsRoot, repoId, LINK_BLOB_CACHE_FILENAME);
}

/**
 * Computes a deterministic SHA-256 over the snapshot's manifest bytes (reading `manifest.json`
 * via `O_NOFOLLOW` when available, or hashing canonical manifest entries for in-memory snapshots).
 */
export function computeManifestSha256(snapshot: OpenSnapshot): string {
  const manifestPath = snapshot.dir ? join(snapshot.dir, 'manifest.json') : '';
  if (manifestPath) {
    let fd = -1;
    try {
      fd = openSync(manifestPath, READ_NO_LINK);
      const st = fstatSync(fd);
      if (st.isFile() && st.size <= MAX_UNCOMPRESSED_BYTES) {
        const bytes = readFileSync(fd);
        return createHash('sha256').update(bytes).digest('hex');
      }
    } catch {
      // Fall through to canonical manifest hashing.
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
  const h = createHash('sha256');
  h.update(`${snapshot.manifest.schema}\0${snapshot.manifest.rulesVersion}\0${snapshot.commit}\0`);
  for (const f of snapshot.manifest.files) {
    h.update(`${f.path}\0${f.size}\0${f.sha256}\n`);
  }
  return h.digest('hex');
}

function computeIndexKeyDigest(
  sourceId: string,
  commit: string,
  rulesVersion: string,
  manifestSha256: string,
): Buffer {
  return createHash('sha256')
    .update(`slix\0${INDEX_VERSION}\0${sourceId}\0${commit}\0${rulesVersion}\0${manifestSha256}`)
    .digest();
}

function computeLinkBlobKeyDigest(rulesVersion: string): Buffer {
  return createHash('sha256').update(`sllk\0${INDEX_VERSION}\0${rulesVersion}`).digest();
}

function writeAtomicPrivateFile(targetPath: string, payload: Buffer): boolean {
  const dir = dirname(targetPath);
  try {
    ensurePrivateDir(dir);
  } catch {
    return false;
  }
  // Never overwrite through an existing symlink at targetPath.
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink()) return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  const tmpPath = join(dir, `.slix-${randomBytes(8).toString('hex')}.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    let off = 0;
    while (off < payload.byteLength) {
      const n = writeSync(fd, payload, off, payload.byteLength - off);
      if (n <= 0) throw new Error('short write');
      off += n;
    }
    closeSync(fd);
    fd = -1;
    renameSync(tmpPath, targetPath);
    return true;
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    return false;
  }
}

function unlinkNonSymlink(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (st.isFile() && !st.isSymbolicLink()) {
      unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
}

/** What was written while its folder was deleted, and the folder that was made again for it. */
function removeWithEmptyFolder(filePath: string): void {
  unlinkNonSymlink(filePath);
  try {
    rmdirSync(dirname(filePath));
  } catch {
    // It is gone, or holds something else.
  }
}

function encodeEnvelope(
  magic: Buffer,
  keyDigest: Buffer,
  rawPayload: Buffer,
  preferRaw = false,
): Buffer | null {
  if (rawPayload.byteLength > MAX_UNCOMPRESSED_BYTES) return null;
  const payloadDigest = createHash('sha256').update(rawPayload).digest();
  const useRaw = preferRaw && rawPayload.byteLength <= RAW_CODEC_MAX_BYTES;
  const body = useRaw
    ? rawPayload
    : zstdCompressSync(rawPayload, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 },
      });
  if (body.byteLength > MAX_COMPRESSED_BYTES) return null;

  const out = Buffer.allocUnsafe(HEADER_BYTES + body.byteLength);
  magic.copy(out, 0);
  out[4] = CACHE_VERSION;
  out[5] = useRaw ? CODEC_RAW : CODEC_ZSTD;
  out[6] = 0;
  out[7] = 0;
  keyDigest.copy(out, 8);
  payloadDigest.copy(out, 40);
  out.writeUInt32LE(rawPayload.byteLength, 72);
  out.writeUInt32LE(body.byteLength, 76);
  body.copy(out, HEADER_BYTES);
  return out;
}

function decodeEnvelope(
  filePath: string,
  expectedMagic: Buffer,
  expectedKey: Buffer,
  unlinkCorrupt: boolean,
):
  | { readonly ok: true; readonly payload: Buffer; readonly bytesRead: number }
  | { readonly ok: false; readonly reason: IndexCacheMissReason } {
  let fd = -1;
  try {
    fd = openSync(filePath, READ_NO_LINK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, reason: 'missing' };
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'io-error' };
  }

  let buf: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: 'symlink' };
    }
    if ((st.mode & 0o077) !== 0) {
      if (unlinkCorrupt) unlinkNonSymlink(filePath);
      return { ok: false, reason: 'permissions' };
    }
    if (!isPrivateFile(st) || !isPrivateFolder(dirname(filePath))) {
      return { ok: false, reason: 'permissions' };
    }
    if (st.size < HEADER_BYTES) {
      if (unlinkCorrupt) unlinkNonSymlink(filePath);
      return { ok: false, reason: 'corrupt-header' };
    }
    if (st.size > MAX_COMPRESSED_BYTES + HEADER_BYTES) {
      if (unlinkCorrupt) unlinkNonSymlink(filePath);
      return { ok: false, reason: 'size-exceeded' };
    }
    buf = readFileSync(fd);
  } catch {
    return { ok: false, reason: 'io-error' };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }

  const codec = buf[5]!;
  if (
    buf.byteLength < HEADER_BYTES ||
    buf[0] !== expectedMagic[0] ||
    buf[1] !== expectedMagic[1] ||
    buf[2] !== expectedMagic[2] ||
    buf[3] !== expectedMagic[3] ||
    buf[4] !== CACHE_VERSION ||
    (codec !== CODEC_RAW && codec !== CODEC_ZSTD)
  ) {
    if (unlinkCorrupt) unlinkNonSymlink(filePath);
    return { ok: false, reason: 'corrupt-header' };
  }

  const storedKey = buf.subarray(8, 40);
  if (!timingSafeEqual(storedKey, expectedKey)) {
    if (unlinkCorrupt) unlinkNonSymlink(filePath);
    return { ok: false, reason: 'key-mismatch' };
  }

  const expectedPayloadSha = buf.subarray(40, 72);
  const uncompressedLen = buf.readUInt32LE(72);
  const compressedLen = buf.readUInt32LE(76);
  if (
    uncompressedLen > MAX_UNCOMPRESSED_BYTES ||
    compressedLen > MAX_COMPRESSED_BYTES ||
    compressedLen !== buf.byteLength - HEADER_BYTES
  ) {
    if (unlinkCorrupt) unlinkNonSymlink(filePath);
    return { ok: false, reason: 'corrupt-header' };
  }

  let payload: Buffer;
  if (codec === CODEC_RAW) {
    if (compressedLen !== uncompressedLen) {
      if (unlinkCorrupt) unlinkNonSymlink(filePath);
      return { ok: false, reason: 'corrupt-header' };
    }
    payload = buf.subarray(HEADER_BYTES);
  } else {
    try {
      payload = zstdDecompressSync(buf.subarray(HEADER_BYTES), {
        maxOutputLength: Math.max(1, uncompressedLen),
        params: { [zlibConstants.ZSTD_d_windowLogMax]: 25 },
      });
    } catch {
      if (unlinkCorrupt) unlinkNonSymlink(filePath);
      return { ok: false, reason: 'decompress-failed' };
    }
  }

  if (payload.byteLength !== uncompressedLen) {
    if (unlinkCorrupt) unlinkNonSymlink(filePath);
    return { ok: false, reason: 'hash-mismatch' };
  }
  const actualSha = createHash('sha256').update(payload).digest();
  if (!timingSafeEqual(actualSha, expectedPayloadSha)) {
    if (unlinkCorrupt) unlinkNonSymlink(filePath);
    return { ok: false, reason: 'hash-mismatch' };
  }

  return { ok: true, payload, bytesRead: buf.byteLength };
}

function serializeSourceLinks(links: SourceLinks): SerializedSourceLinks {
  return {
    sourceId: links.sourceId,
    commit: links.commit,
    packages: links.packages.map(serializePackageDecl),
    endpoints: links.endpoints,
    stats: links.stats,
  };
}

function deserializeSourceLinks(raw: SerializedSourceLinks): SourceLinks | null {
  if (
    !raw ||
    typeof raw.sourceId !== 'string' ||
    typeof raw.commit !== 'string' ||
    !Array.isArray(raw.packages) ||
    !Array.isArray(raw.endpoints) ||
    !raw.stats
  ) {
    return null;
  }
  return {
    sourceId: raw.sourceId,
    commit: raw.commit,
    packages: raw.packages.map(deserializePackageDecl),
    endpoints: raw.endpoints,
    stats: raw.stats,
  };
}

/**
 * Atomically writes a digest-checked `SLIX` v1 binary cache for a clean commit-pinned
 * `SymbolIndex` + `SourceLinks` pair (`0600` inside `0700` dir).
 */
export function saveIndexCache(
  cachePath: string,
  input: {
    readonly sourceId: string;
    readonly snapshot: OpenSnapshot;
    readonly symbols: SymbolIndex;
    readonly sourceLinks: SourceLinks;
  },
): boolean {
  if (input.symbols.isWorkingTree || input.sourceLinks.isWorkingTree) return false;
  const symPayload = input.symbols.toCachePayload();
  if (!symPayload) return false;

  const rulesVersion = input.snapshot.manifest.rulesVersion || RULES_VERSION;
  const manifestSha = computeManifestSha256(input.snapshot);
  const keyDigest = computeIndexKeyDigest(
    input.sourceId,
    input.snapshot.commit,
    rulesVersion,
    manifestSha,
  );

  const envelope: SlixJsonEnvelope = {
    schema: 4,
    symbolMeta: symPayload.meta,
    sourceLinks: serializeSourceLinks(input.sourceLinks),
  };
  const jsonBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
  for (let i = 0; i < symPayload.names.length; i++) {
    if (symPayload.names[i]!.includes('\0')) return false;
  }
  for (let i = 0; i < symPayload.declStrings.length; i++) {
    if (symPayload.declStrings[i]!.includes('\0')) return false;
  }
  const namesBytes =
    symPayload.names.length > 0
      ? Buffer.from(symPayload.names.join('\0'), 'utf8')
      : Buffer.alloc(0);
  const declStringsBytes =
    symPayload.declStrings.length > 0
      ? Buffer.from(symPayload.declStrings.join('\0'), 'utf8')
      : Buffer.alloc(0);
  const declsByteLen = symPayload.declsData.byteLength;
  const sitesByteLen = symPayload.sitesData.byteLength;
  const refsByteLen = symPayload.refsData.byteLength;
  const pad4 = (n: number): number => (4 - (n & 3)) & 3;
  const jsonPad = pad4(jsonBytes.byteLength);
  const namesPad = pad4(namesBytes.byteLength);
  const declStrPad = pad4(declStringsBytes.byteLength);

  // 4-byte-aligned binary layout so Int32Array columns load zero-copy on decode:
  // [u32 jsonLen][json][pad4]
  // [u32 namesCount][u32 namesByteLen][namesUtf8][pad4]
  // [u32 declStrCount][u32 declStrByteLen][declStrUtf8][pad4]
  // [u32 declsCount][decls][u32 sitesCount][sites][u32 refsCount][refs]
  const totalLen =
    4 +
    jsonBytes.byteLength +
    jsonPad +
    8 +
    namesBytes.byteLength +
    namesPad +
    8 +
    declStringsBytes.byteLength +
    declStrPad +
    4 +
    declsByteLen +
    4 +
    sitesByteLen +
    4 +
    refsByteLen;
  if (totalLen > MAX_UNCOMPRESSED_BYTES) return false;

  const raw = Buffer.allocUnsafe(totalLen);
  let pos = 0;
  raw.writeUInt32LE(jsonBytes.byteLength, pos);
  pos += 4;
  jsonBytes.copy(raw, pos);
  pos += jsonBytes.byteLength;
  for (let i = 0; i < jsonPad; i++) raw[pos++] = 0;

  raw.writeUInt32LE(symPayload.names.length, pos);
  pos += 4;
  raw.writeUInt32LE(namesBytes.byteLength, pos);
  pos += 4;
  if (namesBytes.byteLength > 0) {
    namesBytes.copy(raw, pos);
    pos += namesBytes.byteLength;
  }
  for (let i = 0; i < namesPad; i++) raw[pos++] = 0;

  raw.writeUInt32LE(symPayload.declStrings.length, pos);
  pos += 4;
  raw.writeUInt32LE(declStringsBytes.byteLength, pos);
  pos += 4;
  if (declStringsBytes.byteLength > 0) {
    declStringsBytes.copy(raw, pos);
    pos += declStringsBytes.byteLength;
  }
  for (let i = 0; i < declStrPad; i++) raw[pos++] = 0;

  raw.writeUInt32LE(symPayload.declsData.length, pos);
  pos += 4;
  if (declsByteLen > 0) {
    Buffer.from(symPayload.declsData.buffer, symPayload.declsData.byteOffset, declsByteLen).copy(
      raw,
      pos,
    );
    pos += declsByteLen;
  }

  raw.writeUInt32LE(symPayload.sitesData.length, pos);
  pos += 4;
  if (sitesByteLen > 0) {
    Buffer.from(symPayload.sitesData.buffer, symPayload.sitesData.byteOffset, sitesByteLen).copy(
      raw,
      pos,
    );
    pos += sitesByteLen;
  }

  raw.writeUInt32LE(symPayload.refsData.length, pos);
  pos += 4;
  if (refsByteLen > 0) {
    Buffer.from(symPayload.refsData.buffer, symPayload.refsData.byteOffset, refsByteLen).copy(
      raw,
      pos,
    );
  }

  const encoded = encodeEnvelope(SLIX_MAGIC, keyDigest, raw, true);
  if (!encoded) return false;
  return writeAtomicPrivateFile(cachePath, encoded);
}

/**
 * Loads a persisted `SLIX` v1 binary cache after checking it. Fails closed on any symlink, permission
 * defect, truncation, wrong digest, key mismatch, or malformed payload.
 */
export function loadIndexCache(
  cachePath: string,
  input: {
    readonly sourceId: string;
    readonly snapshot: OpenSnapshot;
    readonly unlinkCorrupt?: boolean;
  },
): LoadIndexCacheResult {
  const t0 = performance.now();
  const unlinkCorrupt = input.unlinkCorrupt ?? true;
  const rulesVersion = input.snapshot.manifest.rulesVersion || RULES_VERSION;
  const manifestSha = computeManifestSha256(input.snapshot);
  const keyDigest = computeIndexKeyDigest(
    input.sourceId,
    input.snapshot.commit,
    rulesVersion,
    manifestSha,
  );

  const decoded = decodeEnvelope(cachePath, SLIX_MAGIC, keyDigest, unlinkCorrupt);
  if (!decoded.ok) {
    return { hit: false, reason: decoded.reason, loadMs: performance.now() - t0 };
  }

  const raw = decoded.payload;
  const failCorrupt = (): LoadIndexCacheResult => {
    if (unlinkCorrupt) unlinkNonSymlink(cachePath);
    return { hit: false, reason: 'corrupt-payload', loadMs: performance.now() - t0 };
  };

  const pad4 = (n: number): number => (4 - (n & 3)) & 3;
  const viewInt32 = (offset: number, count: number): Int32Array => {
    if (count === 0) return new Int32Array(0);
    const absOff = raw.byteOffset + offset;
    if ((absOff & 3) === 0) {
      return new Int32Array(raw.buffer, absOff, count);
    }
    const copy = new Int32Array(count);
    Buffer.from(copy.buffer).set(raw.subarray(offset, offset + count * 4));
    return copy;
  };

  if (raw.byteLength < 32) return failCorrupt();
  let pos = 0;
  const jsonLen = raw.readUInt32LE(pos);
  pos += 4;
  const jsonPad = pad4(jsonLen);
  if (pos + jsonLen + jsonPad + 28 > raw.byteLength) return failCorrupt();

  let envelope: SlixJsonEnvelope;
  try {
    envelope = JSON.parse(raw.subarray(pos, pos + jsonLen).toString('utf8')) as SlixJsonEnvelope;
  } catch {
    return failCorrupt();
  }
  pos += jsonLen + jsonPad;

  const symbolMeta = envelope?.schema === 4 ? envelope.symbolMeta : null;
  if (!symbolMeta) return failCorrupt();

  const namesCount = raw.readUInt32LE(pos);
  pos += 4;
  const namesByteLen = raw.readUInt32LE(pos);
  pos += 4;
  const namesPad = pad4(namesByteLen);
  if (pos + namesByteLen + namesPad + 20 > raw.byteLength) return failCorrupt();
  const names =
    namesCount === 0
      ? []
      : raw
          .subarray(pos, pos + namesByteLen)
          .toString('utf8')
          .split('\0');
  if (names.length !== namesCount || (namesCount === 0 && namesByteLen !== 0)) return failCorrupt();
  pos += namesByteLen + namesPad;

  const declStrCount = raw.readUInt32LE(pos);
  pos += 4;
  const declStrByteLen = raw.readUInt32LE(pos);
  pos += 4;
  const declStrPad = pad4(declStrByteLen);
  if (pos + declStrByteLen + declStrPad + 12 > raw.byteLength) return failCorrupt();
  const declStrings =
    declStrCount === 0
      ? []
      : raw
          .subarray(pos, pos + declStrByteLen)
          .toString('utf8')
          .split('\0');
  if (declStrings.length !== declStrCount || (declStrCount === 0 && declStrByteLen !== 0)) {
    return failCorrupt();
  }
  pos += declStrByteLen + declStrPad;

  const declsCount = raw.readUInt32LE(pos);
  pos += 4;
  const declsByteLen = declsCount * 4;
  if (declsCount % 10 !== 0 || pos + declsByteLen + 8 > raw.byteLength) return failCorrupt();
  const declsData = viewInt32(pos, declsCount);
  pos += declsByteLen;

  const sitesCount = raw.readUInt32LE(pos);
  pos += 4;
  const sitesByteLen = sitesCount * 4;
  if (sitesCount % 9 !== 0 || pos + sitesByteLen + 4 > raw.byteLength) return failCorrupt();
  const sitesData = viewInt32(pos, sitesCount);
  pos += sitesByteLen;

  const refsCount = raw.readUInt32LE(pos);
  pos += 4;
  const refsByteLen = refsCount * 4;
  if (refsCount % 5 !== 0 || pos + refsByteLen !== raw.byteLength) return failCorrupt();
  const refsData = viewInt32(pos, refsCount);

  const symbols = SymbolIndex.fromCachePayload({
    meta: symbolMeta,
    names,
    declStrings,
    declsData,
    sitesData,
    refsData,
  });
  const sourceLinks = deserializeSourceLinks(envelope.sourceLinks);
  if (
    !symbols ||
    !sourceLinks ||
    symbols.commit !== input.snapshot.commit ||
    sourceLinks.commit !== input.snapshot.commit ||
    sourceLinks.sourceId !== input.sourceId
  ) {
    return failCorrupt();
  }

  return {
    hit: true,
    symbols,
    sourceLinks,
    loadMs: performance.now() - t0,
    bytesRead: decoded.bytesRead,
  };
}

/**
 * Persists a bounded blob-SHA `LinkFileCache` (`SLLK` v1, `0600` in `0700`) so cross-commit PR
 * diffs and cold CLI runs reuse extracted file links for unchanged blob SHAs. Only the entries for the
 * files of `snapshot` are written: the cache also holds those of other repositories.
 */
export function saveLinkBlobCache(
  cachePath: string,
  rulesVersion: string,
  snapshot: Pick<OpenSnapshot, 'manifest'>,
  cache: LinkFileCache = getSharedLinkFileCache(),
): boolean {
  const exported = cache.exportEntries(snapshot);
  if (
    exported.manifests.length === 0 &&
    exported.deploys.length === 0 &&
    exported.sources.length === 0
  ) {
    return false;
  }
  const keyDigest = computeLinkBlobKeyDigest(rulesVersion);
  const raw = Buffer.from(JSON.stringify(exported), 'utf8');
  const encoded = encodeEnvelope(SLLK_MAGIC, keyDigest, raw);
  if (!encoded) return false;
  return writeAtomicPrivateFile(cachePath, encoded);
}

/**
 * Hydrates a `LinkFileCache` from a digest-checked `SLLK` v1 cache file. Fail-closed on any
 * corruption, permission defect, or symlink.
 */
export function loadLinkBlobCache(
  cachePath: string,
  rulesVersion: string,
  target: LinkFileCache = getSharedLinkFileCache(),
  unlinkCorrupt = true,
): { readonly hit: boolean; readonly imported: number; readonly reason?: IndexCacheMissReason } {
  const keyDigest = computeLinkBlobKeyDigest(rulesVersion);
  const decoded = decodeEnvelope(cachePath, SLLK_MAGIC, keyDigest, unlinkCorrupt);
  if (!decoded.ok) return { hit: false, imported: 0, reason: decoded.reason };
  try {
    const parsed = JSON.parse(decoded.payload.toString('utf8')) as SerializedLinkFileCache;
    if (!parsed || parsed.schema !== 1) {
      if (unlinkCorrupt) unlinkNonSymlink(cachePath);
      return { hit: false, imported: 0, reason: 'corrupt-payload' };
    }
    const imported = target.importEntries(parsed);
    return { hit: true, imported };
  } catch {
    if (unlinkCorrupt) unlinkNonSymlink(cachePath);
    return { hit: false, imported: 0, reason: 'corrupt-payload' };
  }
}

/**
 * Loads `SymbolIndex` and `SourceLinks` from the digest-checked `SLIX` v1 disk cache when valid,
 * or builds them (hydrating the cross-commit blob-SHA `LinkFileCache` first) and atomically
 * writes the refreshed cache back to disk.
 */
export function loadOrBuildIndexCache(
  options: LoadOrBuildIndexCacheOptions,
): LoadOrBuildIndexCacheResult {
  const t0 = performance.now();
  const cachePath =
    options.cachePath ?? (options.snapshot.dir ? snapshotIndexCachePath(options.snapshot.dir) : '');

  let missReason: IndexCacheMissReason | undefined;
  if (!options.forceRebuild && cachePath) {
    const loaded = loadIndexCache(cachePath, {
      sourceId: options.sourceId,
      snapshot: options.snapshot,
    });
    if (loaded.hit) {
      return {
        symbols: loaded.symbols,
        sourceLinks: loaded.sourceLinks,
        cacheHit: true,
        saved: false,
        loadMs: loaded.loadMs,
      };
    }
    missReason = loaded.reason;
  }

  const rulesVersion = options.snapshot.manifest.rulesVersion || RULES_VERSION;
  const linkCache = options.linkOptions?.fileCache ?? getSharedLinkFileCache();
  if (options.linkBlobCachePath) {
    loadLinkBlobCache(options.linkBlobCachePath, rulesVersion, linkCache);
  }

  const symbols = SymbolIndex.build(options.snapshot, {
    sourceId: options.sourceId,
    ...options.symbolOptions,
  });
  const sourceLinks = extractLinks(options.sourceId, options.snapshot, {
    ...options.linkOptions,
    fileCache: linkCache,
  });

  // Another program may have deleted the copy meanwhile, and then nothing of the repository may be stored.
  const copy = options.snapshot.dir ? join(options.snapshot.dir, 'manifest.json') : null;
  const copyIsThere = () => copy === null || existsSync(copy);
  const { linkBlobCachePath } = options;
  let saved = false;
  // Kept, it would stand for the whole repository from then on. The next try may have the time.
  if (cachePath && !symbols.stats.outOfTime && copyIsThere()) {
    saved = saveIndexCache(cachePath, {
      sourceId: options.sourceId,
      snapshot: options.snapshot,
      symbols,
      sourceLinks,
    });
  }
  if (linkBlobCachePath && copyIsThere()) {
    saveLinkBlobCache(linkBlobCachePath, rulesVersion, options.snapshot, linkCache);
  }
  if (!copyIsThere()) {
    saved = false;
    for (const path of [cachePath, linkBlobCachePath]) if (path) removeWithEmptyFolder(path);
  }

  return {
    symbols,
    sourceLinks,
    cacheHit: false,
    ...(missReason ? { missReason } : {}),
    saved,
    loadMs: performance.now() - t0,
  };
}
