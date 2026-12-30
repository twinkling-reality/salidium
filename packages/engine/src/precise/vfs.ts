/**
 * The only file system the compiler sees: the snapshot's manifest, read through `snapshot.read`,
 * under a root that does not exist on disk, plus the compiler's own bundled `lib.*.d.ts` files.
 *
 * TypeScript 7 runs as a native `tsgo --api` process; when every file system callback is given
 * (`--callbacks=readFile,fileExists,directoryExists,getAccessibleEntries,realpath`) the server asks
 * this process for every read and never falls back to the disk, because no callback here ever
 * returns `undefined`. A path outside the root is answered as missing: a `tsconfig` that extends
 * `../../x`, an absolute `include`, a `node_modules` above the repository or a symlink cannot reach
 * a byte that is not in the manifest. Every refusal is counted and the first few are kept.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  collisionKey,
  excludeReason,
  isDataFile,
  overlaySensitiveEntry,
  redactFile,
  safeRelPath,
} from '@salidium/views';

/** Where the snapshot appears to the compiler. Never created on disk. */
export const VROOT = '/__salidium_snapshot__';

export interface SnapshotReader {
  manifest: { files: { path: string; size?: number; sha256?: string }[] };
  read(path: string): { text: string } | null;
}

/** Lightweight dirty working-tree file overlay applied on top of an immutable committed snapshot. */
export interface VfsOverlay {
  /** Relative path -> UTF-8 source text for modified or newly added working-tree files. */
  overrides: Record<string, string>;
  /** Relative paths deleted in the working tree compared to committed HEAD. */
  deleted: string[];
}

export interface SanitizedOverlayFile {
  path: string;
  text: string;
  size: number;
  sha256: string;
  redacted: boolean;
}

export interface SanitizedVfsOverlay {
  readonly overrides: ReadonlyMap<string, SanitizedOverlayFile>;
  readonly deleted: ReadonlySet<string>;
  readonly rejectedPaths: readonly string[];
  readonly totalBytes: number;
  readonly fingerprint: string;
  readonly dirty: boolean;
}

/** Changed files that one answer looks at. The look at the folder and the review use it too. */
export const MAX_OVERLAY_FILES = 5_000;
export const MAX_OVERLAY_FILE_BYTES = 1_000_000;
export const MAX_OVERLAY_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_REJECTED_SAMPLE = 32;
const SANITIZED_OVERLAY_TAG = Symbol('salidium.sanitizedVfsOverlay');

function isSanitizedOverlay(v: VfsOverlay | SanitizedVfsOverlay): v is SanitizedVfsOverlay {
  return (v as { [SANITIZED_OVERLAY_TAG]?: boolean })[SANITIZED_OVERLAY_TAG] === true;
}

function isEligibleOverlayPath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 1024) return false;
  if (safeRelPath(relPath) !== relPath) return false;
  if (excludeReason(relPath) !== null) return false;
  if (overlaySensitiveEntry(relPath)) return false;
  return true;
}

/**
 * Validates, bounds, deduplicates, and redacts a raw `VfsOverlay` with exact parity to
 * `service/src/repo/working-tree.ts` and `snapshot.ts`: rejects path traversal, excluded/sensitive
 * entries, case/Unicode collisions, binary/NUL/lone-CR payloads, and oversize files/totals.
 */
