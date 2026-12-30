/**
 * Bounded, debounced, symlink-escape-resistant working-tree watcher for active Explorer repos.
 *
 * Security & resource invariants:
 * - Zero symlink traversal: every watched directory is verified via `lstatSync` (not symlink,
 *   real directory) AND `realpathSync.native` confinement strictly inside `repoRoot`.
 * - Matches `exclude.ts` (`excludeReason`) and sensitive path rules (`overlaySensitiveEntry`)
 *   so `.git`, `node_modules`, build artifacts, and credential files are never watched or emitted.
 * - Bounded directory watch cap (`maxWatchedDirs = 128`, `maxDepth = 6`) and debounced event
 *   coalescing (`debounceMs = 150`) prevent file-descriptor exhaustion and event storms.
 * - All timers are `.unref()`ed and every `FSWatcher` is deterministically closed on `close()`.
 */
import { type Dirent, type FSWatcher, lstatSync, readdirSync, realpathSync, watch } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { excludeReason, overlaySensitiveEntry, safeRelPath } from '@salidium/views';

export interface ExplorerRepoWatcherOptions {
  readonly repoRoot: string;
  readonly onChange: (changedRelPaths: readonly string[]) => void;
  readonly debounceMs?: number;
  readonly maxWatchedDirs?: number;
  readonly maxDepth?: number;
}

export interface ExplorerRepoWatcherStats {
  readonly watchedDirs: number;
  readonly eventsReceived: number;
  readonly ignoredEvents: number;
  readonly symlinksSkipped: number;
  /** Folders were left out at the cap or the depth, so an edit in them is not told. */
  readonly incomplete: boolean;
  readonly closed: boolean;
}

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_WATCHED_DIRS = 128;
const DEFAULT_MAX_DEPTH = 6;

function toPosixRel(root: string, absPath: string): string | null {
  const rel = relative(root, absPath);
  if (!rel || rel === '.') return '';
  if (rel.startsWith('..') || rel.startsWith(sep)) return null;
  const posix = sep === '/' ? rel : rel.split(sep).join('/');
  return safeRelPath(posix);
}

function isIgnoredRelPath(relPosix: string): boolean {
  if (!relPosix) return false;
  if (relPosix === '.git' || relPosix.startsWith('.git/')) return true;
  if (excludeReason(relPosix) !== null) return true;
  if (excludeReason(`${relPosix}/_`) !== null) return true;
  if (overlaySensitiveEntry(relPosix)) return true;
  if (overlaySensitiveEntry(`${relPosix}/_`)) return true;
  return false;
}

export class ExplorerRepoWatcher {
  private readonly realRoot: string;
  private readonly onChange: (changedRelPaths: readonly string[]) => void;
  private readonly debounceMs: number;
  private readonly maxWatchedDirs: number;
  private readonly maxDepth: number;

  private readonly watchers = new Map<string, FSWatcher>();
  private readonly pendingPaths = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  private eventsReceived = 0;
  private ignoredEvents = 0;
  private symlinksSkipped = 0;
  private incomplete = false;

  constructor(options: ExplorerRepoWatcherOptions) {
    this.realRoot = realpathSync.native(options.repoRoot);
    this.onChange = options.onChange;
    this.debounceMs = Math.max(20, Math.min(2_000, options.debounceMs ?? DEFAULT_DEBOUNCE_MS));
    this.maxWatchedDirs = Math.max(
      1,
      Math.min(512, options.maxWatchedDirs ?? DEFAULT_MAX_WATCHED_DIRS),
    );
    this.maxDepth = Math.max(1, Math.min(12, options.maxDepth ?? DEFAULT_MAX_DEPTH));
    this.scanAndAttach(this.realRoot, 0);
  }