export function sanitizeVfsOverlay(
  raw: VfsOverlay | SanitizedVfsOverlay,
  basePaths?: ReadonlySet<string>,
): SanitizedVfsOverlay {
  if (isSanitizedOverlay(raw)) return raw;
  const overrides = new Map<string, SanitizedOverlayFile>();
  const deleted = new Set<string>();
  const rejectedPaths: string[] = [];
  const recordReject = (p: string): void => {
    if (rejectedPaths.length < MAX_REJECTED_SAMPLE) {
      rejectedPaths.push(String(p).slice(0, 200));
    }
  };

  const baseCollisionMap = new Map<string, string>();
  if (basePaths) {
    for (const bp of basePaths) {
      baseCollisionMap.set(collisionKey(bp), bp);
    }
  }
  const seenCollisions = new Map<string, string>();

  let acceptedCount = 0;
  let totalBytes = 0;

  const rawDeleted = Array.isArray(raw?.deleted) ? raw.deleted : [];
  for (const p of [...rawDeleted].sort()) {
    if (acceptedCount >= MAX_OVERLAY_FILES) {
      recordReject(String(p));
      continue;
    }
    if (!isEligibleOverlayPath(p)) {
      recordReject(String(p));
      continue;
    }
    if (deleted.has(p)) continue;
    deleted.add(p);
    acceptedCount++;
  }

  const rawOverrides =
    raw?.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)
      ? raw.overrides
      : {};
  for (const p of Object.keys(rawOverrides).sort()) {
    if (!Object.hasOwn(rawOverrides, p)) continue;
    if (acceptedCount >= MAX_OVERLAY_FILES) {
      recordReject(p);
      continue;
    }
    if (!isEligibleOverlayPath(p)) {
      recordReject(p);
      continue;
    }
    const text = rawOverrides[p];
    if (typeof text !== 'string') {
      recordReject(p);
      continue;
    }
    if (text.includes('\0') || /\r(?!\n)/.test(text)) {
      recordReject(p);
      continue;
    }
    const rawBytes = Buffer.byteLength(text, 'utf8');
    if (rawBytes > MAX_OVERLAY_FILE_BYTES) {
      recordReject(p);
      continue;
    }
    const cKey = collisionKey(p);
    const existingBase = baseCollisionMap.get(cKey);
    if (existingBase !== undefined && existingBase !== p && !deleted.has(existingBase)) {
      recordReject(p);
      continue;
    }
    const existingOv = seenCollisions.get(cKey);
    if (existingOv !== undefined && existingOv !== p) {
      recordReject(p);
      continue;
    }

    const normalized = text.replace(/\r\n/g, '\n');
    const red = redactFile(normalized, { data: isDataFile(p) });
    const size = Buffer.byteLength(red.text, 'utf8');
    if (size > MAX_OVERLAY_FILE_BYTES || totalBytes + size > MAX_OVERLAY_TOTAL_BYTES) {
      recordReject(p);
      continue;
    }

    seenCollisions.set(cKey, p);
    deleted.delete(p);
    const sha256 = createHash('sha256').update(red.text, 'utf8').digest('hex');
    overrides.set(p, {
      path: p,
      text: red.text,
      size,
      sha256,
      redacted: red.redactions.length > 0,
    });
    totalBytes += size;
    acceptedCount++;
  }

  const fp = createHash('sha256');
  for (const [p, entry] of overrides) {
    fp.update(`M\0${p}\0${entry.sha256}\n`);
  }
  for (const p of [...deleted].sort()) {
    fp.update(`D\0${p}\n`);
  }

  const result: SanitizedVfsOverlay = {
    overrides,
    deleted,
    rejectedPaths,
    totalBytes,
    fingerprint: fp.digest('hex'),
    dirty: overrides.size > 0 || deleted.size > 0,
  };
  Object.defineProperty(result, SANITIZED_OVERLAY_TAG, { value: true, enumerable: false });
  return result;
}

/**
 * Wraps an immutable committed `SnapshotReader` with a sanitized working-tree overlay without
 * mutating `base` or its manifest.
 */
export function overlaidSnapshotReader<T extends SnapshotReader>(
  base: T,
  overlay: VfsOverlay | SanitizedVfsOverlay,
): SnapshotReader & { manifest: { files: { path: string; size?: number; sha256?: string }[] } } {
  const basePaths = new Set(base.manifest.files.map((f) => f.path));
  const sanitized = sanitizeVfsOverlay(overlay, basePaths);
  if (!sanitized.dirty) return base;

  const merged = new Map<string, { path: string; size?: number; sha256?: string }>();
  for (const f of base.manifest.files) {
    if (sanitized.deleted.has(f.path)) continue;
    const ov = sanitized.overrides.get(f.path);
    if (ov) {
      merged.set(f.path, { path: ov.path, size: ov.size, sha256: ov.sha256 });
    } else {
      merged.set(f.path, f);
    }
  }
  for (const [p, ov] of sanitized.overrides) {
    if (!merged.has(p)) {
      merged.set(p, { path: ov.path, size: ov.size, sha256: ov.sha256 });
    }
  }
  const files = [...merged.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const { dropped } = base.manifest as { dropped?: { path: string }[] };
  return {
    // What was left out stays left out, unless an edit made it readable.
    manifest: {
      files,
      ...(dropped ? { dropped: dropped.filter((d) => !merged.has(d.path)) } : {}),
    } as T['manifest'],
    read(path: string): { text: string } | null {
      if (sanitized.deleted.has(path)) return null;
      const ov = sanitized.overrides.get(path);
      if (ov) return { text: ov.text };
      return base.read(path);
    },
  };
}

export interface VfsStats {
  reads: number;
  readBytes: number;
  libReads: number;
  refused: number;
  /** The first refused paths, at most 20, for the log and the tests. */
  refusedSample: string[];
  /** Set when the read budget ran out; every later read is answered as missing. */
  overBudget: boolean;
}

export interface VirtualFs {
  fs: {
    readFile(path: string): string | null;
    fileExists(path: string): boolean;
    directoryExists(path: string): boolean;
    getAccessibleEntries(path: string): { files: string[]; directories: string[] };
    realpath(path: string): string;
  };
  stats: VfsStats;
}

export interface VfsOptions {
  /** Files that exist only for the compiler (the analysis configs), by absolute virtual path. */
  extra?: Map<string, string>;
  /** The folder holding the compiler's own `lib.*.d.ts`; only those names are read from it. */
  libDir?: string | null;
  /** Total bytes the compiler may read from the snapshot. */
  maxReadBytes?: number;
  /** Optional sanitized or raw working-tree file overlay on top of the committed snapshot. */
  overlay?: VfsOverlay | SanitizedVfsOverlay | null;
}

const LIB_NAME = /^lib(\.[a-z0-9]+)*\.d\.ts$/;

/** The compiler's own lib folder: the platform package beside the `typescript` package. */
export function compilerLibDir(exePath: string): string {
  return dirname(exePath);
}

export interface MutableVirtualFs extends VirtualFs {
  /** Atomically swaps the backing snapshot, extra virtual configs, and optional overlay while resetting read stats. */
  update(
    snapshot: SnapshotReader,
    extra?: Map<string, string>,
    overlay?: VfsOverlay | SanitizedVfsOverlay | null,
  ): void;
}

export function snapshotFs(snapshot: SnapshotReader, options: VfsOptions = {}): VirtualFs {
  const mvfs = mutableSnapshotFs(snapshot, options);
  return { fs: mvfs.fs, stats: mvfs.stats };
}

/**
 * Confined mutable virtual file system for incremental TS7 `API.updateSnapshot` sessions.
 * Enforces identical manifest-only confinement as `snapshotFs` across commit updates.
 */
export function mutableSnapshotFs(
  initialSnapshot: SnapshotReader,
  options: VfsOptions = {},
): MutableVirtualFs {
  let snapshot = initialSnapshot;
  let files = new Set<string>();
  let children = new Map<string, { files: string[]; directories: Set<string> }>();
  let extra = new Map<string, string>();
  let extraDirs = new Set<string>();

  const rebuildIndex = (
    nextSnapshot: SnapshotReader,
    nextExtra: Map<string, string>,
    nextOverlay?: VfsOverlay | SanitizedVfsOverlay | null,
  ): void => {
    const effective = nextOverlay
      ? overlaidSnapshotReader(nextSnapshot, nextOverlay)
      : nextSnapshot;
    snapshot = effective;
    files = new Set(effective.manifest.files.map((f) => f.path));
    children = new Map<string, { files: string[]; directories: Set<string> }>();
    const entry = (dir: string) => {
      let e = children.get(dir);
      if (!e) {
        e = { files: [], directories: new Set() };
        children.set(dir, e);
      }
      return e;
    };
    entry('');
    for (const path of files) {
      const parts = path.split('/');
      for (let i = 0; i < parts.length - 1; i++)
        entry(parts.slice(0, i).join('/')).directories.add(parts[i] as string);
      entry(parts.slice(0, -1).join('/')).files.push(parts[parts.length - 1] as string);
    }
    extra = nextExtra;
    extraDirs = new Set<string>();
    for (const p of extra.keys()) extraDirs.add(p.slice(0, p.lastIndexOf('/')));
  };

  rebuildIndex(
    initialSnapshot,
    options.extra ?? new Map<string, string>(),
    options.overlay ?? null,
  );

  const libDir = options.libDir ?? null;
  const libNames = new Set<string>();
  if (libDir) {
    try {
      for (const name of readdirSync(libDir)) if (LIB_NAME.test(name)) libNames.add(name);
    } catch {
      // No lib folder: the compiler runs without the standard library types.
    }
  }
  const maxReadBytes = options.maxReadBytes ?? 256_000_000;
  const stats: VfsStats = {
    reads: 0,
    readBytes: 0,
    libReads: 0,
    refused: 0,
    refusedSample: [],
    overBudget: false,
  };
  const refuse = (path: string) => {
    stats.refused++;
    if (stats.refusedSample.length < 20) stats.refusedSample.push(String(path).slice(0, 300));
  };
  /** The manifest path for a virtual path, '' for the root, or null when it is outside. */
  const rel = (path: unknown): string | null => {
    if (typeof path !== 'string') return null;
    if (path === VROOT) return '';
    if (!path.startsWith(`${VROOT}/`)) return null;
    const r = path.slice(VROOT.length + 1);
    if (r.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
    return r;
  };
  const libFile = (path: unknown): string | null => {
    if (!libDir || typeof path !== 'string' || !path.startsWith(`${libDir}/`)) return null;
    const name = path.slice(libDir.length + 1);
    return libNames.has(name) ? name : null;
  };

  return {
    stats,
    update(
      nextSnapshot: SnapshotReader,
      nextExtra?: Map<string, string>,
      nextOverlay?: VfsOverlay | SanitizedVfsOverlay | null,
    ): void {
      rebuildIndex(nextSnapshot, nextExtra ?? extra, nextOverlay ?? null);
      stats.reads = 0;
      stats.readBytes = 0;
      stats.libReads = 0;
      stats.refused = 0;
      stats.refusedSample = [];
      stats.overBudget = false;
    },
    fs: {
      readFile(path) {
        const own = extra.get(path);
        if (own !== undefined) return own;
        const lib = libFile(path);
        if (lib) {
          stats.libReads++;
          return readFileSync(join(libDir as string, lib), 'utf8');
        }
        const r = rel(path);
        if (r === null || !files.has(r)) {
          refuse(path);
          return null;
        }
        if (stats.overBudget) return null;
        const text = snapshot.read(r)?.text ?? null;
        if (text === null) return null;
        stats.reads++;
        stats.readBytes += text.length;
        if (stats.readBytes > maxReadBytes) {
          stats.overBudget = true;
          return null;
        }
        return text;
      },
      fileExists(path) {
        if (extra.has(path) || libFile(path)) return true;
        const r = rel(path);
        if (r === null) refuse(path);
        return r !== null && files.has(r);
      },
      directoryExists(path) {
        if (extraDirs.has(path)) return true;
        if (libDir && path === libDir) return true;
        const r = rel(path);
        if (r === null) refuse(path);
        return r !== null && children.has(r);
      },
      getAccessibleEntries(path) {
        const r = rel(path);
        const e = r === null ? undefined : children.get(r);
        if (!e) {
          if (r === null) refuse(path);
          return { files: [], directories: [] };
        }
        return { files: [...e.files], directories: [...e.directories] };
      },
      // Every path is its own real path: the manifest holds no symlinks, and none on disk is seen.
      realpath(path) {
        return typeof path === 'string' ? path : '';
      },
    },
  };
}