  stats(): ExplorerRepoWatcherStats {
    return {
      watchedDirs: this.watchers.size,
      eventsReceived: this.eventsReceived,
      ignoredEvents: this.ignoredEvents,
      symlinksSkipped: this.symlinksSkipped,
      incomplete: this.incomplete,
      closed: this.closed,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingPaths.clear();
    for (const w of this.watchers.values()) {
      try {
        w.close();
      } catch {
        // Ignore close races.
      }
    }
    this.watchers.clear();
  }

  private isStrictlyInsideRoot(realCandidate: string): boolean {
    return realCandidate === this.realRoot || realCandidate.startsWith(`${this.realRoot}${sep}`);
  }

  private scanAndAttach(dirAbs: string, depth: number): void {
    if (this.closed) return;
    if (depth > this.maxDepth || this.watchers.size >= this.maxWatchedDirs) {
      this.incomplete = true;
      return;
    }
    if (this.watchers.has(dirAbs)) return;

    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(dirAbs);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      this.symlinksSkipped++;
      return;
    }
    if (!st.isDirectory()) return;

    let realDir: string;
    try {
      realDir = realpathSync.native(dirAbs);
    } catch {
      return;
    }
    if (!this.isStrictlyInsideRoot(realDir)) {
      this.symlinksSkipped++;
      return;
    }

    const relDir = toPosixRel(this.realRoot, realDir);
    if (relDir === null) return;
    if (relDir.length > 0 && isIgnoredRelPath(relDir)) return;

    try {
      const watcher = watch(realDir, { persistent: false }, (_eventType, filename) => {
        this.handleFsEvent(realDir, depth, filename);
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        this.watchers.delete(realDir);
        this.incomplete = true;
      });
      this.watchers.set(realDir, watcher);
    } catch {
      this.incomplete = true;
      return;
    }

    let entries: Dirent[];
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (this.incomplete && this.watchers.size >= this.maxWatchedDirs) break;
      const name = String(entry.name);
      if (name === '.git' || name === 'node_modules') continue;
      if (entry.isSymbolicLink()) {
        this.symlinksSkipped++;
        continue;
      }
      if (!entry.isDirectory()) continue;
      const childAbs = join(realDir, name);
      const childRel = toPosixRel(this.realRoot, childAbs);
      if (!childRel || isIgnoredRelPath(childRel)) continue;
      this.scanAndAttach(childAbs, depth + 1);
    }
  }

  private handleFsEvent(dirAbs: string, dirDepth: number, filename: string | Buffer | null): void {
    if (this.closed) return;
    this.eventsReceived++;

    const rawName = typeof filename === 'string' ? filename : filename?.toString('utf8');
    if (!rawName || rawName.includes('\0') || rawName.includes('/') || rawName.includes('\\')) {
      this.ignoredEvents++;
      return;
    }

    const candidateAbs = join(dirAbs, rawName);
    const relPosix = toPosixRel(this.realRoot, candidateAbs);
    if (!relPosix || isIgnoredRelPath(relPosix)) {
      this.ignoredEvents++;
      return;
    }

    // Refuse symlink entries (never traverse or report symlink targets outside the repo).
    try {
      const st = lstatSync(candidateAbs);
      if (st.isSymbolicLink()) {
        this.symlinksSkipped++;
        this.ignoredEvents++;
        return;
      }
      const realTarget = realpathSync.native(candidateAbs);
      if (!this.isStrictlyInsideRoot(realTarget)) {
        this.symlinksSkipped++;
        this.ignoredEvents++;
        return;
      }
      if (st.isDirectory()) {
        this.scanAndAttach(realTarget, dirDepth + 1);
      }
    } catch {
      // File may have been deleted; safe relative path inside non-symlink watched dir is still valid.
    }

    if (this.pendingPaths.size < 256) {
      this.pendingPaths.add(relPosix);
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.closed || this.pendingPaths.size === 0) return;
      const batch = [...this.pendingPaths].sort();
      this.pendingPaths.clear();
      try {
        this.onChange(batch);
      } catch {
        // Never allow subscriber callback exceptions to break the watcher loop.
      }
    }, this.debounceMs);
    this.debounceTimer.unref();
  }
}
